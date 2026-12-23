// MAR + ADL: pay first, per home. Used by index.html and mar.html.
//
// $5 a month covers 3 residents in a home, then $5 for each more. The number
// paid for lives with the payment (stripe-webhook /mar-seats), which also does
// the charging. This file only asks and shows; an unread answer never adds.
var T22_SEATS_URL = 'https://stripe-webhook.infomomtelo.workers.dev/mar-seats';

function t22SeatDollars(n) { return n > 0 ? 5 * Math.max(1, n - 2) : 0; }

async function t22SeatsCall(facilityId, residents) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session || !session.access_token) throw new Error('Sign in again, then try once more.');
  const body = { facility_id: facilityId };
  if (residents != null) body.residents = residents;
  const res = await fetch(T22_SEATS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session.access_token },
    body: JSON.stringify(body),
  });
  const out = await res.json().catch(() => null);
  if (!res.ok || !out || !out.ok) throw new Error((out && out.error) || 'Your payment record could not be read just now. Try again in a moment.');
  return out;
}

function t22SeatsClose() {
  const el = document.getElementById('t22-seats');
  if (el) el.remove();
}

// The one screen: how many residents, the total, pay.
// opts.want: the number needed now (adding a resident). opts.onPaid: what
// happens next; without it the page reloads so every check reads fresh.
async function t22OpenSeats(opts) {
  opts = opts || {};
  if (!currentFacility || currentFacility.is_demo || currentFacility.is_practice) return;
  const fid = currentFacility.id;
  t22SeatsClose();
  const wrap = document.createElement('div');
  wrap.id = 't22-seats';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:5000;display:flex;align-items:center;justify-content:center;padding:1rem';
  wrap.innerHTML = '<div style="background:#fff;color:#1a1a18;border-radius:14px;padding:20px;width:100%;max-width:400px;max-height:90vh;overflow-y:auto">'
    + '<div style="font-size:17px;font-weight:700;margin-bottom:10px">MAR + ADL residents</div>'
    + '<div id="t22-seats-body" style="font-size:14px">Checking…</div>'
    + '<button type="button" class="btn btn-outline" style="width:100%;margin-top:10px;justify-content:center" onclick="t22SeatsClose()">Not now</button></div>';
  document.body.appendChild(wrap);
  const body = wrap.querySelector('#t22-seats-body');
  let state;
  try { state = await t22SeatsCall(fid); }
  catch (e) { body.textContent = e.message; return; }
  if (!wrap.isConnected) return;
  if (state.exempt) { body.textContent = 'This home does not use paid residents.'; return; }
  if (!state.owner) { body.textContent = 'Only the home’s owner can add paid residents. Ask the owner.'; return; }
  if (!state.signed) { body.textContent = 'Sign the MAR + ADL agreement for this home first.'; return; }

  const min = Math.max(3, state.active);
  let n = Math.min(500, Math.max(min, opts.want || state.covered || 3));
  body.innerHTML = '<div style="margin-bottom:8px">How many residents in this home?</div>'
    + '<div style="display:flex;align-items:center;justify-content:center;gap:16px;margin-bottom:10px">'
    + '<button type="button" class="btn btn-outline" id="t22-seats-less" aria-label="One less" style="font-size:20px;min-width:56px;justify-content:center">−</button>'
    + '<strong id="t22-seats-n" style="font-size:28px;min-width:48px;text-align:center"></strong>'
    + '<button type="button" class="btn btn-outline" id="t22-seats-more" aria-label="One more" style="font-size:20px;min-width:56px;justify-content:center">+</button></div>'
    + '<div id="t22-seats-total" style="text-align:center;font-size:18px;font-weight:700"></div>'
    + '<div id="t22-seats-note" style="text-align:center;font-size:12px;color:#5F5E5A;margin:4px 0 12px"></div>'
    + '<button type="button" class="btn btn-primary" id="t22-seats-pay" style="width:100%;justify-content:center;font-size:15px"></button>';
  const pay = body.querySelector('#t22-seats-pay');
  const draw = () => {
    body.querySelector('#t22-seats-n').textContent = n;
    const lower = state.covered > 0 && n < state.covered;
    const same = n === state.covered;
    body.querySelector('#t22-seats-total').textContent = '$' + t22SeatDollars(n) + ' a month';
    body.querySelector('#t22-seats-note').textContent =
      (state.covered > 0 ? 'You pay for ' + state.covered + ' now ($' + t22SeatDollars(state.covered) + '). ' : '$5 covers 3 residents, then $5 each. ')
      + (same ? '' : lower ? 'The lower price starts on your next bill. No refund for this month.'
        : state.card_on_file ? 'Your card on file is charged today for the added amount (this month prorated).'
        : 'You pay on Stripe’s secure page.')
      + ' Charges monthly until lowered or cancelled.';
    pay.disabled = same;
    pay.textContent = same ? 'Already paid' : lower ? 'Lower to $' + t22SeatDollars(n) + '/mo' : 'Pay $' + t22SeatDollars(n) + '/mo';
  };
  body.querySelector('#t22-seats-less').onclick = () => { n = Math.max(min, n - 1); draw(); };
  body.querySelector('#t22-seats-more').onclick = () => { n = Math.min(500, n + 1); draw(); };
  pay.onclick = async () => {
    pay.disabled = true;
    pay.textContent = 'One moment…';
    try {
      const out = await t22SeatsCall(fid, n);
      if (out.url) { window.location.href = out.url; return; }
      t22SeatsClose();
      t22Toast('Paid for ' + n + ' residents.');
      if (opts.onPaid) opts.onPaid(); else window.location.reload();
    } catch (e) { draw(); t22Toast(e.message); }
  };
  draw();
}

// Before a resident is added: true when this home has paid for one more.
// Otherwise the pay screen opens (or the reason is returned) and nothing adds.
async function t22SeatAllows(facilityId, activeNow, onPaid) {
  const state = await t22SeatsCall(facilityId);
  if (state.exempt || activeNow + 1 <= state.covered) return true;
  t22OpenSeats({ want: Math.max(3, activeNow + 1), onPaid: onPaid });
  return false;
}

// The line under the MAR + ADL door on an open home: what is paid, and change.
async function t22SeatsDoorLine(facilityId) {
  const line = document.getElementById('t22-seats-line');
  if (!line) return;
  let state;
  try { state = await t22SeatsCall(facilityId); } catch (e) { return; }
  if (!line.isConnected || state.exempt || !state.owner || !state.signed) return;
  if (!state.covered && !state.active) {
    const door = document.getElementById('binders-door');
    door.innerHTML = '<div style="font-weight:700;font-size:15px;margin-bottom:4px">One step left</div>'
      + '<div style="font-size:13px;color:var(--text2);margin-bottom:10px">Choose how many residents and pay. $5 a month covers 3, then $5 each.</div>'
      + '<button class="btn btn-primary" style="font-size:14px" onclick="t22OpenSeats()">Choose residents</button>';
    return;
  }
  line.innerHTML = '<div style="margin-top:10px;font-size:13px;color:var(--text2)">'
    + (state.covered ? 'Paid for ' + state.covered + ' residents · $' + t22SeatDollars(state.covered) + ' a month. ' : 'Adding a resident needs payment first. ')
    + '<button class="btn btn-outline" style="font-size:13px;padding:4px 12px" onclick="t22OpenSeats()">' + (state.covered ? 'Change' : 'Pay') + '</button></div>';
}
