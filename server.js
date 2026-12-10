const express = require('express');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
require('dotenv').config();
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} = require('@simplewebauthn/server');

// ── Turso cloud DB (permanent storage) or local SQLite fallback ───────────────
const TURSO_URL = process.env.TURSO_URL || '';
const TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
const LOCAL_ONLY_MODE = !TURSO_URL;
let tursoClient = null;
if (TURSO_URL) {
  try {
    const { createClient } = require('@libsql/client');
    tursoClient = createClient({ url: TURSO_URL, authToken: TURSO_AUTH_TOKEN });
    console.log('Using Turso cloud database for permanent storage.');
  } catch (e) { console.error('Turso init failed, falling back to SQLite:', e.message); }
} else {
  console.log('Local-only mode active: each user keeps separate entries on this computer.');
}

const app = express();
app.set('trust proxy', true);
const PORT = Number(process.env.PORT || process.env.PORT_NUMBER || 10000);
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || '';
const COOKIE_SAME_SITE = process.env.COOKIE_SAME_SITE || '';
const dataDir = path.join(__dirname, 'data');
const dbFile = path.join(dataDir, 'blog.db');
const settingsFile = path.join(dataDir, 'settings.json');
const thesaurusFile = path.join(dataDir, 'thesaurus.json');
const dictionaryFile = path.join(dataDir, 'dictionary.json');
const supportQrFile = path.join(dataDir, 'support-qr.json');
const adminAuthFile = path.join(dataDir, 'admin-auth.json');
const emailAuthFile = path.join(dataDir, 'email-auth.json');
const ADMIN_OVERRIDE_CODE = process.env.ADMIN_OVERRIDE_CODE || 'restore-admin';
const ADMIN_PHONE_NUMBER = process.env.ADMIN_PHONE_NUMBER || '';
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || '';
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || '';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year
const REMEMBER_ME_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year
const MFA_TTL_MS = 5 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10);
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;

const pendingPasswordResets = new Map(); // token -> { userId, expiresAt }

function getMailTransport() {
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
}

const adminSessions = new Map();
const pendingChallenges = new Map();
const pendingMfa = new Map();

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha256').toString('hex');
}
function normalizeIdentifier(value) {
  return String(value || '').trim().toLowerCase();
}
function isLegacyCodeOnlyUser(user) {
  return !user || !user.password_hash || !user.password_salt;
}
function generateEmailCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[bytes[i] % chars.length];
  return code;
}
function isSecureRequest(req) {
  if (!req) return process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true';
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (forwardedProto) {
    const first = String(forwardedProto).split(',')[0].trim().toLowerCase();
    if (first === 'https') return true;
    if (first === 'http') return false;
  }
  return Boolean(req.secure || process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true');
}

function getCookieAttributes(req) {
  const secure = isSecureRequest(req);
  const parts = ['Path=/', 'HttpOnly'];
  if (COOKIE_DOMAIN) parts.push(`Domain=${COOKIE_DOMAIN}`);
  if (secure) parts.push('Secure');
  const sameSite = COOKIE_SAME_SITE === 'Strict' ? 'Strict' : 'Lax';
  parts.push(`SameSite=${sameSite}`);
  return parts;
}

function buildCookieValue(name, value, req, maxAgeMs) {
  const parts = [`${name}=${encodeURIComponent(value)}`, ...getCookieAttributes(req)];
  if (typeof maxAgeMs === 'number') parts.push(`Max-Age=${Math.floor(maxAgeMs / 1000)}`);
  return parts.join('; ');
}

async function createUserSession(req, res, userId, username, rememberMe = false, browserId = '') {
  const token = crypto.randomBytes(32).toString('hex');
  const ttl = rememberMe ? REMEMBER_ME_TTL_MS : SESSION_TTL_MS;
  const expiresAt = Date.now() + ttl;
  await dbRun('INSERT OR REPLACE INTO user_sessions (token, user_id, username, expires_at, browser_id) VALUES (?,?,?,?,?)',
    [token, userId, username, expiresAt, browserId || '']);
  appendSetCookie(res, buildCookieValue('user_sid', token, req, rememberMe ? ttl : undefined));
  return token;
}

async function refreshUserSession(req, res, row) {
  if (!row) return null;
  const ttl = REMEMBER_ME_TTL_MS;
  const expiresAt = Date.now() + ttl;
  try {
    await dbRun('UPDATE user_sessions SET expires_at = ? WHERE token = ?', [expiresAt, req.cookies?.user_sid || '']);
  } catch {}
  return expiresAt;
}
function getUserFromRequest(req) {
  return req._userSession || null;
}

async function getAuthenticatedUser(req, res) {
  return getUserFromRequest(req);
}

function getBrowserIdFromRequest(req) {
  const cookies = parseCookies(req);
  return cookies.client_id || '';
}

function sameUserId(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

function canManageEntry(row, user, browserId) {
  if (!row) return false;
  if (row.user_id !== null) {
    return !!user && sameUserId(row.user_id, user.userId);
  }
  return !!browserId && !!row.browser_id && row.browser_id === browserId;
}

async function migrateAnonymousEntriesToUser(userId, browserId) {
  if (!userId || !browserId) return;
  try {
    await dbRun('UPDATE entries SET user_id = ? WHERE user_id IS NULL AND browser_id = ? AND deleted = 0', [userId, browserId]);
  } catch (err) {
    console.warn('Failed to migrate anonymous entries:', err.message);
  }
}

// Middleware: load user session from DB before each request
function loadUserSession(req, res, next) {
  const cookies = parseCookies(req);
  req.cookies = cookies;
  const token = cookies['user_sid'] || req.headers['x-user-sid'] || '';
  req._userSession = null;

  if (!token) {
    return next();
  }

  dbGet('SELECT * FROM user_sessions WHERE token = ?', [token])
    .then((row) => {
      if (!row || row.expires_at < Date.now()) {
        if (row) {
          return dbRun('DELETE FROM user_sessions WHERE token = ?', [token]).then(() => next());
        }
        return next();
      }

      req._userSession = { userId: row.user_id, username: row.username, browserId: row.browser_id || '' };
      return refreshUserSession(req, res, row)
        .then(() => next())
        .catch(() => next());
    })
    .catch(() => next());
}

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new sqlite3.Database(dbFile, (err) => {
  if (err) {
    console.error('Database open error:', err);
    process.exit(1);
  }
});

// Enable WAL mode for durability and crash safety
db.serialize(() => {
  db.run('PRAGMA journal_mode=WAL');
  db.run('PRAGMA synchronous=NORMAL');
  db.run('PRAGMA cache_size=-64000'); // 64 MB cache
});

const createTableSql = `
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  user_id INTEGER REFERENCES users(id),
  source TEXT NOT NULL DEFAULT 'main',
  deleted INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  browser_id TEXT NOT NULL DEFAULT ''
);
`;

const createUsersSql = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL DEFAULT '',
  signature TEXT NOT NULL DEFAULT '',
  signature_image TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

function dbRun(sql, params = []) {
  if (tursoClient) return tursoClient.execute({ sql, args: params });
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { if (err) reject(err); else resolve(this); });
  });
}
function dbAll(sql, params = []) {
  if (tursoClient) return tursoClient.execute({ sql, args: params }).then(r => r.rows);
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => { if (err) reject(err); else resolve(rows); });
  });
}
function dbGet(sql, params = []) {
  if (tursoClient) return tursoClient.execute({ sql, args: params }).then(r => r.rows[0] || null);
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => { if (err) reject(err); else resolve(row); });
  });
}

async function initDatabase() {
  await dbRun(createTableSql);
  await dbRun(createUsersSql);
  await dbRun('CREATE TABLE IF NOT EXISTS paid_memberships (user_id INTEGER PRIMARY KEY REFERENCES users(id), expires_at INTEGER NOT NULL)');
  await dbRun('CREATE TABLE IF NOT EXISTS membership_browsers (token_hash TEXT PRIMARY KEY, payer_id INTEGER NOT NULL REFERENCES users(id))');
  const columns = await dbAll('PRAGMA table_info(entries)');
  const names = columns.map(c => c.name);
  if (!names.includes('published')) await dbRun('ALTER TABLE entries ADD COLUMN published INTEGER NOT NULL DEFAULT 0');
  if (!names.includes('user_id')) await dbRun('ALTER TABLE entries ADD COLUMN user_id INTEGER REFERENCES users(id)');
  if (!names.includes('source')) await dbRun("ALTER TABLE entries ADD COLUMN source TEXT NOT NULL DEFAULT 'main'");
  if (!names.includes('deleted')) await dbRun('ALTER TABLE entries ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
  if (!names.includes('archived')) await dbRun('ALTER TABLE entries ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
  if (!names.includes('browser_id')) await dbRun('ALTER TABLE entries ADD COLUMN browser_id TEXT NOT NULL DEFAULT ""');
  const userColumns = await dbAll('PRAGMA table_info(users)');
  if (!userColumns.some(c => c.name === 'full_name')) await dbRun("ALTER TABLE users ADD COLUMN full_name TEXT NOT NULL DEFAULT ''");
  if (!userColumns.some(c => c.name === 'signature')) await dbRun("ALTER TABLE users ADD COLUMN signature TEXT NOT NULL DEFAULT ''");
  if (!userColumns.some(c => c.name === 'signature_image')) await dbRun("ALTER TABLE users ADD COLUMN signature_image TEXT NOT NULL DEFAULT ''");
  await dbRun("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_signature ON users(signature) WHERE signature <> ''");
  await dbRun(`CREATE TABLE IF NOT EXISTS user_sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    browser_id TEXT NOT NULL DEFAULT ''
  )`);
  const sessionColumns = await dbAll('PRAGMA table_info(user_sessions)');
  if (!sessionColumns.some(c => c.name === 'browser_id')) {
    await dbRun('ALTER TABLE user_sessions ADD COLUMN browser_id TEXT NOT NULL DEFAULT ""');
  }
  await dbRun(`CREATE TABLE IF NOT EXISTS flashcards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    front TEXT NOT NULL,
    back TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    book_title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    page_number TEXT NOT NULL DEFAULT '',
    entry_id INTEGER,
    entry_title TEXT NOT NULL DEFAULT '',
    entry_date TEXT NOT NULL DEFAULT '',
    front_image TEXT NOT NULL DEFAULT '',
    back_image TEXT NOT NULL DEFAULT ''
  )`);
  const flashcardColumns = await dbAll('PRAGMA table_info(flashcards)');
  if (!flashcardColumns.some(column => column.name === 'subject')) {
    await dbRun("ALTER TABLE flashcards ADD COLUMN subject TEXT NOT NULL DEFAULT ''");
  }
  for (const column of ['front_image', 'back_image']) {
    if (!flashcardColumns.some(item => item.name === column)) {
      await dbRun("ALTER TABLE flashcards ADD COLUMN " + column + " TEXT NOT NULL DEFAULT ''");
    }
  }
  await dbRun(`CREATE TABLE IF NOT EXISTS drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    browser_id TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'main',
    content TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`);
  const draftColumns = await dbAll('PRAGMA table_info(drafts)');
  if (!draftColumns.some(c => c.name === 'browser_id')) {
    await dbRun('ALTER TABLE drafts ADD COLUMN browser_id TEXT NOT NULL DEFAULT ""');
  }
  if (!draftColumns.some(c => c.name === 'user_id')) {
    await dbRun('ALTER TABLE drafts ADD COLUMN user_id INTEGER');
  }
  await dbRun(`CREATE TABLE IF NOT EXISTS profiles (
    user_id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    website TEXT NOT NULL DEFAULT '',
    photo TEXT NOT NULL DEFAULT '',
    skills TEXT NOT NULL DEFAULT '',
    education TEXT NOT NULL DEFAULT '',
    work_status TEXT NOT NULL DEFAULT '',
    status_note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS work_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    employer TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT '',
    start_date TEXT NOT NULL DEFAULT '',
    end_date TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT ''
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS vision_goals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    target_date TEXT NOT NULL DEFAULT '',
    steps TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await dbRun(`CREATE TABLE IF NOT EXISTS finance_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    amount REAL NOT NULL,
    category TEXT NOT NULL DEFAULT 'Other',
    description TEXT NOT NULL DEFAULT '',
    record_date TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  // Clean up expired sessions
  await dbRun('DELETE FROM user_sessions WHERE expires_at < ?', [Date.now()]);
  const tables = (await dbAll("SELECT name FROM sqlite_master WHERE type='table'")).map(t => t.name);
  console.log('Database initialized. Storage:', tursoClient ? 'Turso cloud (permanent)' : `SQLite at ${dbFile}`);
  console.log('Tables:', tables.join(', '));
  if (!tursoClient) {
    const onDisk = dbFile.startsWith('/opt/render/project/src/data') || !process.env.RENDER;
    if (process.env.RENDER && !onDisk) {
      console.warn('WARNING: Database is NOT on a persistent disk. Data will be lost on restart. Set TURSO_URL + TURSO_AUTH_TOKEN for permanent storage.');
    }
  }
}

app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(loadUserSession);
 
// Private Bible study: never authorize through paid membership or browser tokens.
async function bibleOwner(req) {
  const user=req._userSession;
  if(!user)return false;
  const account=await dbGet('SELECT id, email, username FROM users WHERE id = ?', [user.userId]);
  if(!account)return false;
  const email=String(account.email||'').trim().toLowerCase();
  const configured=String(process.env.OWNER_EMAIL||'').trim().toLowerCase();
  return (configured && email===configured) || (String(account.id)==='4' && email==='lkroby@liberty.edu' && String(account.username).trim().toLowerCase()===email) || ['oppiefeynmanbohr@gmail.com','lkroby@yahoo.com','dickfeynman5252@hotmail.com'].includes(email);
}
app.get('/owner-bible-diagnostics', bibleGuard, (req,res)=>{res.set('Cache-Control','no-store');res.json({serviceName:process.env.RENDER_SERVICE_NAME||null,serviceId:process.env.RENDER_SERVICE_ID||null,renderHostname:process.env.RENDER_EXTERNAL_HOSTNAME||null,commit:process.env.RENDER_GIT_COMMIT||null,azureKeyPresent:Boolean(String(process.env.AZURE_SPEECH_KEY||'').trim()),azureRegionPresent:Boolean(String(process.env.AZURE_SPEECH_REGION||'').trim())});});
app.get('/owner-bible-access',async(req,res)=>{res.set('Cache-Control','no-store');try{res.json({allowed:!!(await bibleOwner(req))});}catch(e){res.json({allowed:false});}});
async function bibleGuard(req,res,next){res.set('Cache-Control','no-store');try{if(!(await bibleOwner(req)))return res.sendStatus(403);next();}catch(e){res.sendStatus(503);}}
app.get('/owner-bible',bibleGuard,(req,res)=>res.sendFile(path.join(__dirname,'owner-bible.html')));
async function bibleTable(){await dbRun('CREATE TABLE IF NOT EXISTS owner_bible_studies (id INTEGER PRIMARY KEY, topic TEXT NOT NULL, category TEXT NOT NULL, notes TEXT NOT NULL)');}
app.get('/owner-bible-data',bibleGuard,async(req,res)=>{try{await bibleTable();res.json(await dbAll('SELECT id, topic, category, notes FROM owner_bible_studies ORDER BY id DESC'));}catch(e){res.sendStatus(500);}});
app.post('/owner-bible-data',bibleGuard,async(req,res)=>{try{if(!req.is('application/json'))return res.sendStatus(415);const {id,topic,category,notes}=req.body;if(typeof topic!=='string'||!topic.trim()||topic.length>500||typeof category!=='string'||category.length>100||typeof notes!=='string'||notes.length>200000)return res.sendStatus(400);await bibleTable();if(id!==null&&id!==undefined){if(!Number.isSafeInteger(id))return res.sendStatus(400);await dbRun('UPDATE owner_bible_studies SET topic=?,category=?,notes=? WHERE id=?',[topic,category,notes,id]);}else await dbRun('INSERT INTO owner_bible_studies (topic,category,notes) VALUES (?,?,?)',[topic,category,notes]);res.json({ok:true});}catch(e){res.sendStatus(500);}});

async function ultraTables(){await dbRun('CREATE TABLE IF NOT EXISTS ultra_memberships (user_id INTEGER PRIMARY KEY, expires_at INTEGER NOT NULL)');await dbRun('CREATE TABLE IF NOT EXISTS ultra_bible_studies (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, topic TEXT NOT NULL, category TEXT NOT NULL, notes TEXT NOT NULL)');}
async function ultraGuard(req,res,next){res.set('Cache-Control','no-store');try{const u=req._userSession;if(!u)return res.sendStatus(403);await ultraTables();const m=await dbGet('SELECT u.expires_at AS ultra_expiry,p.expires_at AS standard_expiry FROM ultra_memberships u JOIN paid_memberships p ON p.user_id=u.user_id WHERE u.user_id=?',[u.userId]);if(!m||Number(m.ultra_expiry)<=Date.now()||Number(m.standard_expiry)<=Date.now())return res.sendStatus(403);next();}catch(e){res.sendStatus(503);}}

// Azure Speech credentials remain server-side. Conservative daily character budget per account.
async function bibleSpeech(req,res){
 const key=String(process.env.AZURE_SPEECH_KEY||'').trim(),region=String(process.env.AZURE_SPEECH_REGION||'').trim().toLowerCase();
 if(!key||!region)return res.status(503).json({error:'Missing Render environment variable(s): '+[!key?'AZURE_SPEECH_KEY':'',!region?'AZURE_SPEECH_REGION':''].filter(Boolean).join(', ')+'. Save and deploy the web service.'});
 if(!/^[a-z0-9]+$/.test(region))return res.status(503).json({error:'AZURE_SPEECH_REGION must contain only the region code, for example canadacentral.'});
 if(!req.is('application/json'))return res.sendStatus(415);
 const {text,voice,rate}=req.body||{};
 if(typeof text!=='string'||!text.trim()||text.length>4000||!['en-US-JennyNeural','en-US-GuyNeural','en-US-AriaNeural','en-US-DavisNeural'].includes(voice)||!['-25%','0%','+25%'].includes(rate))return res.sendStatus(400);
 try{
 // Owner-only endpoint is already protected by bibleGuard; retain quota for Ultra customers.
 if(req.path !== '/owner-bible-speech'){
 const uid=req._userSession.userId,day=new Date().toISOString().slice(0,10);
 await dbRun('CREATE TABLE IF NOT EXISTS bible_speech_usage (user_id INTEGER NOT NULL, day TEXT NOT NULL, chars INTEGER NOT NULL, PRIMARY KEY(user_id,day))');
 await dbRun('INSERT INTO bible_speech_usage(user_id,day,chars) VALUES(?,?,0) ON CONFLICT(user_id,day) DO NOTHING',[uid,day]);
 const limit=20000;
 const result=await dbRun('UPDATE bible_speech_usage SET chars=chars+? WHERE user_id=? AND day=? AND chars+?<=?',[text.length,uid,day,text.length,limit]);
 // Require a confirmed atomic reservation before making a billable request.
 if(Number(result?.changes??result?.rowsAffected??0)!==1)return res.status(429).json({error:'Daily narration allowance reached or unavailable.'});
 }
 const escaped=text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
 const ssml='<speak version="1.0" xml:lang="en-US"><voice name="'+voice+'"><prosody rate="'+rate+'">'+escaped+'</prosody></voice></speak>';
 const upstream=await fetch('https://'+region+'.tts.speech.microsoft.com/cognitiveservices/v1',{method:'POST',headers:{'Ocp-Apim-Subscription-Key':key,'Content-Type':'application/ssml+xml','X-Microsoft-OutputFormat':'audio-24khz-48kbitrate-mono-mp3'},body:ssml,signal:AbortSignal.timeout(25000)});
 if(!upstream.ok)return res.status(502).json({error:'Microsoft narration unavailable.'});
 res.set('Content-Type','audio/mpeg');res.set('Cache-Control','no-store');res.send(Buffer.from(await upstream.arrayBuffer()));
 }catch(e){res.status(503).json({error:'Professional narration temporarily unavailable.'});}
}
app.post('/owner-bible-speech',bibleGuard,bibleSpeech);
app.post('/ultra-bible-speech',ultraGuard,bibleSpeech);
app.get('/ultra-bible',ultraGuard,(req,res)=>res.sendFile(path.join(__dirname,'ultra-bible.html')));
app.get('/ultra-bible-data',ultraGuard,async(req,res)=>{try{res.json(await dbAll('SELECT id,topic,category,notes FROM ultra_bible_studies WHERE user_id=? ORDER BY id DESC',[req._userSession.userId]));}catch(e){res.sendStatus(500);}});
app.post('/ultra-bible-data',ultraGuard,async(req,res)=>{try{if(!req.is('application/json'))return res.sendStatus(415);const {id,topic,category,notes}=req.body;const uid=req._userSession.userId;if(typeof topic!=='string'||!topic.trim()||topic.length>500||typeof category!=='string'||category.length>100||typeof notes!=='string'||notes.length>200000)return res.sendStatus(400);if(id!==null&&id!==undefined){if(!Number.isSafeInteger(id))return res.sendStatus(400);await dbRun('UPDATE ultra_bible_studies SET topic=?,category=?,notes=? WHERE id=? AND user_id=?',[topic,category,notes,id,uid]);}else await dbRun('INSERT INTO ultra_bible_studies (user_id,topic,category,notes) VALUES (?,?,?,?)',[uid,topic,category,notes]);res.json({ok:true});}catch(e){res.sendStatus(500);}});
app.get('/ultra-bible-access',ultraGuard,(req,res)=>res.json({allowed:true}));

async function hasPaidMembership(req, res) {
  const user = req._userSession;
  const membership = user && await dbGet('SELECT expires_at FROM paid_memberships WHERE user_id = ?', [user.userId]);
  const browserToken = parseCookies(req).membership_browser || '';
  const browserHash = /^[a-f0-9]{64}$/.test(browserToken) ? crypto.createHash('sha256').update(browserToken).digest('hex') : '';
  if (membership && Number(membership.expires_at) > Date.now()) {
    const linked = browserHash && await dbGet('SELECT payer_id FROM membership_browsers WHERE token_hash = ?', [browserHash]);
    if (!linked || String(linked.payer_id) !== String(user.userId)) {
      const token = crypto.randomBytes(32).toString('hex');
      await dbRun('INSERT INTO membership_browsers (token_hash, payer_id) VALUES (?, ?)', [crypto.createHash('sha256').update(token).digest('hex'), user.userId]);
      appendSetCookie(res, 'membership_browser=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000');
    }
    return true;
  }
  if (user && browserHash) {
    const browserMembership = await dbGet('SELECT p.expires_at FROM membership_browsers b JOIN paid_memberships p ON p.user_id = b.payer_id WHERE b.token_hash = ?', [browserHash]);
    if (browserMembership && Number(browserMembership.expires_at) > Date.now()) return true;
  }
  return false;
}

async function canPlayReversi(req, res) {
  return (await hasPaidMembership(req, res)) || Boolean(await bibleOwner(req));
}

app.get('/reversi-access', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    res.json({ allowed: await canPlayReversi(req, res) });
  } catch {
    res.status(503).json({ allowed: false });
  }
});

app.get('/reversi', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    if (!(await canPlayReversi(req, res))) return res.redirect('/membership.html');
    res.sendFile(path.join(__dirname, 'reversi.html'));
  } catch {
    res.status(503).send('Membership verification unavailable. Please try again.');
  }
});

// Membership enforcement runs before static files and application routes.
app.use(async (req, res, next) => {
  try {
    const p = decodeURIComponent(req.path).toLowerCase().replace(/\/+$/, '') || '/';
    const publicPages = new Set(['/arcade.html','/membership.html','/login','/login.html','/reset-password','/reset-password.html','/logout','/admin','/admin.html','/admin.js','/membership-admin','/support','/support.html','/investors.html','/future-profits.html','/stock-certificate.html','/sponsors.html','/mission.html','/welcome','/journal-preview','/style.css','/global-nav.js','/favicon.ico']);
    if (publicPages.has(p) || /^\/api\/(auth|admin)(\/|$)/.test(p) || (p === '/api/settings' && req.method === 'GET')) return next();
    res.set('Cache-Control','no-store');
    if (isAdminAuthenticated(req)) return next();
    const user = req._userSession;
    if (user && String(user.userId) === '4') {
      const account = await dbGet('SELECT email, username FROM users WHERE id = ?', [user.userId]);
      if (account && String(account.username).trim().toLowerCase() === 'lkroby@liberty.edu' && String(account.email).trim().toLowerCase() === 'lkroby@liberty.edu') return next();
    }
    if (user) {
      const account = await dbGet('SELECT email FROM users WHERE id = ?', [user.userId]);
      if (account && ["oppiefeynmanbohr@gmail.com","lkroby@yahoo.com","dickfeynman5252@hotmail.com"].includes(String(account.email).trim().toLowerCase())) return next();
    }
    const ownerEmail = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
    if (user && ownerEmail) {
      const ownerAccount = await dbGet('SELECT id FROM users WHERE LOWER(email) = ?', [ownerEmail]);
      if (ownerAccount && String(ownerAccount.id) === String(user.userId)) return next();
    }
    if (await hasPaidMembership(req, res)) return next();
    if (p.startsWith('/api/')) return res.status(402).json({error:'Active paid membership required.'});
    if (p === '/') return res.redirect('/welcome');
    return res.redirect('/membership.html');
  } catch (err) { return res.status(503).send('Membership verification unavailable. Please try again.'); }
});
app.get('/welcome', (req,res) => {
  res.set('Cache-Control','no-store').send("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta http-equiv=\"refresh\" content=\"4;url=/journal-preview\"><title>Lee Roby | MyForeverBlog</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(ellipse at center,#17202e,#090d15 70%);color:#e8d2a6;text-align:center;font-family:Georgia,serif;user-select:none;padding:24px}main{width:min(720px,100%);padding:clamp(32px,7vw,72px) 16px;border:1px solid #92764b;position:relative}main:before{content:\"\";position:absolute;inset:6px;border:1px solid #92764b44;pointer-events:none}.brand,.eyebrow,.notice{font-family:Arial,sans-serif;text-transform:uppercase;letter-spacing:.22em;font-size:clamp(10px,2vw,13px)}.eyebrow{color:#ddd;margin-top:28px}h1{font-size:clamp(48px,10vw,100px);font-weight:400;margin:12px 0 24px}hr{border:0;border-top:1px solid #92764b;width:32%;margin:22px auto}.copyright{color:#e5e5e5;font-size:clamp(13px,2.5vw,16px)}.notice{margin-top:24px;color:#d5b783}.restriction{font:13px Arial,sans-serif;color:#b9b9b9}a{display:inline-block;margin-top:18px;color:#e8d2a6;font:12px Arial,sans-serif;text-underline-offset:4px}@keyframes reveal{0%{opacity:0;transform:translateY(5px)}15%,85%{opacity:1;transform:translateY(0)}100%{opacity:0}}@media(prefers-reduced-motion:no-preference){main{animation:reveal 4s ease both}}</style></head><body oncopy=\"return false\" oncontextmenu=\"return false\"><main><div class=\"brand\">MyForeverBlog.com</div><hr><div class=\"eyebrow\">Created by</div><h1>Lee Roby</h1><hr><p class=\"copyright\">© 2026 Lee Roby. All Rights Reserved.</p><p class=\"notice\">Copyright Protected</p><p class=\"restriction\">No Unauthorized Copying or Reproduction</p><a href=\"/journal-preview\">Continue to membership</a> &nbsp; | &nbsp; <a href=\"/admin\">Owner login</a></main></body></html>");
});
app.get('/journal-preview', (req,res) => {
  res.set('Cache-Control','no-store').send("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Discover | MyForeverBlog</title><style>*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 80% 0%,#20334b,#0b1423 65%);color:#f5f2eb;font:15px system-ui,sans-serif;min-height:100vh}main{max-width:1120px;margin:auto;padding:28px 24px}header{display:flex;justify-content:space-between;align-items:center;gap:16px;border-bottom:1px solid #ffffff24;padding-bottom:20px}.brand{font:24px Georgia;color:#e6ca91}a{color:inherit}nav{display:flex;gap:18px;flex-wrap:wrap}nav a{font-size:13px;text-decoration:none}.hero{padding:32px 0 24px}.eyebrow{color:#e6ca91;letter-spacing:.19em;font-size:11px;font-weight:700}h1{font:clamp(36px,6vw,64px)/1.05 Georgia;margin:12px 0}p{color:#bfcbd9;line-height:1.5;margin:8px 0}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}.feature{background:#142236;border:1px solid #ffffff20;border-radius:12px;padding:18px;animation:enter .55s both;animation-delay:var(--delay)}.num{color:#e6ca91;font-size:11px;letter-spacing:.14em}h2{font-size:18px;margin:8px 0 4px}.feature p{font-size:13px;min-height:38px}.mock{background:#f6f3eb;color:#26354a;border-radius:6px;padding:12px;min-height:76px}.mock small{display:block;color:#596779;font-size:10px;text-transform:uppercase;letter-spacing:.08em;margin-bottom:8px}.mock strong{font:16px Georgia}.footer{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin-top:24px}.cta{background:#e6ca91;color:#101b2b;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:7px}.controls{display:flex;gap:12px;align-items:center;flex-wrap:wrap}button{background:transparent;color:#e6ca91;border:1px solid #e6ca9166;border-radius:6px;padding:9px;cursor:pointer}.track{height:3px;background:#ffffff20;margin-top:18px}.fill{height:100%;background:#e6ca91;width:0} @keyframes enter{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}@media(max-width:760px){.grid{grid-template-columns:repeat(2,1fr)}}@media(max-width:480px){.grid{grid-template-columns:1fr}header{align-items:flex-start;flex-direction:column}}@media(prefers-reduced-motion:reduce){.feature{animation:none}}</style></head><body><main><header><div class=\"brand\">MyForeverBlog.com</div><nav><a href=\"/login\">Member sign in</a><a href=\"/admin\">Owner login</a></nav></header><section class=\"hero\"><div class=\"eyebrow\">YOUR PERSONAL WRITING SPACE</div><h1>Every life has a story.</h1><p>Write yours. Organize your memories, develop your ideas, and build a lasting personal archive.</p></section><div class=\"grid\"><article class=\"feature\" style=\"--delay:0s\"><span class=\"num\">FEATURE 01</span><h2>Daily journal</h2><p>Capture the moments that matter.</p><div class=\"mock\"><small>Today’s reflection</small><strong>A new beginning</strong></div></article><article class=\"feature\" style=\"--delay:0.13s\"><span class=\"num\">FEATURE 02</span><h2>Calendar journal</h2><p>Find your memories by date.</p><div class=\"mock\"><small>December</small><strong>01  02  03  04  05  06  07</strong></div></article><article class=\"feature\" style=\"--delay:0.26s\"><span class=\"num\">FEATURE 03</span><h2>Creative writing</h2><p>Give your imagination room to grow.</p><div class=\"mock\"><small>Your manuscript</small><strong>Chapter one</strong></div></article><article class=\"feature\" style=\"--delay:0.39s\"><span class=\"num\">FEATURE 04</span><h2>Writing tools</h2><p>Refine your words with confidence.</p><div class=\"mock\"><small>Writing workspace</small><strong>Dictionary · Thesaurus · Word export</strong></div></article><article class=\"feature\" style=\"--delay:0.52s\"><span class=\"num\">FEATURE 05</span><h2>Vision board</h2><p>Keep your aspirations in sight.</p><div class=\"mock\"><small>Your next chapter</small><strong>Ideas · Goals · Inspiration</strong></div></article><article class=\"feature\" style=\"--delay:0.65s\"><span class=\"num\">FEATURE 06</span><h2>Entry database</h2><p>Rediscover your written history.</p><div class=\"mock\"><small>Your archive</small><strong>Search and revisit entries</strong></div></article></div><div class=\"footer\"><div><strong>Membership from $4 / month</strong><p>Illustrative feature previews</p></div><div class=\"controls\"><button id=\"pause\" type=\"button\">Pause preview</button><a class=\"cta\" href=\"/membership.html\">Explore membership →</a></div></div><div class=\"track\" aria-hidden=\"true\"><div class=\"fill\" id=\"fill\"></div></div></main><script>let elapsed=0,paused=matchMedia('(prefers-reduced-motion: reduce)').matches;const btn=document.getElementById('pause');function label(){btn.textContent=paused?'Resume preview':'Pause preview'}label();btn.onclick=()=>{paused=!paused;label()};setInterval(()=>{if(paused||document.hidden)return;elapsed+=100;document.getElementById('fill').style.width=Math.min(100,elapsed/120)+'%';if(elapsed>=12000)location.assign('/membership.html')},100);</script></body></html>");
});
app.get('/membership-admin', (req,res) => {
  if (!isAdminAuthenticated(req)) return res.redirect('/admin');
  const nonce = randomToken(24);
  res.cookie('membership_csrf',nonce,{httpOnly:true,sameSite:'strict',secure:true});
  res.set('Cache-Control','no-store').send('<!doctype html><html><head><title>Membership approvals</title></head><body><h1>Approve verified membership payments</h1><p>Confirm receipt in Cash App or Venmo before granting access.</p><form method="post" action="/membership-admin"><input type="hidden" name="csrf" value="'+nonce+'"><label>Exact account username <input name="username" required></label><select name="months"><option value="1">1 month ($4)</option><option value="12">12 months ($48)</option></select><label>Plan <select name="plan"><option value="standard">Standard</option><option value="ultra">Ultra ($5 monthly; select 1 month)</option></select></label><button>Grant membership</button></form></body></html>');
});
app.post('/membership-admin', async (req,res) => {
  if (!isAdminAuthenticated(req)) return res.sendStatus(403);
  if (!req.body.csrf || req.body.csrf !== parseCookies(req).membership_csrf) return res.sendStatus(403);
  const months = Number(req.body.months);
  if (![1,12].includes(months) || (req.body.plan==='ultra' && months!==1)) return res.sendStatus(400);
  try {
    const user = await dbGet('SELECT id FROM users WHERE username = ?', [String(req.body.username || '').trim()]);
    if (!user) return res.status(404).send('Account not found.');
    const current = await dbGet('SELECT expires_at FROM paid_memberships WHERE user_id = ?', [user.id]);
    const expiry = new Date(Math.max(Date.now(), Number(current?.expires_at || 0)));
    expiry.setUTCDate(expiry.getUTCDate()+ (months === 1 ? 30 : 365));
    await dbRun('INSERT INTO paid_memberships (user_id, expires_at) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET expires_at=excluded.expires_at',[user.id,expiry.getTime()]);
    if(req.body.plan==='ultra'){await ultraTables();const old=await dbGet('SELECT expires_at FROM ultra_memberships WHERE user_id=?',[user.id]);const end=Math.max(Date.now(),Number(old?.expires_at||0))+30*86400000;await dbRun('INSERT INTO ultra_memberships (user_id,expires_at) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET expires_at=excluded.expires_at',[user.id,end]);}
    res.clearCookie('membership_csrf',{secure:true,sameSite:'strict',httpOnly:true});
    res.send('Membership granted. <a href="/membership-admin">Return to approvals</a>');
  } catch (err) { res.status(500).send('Unable to grant membership.'); }
});


app.get('/app.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'app.js'));
});


app.use(express.static(path.join(__dirname, 'public')));

function ensureJsonFile(filePath, defaultValue) {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(defaultValue, null, 2), 'utf8');
  }
}

ensureJsonFile(settingsFile, {
  fontFamily: '',
  fontSize: '',
  supportUrl: '/support',
  supportCashAppQrPath: '',
  supportVenmoQrPath: '',
  newSiteUrl: ''
});
ensureJsonFile(thesaurusFile, {});
ensureJsonFile(dictionaryFile, {});
ensureJsonFile(supportQrFile, {
  imageDataUrl: ''
});
ensureJsonFile(adminAuthFile, {
  passkeys: []
});
ensureJsonFile(emailAuthFile, {});

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function loadSettings() {
  const settings = {
    fontFamily: '',
    fontSize: '',
    supportUrl: '/support',
    supportCashAppUrl: 'https://cash.app/$LeeRoby5252',
    supportVenmoUrl: '',
    supportCashAppQrPath: '',
    supportVenmoQrPath: '',
    supportQrPath: '',
    newSiteUrl: '',
    ...readJson(settingsFile, {})
  };

  if (!settings.supportCashAppQrPath && settings.supportQrPath) {
    settings.supportCashAppQrPath = settings.supportQrPath;
  }

  // Fix legacy placeholder value stored on disk
  if (!settings.supportCashAppUrl || settings.supportCashAppUrl === '/support') {
    settings.supportCashAppUrl = 'https://cash.app/$LeeRoby5252';
  }

  return settings;
}

function parseCookies(req) {
  const source = req.headers.cookie || '';
  const cookies = {};
  source.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx <= 0) return;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(value);
  });
  return cookies;
}

function appendSetCookie(res, cookieValue) {
  const current = res.getHeader('Set-Cookie');
  if (!current) {
    res.setHeader('Set-Cookie', [cookieValue]);
    return;
  }
  const arr = Array.isArray(current) ? current : [String(current)];
  arr.push(cookieValue);
  res.setHeader('Set-Cookie', arr);
}

function setCookie(res, name, value, maxAgeMs, req) {
  appendSetCookie(res, buildCookieValue(name, value, req, maxAgeMs));
}

function clearCookie(res, name, req) {
  appendSetCookie(res, buildCookieValue(name, '', req, 0));
}

function randomToken(size = 24) {
  return crypto.randomBytes(size).toString('hex');
}

function getOrCreateClientId(req, res) {
  const cookies = parseCookies(req);
  let cid = cookies.client_id;
  if (!cid) {
    cid = randomToken(16);
    setCookie(res, 'client_id', cid, 365 * 24 * 60 * 60 * 1000, req);
  }
  return cid;
}

function createAdminSession(req, res) {
  const sid = randomToken(24);
  adminSessions.set(sid, { expiresAt: Date.now() + SESSION_TTL_MS });
  setCookie(res, 'admin_sid', sid, SESSION_TTL_MS, req);
  return sid;
}

function getAdminSession(req) {
  const cookies = parseCookies(req);
  const sid = cookies.admin_sid;
  if (!sid) return null;
  const session = adminSessions.get(sid);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    adminSessions.delete(sid);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return { sid, session };
}

function isAdminAuthenticated(req) {
  return !!getAdminSession(req);
}

function requireAdmin(req, res) {
  if (!isAdminAuthenticated(req)) {
    res.status(401).json({ error: 'Admin authentication required.' });
    return false;
  }
  return true;
}

function cleanupAuthState() {
  const now = Date.now();
  for (const [sid, value] of adminSessions.entries()) {
    if (value.expiresAt < now) adminSessions.delete(sid);
  }
  for (const [cid, value] of pendingChallenges.entries()) {
    if (value.expiresAt < now) pendingChallenges.delete(cid);
  }
  for (const [token, value] of pendingMfa.entries()) {
    if (value.expiresAt < now) pendingMfa.delete(token);
  }
}

function getRpIdFromRequest(req) {
  return 'localhost';
}

function getExpectedOrigins(req) {
  return [
    'http://localhost:3000',
    'http://127.0.0.1:3000'
  ];
}

function loadAdminAuth() {
  const auth = readJson(adminAuthFile, { passkeys: [] });
  if (!Array.isArray(auth.passkeys)) auth.passkeys = [];
  return auth;
}

function saveAdminAuth(auth) {
  writeJson(adminAuthFile, auth);
}

function normalizePhoneNumber(value) {
  return String(value || '').replace(/[^+\d]/g, '');
}

function generateSmsCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function getSmsConfigStatus() {
  const missing = [];
  if (!TWILIO_ACCOUNT_SID) missing.push('TWILIO_ACCOUNT_SID');
  if (!TWILIO_AUTH_TOKEN) missing.push('TWILIO_AUTH_TOKEN');
  if (!TWILIO_FROM_NUMBER) missing.push('TWILIO_FROM_NUMBER');
  const configured = missing.length === 0;
  const devFallback = !configured && process.env.NODE_ENV !== 'production';
  return { configured, devFallback, missing };
}

async function sendTextMessage(to, code) {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[SMS DEV FALLBACK] ${to} -> ${code}`);
      return {
        ok: true,
        fallback: true,
        code,
        warning: 'Twilio is not configured. Using development fallback code.'
      };
    }
    return { ok: false, error: 'SMS service is not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER.' };
  }
  const body = new URLSearchParams({
    To: to,
    From: TWILIO_FROM_NUMBER,
    Body: `My Permanent Blog admin verification code: ${code}`
  });
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: body.toString()
  });
  if (!resp.ok) {
    const err = await resp.text();
    return { ok: false, error: `SMS send failed: ${err}` };
  }
  return { ok: true };
}

function formatTimestamp(date) {
  const datePart = new Intl.DateTimeFormat('en-US', {
    month: '2-digit',
    day: '2-digit',
    year: 'numeric'
  }).format(date);

  let hours = date.getHours();
  const minutes = date.getMinutes();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  const minutePart = String(minutes).padStart(2, '0');

  return `${datePart} ${hours}:${minutePart} ${ampm}`;
}

// ── User Auth Routes ────────────────────────────────────────────────────────[...] 

app.post('/api/auth/signup', async (req, res) => {
  const { username, email, fullName, signature, signatureImage, password } = req.body || {};
  if (!username || !email || !fullName || !signature || !signatureImage || !password) return res.status(400).json({ error: 'Name, signature, drawn signature, username, email, and password are required.' });
  if (username.length < 2 || username.length > 40) return res.status(400).json({ error: 'Username must be 2–40 characters.' });
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(signature)) return res.status(400).json({ error: 'Signature must be 3–40 letters, numbers, periods, underscores, or hyphens.' });
  if (!String(signatureImage).startsWith('data:image/png;base64,') || String(signatureImage).length > 300000) return res.status(400).json({ error: 'Draw a valid signature before creating the account.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Invalid email address.' });

  try {
    const salt = crypto.randomBytes(32).toString('hex');
    const hash = hashPassword(password, salt);
    const createdAt = new Date().toISOString();
    const normalizedEmail = email.trim().toLowerCase();
    if (["oppiefeynmanbohr@gmail.com","lkroby@yahoo.com","dickfeynman5252@hotmail.com"].includes(normalizedEmail)) return res.status(403).json({ error: 'This email is reserved for an existing complimentary account.' });
    if (normalizedEmail === String(process.env.OWNER_EMAIL || '').trim().toLowerCase()) return res.status(403).json({ error: 'This email is reserved for the existing owner account.' });
    const normalizedSignature = signature.trim().toLowerCase();
    await dbRun(
      'INSERT INTO users (username, email, full_name, signature, signature_image, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [username.trim(), normalizedEmail, fullName.trim(), normalizedSignature, signatureImage, hash, salt, createdAt]
    );
    const user = await dbGet('SELECT id, username, email, full_name, signature, signature_image FROM users WHERE email = ?', [normalizedEmail]);
    if (!user) return res.status(500).json({ error: 'Could not create the account.' });
    const previousToken = parseCookies(req).user_sid;
    if (previousToken) await dbRun('DELETE FROM user_sessions WHERE token = ?', [previousToken]);
    const browserId = getOrCreateClientId(req, res);
    await createUserSession(req, res, user.id, user.username, true, browserId);
    await migrateAnonymousEntriesToUser(user.id, browserId);
    res.status(201).json({ success: true, username: user.username, email: user.email, fullName: user.full_name, signature: user.signature, signatureImage: user.signature_image, userId: user.id });
  } catch (err) {
    console.error('Signup DB error:', err.message);
    if (err.message.includes('UNIQUE')) return res.status(409).json({ error: 'Username or email already taken.' });
    return res.status(500).json({ error: 'Could not create the account.' });
  }
});

app.post('/api/auth/signup/verify', async (req, res) => {
  res.status(410).json({ error: 'Email verification is not required. Create an account directly from the sign-up form.' });
});

app.post('/api/auth/login', async (req, res) => {
  const { username, password, rememberMe } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required.' });

  try {
    const identifier = normalizeIdentifier(username);
    const user = await dbGet(
      'SELECT * FROM users WHERE LOWER(username) = ? OR LOWER(email) = ? OR LOWER(signature) = ?',
      [identifier, identifier, identifier]
    );
    if (!user) return res.status(401).json({ error: 'No account found with that username or email.' });
    if (isLegacyCodeOnlyUser(user)) {
      return res.status(409).json({
        error: 'This account needs a password. Use the password setup/reset flow first.'
      });
    }

    const hash = hashPassword(password, user.password_salt);
    if (hash !== user.password_hash) return res.status(401).json({ error: 'Invalid username or password.' });

    const browserId = getOrCreateClientId(req, res);
    await createUserSession(req, res, user.id, user.username, !!rememberMe, browserId);
    await migrateAnonymousEntriesToUser(user.id, browserId);
    res.json({ success: true, username: user.username, email: user.email, fullName: user.full_name || '', signature: user.signature || '', signatureImage: user.signature_image || '', userId: user.id });
  } catch (err) {
    res.status(500).json({ error: 'Login failed.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const cookies = parseCookies(req);
  const token = cookies['user_sid'];
  try {
    if (token) await dbRun('DELETE FROM user_sessions WHERE token = ?', [token]);
  } catch (err) {
    console.error('Logout session deletion failed:', err.message);
  }
  res.setHeader('Set-Cookie', buildCookieValue('user_sid', '', req, 0));
  res.json({ success: true });
});

app.get('/logout', async (req, res) => {
  const cookies = parseCookies(req);
  const token = cookies['user_sid'];
  try {
    if (token) await dbRun('DELETE FROM user_sessions WHERE token = ?', [token]);
  } catch (err) {
    console.error('Logout session deletion failed:', err.message);
  }
  res.setHeader('Set-Cookie', buildCookieValue('user_sid', '', req, 0));
  res.redirect(req.query.new === '1' ? '/login?new=1' : '/login');
});

app.post('/api/auth/forgot-password', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'A valid email address is required.' });
  }
  try {
    const user = await dbGet('SELECT id, username FROM users WHERE email = ?', [email]);
    // Always respond OK to avoid leaking whether the email exists
    if (!user) return res.json({ success: true });

    const token = crypto.randomBytes(32).toString('hex');
    pendingPasswordResets.set(token, { userId: user.id, expiresAt: Date.now() + RESET_TTL_MS });

    const transport = getMailTransport();
    if (!transport) {
      // Dev fallback: log the reset link
      const link = `${req.protocol}://${req.get('host')}/reset-password.html?token=${token}`;
      console.log(`[DEV PASSWORD RESET] ${email} -> ${link}`);
      return res.json({ success: true, devLink: link });
    }

    const resetLink = `${req.protocol}://${req.get('host')}/reset-password.html?token=${token}`;
    await transport.sendMail({
      from: SMTP_FROM,
      to: email,
      subject: 'Reset your My Permanent Blog password',
      text: `Hi ${user.username},\n\nClick the link below to reset your password (expires in 1 hour):\n\n${resetLink}\n\nIf you didn't request this, you can ignore this email.`,
      html: `<p>Hi <strong>${user.username}</strong>,</p><p>Click the link below to reset your password (expires in 1 hour):</p><p><a href="${resetLink}">${resetLink}</a></p><p>If you didn't request this, you can ignore this email.</p>`
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to send reset email.' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  const token = String(req.body.token || '').trim();
  const password = String(req.body.password || '');
  if (!token || !password) return res.status(400).json({ error: 'Token and new password are required.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

  const record = pendingPasswordResets.get(token);
  if (!record || record.expiresAt < Date.now()) {
    pendingPasswordResets.delete(token);
    return res.status(400).json({ error: 'This reset link has expired or is invalid. Please request a new one.' });
  }
  try {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(password, salt);
    await dbRun('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?', [hash, salt, record.userId]);
    pendingPasswordResets.delete(token);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reset password.' });
  }
});

app.post('/api/grammar-check', async (req, res) => {
  const text = String(req.body?.text || '');
  if (!text.trim()) return res.status(400).json({ error: 'Text is required.' });
  if (text.length > 30000) return res.status(400).json({ error: 'Text is too long to check at once.' });

  try {
    const body = new URLSearchParams({ text, language: 'en-US', enabledOnly: 'false' });
    const response = await fetch('https://api.languagetool.org/v2/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    if (!response.ok) return res.status(502).json({ error: 'Grammar service is unavailable.' });
    const result = await response.json();
    res.json({ matches: Array.isArray(result.matches) ? result.matches : [] });
  } catch (err) {
    console.error('Grammar check failed:', err.message);
    res.status(502).json({ error: 'Grammar service is unavailable.' });
  }
});

app.get('/api/auth/session', async (req, res) => {
  const user = getUserFromRequest(req);
  if (user) {
    const account = await dbGet('SELECT email FROM users WHERE id = ?', [user.userId]);
    const configured = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
    return res.json({ authenticated: true, username: user.username, userId: user.userId, ownerConfigured: Boolean(configured), ownerMatch: Boolean(configured && account && String(account.email).trim().toLowerCase() === configured), membershipRevision: 'owner-check-v2' });
  }
  return res.json({ authenticated: false });
});

// ── Email-code auth ────────────────────────────────────────────────────────�[...]

app.post('/api/auth/email-setup', async (req, res) => {
  res.status(410).json({ error: 'Email-code signup is no longer available. Create an account through email verification.' });
});

app.post('/api/auth/email-login', async (req, res) => {
  res.status(410).json({ error: 'Email-code login is no longer available. Use your verified email and password.' });
});

app.get('/api/auth/debug', async (req, res) => {
  try {
    const tables = await dbAll("SELECT name FROM sqlite_master WHERE type='table'");
    const count = await dbGet('SELECT count(*) as count FROM users');
    res.json({
      storage: tursoClient ? 'Turso cloud' : 'local SQLite',
      tables: tables.map(t => t.name),
      usersTableExists: tables.some(t => t.name === 'users'),
      userCount: count ? count.count : 0,
      protocol: req.protocol,
      secure: req.secure,
      forwardedProto: req.headers['x-forwarded-proto'],
      host: req.get('host'),
      isSecureRequest: isSecureRequest(req)
    });
  } catch (err) {
    res.status(500).json({ error: err.message, storage: tursoClient ? 'Turso cloud' : 'local SQLite', tables: [] });
  }
});

// ── Profile / Resume Routes ───────────────────────────────────────────────────

app.get('/api/profile', async (req, res) => {
  const user = getUserFromRequest(req);
  try {
    if (user) {
      const row = await dbGet('SELECT * FROM profiles WHERE user_id = ?', [user.userId]);
      return res.json(row || { user_id: user.userId, full_name: '', title: '', bio: '', email: '', phone: '', location: '', website: '', photo: '', skills: '', education: '' });
    }

    const row = await dbGet('SELECT * FROM profiles WHERE user_id = 0 LIMIT 1');
    if (row) return res.json(row);

    const fallback = await dbGet('SELECT * FROM profiles ORDER BY updated_at DESC, user_id DESC LIMIT 1');
    res.json(fallback || { user_id: 0, full_name: '', title: '', bio: '', email: '', phone: '', location: '', website: '', photo: '', skills: '', education: '' });
  } catch (err) { res.status(500).json({ error: 'Failed to load profile.' }); }
});

app.post('/api/profile', async (req, res) => {
  const user = getUserFromRequest(req);
  const { full_name = '', title = '', bio = '', email = '', phone = '', location = '', website = '', photo = '', skills = '', education = '', work_status = '', status_note = '' } = req.body || {};
  if (photo && photo.length > 7 * 1024 * 1024) return res.status(400).json({ error: 'Photo is too large (max 7 MB).' });
  const updatedAt = new Date().toISOString();
  const ownerId = user ? user.userId : 0;
  try {
    await dbRun(
      `INSERT INTO profiles (user_id, full_name, title, bio, email, phone, location, website, photo, skills, education, work_status, status_note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         full_name=excluded.full_name, title=excluded.title, bio=excluded.bio,
         email=excluded.email, phone=excluded.phone, location=excluded.location,
         website=excluded.website, photo=excluded.photo, skills=excluded.skills,
         education=excluded.education, work_status=excluded.work_status,
         status_note=excluded.status_note, updated_at=excluded.updated_at`,
      [ownerId, full_name, title, bio, email, phone, location, website, photo, skills, education, work_status, status_note, updatedAt]
    );
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to save profile.' }); }
});

app.get('/api/profile/work', async (req, res) => {
  const user = getUserFromRequest(req);
  try {
    if (user) {
      const rows = await dbAll('SELECT * FROM work_history WHERE user_id = ? ORDER BY start_date DESC, id DESC', [user.userId]);
      return res.json(rows);
    }

    const rows = await dbAll('SELECT * FROM work_history WHERE user_id = 0 ORDER BY start_date DESC, id DESC');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to load work history.' }); }
});

app.post('/api/profile/work', async (req, res) => {
  const user = getUserFromRequest(req);
  const { employer = '', role = '', start_date = '', end_date = '', description = '' } = req.body || {};
  if (!employer && !role) return res.status(400).json({ error: 'Employer or role is required.' });
  const createdAt = new Date().toISOString();
  const ownerId = user ? user.userId : 0;
  try {
    const result = await dbRun(
      'INSERT INTO work_history (user_id, employer, role, start_date, end_date, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [ownerId, employer, role, start_date, end_date, description, createdAt]
    );
    const newRow = await dbGet('SELECT * FROM work_history WHERE user_id = ? ORDER BY id DESC LIMIT 1', [ownerId]);
    res.status(201).json(newRow);
  } catch (err) { res.status(500).json({ error: 'Failed to save work entry.' }); }
});

app.put('/api/profile/work/:id', async (req, res) => {
  const user = getUserFromRequest(req);
  const id = Number(req.params.id);
  const { employer = '', role = '', start_date = '', end_date = '', description = '' } = req.body || {};
  const ownerId = user ? user.userId : 0;
  try {
    const row = await dbGet('SELECT id FROM work_history WHERE id = ? AND user_id = ?', [id, ownerId]);
    if (!row) return res.status(404).json({ error: 'Record not found.' });
    await dbRun('UPDATE work_history SET employer=?, role=?, start_date=?, end_date=?, description=? WHERE id=?',
      [employer, role, start_date, end_date, description, id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to update work entry.' }); }
});

app.delete('/api/profile/work/:id', async (req, res) => {
  const user = getUserFromRequest(req);
  const id = Number(req.params.id);
  const ownerId = user ? user.userId : 0;
  try {
    const row = await dbGet('SELECT id FROM work_history WHERE id = ? AND user_id = ?', [id, ownerId]);
    if (!row) return res.status(404).json({ error: 'Record not found.' });
    await dbRun('DELETE FROM work_history WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete work entry.' }); }
});

app.get('/api/vision-goals', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to access your Vision Board.' });
  try {
    const rows = await dbAll('SELECT * FROM vision_goals WHERE user_id = ? ORDER BY updated_at DESC, id DESC', [user.userId]);
    res.json(rows.map((row) => ({ ...row, steps: JSON.parse(row.steps || '[]') })));
  } catch (err) { res.status(500).json({ error: 'Failed to load vision goals.' }); }
});

app.post('/api/vision-goals', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to save Vision Board goals.' });
  const title = String(req.body?.title || '').trim();
  const description = String(req.body?.description || '').trim();
  const targetDate = String(req.body?.targetDate || '').trim();
  const rawSteps = Array.isArray(req.body?.steps) ? req.body.steps : [];
  const steps = rawSteps.map((step) => ({ text: String(step.text || '').trim(), done: Boolean(step.done) })).filter((step) => step.text);
  if (!title) return res.status(400).json({ error: 'A dream or goal title is required.' });
  const now = new Date().toISOString();
  try {
    const result = await dbRun('INSERT INTO vision_goals (user_id, title, description, target_date, steps, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [user.userId, title, description, targetDate, JSON.stringify(steps), now, now]);
    res.status(201).json({ id: Number(result.lastInsertRowid || result.lastID || Date.now()), user_id: user.userId, title, description, target_date: targetDate, steps, created_at: now, updated_at: now });
  } catch (err) { res.status(500).json({ error: 'Failed to save vision goal.' }); }
});

app.patch('/api/vision-goals/:id', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to update Vision Board goals.' });
  const id = Number(req.params.id);
  const steps = Array.isArray(req.body?.steps) ? req.body.steps.map((step) => ({ text: String(step.text || '').trim(), done: Boolean(step.done) })).filter((step) => step.text) : null;
  if (!id || !steps) return res.status(400).json({ error: 'Valid goal steps are required.' });
  try {
    const now = new Date().toISOString();
    await dbRun('UPDATE vision_goals SET steps = ?, updated_at = ? WHERE id = ? AND user_id = ?', [JSON.stringify(steps), now, id, user.userId]);
    res.json({ success: true, steps });
  } catch (err) { res.status(500).json({ error: 'Failed to update vision goal.' }); }
});

app.delete('/api/vision-goals/:id', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to delete Vision Board goals.' });
  try {
    await dbRun('DELETE FROM vision_goals WHERE id = ? AND user_id = ?', [Number(req.params.id), user.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete vision goal.' }); }
});

app.get('/api/finance-records', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to access your financial tracker.' });
  try {
    const rows = await dbAll('SELECT * FROM finance_records WHERE user_id = ? ORDER BY record_date DESC, id DESC', [user.userId]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Failed to load financial records.' }); }
});

app.post('/api/finance-records', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to save financial records.' });
  const kind = req.body?.kind === 'income' ? 'income' : req.body?.kind === 'expense' ? 'expense' : '';
  const amount = Number(req.body?.amount);
  const category = String(req.body?.category || 'Other').trim().slice(0, 80) || 'Other';
  const description = String(req.body?.description || '').trim().slice(0, 300);
  const recordDate = String(req.body?.recordDate || '').trim();
  if (!kind || !Number.isFinite(amount) || amount <= 0 || amount > 1000000000) return res.status(400).json({ error: 'Enter a valid positive amount and record type.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(recordDate)) return res.status(400).json({ error: 'Choose a valid date.' });
  try {
    const createdAt = new Date().toISOString();
    const result = await dbRun('INSERT INTO finance_records (user_id, kind, amount, category, description, record_date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [user.userId, kind, amount, category, description, recordDate, createdAt]);
    res.status(201).json({ id: Number(result.lastInsertRowid || result.lastID || Date.now()), user_id: user.userId, kind, amount, category, description, record_date: recordDate, created_at: createdAt });
  } catch (err) { res.status(500).json({ error: 'Failed to save financial record.' }); }
});

app.delete('/api/finance-records/:id', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to delete financial records.' });
  try {
    await dbRun('DELETE FROM finance_records WHERE id = ? AND user_id = ?', [Number(req.params.id), user.userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Failed to delete financial record.' }); }
});

// Flashcards belong to the signed-in account, even on a shared member browser.
app.use('/api/flashcards', (req, res, next) => {
  if (!req._userSession) return res.status(401).json({ error: 'Sign in to use flashcards.' });
  next();
});

app.get('/api/flashcards', async (req, res) => {
  try {
    res.json(await dbAll("SELECT id, front, back, subject, book_title, author, page_number, entry_id, entry_title, entry_date, front_image <> '' AS has_front_image, back_image <> '' AS has_back_image, CASE WHEN front_image LIKE 'https://%' THEN front_image ELSE '' END AS front_image_url, CASE WHEN back_image LIKE 'https://%' THEN back_image ELSE '' END AS back_image_url FROM flashcards WHERE user_id = ? ORDER BY id", [req._userSession.userId]));
  } catch {
    res.status(500).json({ error: 'Failed to load flashcards.' });
  }
});

app.get('/api/flashcards/:id/image/:side', async (req, res) => {
  const column = { front: 'front_image', back: 'back_image' }[req.params.side];
  const id = Number(req.params.id);
  if (!['front_image', 'back_image'].includes(column) || !Number.isSafeInteger(id) || id < 1) return res.sendStatus(404);
  try {
    const row = await dbGet('SELECT ' + column + ' AS image FROM flashcards WHERE id = ? AND user_id = ?', [id, req._userSession.userId]);
    if (!row?.image || row.image.startsWith('https://')) return res.sendStatus(404);
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    res.type('image/jpeg').send(Buffer.from(row.image, 'base64'));
  } catch {
    res.sendStatus(503);
  }
});

function validFlashcardImageUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('https://')) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname.includes('.') &&
      !/^[0-9.]+$/.test(url.hostname) && !/\.(localhost|local)\.?$/i.test(url.hostname);
  } catch {
    return false;
  }
}

function validFlashcardImage(value) {
  if (value === undefined || value === '' || validFlashcardImageUrl(value)) return true;
  if (typeof value !== 'string' || value.length > 260000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length > 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
    bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
}

async function saveFlashcard(req, res) {
  if (!req.is('application/json')) return res.status(415).json({ error: 'This request must be JSON.' });
  const userId = req._userSession.userId;
  const id = req.params.id === undefined ? null : Number(req.params.id);
  if (id !== null && (!Number.isSafeInteger(id) || id < 1)) return res.sendStatus(404);
  const body = req.body || {};
  if (![body.frontImage, body.backImage].every(validFlashcardImage)) {
    return res.status(400).json({ error: 'Choose a supported image file or enter a valid HTTPS image URL.' });
  }
  const limits = { front: 1500, back: 5000, subject: 100, bookTitle: 300, author: 200, pageNumber: 60 };
  const fields = Object.fromEntries(Object.keys(limits).map(key => [key, typeof body[key] === 'string' ? body[key].trim() : '']));
  if (!fields.front || !fields.back || Object.keys(limits).some(key => fields[key].length > limits[key])) {
    return res.status(400).json({ error: 'Enter both sides of the card and keep each field within its length limit.' });
  }
  const entryId = body.entryId === '' || body.entryId == null ? null : Number(body.entryId);
  if (entryId !== null && (!Number.isSafeInteger(entryId) || entryId < 1)) {
    return res.status(400).json({ error: 'Choose a valid saved blog entry.' });
  }
  try {
    const previous = id === null ? null : await dbGet("SELECT entry_id, entry_title, entry_date, subject, front_image <> '' AS has_front_image, back_image <> '' AS has_back_image, CASE WHEN front_image LIKE 'https://%' THEN front_image ELSE '' END AS front_image_url, CASE WHEN back_image LIKE 'https://%' THEN back_image ELSE '' END AS back_image_url FROM flashcards WHERE id = ? AND user_id = ?", [id, userId]);
    if (id !== null && !previous) return res.status(404).json({ error: 'Card not found.' });
    let entryTitle = '', entryDate = '';
    if (entryId !== null) {
      const entry = await dbGet("SELECT title, timestamp FROM entries WHERE id = ? AND deleted = 0 AND (user_id = ? OR (user_id IS NULL AND browser_id = ? AND browser_id <> ''))", [entryId, userId, getBrowserIdFromRequest(req)]);
      if (entry) {
        entryTitle = entry.title || 'Untitled blog entry';
        entryDate = entry.timestamp || '';
      } else if (previous && Number(previous.entry_id) === entryId) {
        entryTitle = previous.entry_title;
        entryDate = previous.entry_date;
      } else return res.status(400).json({ error: 'That saved blog entry is unavailable.' });
    }
    const subject = typeof body.subject === 'string' ? fields.subject.replace(/\s+/g, ' ') : (previous?.subject || '');
    const values = [fields.front, fields.back, subject, fields.bookTitle, fields.author, fields.pageNumber, entryId, entryTitle, entryDate];
    let savedId = id;
    if (id === null) {
      const result = await dbRun('INSERT INTO flashcards (user_id, front, back, subject, book_title, author, page_number, entry_id, entry_title, entry_date, front_image, back_image) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [userId, ...values, body.frontImage || '', body.backImage || '']);
      savedId = Number(result.lastInsertRowid ?? result.lastID);
    } else {
      await dbRun('UPDATE flashcards SET front = ?, back = ?, subject = ?, book_title = ?, author = ?, page_number = ?, entry_id = ?, entry_title = ?, entry_date = ?, front_image = COALESCE(?, front_image), back_image = COALESCE(?, back_image) WHERE id = ? AND user_id = ?', [...values, body.frontImage ?? null, body.backImage ?? null, id, userId]);
    }
    res.status(id === null ? 201 : 200).json({ id: savedId, front: fields.front, back: fields.back, subject, book_title: fields.bookTitle, author: fields.author, page_number: fields.pageNumber, entry_id: entryId, entry_title: entryTitle, entry_date: entryDate, has_front_image: body.frontImage === undefined ? Boolean(previous?.has_front_image) : Boolean(body.frontImage), has_back_image: body.backImage === undefined ? Boolean(previous?.has_back_image) : Boolean(body.backImage),
      front_image_url: body.frontImage === undefined ? previous?.front_image_url || '' : validFlashcardImageUrl(body.frontImage) ? body.frontImage : '',
      back_image_url: body.backImage === undefined ? previous?.back_image_url || '' : validFlashcardImageUrl(body.backImage) ? body.backImage : '' });
  } catch {
    res.status(500).json({ error: 'Failed to save flashcard.' });
  }
}
app.post('/api/flashcards', saveFlashcard);
app.patch('/api/flashcards/:id', saveFlashcard);

// ── Draft Routes ───────────────────────────────────────────────────────────

app.get('/api/drafts', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to access your drafts.' });
  const browserId = getOrCreateClientId(req, res);
  const source = String(req.query.source || 'main');
  try {
    const rows = await dbAll(
      'SELECT content, updated_at, user_id FROM drafts WHERE source = ? AND (user_id = ? OR (user_id IS NULL AND browser_id = ?)) ORDER BY updated_at DESC, id DESC',
      [source, user.userId, browserId]
    );
    const row = rows.find((entry) => sameUserId(entry.user_id, user.userId)) || rows[0] || null;
    res.json({ content: row ? row.content : '', updatedAt: row ? row.updated_at : '' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load draft.' });
  }
});

app.put('/api/drafts', async (req, res) => {
  const user = await getAuthenticatedUser(req, res);
  if (!user) return res.status(401).json({ error: 'Sign in to save drafts.' });
  const browserId = getOrCreateClientId(req, res);
  const source = String(req.body?.source || 'main');
  const content = String(req.body?.content || '');
  const updatedAt = new Date().toISOString();

  try {
    if (!content.trim()) {
      await dbRun('DELETE FROM drafts WHERE source = ? AND (user_id = ? OR (user_id IS NULL AND browser_id = ?))', [source, user.userId, browserId]);
      return res.json({ content: '', updatedAt: '' });
    }

    await dbRun('DELETE FROM drafts WHERE source = ? AND (user_id = ? OR (user_id IS NULL AND browser_id = ?))', [source, user.userId, browserId]);
    await dbRun(
      'INSERT INTO drafts (user_id, browser_id, source, content, updated_at) VALUES (?, ?, ?, ?, ?)',
      [user.userId, browserId, source, content, updatedAt]
    );
    res.json({ content, updatedAt });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save draft.' });
  }
});

// ── Entries Routes ────────────────────────────────────────────────────────────

app.get('/api/entries', async (req, res) => {
  cleanupAuthState();
  const search = req.query.search || '';
  const date = req.query.date || '';
  const published = req.query.published;
  const isPublicFeed = published === 'true';
  const user = isPublicFeed ? null : await getAuthenticatedUser(req, res);
  const browserId = getOrCreateClientId(req, res);
  const source = req.query.source || '';
  const calmonth = req.query.calmonth || ''; // e.g. '2026-07'
  const order = (req.query.order || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';

  let sql = 'SELECT id, title, content, timestamp, created_at, published, source, archived FROM entries';
  const params = [];
  const clauses = ['deleted = 0'];

  // Show every undeleted entry in the archive by default. Login is no longer required to browse them.
  if (req.query.include_archived !== 'true') clauses.push('archived = 0');

  // The published feed is intentionally public; every other query belongs only
  // to the authenticated blogger.
  if (!isPublicFeed) {
    if (user) {
      clauses.push('(user_id = ? OR (user_id IS NULL AND browser_id = ?))');
      params.push(user.userId, browserId);
    } else {
      clauses.push('user_id IS NULL AND browser_id = ?');
      params.push(browserId);
    }
  }

  if (source) { clauses.push('source = ?'); params.push(source); }
  if (calmonth) { clauses.push("strftime('%Y-%m', created_at) = ?"); params.push(calmonth); }
  if (typeof published !== 'undefined') {
    if (published === 'true') clauses.push('published = 1');
    else if (published === 'false') clauses.push('published = 0');
  }
  if (search) { clauses.push('(title LIKE ? OR content LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }
  if (date) { clauses.push('date(created_at) = date(?)'); params.push(date); }

  if (clauses.length) sql += ` WHERE ${clauses.join(' AND ')}`;
  sql += ` ORDER BY datetime(created_at) ${order}`;

  try {
    const rows = await dbAll(sql, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load entries.' });
  }
});

app.post('/api/entries', async (req, res) => {
  cleanupAuthState();
  const user = await getAuthenticatedUser(req, res);
  const browserId = getOrCreateClientId(req, res);

  const { title, content, source, caldate } = req.body;
  if (!content) return res.status(400).json({ error: 'Content is required.' });

  const autoTitle = title || `Entry ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
  const entrySource = source || 'main';

  // For calendar entries, use the selected date; otherwise use now
  let now = new Date();
  if (caldate && /^\d{4}-\d{2}-\d{2}$/.test(caldate)) {
    now = new Date(`${caldate}T12:00:00`);
  }
  const timestamp = formatTimestamp(now);
  const createdAt = now.toISOString();
  const sql = 'INSERT INTO entries (title, content, timestamp, created_at, published, user_id, source, browser_id) VALUES (?, ?, ?, ?, 0, ?, ?, ?)';
  const userId = user ? user.userId : null;

  try {
    const result = await dbRun(sql, [autoTitle, content, timestamp, createdAt, userId, entrySource, browserId]);
    const rawId = result.lastInsertRowid ?? result.lastID;
    const newId = rawId === undefined || rawId === null ? Date.now() : Number(rawId);
    res.status(201).json({ id: newId, title: autoTitle, content, timestamp, created_at: createdAt, published: 0, source: entrySource });
  } catch (err) {
    console.error('Entry save failed:', err.message);
    res.status(500).json({ error: 'Failed to save entry.' });
  }
});

app.patch('/api/entries/:id/content', async (req, res) => {
  cleanupAuthState();
  const user = await getAuthenticatedUser(req, res);
  const browserId = getOrCreateClientId(req, res);
  const id = Number(req.params.id);
  const content = String(req.body.content || '').trim();
  if (!id) return res.status(400).json({ error: 'Invalid entry ID.' });
  if (!content) return res.status(400).json({ error: 'Content is required.' });
  try {
    const row = await dbGet('SELECT id, user_id, browser_id FROM entries WHERE id = ? AND deleted = 0', [id]);
    if (!row) return res.status(404).json({ error: 'Entry not found.' });
    if (!canManageEntry(row, user, browserId)) {
      return res.status(403).json({ error: 'You can only edit your own entries.' });
    }
    await dbRun('UPDATE entries SET content = ? WHERE id = ?', [content, id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update entry.' });
  }
});

app.patch('/api/entries/:id/publish', async (req, res) => {
  cleanupAuthState();
  const isAdmin = isAdminAuthenticated(req);
  const user = await getAuthenticatedUser(req, res);
  const browserId = getOrCreateClientId(req, res);

  const { publish } = req.body;
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid entry ID.' });

  const publishedValue = publish ? 1 : 0;

  try {
    const row = await dbGet('SELECT id, user_id, browser_id FROM entries WHERE id = ? AND deleted = 0', [id]);
    if (!row) return res.status(404).json({ error: 'Entry not found.' });
    if (!isAdmin && !canManageEntry(row, user, browserId)) {
      return res.status(403).json({ error: 'You can only publish your own entries.' });
    }
    await dbRun('UPDATE entries SET published = ? WHERE id = ?', [publishedValue, id]);
    res.json({ success: true, published: publishedValue });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update publish status.' });
  }
});

app.patch('/api/entries/:id/archive', async (req, res) => {
  cleanupAuthState();
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid entry ID.' });
  const isAdmin = isAdminAuthenticated(req);
  const user = await getAuthenticatedUser(req, res);
  const browserId = getOrCreateClientId(req, res);
  try {
    const row = await dbGet('SELECT id, user_id, browser_id FROM entries WHERE id = ? AND deleted = 0', [id]);
    if (!row) return res.status(404).json({ error: 'Entry not found.' });
    if (!isAdmin && !canManageEntry(row, user, browserId)) {
      return res.status(403).json({ error: 'You can only archive your own entries.' });
    }
    await dbRun('UPDATE entries SET archived = 1 WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to archive entry.' });
  }
});

app.delete('/api/entries/:id', async (req, res) => {
  cleanupAuthState();
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid entry ID.' });

  const isAdmin = isAdminAuthenticated(req);
  const user = await getAuthenticatedUser(req, res);
  const browserId = getOrCreateClientId(req, res);

  try {
    // Only allow users to delete their own entries; admins can delete any
    let row;
    if (!isAdmin) {
      row = await dbGet('SELECT id, user_id, browser_id FROM entries WHERE id = ? AND deleted = 0', [id]);
      if (!row) return res.status(404).json({ error: 'Entry not found.' });
      if (!canManageEntry(row, user, browserId)) {
        return res.status(403).json({ error: 'You can only delete your own entries.' });
      }
    }
    await dbRun('UPDATE entries SET deleted = 1 WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete entry.' });
  }
});

app.get('/api/settings', (req, res) => {
  const settings = loadSettings();
  res.json(settings);
});

app.patch('/api/settings', (req, res) => {
  cleanupAuthState();
  if (!requireAdmin(req, res)) return;
  const current = loadSettings();
  const updates = {
    fontFamily: typeof req.body.fontFamily === 'string' ? req.body.fontFamily : current.fontFamily,
    fontSize: typeof req.body.fontSize === 'string' ? req.body.fontSize : current.fontSize,
    supportUrl: typeof req.body.supportUrl === 'string' ? req.body.supportUrl : current.supportUrl,
    supportCashAppUrl: typeof req.body.supportCashAppUrl === 'string' ? req.body.supportCashAppUrl : current.supportCashAppUrl,
    supportVenmoUrl: typeof req.body.supportVenmoUrl === 'string' ? req.body.supportVenmoUrl : current.supportVenmoUrl,
    supportCashAppQrPath: typeof req.body.supportCashAppQrPath === 'string' ? req.body.supportCashAppQrPath : current.supportCashAppQrPath,
    supportVenmoQrPath: typeof req.body.supportVenmoQrPath === 'string' ? req.body.supportVenmoQrPath : current.supportVenmoQrPath,
    newSiteUrl: typeof req.body.newSiteUrl === 'string' ? req.body.newSiteUrl : current.newSiteUrl
  };
  updates.supportQrPath = updates.supportCashAppQrPath;
  writeJson(settingsFile, updates);
  res.json({ success: true, settings: updates });
});

app.post('/api/support/upload', (req, res) => {
  cleanupAuthState();
  if (!requireAdmin(req, res)) return;

  const imageData = String(req.body.imageData || '');
  const qrType = String(req.body.qrType || 'cashapp').toLowerCase();
  if (!imageData.startsWith('data:image/')) {
    return res.status(400).json({ error: 'Upload must be an image data URL.' });
  }

  if (imageData.length > 4 * 1024 * 1024) {
    return res.status(400).json({ error: 'Image is too large.' });
  }

  const current = loadSettings();
  if (qrType === 'venmo') {
    current.supportVenmoQrPath = imageData;
  } else {
    current.supportCashAppQrPath = imageData;
    current.supportQrPath = imageData;
  }
  writeJson(settingsFile, current);
  writeJson(supportQrFile, {
    cashAppImageDataUrl: current.supportCashAppQrPath || '',
    venmoImageDataUrl: current.supportVenmoQrPath || ''
  });

  res.json({ success: true, url: imageData, qrType });
});

app.get('/api/library/thesaurus', (req, res) => {
  const data = readJson(thesaurusFile, {});
  res.json({ data });
});

app.post('/api/library/upload', (req, res) => {
  cleanupAuthState();
  if (!requireAdmin(req, res)) return;
  const { thesaurus } = req.body;
  if (!thesaurus || typeof thesaurus !== 'object' || Array.isArray(thesaurus)) {
    return res.status(400).json({ error: 'Invalid thesaurus payload.' });
  }
  writeJson(thesaurusFile, thesaurus);
  res.json({ success: true });
});

app.get('/api/library/dictionary', (req, res) => {
  const data = readJson(dictionaryFile, {});
  res.json({ data });
});

app.post('/api/library/dictionary-upload', (req, res) => {
  cleanupAuthState();
  if (!requireAdmin(req, res)) return;
  const { dictionary } = req.body;
  if (!dictionary || typeof dictionary !== 'object' || Array.isArray(dictionary)) {
    return res.status(400).json({ error: 'Invalid dictionary payload.' });
  }
  writeJson(dictionaryFile, dictionary);
  res.json({ success: true });
});

app.get('/api/admin/session', (req, res) => {
  cleanupAuthState();
  res.json({ authenticated: isAdminAuthenticated(req) });
});

app.post('/api/admin/logout', (req, res) => {
  cleanupAuthState();
  const cookies = parseCookies(req);
  const sid = cookies.admin_sid;
  if (sid) adminSessions.delete(sid);
  clearCookie(res, 'admin_sid', req);
  res.json({ success: true });
});

app.post('/api/admin/login', (req, res) => {
  res.status(400).json({ error: 'Password login is disabled. Use fingerprint login and phone verification code.' });
});

app.post('/api/admin/login/venmo-qr', (req, res) => {
  cleanupAuthState();
  const settings = loadSettings();
  const hasVenmoSetup = Boolean((settings.supportVenmoUrl || '').trim() || (settings.supportVenmoQrPath || '').trim());
  if (!hasVenmoSetup) {
    return res.status(400).json({ error: 'Set your Venmo link or Venmo QR on the support/admin settings first.' });
  }

  createAdminSession(req, res);
  res.json({ success: true, authenticated: true });
});

app.post('/api/admin/password', (req, res) => {
  res.status(400).json({ error: 'Password reset is disabled. Use fingerprint + SMS code.' });
});

app.post('/api/admin/passkey/register/options', async (req, res) => {
  cleanupAuthState();
  const auth = loadAdminAuth();
  const hasAdmin = isAdminAuthenticated(req);
  const overrideCode = String(req.body.overrideCode || '');
  const allowOverride = overrideCode && overrideCode === ADMIN_OVERRIDE_CODE;
  if (auth.passkeys.length > 0 && !hasAdmin && !allowOverride) {
    return res.status(401).json({ error: 'Admin authentication or valid override code required to enroll/reset fingerprint.' });
  }

  const rpID = getRpIdFromRequest(req);
  const options = await generateRegistrationOptions({
    rpName: 'My Permanent Blog Admin',
    rpID,
    userName: 'admin',
    userID: Buffer.from('admin-local', 'utf8'),
    timeout: 60000,
    attestationType: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
      authenticatorAttachment: 'platform'
    },
    excludeCredentials: auth.passkeys.map((pk) => ({ id: pk.id, type: 'public-key', transports: pk.transports || ['internal'] }))
  });

  const cid = getOrCreateClientId(req, res);
  pendingChallenges.set(cid, {
    type: 'register',
    challenge: options.challenge,
    rpID,
    expectedOrigins: getExpectedOrigins(req),
    expiresAt: Date.now() + CHALLENGE_TTL_MS
  });

  res.json(options);
});

app.post('/api/admin/passkey/register/verify', async (req, res) => {
  cleanupAuthState();
  const cid = getOrCreateClientId(req, res);
  const pending = pendingChallenges.get(cid);
  if (!pending || pending.type !== 'register') {
    return res.status(400).json({ error: 'No active fingerprint registration challenge.' });
  }

  try {
    const verification = await verifyRegistrationResponse({
      response: req.body.credential,
      expectedChallenge: pending.challenge,
      expectedOrigin: pending.expectedOrigins,
      expectedRPID: pending.rpID
    });

    if (!verification.verified || !verification.registrationInfo) {
      return res.status(400).json({ error: 'Fingerprint registration failed.' });
    }

    const auth = loadAdminAuth();
    const info = verification.registrationInfo;
    const credentialId = Buffer.from(info.credential.id).toString('base64url');
    const publicKey = Buffer.from(info.credential.publicKey).toString('base64');
    const newPasskey = {
      id: credentialId,
      publicKey,
      counter: info.credential.counter || 0,
      transports: req.body.credential?.response?.transports || ['internal']
    };

    const existingIndex = auth.passkeys.findIndex((pk) => pk.id === credentialId);
    if (existingIndex >= 0) {
      auth.passkeys[existingIndex] = newPasskey;
    } else {
      auth.passkeys.push(newPasskey);
    }
    saveAdminAuth(auth);
    pendingChallenges.delete(cid);

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: 'Fingerprint registration verification failed.' });
  }
});

app.post('/api/admin/passkey/login/options', async (req, res) => {
  cleanupAuthState();
  const auth = loadAdminAuth();
  if (!auth.passkeys.length) {
    return res.status(400).json({ error: 'No fingerprint registered yet. Run enrollment first.' });
  }

  const rpID = getRpIdFromRequest(req);
  const options = await generateAuthenticationOptions({
    rpID,
    timeout: 60000,
    userVerification: 'required',
    allowCredentials: auth.passkeys.map((pk) => ({
      id: pk.id,
      type: 'public-key',
      transports: pk.transports || ['internal']
    }))
  });

  const cid = getOrCreateClientId(req, res);
  pendingChallenges.set(cid, {
    type: 'login',
    challenge: options.challenge,
    rpID,
    expectedOrigins: getExpectedOrigins(req),
    expiresAt: Date.now() + CHALLENGE_TTL_MS
  });

  res.json(options);
});

app.post('/api/admin/passkey/login/verify', async (req, res) => {
  cleanupAuthState();
  const cid = getOrCreateClientId(req, res);
  const pending = pendingChallenges.get(cid);
  if (!pending || pending.type !== 'login') {
    return res.status(400).json({ error: 'No active fingerprint login challenge.' });
  }

  const auth = loadAdminAuth();
  const credentialId = req.body.credential?.id;
  const stored = auth.passkeys.find((pk) => pk.id === credentialId);
  if (!stored) {
    return res.status(400).json({ error: 'Unknown fingerprint credential.' });
  }

  try {
    const verification = await verifyAuthenticationResponse({
      response: req.body.credential,
      expectedChallenge: pending.challenge,
      expectedOrigin: pending.expectedOrigins,
      expectedRPID: pending.rpID,
      credential: {
        id: stored.id,
        publicKey: Buffer.from(stored.publicKey, 'base64'),
        counter: stored.counter,
        transports: stored.transports || ['internal']
      }
    });

    if (!verification.verified) {
      return res.status(401).json({ error: 'Fingerprint verification failed.' });
    }

    stored.counter = verification.authenticationInfo.newCounter;
    saveAdminAuth(auth);
    pendingChallenges.delete(cid);

    const mfaToken = randomToken(20);
    pendingMfa.set(mfaToken, {
      expiresAt: Date.now() + MFA_TTL_MS,
      code: '',
      phoneNumber: ''
    });
    res.json({ mfaRequired: true, mfaToken });
  } catch (err) {
    res.status(401).json({ error: 'Fingerprint login verification failed.' });
  }
});

app.get('/api/admin/sms/status', (req, res) => {
  const status = getSmsConfigStatus();
  res.json({
    configured: status.configured,
    devFallback: status.devFallback,
    missing: status.missing,
    message: status.configured
      ? 'SMS provider is configured.'
      : status.devFallback
        ? 'SMS provider is not configured. Development fallback codes are active.'
        : 'SMS provider is not configured.'
  });
});

app.post('/api/admin/sms/send', async (req, res) => {
  cleanupAuthState();
  const mfaToken = String(req.body.mfaToken || '');
  const pending = pendingMfa.get(mfaToken);
  if (!pending || pending.expiresAt < Date.now()) {
    return res.status(400).json({ error: 'SMS verification session expired. Start fingerprint login again.' });
  }

  const preferred = normalizePhoneNumber(req.body.phoneNumber);
  const destination = preferred || normalizePhoneNumber(ADMIN_PHONE_NUMBER);
  if (!destination) {
    return res.status(400).json({ error: 'Phone number is required. Enter it in the admin panel or set ADMIN_PHONE_NUMBER.' });
  }

  const code = generateSmsCode();
  pending.code = code;
  pending.phoneNumber = destination;
  const sent = await sendTextMessage(destination, code);
  if (!sent.ok) {
    return res.status(500).json({ error: sent.error });
  }
  res.json({
    success: true,
    destination,
    fallback: !!sent.fallback,
    fallbackCode: sent.fallback ? sent.code : undefined,
    warning: sent.warning
  });
});

app.post('/api/admin/sms/test', async (req, res) => {
  cleanupAuthState();
  const overrideCode = String(req.body.overrideCode || '');
  const hasAdmin = isAdminAuthenticated(req);
  if (!hasAdmin && overrideCode !== ADMIN_OVERRIDE_CODE) {
    return res.status(401).json({ error: 'Admin authentication or valid override code required for SMS test.' });
  }

  const preferred = normalizePhoneNumber(req.body.phoneNumber);
  const destination = preferred || normalizePhoneNumber(ADMIN_PHONE_NUMBER);
  if (!destination) {
    return res.status(400).json({ error: 'Phone number is required. Enter it in the admin panel or set ADMIN_PHONE_NUMBER.' });
  }

  const code = generateSmsCode();
  const sent = await sendTextMessage(destination, code);
  if (!sent.ok) {
    return res.status(500).json({ error: sent.error });
  }

  res.json({
    success: true,
    destination,
    fallback: !!sent.fallback,
    fallbackCode: sent.fallback ? sent.code : undefined,
    warning: sent.warning
  });
});

app.post('/api/admin/sms/verify', (req, res) => {
  cleanupAuthState();
  const mfaToken = String(req.body.mfaToken || '');
  const pending = pendingMfa.get(mfaToken);
  if (!pending || pending.expiresAt < Date.now()) {
    return res.status(400).json({ error: 'SMS verification session expired. Start fingerprint login again.' });
  }

  const inputCode = String(req.body.code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(inputCode)) {
    return res.status(400).json({ error: 'Enter a valid 6-digit SMS code.' });
  }
  if (!pending.code || pending.code !== inputCode) {
    return res.status(400).json({ error: 'Invalid SMS verification code.' });
  }

  pendingMfa.delete(mfaToken);
  createAdminSession(req, res);
  res.json({ success: true, authenticated: true });
});

function sendPageNoCache(res, fileName) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', fileName));
}

app.get(['/', '/page1'], (req, res) => {
  sendPageNoCache(res, 'page1.html');
});

app.get('/admin', (req, res) => {
  sendPageNoCache(res, 'admin.html');
});

app.get('/login', (req, res) => {
  sendPageNoCache(res, 'login.html');
});

app.get('/reset-password', (req, res) => {
  sendPageNoCache(res, 'reset-password.html');
});

app.get('/resume', (req, res) => {
  sendPageNoCache(res, 'resume.html');
});

app.get('/page2', (req, res) => {
  sendPageNoCache(res, 'page2.html');
});

app.get('/page3', (req, res) => {
  sendPageNoCache(res, 'page3.html');
});

app.get('/page4', (req, res) => {
  sendPageNoCache(res, 'page4.html');
});

app.get('/page5', (req, res) => {
  sendPageNoCache(res, 'page5.html');
});

app.get('/page6', (req, res) => {
  sendPageNoCache(res, 'page6.html');
});

app.get('/page7', (req, res) => {
  sendPageNoCache(res, 'page7.html');
});

app.get(['/finance', '/page8'], (req, res) => {
  sendPageNoCache(res, 'finance.html');
});

app.get('/dreamstate', (req, res) => {
  sendPageNoCache(res, 'dreamstate.html');
});

app.get('/calendar-journal', (req, res) => {
  sendPageNoCache(res, 'calendar-journal.html');
});

app.get('/library', (req, res) => {
  sendPageNoCache(res, 'library.html');
});

app.get('/encyclopedia', (req, res) => {
  sendPageNoCache(res, 'encyclopedia.html');
});

app.get('/word-parts', (req, res) => {
  sendPageNoCache(res, 'word-parts.html');
});

app.get('/support', (req, res) => {
  sendPageNoCache(res, 'support.html');
});

app.get('/alarm', (req, res) => {
  sendPageNoCache(res, 'alarm.html');
});

app.get('/published', (req, res) => {
  sendPageNoCache(res, 'public.html');
});

initDatabase()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`My Permanent Blog running at http://0.0.0.0:${PORT}`);
      console.log(`Open http://127.0.0.1:${PORT} in your browser.`);
    });
  })
  .catch((err) => {
    console.error('Database initialization failed:', err);
    process.exit(1);
  });
