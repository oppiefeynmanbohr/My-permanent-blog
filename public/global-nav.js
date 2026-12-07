// Page-specific navigation remains in each page.
(function(){
function init(){
if(!document.querySelector('.app-shell')||document.getElementById('blog-side-clock'))return;
const el=document.createElement('aside');el.id='blog-side-clock';el.setAttribute('aria-label','Local date and time');
el.style.cssText='position:fixed;left:0;top:110px;width:max(0px,calc((100vw - 1120px)/2));padding:8px 4px;box-sizing:border-box;text-align:center;color:white;pointer-events:none;z-index:1;font-family:Georgia,serif;text-shadow:0 2px 8px #000;';
const time=document.createElement('div'),day=document.createElement('div'),date=document.createElement('div');
time.style.cssText='font-size:clamp(20px,2.5vw,48px);font-weight:bold;font-variant-numeric:tabular-nums;';day.style.cssText='font-size:clamp(14px,1.5vw,26px);margin-top:12px;';date.style.cssText='font-size:clamp(14px,1.4vw,24px);margin-top:6px;';
el.append(time,day,date);document.body.append(el);
function tick(){const n=new Date();time.textContent=n.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});day.textContent=n.toLocaleDateString('en-US',{weekday:'long'});date.textContent=n.toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric'});el.style.display=window.innerWidth>=1360?'block':'none';}
tick();setInterval(tick,1000);window.addEventListener('resize',tick);
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
