/* "Add to your home screen" notice, shown inside the app (index.html and mar.html).
   Phones only, signed in only, never once it is already opened from the home
   screen. "Not now" hides it on this phone for 14 days. iPhone has no install
   button a page can press, so it gets the steps; Android gets the button when
   the browser offers one. */
(function(){
  var KEY='title22_homescreen_later', LATER=14*864e5, prompt=null, done=false;
  var ua=navigator.userAgent;
  var ios=/iPhone|iPad|iPod/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1);
  var android=/Android/.test(ua);
  if(!ios&&!android)return;
  if(navigator.standalone===true||(window.matchMedia&&matchMedia('(display-mode: standalone)').matches))return;
  window.addEventListener('beforeinstallprompt',function(e){e.preventDefault();prompt=e;remove();tick();});
  window.addEventListener('appinstalled',function(){done=true;remove();});

  function later(){try{return Date.now()-Number(localStorage.getItem(KEY)||0)<LATER;}catch(e){return false;}}
  function signedIn(){
    try{
      var app=document.getElementById('page-app');
      return !!currentUser&&!demoMode&&!!app&&app.classList.contains('active');
    }catch(e){return false;}
  }
  function remove(){var n=document.getElementById('t22-homescreen');if(n)n.remove();}
  function button(text,solid,fn){
    var b=document.createElement('button');
    b.type='button';b.textContent=text;
    b.style.cssText='font-size:14px;font-weight:600;padding:10px 16px;border-radius:8px;cursor:pointer;border:1.5px solid #0F6E56;'
      +(solid?'background:#0F6E56;color:#fff':'background:#fff;color:#0F6E56');
    b.onclick=fn;return b;
  }
  function show(){
    var anchor=document.getElementById('trial-banner');
    if(!anchor)return;
    var staff=false;try{staff=t22IsStaffLogin();}catch(e){}
    var how=ios
      ?'Tap <b>Share</b> (it may be inside the <b>\u2022\u2022\u2022</b> menu), then <b>Add to Home Screen</b>. Sign in once more the first time you open it.'
      :(prompt?'One tap and it opens like an app.':'Tap the <b>\u22ee</b> menu in your browser, then <b>Add to Home screen</b>.');
    var box=document.createElement('div');
    box.id='t22-homescreen';box.setAttribute('role','status');
    box.style.cssText='display:flex;gap:12px;align-items:flex-start;background:#E1F5EE;border:1.5px solid #1D9E75;border-radius:12px;padding:14px;margin-bottom:16px;color:#1a1a18';
    box.innerHTML='<img alt="" width="48" height="48" style="border-radius:11px;flex:none" src="'+(staff?'/staff-apple-touch-icon.png':'/apple-touch-icon.png')+'">'
      +'<div style="flex:1;min-width:0"><div style="font-weight:700;font-size:15px">Download '+(staff?'T22 Staff':'Title22')+' to your phone\u2019s home screen</div>'
      +'<div style="font-size:14px;margin:4px 0 10px;line-height:1.5">'+how+'</div><div class="t22-hs-actions" style="display:flex;gap:8px;flex-wrap:wrap"></div></div>';
    var actions=box.querySelector('.t22-hs-actions');
    if(prompt)actions.appendChild(button('Add now',true,function(){var p=prompt;prompt=null;p.prompt();remove();}));
    actions.appendChild(button('Not now',false,function(){try{localStorage.setItem(KEY,String(Date.now()));}catch(e){}done=true;remove();}));
    anchor.parentNode.insertBefore(box,anchor);
  }
  // The app signs in and out without reloading, so look again now and then.
  function tick(){
    if(done||later()||!signedIn()){remove();return;}
    if(!document.getElementById('t22-homescreen'))show();
  }
  setInterval(tick,1500);
})();
