/* Picture slides shown while the screen is locked, and the small editor for
   today's menu, activities and notice. Nothing about any resident is shown:
   only the clock, counts, what staff type here, and general tips. The typed
   entries are kept on this device only. */
(function () {
  var SECONDS = 10, timer = null, stage = null, at = 0, loop = 0, wake = null;
  function fid() { try { return (currentFacility && currentFacility.id) || 'none'; } catch (e) { return 'none'; } }
  function today() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function load() { try { return JSON.parse(localStorage.getItem('t22idle_' + fid()) || '{}'); } catch (e) { return {}; } }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function pick(text, list, other) { for (var i = 0; i < list.length; i++) if (list[i][0].test(text)) return list[i][1]; return other; }
  var FOOD = [[/egg|omelet/i, '🍳'], [/pancake|waffle/i, '🥞'], [/oat|cereal|porridge/i, '🥣'], [/soup|stew/i, '🍲'], [/sandwich|burger/i, '🥪'], [/salad/i, '🥗'], [/fish|salmon|tuna/i, '🐟'], [/chicken|turkey/i, '🍗'], [/beef|pork|meat/i, '🥩'], [/rice/i, '🍚'], [/pasta|spaghetti|noodle/i, '🍝'], [/fruit|apple|banana|berr/i, '🍓'], [/yogurt|pudding|custard/i, '🍮'], [/cake|cookie|pie/i, '🍰'], [/juice|smoothie|shake|milk|tea|coffee/i, '🥤']];
  var ACT = [[/music|sing/i, '🎵'], [/walk|garden|outside/i, '🚶'], [/exercise|stretch|yoga/i, '🤸'], [/bingo|game|card/i, '🎲'], [/puzzle/i, '🧩'], [/paint|art|color|craft/i, '🎨'], [/movie|tv|show/i, '📺'], [/read|story|news/i, '📖'], [/cook|bak/i, '🧁'], [/birthday|party/i, '🎉'], [/church|prayer|bible/i, '🙏'], [/nail|hair|spa/i, '💅']];
  var TIPS = [['🧼', 'Wash 20 seconds', '👐 🫧 🚿', 'Source: CDC', 'https://www.cdc.gov/clean-hands/about/index.html'], ['💧', 'Offer drinks often', '🥛 🫖 🍉', 'Source: health.gov', 'https://odphp.health.gov/sites/default/files/2026-10/dga-adults.pdf']];
  var RECIPES = [['Fruit yogurt cup', [['🥣', 'Yogurt'], ['🍓', 'Soft fruit'], ['🥄', 'Stir']]], ['Banana oatmeal', [['🌾', 'Cook oats'], ['🍌', 'Mash banana'], ['🥄', 'Mix']]], ['Veggie scramble', [['🥚', 'Whisk eggs'], ['🥕', 'Soft veggies'], ['🍳', 'Cook through']]]];

  // Title22's own short videos, one per round, always silent. Each was checked
  // for what it says before it went in this list (13 Dec 2026).
  var SITE = 'https://title-22.com/videos/';
  var VIDEOS = [['Meet Tello', 'howto/meet-tello.mp4', 'howto/meet-tello.mp4', 23], ['Read your checklist', 'howto/checklist.mp4', 'howto/checklist.mp4', 19], ['Title22 in 30 seconds', 'title22-story-30s.mp4', 'title22-story-30s-vertical.mp4', 30]];
  // Every round: Tello, and the referral program. Customers' staff see this, so
  // no money words (the owner, 13 Dec); title-22.com/affiliates has the terms.
  // There is no "credits" reward, so the slide does not promise one.
  var PROMOS = [['💬', 'Ask Tello', 'Your AI compliance assistant', 'title22.app/tello', 'linear-gradient(160deg,#155E4B,#082F25)'], ['🎁', 'Know another care home?', 'Learn about referral rewards', 'title-22.com/affiliates', 'linear-gradient(160deg,#92600A,#4A2F03)']];
  // The same accounts as title-22.com (assets/follow.js): change them together.
  var SOCIAL = [['👍', 'Facebook', 'https://www.facebook.com/profile.php?id=61593807941065'], ['▶️', 'YouTube', 'https://www.youtube.com/@title22app'], ['📸', 'Instagram', 'https://www.instagram.com/title22app/'], ['🎵', 'TikTok', 'https://www.tiktok.com/@title22529']];
  function row(cells) {
    var r = el('div', 'si-row');
    cells.forEach(function (c) { var t = el('div', 'si-tile'); t.appendChild(el('b', '', c[0])); t.appendChild(el('span', '', c[1])); if (c[2]) t.appendChild(el('small', '', c[2])); r.appendChild(t); });
    return r;
  }
  function slide(bg, title, big, extra, foot) {
    var s = el('div', 'si-slide'); s.style.background = bg;
    if (big) s.appendChild(el('div', 'si-big', big));
    s.appendChild(el('h1', '', title));
    if (extra) s.appendChild(extra);
    if (foot) s.appendChild(el('div', 'si-foot', foot));
    return s;
  }
  function slides() {
    var now = new Date(), t = today(), d = load(), out = [];
    var hr = now.getHours();
    out.push(slide('linear-gradient(160deg,#0F6E56,#0F3D32)', now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }),
      hr < 12 ? '🌅' : hr < 18 ? '☀️' : '🌙', el('div', 'si-time', now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))));
    if (d.date === t && d.menu) {
      var meals = [['Breakfast', d.menu.b], ['Lunch', d.menu.l], ['Snack', d.menu.s], ['Dinner', d.menu.d]].filter(function (m) { return m[1]; });
      if (meals.length) out.push(slide('linear-gradient(160deg,#C2570C,#7A2E05)', "Today's menu", '', row(meals.map(function (m) { return [pick(m[1], FOOD, '🍽️'), m[1], m[0]]; }))));
    }
    if (d.date === t && d.acts && d.acts.length)
      out.push(slide('linear-gradient(160deg,#6D28D9,#3B0F7A)', 'Today', '', row(d.acts.map(function (a) { return [pick(a.text, ACT, '⭐'), a.text, a.time]; }))));
    try {
      var tasks = complianceTasks.filter(function (x) { return t22TaskApplies(x, t22FacType()); });
      if (tasks.length) {
        var due = tasks.filter(function (x) { return !x.completed && x.due_date && x.due_date.slice(0, 10) <= t; }).length;
        out.push(due ? slide('linear-gradient(160deg,#B45309,#713207)', 'To do today', '📋', el('div', 'si-num', String(due)))
          : slide('linear-gradient(160deg,#15803D,#0B4A22)', 'All caught up', '✅'));
      }
      var soon = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10), n = 0;
      staffList.forEach(function (s) {
        if (s.active === false) return;
        [s.tb_test_due || s.tb_test_expiry, t22FacType() === 'arf' ? null : s.cpr_cert_expiry, s.first_aid_cert_expiry].forEach(function (x) { if (x && x.slice(0, 10) <= soon) n++; });
      });
      if (n) out.push(slide('linear-gradient(160deg,#B91C1C,#6B1010)', n === 1 ? 'Certificate to renew' : 'Certificates to renew', '🪪', el('div', 'si-num', String(n))));
    } catch (e) {}
    if (d.note) out.push(slide('linear-gradient(160deg,#1D4ED8,#0C2A75)', d.note, '📢'));
    general(out, loop);
    return out;
  }
  // Posts on title-22.com/blog, shortened to their headlines. One shows each
  // round, in a random order, so none repeats until all have had a turn. A new
  // post is added here by hand.
  var POSTS = [
    ['What is Title 22?', 'what-is-title-22-california'],
    ['RCFE vs ARF: what is the difference?', 'rcfe-vs-arf-california'],
    ['What is Community Care Licensing?', 'what-is-cdss-community-care-licensing'],
    ["Who's who in California's care-home community", 'california-care-home-community-guide'],
    ['How to check a California care home', 'check-california-care-home-license'],
    ['What analysts check first in an RCFE visit', 'dss-inspection-rcfe-what-analysts-check'],
    ['Got a DSS citation? What to do next', 'dss-citation-rcfe-arf-what-to-do'],
    ['Staff file checklist for a new care home', 'staff-file-checklist-rcfe-arf'],
    ['RCFE Administrator recertification: the 40-hour CE checklist', 'rcfe-administrator-recertification-checklist'],
    ['ICTP requirements for new RCFE Administrators', 'rcfe-ictp-requirements-california'],
    ['How to choose a DSS-approved RCFE CE course', 'choose-dss-approved-rcfe-ce-course'],
    ['RCFE admission paperwork, form by form', 'rcfe-admission-paperwork-forms-guide'],
    ['Medication documentation rules for RCFEs', 'title-22-medication-documentation-rcfe'],
    ['How to fill empty beds in a care home', 'fill-empty-beds-california-care-home']
  ];
  for (var p = POSTS.length - 1; p > 0; p--) { var q = Math.floor(Math.random() * (p + 1)), held = POSTS[p]; POSTS[p] = POSTS[q]; POSTS[q] = held; }
  // Slides with nothing about any home in them: a tip, a recipe, Tello, the
  // referral program, the practice exam, a blog post, our social accounts and one of our videos.
  function general(out, round) {
    var day = Math.floor(Date.now() / 864e5);
    var tip = TIPS[day % TIPS.length];
    var strip = el('div', 'si-strip');
    tip[2].split(' ').forEach(function (x, i) { var c = el('em', '', x); c.style.animationDelay = (i * 0.25) + 's'; strip.appendChild(c); });
    out.push(linked(slide('linear-gradient(160deg,#0369A1,#063A57)', tip[1], tip[0], strip, tip[3]), tip[4]));
    var rec = RECIPES[day % RECIPES.length];
    // Our recipes have no page of their own, so this one opens the site.
    out.push(linked(slide('linear-gradient(160deg,#BE185D,#6B0C33)', rec[0], '', row(rec[1].map(function (s, i) { return [s[0], s[1], String(i + 1)]; })), 'Follow each diet order'), 'https://title-22.com/'));
    PROMOS.forEach(function (pr) { out.push(linked(slide(pr[4], pr[1], pr[0], el('div', 'si-sub', pr[2]), pr[3]), 'https://' + pr[3])); });
    // Add-ons Eli offers (18 Dec 2026). Customers' staff see this screen,
    // so the no-money-words rule above holds: name and use only, no prices.
    // Prices live on the add-on page and the pricing page the slides open.
    [['🎓', 'Staff training', 'Courses for your staff. Completion and hours file onto the record by themselves', 'title22-addon-pay.pages.dev', 'linear-gradient(160deg,#1D4ED8,#0C2A75)'],
     ['📅', 'Tello Staff', "Schedule board, Today's Board, directory, Ask Tello", 'title22-addon-pay.pages.dev', 'linear-gradient(160deg,#0F766E,#083F3A)'],
     ['📒', 'Resident Binder', 'MAR + ADL, page by page like the paper binder', 'title-22.com/pricing', 'linear-gradient(160deg,#7C3AED,#3B1470)'],
     ['🏠', 'More homes', 'Records for every home, one account', 'title-22.com/pricing', 'linear-gradient(160deg,#B45309,#5C2A05)']]
      .forEach(function (pr) { out.push(linked(slide(pr[4], pr[1], pr[0], el('div', 'si-sub', pr[2]), pr[3]), 'https://' + pr[3])); });
    out.push(linked(slide('linear-gradient(160deg,#4338CA,#1E1B5E)', 'Practice exam', '🎓', el('div', 'si-sub', 'Free RCFE Administrator practice exam, 100 questions'), 'title-22.com/exam-practice'), 'https://title-22.com/exam-practice/'));
    var post = POSTS[round % POSTS.length];
    out.push(linked(slide('linear-gradient(160deg,#334155,#0F172A)', post[0], '📰', el('div', 'si-sub', 'From the Title22 blog'), 'title-22.com/blog'), 'https://title-22.com/blog/' + post[1] + '/'));
    // One slide, four links: each tile opens its own account.
    var tiles = row(SOCIAL.map(function (a) { return [a[0], a[1]]; }));
    tiles.className += ' si-follow';
    SOCIAL.forEach(function (a, i) { tiles.children[i].setAttribute('data-href', a[2]); });
    out.push(slide('linear-gradient(160deg,#0F766E,#134E4A)', 'Follow Title22', '', tiles));
    var v = VIDEOS[round % VIDEOS.length];
    var clip = slide('linear-gradient(160deg,#111827,#030712)', v[0]);
    clip.className += ' si-video';
    clip.setAttribute('data-src', SITE + (window.innerHeight > window.innerWidth ? v[2] : v[1]));
    clip.setAttribute('data-seconds', v[3]);
    out.push(linked(clip, clip.getAttribute('data-src')));
    // Last of all, every link in one place, before the round starts again.
    var list = el('div', 'si-links');
    [['Website', 'https://title-22.com/'], ['Ask Tello', 'https://title22.app/tello'], ['Practice exam', 'https://title-22.com/exam-practice/'], ['Blog', 'https://title-22.com/blog/'], ['Referral rewards', 'https://title-22.com/affiliates'], ['Add-ons', 'https://title22-addon-pay.pages.dev/']]
      .concat(SOCIAL.map(function (a) { return [a[1], a[2]]; }))
      .forEach(function (a) { var r = el('div', 'si-link', a[0]); r.setAttribute('data-href', a[1]); list.appendChild(r); });
    out.push(slide('linear-gradient(160deg,#155E4B,#0F172A)', 'Title22 links', '', list));
  }
  // A slide that leads somewhere. Only the sign-in pages act on it: on the
  // lock screen a touch asks for the PIN.
  function linked(s, url) { s.setAttribute('data-href', url); return s; }
  // Bubbles behind everything, and tiles that arrive one after another.
  function dress(s) {
    for (var j = 0; j < 9; j++) {
      var o = el('u'), size = 30 + (j * 37) % 110;
      o.style.cssText = 'left:' + ((j * 23 + 5) % 95) + '%;width:' + size + 'px;height:' + size + 'px;animation-duration:' + (11 + (j * 7) % 9) + 's;animation-delay:-' + ((j * 5) % 17) + 's';
      s.insertBefore(o, s.firstChild);
    }
    Array.prototype.forEach.call(s.querySelectorAll('.si-tile'), function (t, k) { t.style.setProperty('--d', (0.35 + k * 0.45) + 's'); });
    return s;
  }
  function dotRow(count, on, secs) {
    var dots = el('div', 'si-dots');
    for (var i = 0; i < count; i++) {
      var dot = el('i', i === on ? 'on' : '');
      if (dot.className) { var fill = el('s'); fill.style.animationDuration = secs + 's'; dot.appendChild(fill); }
      dots.appendChild(dot);
    }
    return dots;
  }
  function next() {
    at++;
    if (at >= slides().length) { at = 0; loop++; }
    draw();
  }
  function play(s, skip) {
    var v = el('video');
    v.muted = true; v.autoplay = true; v.playsInline = true;
    v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
    // Offline, or the phone will not autoplay: move on, never a black slide.
    var gone = function () { if (v.isConnected) skip(); };
    v.onerror = gone;
    v.src = s.getAttribute('data-src');
    s.appendChild(v);
    var p = v.play();
    if (p && p.catch) p.catch(gone);
  }
  function draw() {
    if (!stage) return;
    clearTimeout(timer);
    var all = slides(), s = dress(all[at % all.length]);
    var secs = Number(s.getAttribute('data-seconds')) || SECONDS;
    stage.textContent = '';
    stage.appendChild(s);
    var cover = stage.parentNode;
    cover.style.background = s.style.background;
    cover.style.boxShadow = '0 0 0 100vmax ' + (s.style.background.match(/rgb\([^)]*\)/g) || ['#0F3D32']).pop();
    stage.appendChild(dotRow(all.length, at % all.length, secs));
    stage.appendChild(el('div', 'si-unlock', '🔒 Touch to unlock'));
    if (s.getAttribute('data-src')) play(s, next);
    timer = setTimeout(next, secs * 1000);
  }

  /* ----- beside the sign-in and sign-up forms ----- */
  // One rotation, drawn into whichever of those pages is open. Signed-out
  // visitors see it, so it shows only the general slides: nothing typed or
  // stored by any home.
  var panel = null, turn = 0, round = 0, until = 0;
  function visiblePanel() {
    var all = document.querySelectorAll('.auth-slides');
    for (var i = 0; i < all.length; i++) if (all[i].getClientRects().length) return all[i];
    return null;
  }
  function show() {
    var all = [];
    general(all, round);
    var s = dress(all[turn % all.length]), secs = Number(s.getAttribute('data-seconds')) || SECONDS;
    var shown = panel;
    shown.textContent = '';
    // Links open in this tab, so the browser's Back returns to the page (a new tab
    // had no way back on a phone, Eli 2026-12-17). While MAR is loading there are
    // no links at all: leaving would abandon the load.
    var noLinks = !!(shown.classList && shown.classList.contains('t22b-slides'));
    if (noLinks) {
      s.removeAttribute('data-href');
      s.querySelectorAll('[data-href]').forEach(function (n) { n.removeAttribute('data-href'); });
    }
    if (s.getAttribute('data-href')) {
      var go = el('a', 'si-go', 'Tap to open ↗');
      go.href = s.getAttribute('data-href');
      s.appendChild(go);
    }
    if (!noLinks && s.querySelector('.si-follow, .si-links')) s.appendChild(el('div', 'si-foot', 'Tap one to open ↗'));
    shown.appendChild(s);
    shown.appendChild(dotRow(all.length, turn % all.length, secs));
    until = Date.now() + secs * 1000;
    if (s.getAttribute('data-src')) play(s, function () { if (panel === shown) advance(); });
  }
  function advance() {
    turn++;
    var all = [];
    general(all, round);
    if (turn >= all.length) { turn = 0; round++; }
    show();
  }
  function tick() {
    var now = visiblePanel();
    if (now !== panel) {
      if (panel) panel.textContent = '';   // stops a video on a page that was left
      panel = now;
      if (panel) show();
    } else if (panel && Date.now() >= until) advance();
  }
  setInterval(tick, 300);

  // Press a side and it fills the screen: the form, or the slides. Left alone
  // for a minute, the slides take over as a screen saver until a click, tap or key.
  var IDLE = 60, quiet = Date.now();
  function split() { return visibleCard() && visibleCard().parentNode; }
  function visibleCard() {
    var all = document.querySelectorAll('.auth-split > .auth-card');
    for (var i = 0; i < all.length; i++) if (all[i].parentNode.getClientRects().length) return all[i];
    return null;
  }
  function unfull() { Array.prototype.forEach.call(document.querySelectorAll('.auth-split'), function (x) { x.classList.remove('full-form', 'full-slides', 'saver'); }); }
  function wakeUp() {
    quiet = Date.now();
    var x = document.querySelector('.auth-split.saver');
    if (x) x.classList.remove('saver');
  }
  ['keydown', 'wheel', 'input'].forEach(function (n) { document.addEventListener(n, wakeUp, { passive: true }); });
  // Moving the mouse must not end the screen saver, or nothing on it could be
  // clicked: a phone sends a mouse move just before the click of a tap too.
  document.addEventListener('mousemove', function () { if (!document.querySelector('.auth-split.saver')) quiet = Date.now(); }, { passive: true });
  document.addEventListener('touchstart', function () { quiet = Date.now(); }, { passive: true });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') unfull(); });
  document.addEventListener('click', function (e) {
    var box = split();
    quiet = Date.now();
    if (!box) return;
    // The words and picture of a linked slide open it in this tab (Back returns). The space around them still fills the screen.
    var t = e.target, linkedSlide = t.closest('.auth-slides .si-slide[data-href]');
    var tile = t.closest('.auth-slides .si-tile[data-href], .auth-slides .si-link[data-href]');
    if (tile) {
      box.classList.remove('saver');
      window.location.href = tile.getAttribute('data-href');
      return;
    }
    if (linkedSlide && t !== linkedSlide && t.tagName !== 'U') {
      box.classList.remove('saver');
      if (!t.closest('a')) window.location.href = linkedSlide.getAttribute('data-href');
      return;
    }
    // A tap that only ends the screen saver does nothing else.
    if (box.classList.contains('saver')) { box.classList.remove('saver'); return; }
    if (!box.contains(t)) return;
    if (t.closest('.auth-visual')) box.classList.toggle('full-slides');
    else if (t.closest('.auth-card')) box.classList.add('full-form');
    else box.classList.remove('full-form');
  });
  setInterval(function () {
    var box = split();
    if (!box) { quiet = Date.now(); unfull(); return; }
    if (Date.now() - quiet >= IDLE * 1000) box.classList.add('saver');
  }, 1000);
  async function stayAwake() {
    try { if (stage && document.visibilityState === 'visible' && navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (e) {}
  }
  function start(node) { stage = node; at = 0; draw(); stayAwake(); }
  function stop() { clearTimeout(timer); timer = null; stage = null; try { if (wake) wake.release(); } catch (e) {} wake = null; }
  document.addEventListener('visibilitychange', stayAwake);

  /* ----- editor ----- */
  function edit() {
    if (document.getElementById('si-edit')) return;
    var d = load(), fresh = d.date === today(), m = (fresh && d.menu) || {}, acts = (fresh && d.acts) || [];
    var box = el('div'); box.id = 'si-edit';
    var card = el('div', 'si-card'); box.appendChild(card);
    card.appendChild(el('h2', '', '🖼️ Idle screen'));
    card.appendChild(el('p', '', 'Shown on the screen for everyone to see. No resident names. Saved on this device only.'));
    function input(label, value, max) { var i = el('input'); i.placeholder = label; i.setAttribute('aria-label', label); i.value = value || ''; i.maxLength = max || 28; card.appendChild(i); return i; }
    var b = input('🍳 Breakfast', m.b), l = input('🥪 Lunch', m.l), s = input('🍓 Snack', m.s), dn = input('🍗 Dinner', m.d), rows = [];
    for (var i = 0; i < 3; i++) {
      var line = el('div', 'si-line'), tm = el('input'), tx = el('input');
      tm.placeholder = '10:00'; tm.setAttribute('aria-label', 'Activity time'); tm.maxLength = 8; tm.value = (acts[i] || {}).time || '';
      tx.placeholder = '🎵 Activity'; tx.setAttribute('aria-label', 'Activity'); tx.maxLength = 24; tx.value = (acts[i] || {}).text || '';
      line.appendChild(tm); line.appendChild(tx); card.appendChild(line); rows.push([tm, tx]);
    }
    var note = input('📢 Notice (short)', d.note, 40);
    var save = el('button', 'si-save', 'Save'), cancel = el('button', 'si-cancel', 'Close');
    cancel.onclick = function () { box.remove(); };
    save.onclick = function () {
      var menu = { b: b.value.trim(), l: l.value.trim(), s: s.value.trim(), d: dn.value.trim() };
      var list = rows.map(function (r) { return { time: r[0].value.trim(), text: r[1].value.trim() }; }).filter(function (a) { return a.text; });
      var fields = [menu.b, menu.l, menu.s, menu.d, note.value].concat(list.map(function (a) { return a.text; }));
      try { if (typeof t22PhiBlock === 'function' && t22PhiBlock(fields)) return; } catch (e) {}
      try { localStorage.setItem('t22idle_' + fid(), JSON.stringify({ date: today(), menu: menu, acts: list, note: note.value.trim() })); } catch (e) {}
      box.remove();
    };
    card.appendChild(save); card.appendChild(cancel);
    document.body.appendChild(box);
  }
  function menuButton() {
    var menu = document.getElementById('user-menu'), after = document.getElementById('menu-follow');
    if (!menu || !after) return;
    var btn = document.getElementById('menu-idle');
    if (!btn) {
      btn = el('button', 't22-mi', '🖼️ Idle screen'); btn.type = 'button'; btn.id = 'menu-idle';
      btn.onclick = function () { closeUserMenu(); edit(); };
      after.parentNode.insertBefore(btn, after.nextSibling);
    }
    var ok = false;
    try { ok = ['administrator', 'supervisor'].indexOf(currentUserRole) !== -1; } catch (e) {}
    btn.style.display = ok ? 'flex' : 'none';
  }
  setInterval(menuButton, 1000);

  var css = el('style');
  css.textContent = '#menu-idle{align-items:center;gap:10px;width:100%;padding:11px 14px;border:none;background:none;cursor:pointer;font:inherit;font-size:16px;border-radius:6px;color:var(--text);text-align:left}'
    + '.si-slide{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2vh;padding:5vh 4vw 12vh;color:#fff;text-align:center;overflow:hidden;animation:si-in .7s ease}'
    + '@keyframes si-in{from{opacity:0;transform:translateX(8%)}to{opacity:1;transform:none}}'
    + '.si-slide>:not(u){position:relative}.si-slide u{position:absolute;bottom:-140px;border-radius:50%;background:rgba(255,255,255,.09);animation:si-rise linear infinite;pointer-events:none}'
    + '@keyframes si-rise{to{transform:translateY(calc(-100vh - 180px)) translateX(40px)}}'
    + '.si-big{animation:si-pop .8s cubic-bezier(.2,1.5,.4,1) both,si-float 3.6s ease-in-out .8s infinite}'
    + '@keyframes si-pop{from{opacity:0;transform:scale(.3)}to{opacity:1;transform:scale(1)}}'
    + '@keyframes si-float{0%,100%{transform:translateY(0) rotate(-4deg)}50%{transform:translateY(-2.5vh) rotate(4deg)}}'
    + '.si-slide h1{animation:si-up .7s .2s ease both}.si-time,.si-num{animation:si-pop .8s .4s cubic-bezier(.2,1.5,.4,1) both,si-beat 3s 1.4s ease-in-out infinite}'
    + '@keyframes si-up{from{opacity:0;transform:translateY(30px)}to{opacity:1;transform:none}}@keyframes si-beat{0%,100%{transform:scale(1)}50%{transform:scale(1.05)}}'
    + '.si-tile{animation:si-tile .7s var(--d) cubic-bezier(.2,1.5,.4,1) both}.si-tile b{display:block;animation:si-wiggle 2.8s calc(var(--d) + .7s) ease-in-out infinite}'
    + '@keyframes si-tile{from{opacity:0;transform:translateY(60px) scale(.6)}to{opacity:1;transform:none}}'
    + '@keyframes si-wiggle{0%,100%{transform:rotate(0) scale(1)}25%{transform:rotate(-7deg) scale(1.06)}75%{transform:rotate(7deg) scale(1.06)}}'
    + '.si-strip em{display:inline-block;font-style:normal;margin:0 .15em;animation:si-hop 1.8s ease-in-out infinite}@keyframes si-hop{0%,100%{transform:none}30%{transform:translateY(-18px)}}'
    + '.si-big{font-size:clamp(96px,26vh,260px);line-height:1.1}.si-slide h1{margin:0;font-size:clamp(32px,7vw,76px);line-height:1.15;color:#fff}'
    + '.si-time,.si-num{font-weight:800;line-height:1}.si-time{font-size:clamp(56px,14vw,160px)}.si-num{font-size:clamp(90px,24vh,220px)}.si-strip{font-size:clamp(44px,10vh,100px)}'
    + '.si-row{display:flex;flex-wrap:wrap;gap:2vw;justify-content:center;width:100%;margin-top:2vh}'
    + '.si-tile{background:rgba(255,255,255,.16);border-radius:28px;padding:3vh 2vw;flex:1 1 150px;max-width:300px;display:flex;flex-direction:column-reverse;align-items:center;justify-content:flex-end;gap:6px}'
    + '.si-tile b{font-size:clamp(64px,17vh,170px);line-height:1.1;font-weight:400;order:2}.si-tile span{font-size:clamp(18px,2.6vw,32px);font-weight:700}.si-tile small{order:3;font-size:clamp(14px,1.8vw,22px);opacity:.85;font-weight:700}'
    + '@media(max-width:520px){.si-tile{flex-basis:40%;padding:1.5vh 8px}.si-tile b{font-size:52px}}'
    + '.si-sub{font-size:clamp(20px,3.4vw,40px);font-weight:700;opacity:.92;max-width:900px;line-height:1.4}.si-sub~.si-foot{font-size:clamp(18px,2.6vw,30px);font-weight:700;opacity:1}.si-video{justify-content:flex-start;padding-top:3vh}.si-video h1{font-size:clamp(22px,4vw,44px)}.si-video video{flex:1;min-height:0;max-width:100%;border-radius:16px}'
    + '.si-foot{font-size:14px;opacity:.75}.si-dots{position:absolute;bottom:7vh;left:0;right:0;display:flex;gap:10px;justify-content:center}.si-dots i{width:10px;height:10px;border-radius:50%;background:rgba(255,255,255,.35)}.si-dots i.on{width:44px;border-radius:5px;overflow:hidden}.si-dots s{display:block;height:100%;background:#fff;transform-origin:left;animation:si-fill linear both}@keyframes si-fill{from{transform:scaleX(0)}to{transform:none}}'
    + '.si-unlock{animation:si-glow 2.6s ease-in-out infinite}@keyframes si-glow{50%{opacity:.35}}'
    + '@media(prefers-reduced-motion:reduce){.si-slide,.si-slide *,.si-unlock{animation:none!important}.si-slide u{display:none}}'
    + '.auth-slides .si-slide{padding:6cqh 6cqw 12cqh;gap:2cqh}.auth-slides .si-big{font-size:clamp(56px,20cqh,150px)}.auth-slides .si-slide h1{font-size:clamp(24px,7cqw,44px)}'
    + '.auth-slides .si-strip{font-size:clamp(32px,9cqh,70px)}.auth-slides .si-sub{font-size:clamp(17px,3.6cqw,24px)}.auth-slides .si-sub~.si-foot{font-size:clamp(15px,3cqw,20px)}'
    + '.auth-slides .si-row{gap:2cqw}.auth-slides .si-tile{flex:1 1 26%;border-radius:18px;padding:2cqh 8px}.auth-slides .si-tile b{font-size:clamp(34px,10cqh,80px)}.auth-slides .si-tile span{font-size:clamp(14px,2.6cqw,20px)}'
    + '.auth-slides .si-dots{bottom:4cqh}'
    + '.auth-slides .si-follow .si-tile{flex-basis:40%;max-width:44%;cursor:pointer}.auth-slides .si-follow .si-tile b{font-size:clamp(30px,8cqh,70px)}'
    + '.si-links{display:grid;grid-template-columns:1fr 1fr;gap:8px;width:100%;max-width:640px}.si-link{background:rgba(255,255,255,.16);border-radius:12px;padding:1.3vh 8px;font-size:clamp(15px,2.4vh,24px);font-weight:700}.auth-slides .si-link{cursor:pointer;padding:6px 4px;font-size:15px;line-height:1.25}.auth-slides .si-slide:has(.si-links){padding:10px 14px 34px;gap:6px}.auth-slides .si-links{grid-template-columns:1fr 1fr 1fr;gap:6px}.auth-slides .si-link{display:flex;align-items:center;justify-content:center;min-height:44px}'
    + '.si-go{color:#fff;border:2px solid rgba(255,255,255,.8);border-radius:999px;padding:8px 20px;font-weight:700;font-size:16px;text-decoration:none}'
    + '.si-unlock{position:absolute;bottom:2.5vh;left:0;right:0;color:#fff;opacity:.85;font-size:16px;text-align:center}'
    + '#si-edit{position:fixed;inset:0;z-index:3000;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:14px}'
    + '.si-card{background:#fff;border-radius:18px;padding:20px;width:100%;max-width:380px;max-height:90vh;overflow:auto}.si-card h2{margin:0 0 4px;font-size:20px}.si-card p{margin:0 0 12px;font-size:13px;color:#5F5E5A}'
    + '.si-card input{width:100%;box-sizing:border-box;font:inherit;font-size:16px;padding:10px 12px;border:1.5px solid #e0ddd6;border-radius:10px;margin-bottom:8px}.si-line{display:flex;gap:8px}.si-line input:first-child{width:92px;flex:none}'
    + '.si-card button{width:100%;padding:12px;border-radius:10px;border:none;font:inherit;font-size:16px;cursor:pointer}.si-save{background:#0F6E56;color:#fff;font-weight:700}.si-cancel{background:none;color:#0F6E56;margin-top:4px}';
  document.head.appendChild(css);

  window.t22Idle = { start: start, stop: stop, edit: edit };
})();
