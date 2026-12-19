/* Screen lock and "open where I left off" (index.html and mar.html).
   After 5 idle minutes the screen is covered until this person's 4-digit PIN
   is typed; the page underneath is untouched, so it opens exactly as left.
   This is a screen cover for shared devices, not a second password: the PIN is
   kept (salted, hashed) on this device only and the sign-in session stays. */
(function () {
  var IDLE_MS = 5 * 60 * 1000, MAX_TRIES = 5;
  var box = null, mode = '', first = '', tries = 0, touched = 0, back = null;
  function uid() {
    try { return (!demoMode && currentUser && currentUser.id) || null; } catch (e) { return null; }
  }
  function inApp() {
    var p = document.getElementById('page-app');
    return !!p && getComputedStyle(p).display !== 'none';
  }
  function key(k, u) { return 't22lock_' + k + '_' + (u || uid()); }
  function get(k) { try { return localStorage.getItem(key(k)); } catch (e) { return null; } }
  function set(k, v) { try { v === null ? localStorage.removeItem(key(k)) : localStorage.setItem(key(k), v); } catch (e) {} }
  function name() {
    var m = currentUser.user_metadata || {};
    return String(m.full_name || m.name || (currentUser.email || '').split(/[@+]/)[0]).trim().split(/\s+/)[0];
  }
  async function hash(pin, salt) {
    var k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
    var bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations: 100000, hash: 'SHA-256' }, k, 256);
    return Array.from(new Uint8Array(bits)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  var css = document.createElement('style');
  css.textContent = '#t22-lock{position:fixed;inset:0;z-index:2147483647;background:#0F3D32;box-shadow:0 0 0 100vmax #0F3D32;display:flex;align-items:center;justify-content:center;padding:20px}'
    // Nothing behind may be seen, even if a phone draws the cover short.
    + 'html.t22-locked,html.t22-locked body{background:#0F3D32!important}body.t22-locked>*:not(#t22-lock){opacity:0!important}'
    + '#t22-lock .show{position:absolute;inset:0}#t22-lock.resting .card{display:none}#t22-lock:not(.resting) .show{display:none}'
    + '#t22-lock .card{background:#fff;border-radius:20px;padding:28px 24px;width:100%;max-width:340px;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.35)}'
    + '#t22-lock h2{margin:0 0 6px;font-size:22px}#t22-lock p{margin:0 0 16px;color:#5F5E5A;font-size:15px;min-height:1.4em}'
    + '#t22-lock input{width:100%;font-size:32px;letter-spacing:14px;text-align:center;padding:12px;border:2px solid #e0ddd6;border-radius:12px;outline:none}'
    + '#t22-lock input:focus{border-color:#0F6E56}#t22-lock button{margin-top:16px;border:none;background:none;color:#0F6E56;font-size:15px;cursor:pointer;font-family:inherit}'
    + '@media print{body.t22-locked>*{display:none!important}}';
  document.head.appendChild(css);

  function cover(on) {
    document.body.classList.toggle('t22-locked', on);
    document.documentElement.classList.toggle('t22-locked', on);
    Array.prototype.forEach.call(document.body.children, function (el) { if (el !== box) el.inert = on; });
  }
  // Picture slides until someone touches; the PIN card goes back to them if left.
  function rest() {
    if (!box || mode !== 'pin' || !window.t22Idle) return;
    clearTimeout(back); box.classList.add('resting');
    if (document.activeElement) document.activeElement.blur(); // put the keyboard away
    window.t22Idle.start(box.querySelector('.show'));
  }
  function ask() {
    if (!box || mode !== 'pin') return;
    if (window.t22Idle) window.t22Idle.stop();
    box.style.background = ''; box.style.boxShadow = '';
    if (box.classList.contains('resting')) { box.classList.remove('resting'); guard(); }
    clearTimeout(back);
    // The slides go back on only if they were the reason for the lock (left untouched
    // while open). Re-opening the app and signing back in never shows slides.
    if (box.getAttribute('data-idle')) back = setTimeout(rest, 30000);
    box.querySelector('input').focus();
  }
  function guard() {
    var card = box.querySelector('.card');
    card.style.pointerEvents = 'none';
    setTimeout(function () { card.style.pointerEvents = ''; }, 700);
  }
  function close() { if (box) { clearTimeout(back); if (window.t22Idle) window.t22Idle.stop(); cover(false); box.remove(); box = null; mode = ''; } }
  function say(title, note) { box.querySelector('h2').textContent = title; box.querySelector('p').textContent = note; }
  // resting = true only when the app was open, on screen and untouched. Coming back
  // to the app (re-opening it, waking the phone, returning to the tab) asks for the PIN
  // straight away, with no slides at any point.
  function open(m, resting) {
    if (box) return;
    mode = m; first = ''; tries = 0;
    box = document.createElement('div');
    box.id = 't22-lock';
    if (resting) box.setAttribute('data-idle', '1');
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
    box.innerHTML = '<div class="show"></div><div class="card"><h2></h2><p></p><input type="password" inputmode="numeric" maxlength="4" autocomplete="off" aria-label="4-digit PIN"><button type="button"></button></div>';
    document.body.appendChild(box);
    cover(true);
    // The touch that woke the screen must not press anything on the lock: it
    // could land on "Sign out", which has just appeared under the finger.
    guard();
    if (m === 'set') say('Set your PIN', 'Choose 4 digits. You will use it when the screen locks.');
    else say(name() + ', enter your PIN', 'Your screen is where you left it.');
    box.querySelector('button').textContent = m === 'set' ? 'Sign out' : 'Not ' + name() + '? Sign out';
    box.querySelector('button').onclick = signOut;
    var inp = box.querySelector('input');
    inp.oninput = function () {
      inp.value = inp.value.replace(/\D/g, '');
      if (inp.value.length === 4) { var v = inp.value; inp.value = ''; enter(v); }
    };
    box.addEventListener('pointerup', ask);
    box.addEventListener('keydown', ask);
    if (m === 'set') inp.focus(); else if (resting) rest(); else ask();
  }
  async function enter(pin) {
    if (mode === 'set') {
      if (!first) { first = pin; say('Type it again', 'Enter the same 4 digits.'); return; }
      if (first !== pin) { first = ''; say('Set your PIN', 'Those did not match. Try again.'); return; }
      var salt = Array.from(crypto.getRandomValues(new Uint8Array(16))).join('.');
      set('pin', JSON.stringify({ s: salt, h: await hash(pin, salt) }));
      set('last', Date.now()); close(); return;
    }
    var saved = JSON.parse(get('pin') || 'null');
    if (saved && (await hash(pin, saved.s)) === saved.h) { set('on', null); set('tries', null); set('last', Date.now()); close(); return; }
    var n = (Number(get('tries')) || 0) + 1;
    set('tries', n);
    if (n >= MAX_TRIES) { signOut(); return; }
    say(name() + ', enter your PIN', 'Wrong PIN. ' + (MAX_TRIES - n) + ' tries left.');
  }
  function forget(u) {
    ['pin', 'on', 'last', 'tries', 'place'].forEach(function (k) { try { localStorage.removeItem(key(k, u)); } catch (e) {} });
  }
  async function signOut() {
    var u = uid();
    try { await handleLogout(); } finally { forget(u); close(); }
  }

  var lastTick = Date.now(), pageStart = Date.now();
  // Returns true when the screen is (now) covered. src === 'tick' is the 1-second timer:
  // it counts as "left untouched while open" only if the page ran without a gap (a
  // sleeping or backgrounded page wakes with a gap and gets the PIN card first) AND
  // the last touch happened in this page load (a freshly opened app never starts on slides).
  function check(src) {
    var running = false;
    if (src === 'tick') { var now = Date.now(); running = now - lastTick < 3000; lastTick = now; }
    if (!uid() || !inApp()) { if (box) close(); return false; }
    if (!get('pin')) { open('set'); return true; }
    var last = Number(get('last')) || 0;
    if (get('on') || (last && Date.now() - last >= IDLE_MS)) { set('on', '1'); open('pin', running && last >= pageStart); return true; }
    if (!last) set('last', Date.now());
    if (box && mode === 'pin') close(); // unlocked in another tab
    return false;
  }
  // Checked BEFORE the touch is counted, so the first touch after a sleep
  // meets the lock instead of resetting the clock.
  function activity() {
    if (!uid() || !inApp() || check()) return;
    if (Date.now() - touched > 2000) { touched = Date.now(); set('last', touched); }
  }
  ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel', 'scroll'].forEach(function (ev) {
    window.addEventListener(ev, activity, { capture: true, passive: true });
  });
  ['focus', 'pageshow'].forEach(function (ev) { window.addEventListener(ev, check); });
  document.addEventListener('visibilitychange', check);
  setInterval(function () { check('tick'); }, 1000);

  // Any sign-out clears this person's PIN and place: signing in again with the
  // password (or staff code) is also how a forgotten PIN is replaced.
  if (typeof window.handleLogout === 'function') {
    var out = window.handleLogout;
    window.handleLogout = async function () {
      var u = uid();
      var r = await out.apply(this, arguments);
      if (u) forget(u);
      return r;
    };
  }

  /* ----- open where I left off ----- */
  function place() { try { return JSON.parse(get('place') || '{}'); } catch (e) { return {}; } }
  function keep(patch) { if (uid()) set('place', JSON.stringify(Object.assign(place(), patch))); }
  var restored = false;
  if (typeof window.switchTab === 'function') {
    var go = window.switchTab;
    window.switchTab = function (tab) {
      var r = go.apply(this, arguments);
      var el = document.getElementById('tab-' + tab);
      if (restored && el && el.style.display === 'block') keep({ tab: tab });
      return r;
    };
  }
  if (typeof window.initFacility === 'function') {
    var init = window.initFacility;
    window.initFacility = async function () {
      var p = place();
      var r = await init.apply(this, arguments);
      if (!restored) {
        restored = true;
        try { if (p.tab && !/mar\.html/.test(location.pathname) && allowedTabs().includes(p.tab)) window.switchTab(p.tab); } catch (e) {}
      }
      return r;
    };
  }
  if (typeof window.t22bRenderBinder === 'function') {
    var render = window.t22bRenderBinder, marRestored = false;
    window.t22bRenderBinder = function () {
      var fid = currentFacility && currentFacility.id;
      // Once per page load, on the first render for a signed-in person.
      if (!marRestored && uid()) {
        marRestored = true;
        var m = place().mar;
        if (m && m.fid === fid) { t22bMenu = m.menu; t22bPage = m.page; t22bSelResId = t22bMarResId = t22bMedsResId = m.res; }
      }
      var r = render.apply(this, arguments);
      keep({ mar: { fid: fid, menu: t22bMenu, page: t22bPage, res: t22bSelResId } });
      return r;
    };
  }
})();
