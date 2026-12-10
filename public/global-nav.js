// Page-specific navigation remains in each page.
(function(){
function mountBlogMusicControl(){
  const header=document.querySelector('.app-shell header');
  if(!header||typeof BroadcastChannel!=='function'||document.getElementById('blog-music-stop'))return;
  const channel=new BroadcastChannel('myforeverblog-music');
  const playingSources=new Set();
  const button=document.createElement('button');
  button.id='blog-music-stop';
  button.type='button';
  button.className='support-button';
  button.textContent='Stop music';
  button.style.cssText='display:none;background:#1757bd;color:white;margin:6px 0;cursor:pointer';
  (header.querySelector('.header-top')||header).append(button);
  const refresh=()=>{button.style.display=playingSources.size?'inline-block':'none';};
  channel.addEventListener('message',({data})=>{
    if(data?.type!=='music-state'||typeof data.source!=='string')return;
    if(data.playing)playingSources.add(data.source);
    else playingSources.delete(data.source);
    refresh();
  });
  button.addEventListener('click',()=>{
    channel.postMessage({type:'stop-blog-music'});
    playingSources.clear();
    refresh();
  });
  const requestState=()=>channel.postMessage({type:'request-music-state'});
  window.addEventListener('pageshow',requestState);
  requestState();
}
function mountPrintBlogsLink(){
  if(!/^\/(?:page[1-6](?:\.html)?\/?)?$/i.test(window.location.pathname))return;
  const entries=document.querySelector('.entries-section');
  if(!entries||document.getElementById('print-saved-blogs'))return;
  const link=document.createElement('a');
  link.id='print-saved-blogs';
  link.className='support-button';
  link.href='/print-blogs.html';
  link.target='_blank';
  link.rel='noopener';
  link.textContent='Print saved blogs';
  link.style.cssText='display:inline-block;background:#1757bd;color:white;margin:0 0 10px';
  const list=entries.querySelector('#entries-list');
  if(list)list.before(link);
  else entries.prepend(link);
}
function init(){
mountBlogMusicControl();
mountPrintBlogsLink();
const pageNav=document.querySelector('.app-shell .page-nav');
if(pageNav&&/^\/(?:page[1-6](?:\.html)?\/?)?$/i.test(window.location.pathname)&&!document.getElementById('flashcards-nav')){
  const flashcards=document.createElement('a');
  flashcards.id='flashcards-nav';
  flashcards.className='page-button';
  flashcards.href='/flashcards.html';
  flashcards.textContent='Flashcards';
  pageNav.append(flashcards);
}
if(!document.querySelector('.app-shell')||document.getElementById('blog-side-clock'))return;
const el=document.createElement('aside');el.id='blog-side-clock';el.setAttribute('aria-label','Local date and time');
el.style.cssText='position:fixed;left:0;top:110px;width:max(0px,calc((100vw - 1120px)/2));padding:8px 4px;box-sizing:border-box;text-align:center;color:white;pointer-events:none;z-index:1;font-family:Georgia,serif;text-shadow:0 2px 8px #000;';
const time=document.createElement('div'),day=document.createElement('div'),date=document.createElement('div');
time.style.cssText='font-size:clamp(20px,2.5vw,48px);font-weight:bold;font-variant-numeric:tabular-nums;';day.style.cssText='font-size:clamp(14px,1.5vw,26px);margin-top:12px;';date.style.cssText='font-size:clamp(14px,1.4vw,24px);margin-top:6px;';
el.append(time,day,date);document.body.append(el);
function tick(){const n=new Date();time.textContent=n.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});day.textContent=n.toLocaleDateString('en-US',{weekday:'long'});date.textContent=n.toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric'});el.style.display=window.innerWidth>=1360?'block':'none';}

async function mountTodo(){
let session;
try { const response=await fetch('/api/auth/session',{credentials:'same-origin'}); if(!response.ok)return; session=await response.json(); } catch{return;}
if(!session.authenticated||!session.username)return;
const key='myforeverblog.todo.v1:'+session.username;
let tasks=[];
try{const saved=JSON.parse(localStorage.getItem(key)||'[]');if(Array.isArray(saved))tasks=saved.filter(t=>t&&typeof t.text==='string').map(t=>({text:t.text,done:!!t.done}));}catch{}
const panel=document.createElement('section');panel.setAttribute('aria-label','My To-Do List');
panel.style.cssText='pointer-events:auto;margin:24px 4px 0;padding:12px 6px;border-top:1px solid #ffffff55;text-align:left;font:14px system-ui,sans-serif;text-shadow:none;max-height:55vh;overflow:auto;';
const heading=document.createElement('h2');heading.textContent='My To-Do List';heading.style.cssText='font-size:17px;text-align:center;margin:0 0 4px;color:white;';
const list=document.createElement('div'),form=document.createElement('form'),input=document.createElement('input'),add=document.createElement('button'),status=document.createElement('div');
input.placeholder='Type a task…';input.setAttribute('aria-label','New task');input.maxLength=500;input.required=true;input.style.cssText='width:100%;box-sizing:border-box;padding:8px;border:1px solid #a9bdd8;border-radius:5px;color:#fff;background:#172d4e;font:inherit;';
add.type='submit';add.textContent='+ Add';add.style.cssText='width:auto;margin-top:0;padding:2px;border:1px solid #a9bdd8;border-radius:5px;background:#244a79;color:white;cursor:pointer;font:inherit;';
status.setAttribute('role','status');status.style.cssText='font-size:11px;color:#dbeafe;margin-top:8px;';
function save(){try{localStorage.setItem(key,JSON.stringify(tasks));status.textContent='Saved in this browser';}catch{status.textContent='Unable to save in this browser';}}
function render(){list.replaceChildren();tasks.forEach((task,i)=>{
const row=document.createElement('div'),num=document.createElement('span'),check=document.createElement('input'),edit=document.createElement('input'),del=document.createElement('button');
row.style.cssText='display:flex;align-items:flex-start;gap:3px;margin:0;padding:0;align-items:center;';
check.type='checkbox';check.checked=task.done;check.setAttribute('aria-label','Mark task '+(i+1)+' complete');check.style.cssText='accent-color:#72cfa1;flex:none;margin:0;';
edit.value=task.text;edit.type='text';num.textContent=(i+1)+'.';num.style.cssText='flex:none;font-size:12px;line-height:18px;';edit.maxLength=500;edit.setAttribute('aria-label','Edit task '+(i+1));edit.style.cssText='min-width:0;flex:1;resize:none;overflow:hidden;background:transparent;color:white;border:0;border-radius:0;padding:0;font:inherit;line-height:18px;height:18px;box-sizing:border-box;'+(task.done?'text-decoration:line-through;opacity:.7;':'');
check.addEventListener('change',()=>{task.done=check.checked;edit.style.textDecoration=task.done?'line-through':'none';edit.style.opacity=task.done?'.7':'1';save();});
function fit(){} edit.addEventListener('input',()=>{task.text=edit.value;fit();save();}); edit.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();input.focus();}});
del.type='button';del.textContent='×';del.setAttribute('aria-label','Delete task '+(i+1));del.style.cssText='background:transparent;color:white;border:0;cursor:pointer;font-size:14px;line-height:18px;padding:0;';del.addEventListener('click',()=>{tasks.splice(i,1);save();render();});
row.className='compact-todo-row';row.append(num,check,edit,del);list.append(row);
});}
form.append(input,add);form.addEventListener('submit',e=>{e.preventDefault();const value=input.value.trim();if(!value)return;tasks.push({text:value,done:false});input.value='';save();render();input.focus();});
input.placeholder='Type task, press Enter';const css=document.createElement('style');css.textContent='#blog-side-clock .compact-todo-row{display:flex!important;align-items:center!important;gap:3px!important;height:20px!important;min-height:20px!important;max-height:20px!important;margin:0!important;padding:0!important;border:0!important;line-height:20px!important;}#blog-side-clock .compact-todo-row > *{height:18px!important;min-height:0!important;max-height:18px!important;margin:0!important;padding:0!important;line-height:18px!important;box-sizing:border-box!important;}#blog-side-clock .compact-todo-row input[type=checkbox]{width:13px!important;height:13px!important;flex:0 0 13px!important;}#blog-side-clock .compact-todo-row input[type=text]{width:0!important;flex:1 1 0!important;border:0!important;}#blog-side-clock .compact-todo-row button{min-width:0!important;width:12px!important;flex:0 0 12px!important;}';document.head.append(css);list.style.cssText='display:flex!important;flex-direction:column!important;gap:0!important;margin:0!important;padding:0!important;';panel.append(heading,list,form,status);el.append(panel);render();
}
mountTodo();

tick();setInterval(tick,1000);window.addEventListener('resize',tick);
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
