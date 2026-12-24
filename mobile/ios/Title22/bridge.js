// Runs before title22.app's own scripts, inside the iOS app only.
// The website is not changed by any of this.
(function () {
  'use strict';
  var host = location.hostname;
  if (host && host !== 'title22.app' && host !== 'www.title22.app') return;
  function tell(what) { try { window.webkit.messageHandlers.t22.postMessage(what); } catch (e) {} }

  // window.print() does nothing in an iOS web view.
  window.print = function () { tell('print'); };

  // Apple guideline 5.1.2(i): say what goes to an outside AI company, and get a
  // yes, before the first request. Every AI call in the app goes through fetch.
  var AI = ['title22-ai.infomomtelo.workers.dev', 'mission-control.infomomtelo.workers.dev',
            'title22-voice.infomomtelo.workers.dev'];
  var KEY = 't22ios_ai_ok', asking = null, refused = false, realFetch = window.fetch;
  function allowed() { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function askAI() {
    if (asking) return asking;
    asking = new Promise(function (done) {
      var d = document.createElement('div');
      d.id = 't22ios-ai';
      d.setAttribute('role', 'dialog');
      d.setAttribute('aria-modal', 'true');
      d.setAttribute('aria-label', 'Use Tello?');
      d.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(15,61,50,.55);display:flex;align-items:flex-end;justify-content:center;font-family:-apple-system,sans-serif';
      d.innerHTML = '<div style="background:#fff;color:#1a1a18;width:100%;max-width:520px;border-radius:20px 20px 0 0;padding:26px 22px calc(22px + env(safe-area-inset-bottom));font-size:16px;line-height:1.5">'
        + '<h2 style="margin:0 0 10px;font-size:21px">Use Tello, the AI assistant?</h2>'
        + '<p style="margin:0 0 10px">To answer you and write your daily briefing, Title22 sends your question and facility details (such as staff names, certificate dates, tasks and training) to <b>Anthropic</b>. A certificate you scan is sent there too.</p>'
        + '<p style="margin:0 0 18px">To read a briefing aloud, its text is sent to <b>DeepInfra</b>. Title22 works without this. <a href="/privacy" target="_blank" style="color:#0F6E56">Privacy policy</a></p>'
        + '<button data-yes style="width:100%;padding:15px;border:0;border-radius:12px;background:#0F6E56;color:#fff;font:600 17px -apple-system,sans-serif">Allow</button>'
        + '<button data-no style="width:100%;padding:14px;margin-top:8px;border:0;background:none;color:#0F6E56;font:500 17px -apple-system,sans-serif">Not now</button></div>';
      function finish(yes) {
        if (yes) { try { localStorage.setItem(KEY, '1'); } catch (e) {} } else refused = true;
        d.remove(); asking = null; done(yes);
      }
      d.querySelector('[data-yes]').onclick = function () { finish(true); };
      d.querySelector('[data-no]').onclick = function () { finish(false); };
      document.body.appendChild(d);
    });
    return asking;
  }
  window.fetch = function (input, init) {
    var self = this, args = arguments, h = '';
    try { h = new URL(typeof input === 'string' ? input : (input.url || String(input)), location.href).hostname; } catch (e) {}
    if (AI.indexOf(h) < 0 || allowed()) return realFetch.apply(self, args);
    // "Not now" holds until the app is reopened, except for a certificate scan
    // or something the person just tapped, which asks again.
    if (refused && h !== AI[1] && Date.now() - lastTap > 2000) return Promise.reject(new TypeError('AI is off in this app'));
    return askAI().then(function (yes) {
      if (yes) return realFetch.apply(self, args);
      throw new TypeError('AI is off in this app');
    });
  };
  var lastTap = 0;
  addEventListener('pointerdown', function () { lastTap = Date.now(); }, true);
  addEventListener('keydown', function () { lastTap = Date.now(); }, true);

  addEventListener('DOMContentLoaded', function () {
    var css = document.createElement('style');
    // Google refuses sign-in inside an embedded web view, and web push does not
    // exist here, so neither button is shown.
    // The links back to the marketing site have no place in an app.
    css.textContent = '.btn-google,.auth-divider,#menu-alerts,#nav-public a[href="https://title-22.com"],.auth-wrap>a[href="https://title-22.com"]{display:none!important}'
      + '.t22ios-note{font-size:14px;line-height:1.5;color:#5F5E5A;margin:0 0 16px}';
    document.head.appendChild(css);
    var g = document.querySelector('#page-login .btn-google');
    if (g) {
      var p = document.createElement('p');
      p.className = 't22ios-note';
      p.textContent = 'Used Google to sign up? Tap "Forgot your password?" once to make a password, then log in here with the same email.';
      g.parentNode.insertBefore(p, g);
    }
    var app = document.getElementById('page-app');
    if (!app) return;
    var t = setInterval(function () {
      var open = app.offsetParent !== null || getComputedStyle(app).display !== 'none';
      if (!open || /[?&]demo=1/.test(location.search)) return;
      if (document.getElementById('t22ios-ai')) return;
      clearInterval(t);
      setTimeout(function () { tell('signedIn'); }, 1500);
    }, 1500);
  });
})();
