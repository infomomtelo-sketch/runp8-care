// node workers/stripe-webhook/test.mjs
// Runs the real Worker against a stubbed Supabase + Stripe API: no network,
// no secrets. All people, homes and invoices below are invented.
//
// NOTE: the Pkg2 price ID used here (price_1UdhZgAH9qPFLg89txlNvXye) was
// verified char-for-char on 2026-11-19 from a zoomed Stripe Events
// screenshot. These tests prove the map and the ledger math are consistent
// for the key as written.
//
// Cap-fix (2026-11-19): the suite also covers profiles.title22_package —
// written for package prices, null for directly matched legacy prices,
// cleared on a package -> legacy switch, and untouched by cancellation
// (mirroring the deployed deletion handler). 29 original checks + 6
// cap-fix checks = 35.
import { createHmac } from 'node:crypto';
import worker, { PRICE_PLANS, ADDON_PRICES, portionForBeds, cappedPortion, splitAmounts, AGREEMENT_ADDON_PRICES, agreementAddonFromSubscription, STAFF_PRICES, staffFromSubscription, CHECKOUT_PRICES, computeCheckoutLines, normaliseCheckoutCart, hasFiledBinderAgreement } from './index.js';

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const SECRET = 'whsec_test';
const env = {
  SUPABASE_URL: 'https://db.example',
  SUPABASE_SERVICE_KEY: 'svc-test',
  STRIPE_WEBHOOK_SECRET: SECRET,
  STRIPE_SECRET_KEY: 'sk_test',
};

const PKG1 = 'price_1UdhR6AH9qPFLg896m0ZBAaL';
const PKG2 = 'price_1UdhZgAH9qPFLg89txlNvXye'; // verified 2026-11-19 — see header note
const PKG3 = 'price_1UdhdFAH9qPFLg89Td1Fs556';
const LITE = 'price_1UClAiAH9qPFLg89ln6eHAVa';
const MULTI = 'price_1UDWroAH9qPFLg89kAs9h49C';

const U = {
  A: 'aaaaaaaa-0000-0000-0000-000000000001',
  B: 'bbbbbbbb-0000-0000-0000-000000000002',
  C: 'cccccccc-0000-0000-0000-000000000003',
  D: 'dddddddd-0000-0000-0000-000000000004',
  E: 'eeeeeeee-0000-0000-0000-000000000005',
  F: 'ffffffff-0000-0000-0000-000000000006',
  G: '99999999-0000-0000-0000-000000000007',
};
const EMAIL = { A: 'a@example.com', B: 'b@example.com', C: 'c@example.com', D: 'd@example.com', E: 'e@example.com', F: 'f@example.com', G: 'g@example.com' };
const CUS = { A: 'cus_a', B: 'cus_b', C: 'cus_c', D: 'cus_d', E: 'cus_e', F: 'cus_f', G: 'cus_g' };

const db = {
  subs: {},            // stripe_subscription_id -> row
  facilities: {
    [U.A]: [{ id: 'fa1', capacity: 6, is_demo: false }, { id: 'fa-demo', capacity: 10, is_demo: true }],
    [U.B]: [6, 6, 6, 6, 6].map((c, i) => ({ id: 'fb' + i, capacity: c, is_demo: false })),
    [U.C]: [{ id: 'fc1', capacity: 55, is_demo: false }],
    [U.E]: [12, 12, 12, 12, 12].map((c, i) => ({ id: 'fe' + i, capacity: c, is_demo: false })),
    [U.F]: [{ id: 'ff1', capacity: 30, is_demo: false }],
    [U.G]: [{ id: 'fg1', capacity: 6, is_demo: false }],
  },
  ledger: [],
  agreements: new Set(),  // facility ids with a filed binder_agreements row
  pkgAgreements: new Set(['fb0']),  // facility ids with a filed title22_package_agreements row (B signed)
  ledgerFail: false,
  profilePatches: [],  // { userId, body }
  profileRows: {},     // userId -> profiles row the /checkout route reads
  checkoutSessions: [],  // rows recorded by the /checkout route
  lastCheckoutForm: null,  // URLSearchParams of the last Stripe session create
};

const eq = (q, name) => { const v = q.get(name); return v && v.startsWith('eq.') ? v.slice(3) : null; };

globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const method = init.method || 'GET';

  if (url.startsWith('https://api.stripe.com/v1/customers/')) {
    const id = decodeURIComponent(url.split('/').pop());
    const key = Object.keys(CUS).find(k => CUS[k] === id);
    return new Response(JSON.stringify(key ? { email: EMAIL[key] } : {}), { status: 200 });
  }
  if (url.startsWith('https://api.stripe.com/v1/prices/')) {
    return new Response(JSON.stringify({ id: 'price_unknown', unit_amount: 2900, recurring: { interval: 'month' }, product: 'prod_unknown' }), { status: 200 });
  }
  if (url.startsWith('https://db.example/auth/v1/admin/users')) {
    const users = Object.keys(U).map(k => ({ id: U[k], email: EMAIL[k] }));
    return new Response(JSON.stringify({ users }), { status: 200 });
  }
  if (url === 'https://db.example/auth/v1/user') {
    const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
    const key = Object.keys(U).find(k => auth === 'Bearer tok-' + k);
    if (!key) return new Response(JSON.stringify({ message: 'bad token' }), { status: 401 });
    return new Response(JSON.stringify({ id: U[key], email: EMAIL[key] }), { status: 200 });
  }
  if (url.startsWith('https://api.stripe.com/v1/checkout/sessions')) {
    db.lastCheckoutForm = new URLSearchParams(String(init.body || ''));
    return new Response(JSON.stringify({ id: 'cs_test_123', url: 'https://checkout.stripe.com/pay/cs_test_123' }), { status: 200 });
  }

  const q = new URL(url).searchParams;

  if (url.startsWith('https://db.example/rest/v1/profiles')) {
    const userId = eq(q, 'id');
    if (method === 'GET') {
      const row = db.profileRows[userId];
      return new Response(JSON.stringify(row ? [row] : []), { status: 200 });
    }
    db.profilePatches.push({ userId, body: JSON.parse(init.body) });
    return new Response(JSON.stringify([{ id: userId }]), { status: 200 });
  }

  if (url.startsWith('https://db.example/rest/v1/checkout_sessions')) {
    if (method === 'POST') {
      db.checkoutSessions.push(JSON.parse(init.body));
      return new Response('', { status: 201 });
    }
    if (method === 'PATCH') {
      const sid = eq(q, 'stripe_session_id');
      const row = db.checkoutSessions.find(r => r.stripe_session_id === sid);
      if (row) Object.assign(row, JSON.parse(init.body));
      return new Response('', { status: 200 });
    }
  }

  if (url.startsWith('https://db.example/rest/v1/subscriptions')) {
    const subId = eq(q, 'stripe_subscription_id');
    if (method === 'GET') {
      const row = subId && db.subs[subId];
      return new Response(JSON.stringify(row ? [{ user_id: row.user_id }] : []), { status: 200 });
    }
    if (method === 'PATCH') {
      if (subId && db.subs[subId]) {
        Object.assign(db.subs[subId], JSON.parse(init.body));
        return new Response(JSON.stringify([db.subs[subId]]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (method === 'POST') {
      const row = JSON.parse(init.body);
      db.subs[row.stripe_subscription_id] = row;
      return new Response('', { status: 201 });
    }
  }

  if (url.startsWith('https://db.example/rest/v1/binder_agreements')) {
    const raw = q.get('facility_id') || '';
    const ids = raw.startsWith('in.(') && raw.endsWith(')') ? raw.slice(4, -1).split(',').filter(Boolean) : [];
    const rows = ids.filter(id => db.agreements.has(id)).map(id => ({ id: 'agr-' + id }));
    return new Response(JSON.stringify(rows), { status: 200 });
  }

  if (url.startsWith('https://db.example/rest/v1/title22_package_agreements')) {
    const raw = q.get('facility_id') || '';
    const ids = raw.startsWith('in.(') && raw.endsWith(')') ? raw.slice(4, -1).split(',').filter(Boolean) : [];
    const rows = ids.filter(id => db.pkgAgreements.has(id)).map(id => ({ id: 'pkgagr-' + id }));
    return new Response(JSON.stringify(rows), { status: 200 });
  }

  if (url.startsWith('https://db.example/rest/v1/facilities')) {
    const userId = eq(q, 'user_id');
    return new Response(JSON.stringify(db.facilities[userId] || []), { status: 200 });
  }

  if (url.startsWith('https://db.example/rest/v1/ctc_split_ledger')) {
    if (method === 'GET') {
      let rows = db.ledger.slice();
      const inv = eq(q, 'invoice_id'); if (inv) rows = rows.filter(r => r.invoice_id === inv);
      const prof = eq(q, 'profile_id'); if (prof) rows = rows.filter(r => r.profile_id === prof);
      const pkg = eq(q, 'package'); if (pkg) rows = rows.filter(r => r.package === pkg);
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (method === 'POST') {
      if (db.ledgerFail) return new Response('boom', { status: 500 });
      const row = JSON.parse(init.body);
      // Simulate the UNIQUE constraint + ignore-duplicates: a second insert
      // of the same invoice_id succeeds but stores nothing.
      if (!db.ledger.some(r => r.invoice_id === row.invoice_id)) db.ledger.push(row);
      return new Response('', { status: 201 });
    }
  }

  return new Response('not stubbed: ' + url, { status: 404 });
};

async function send(event) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
  const req = new Request('https://worker.example/', {
    method: 'POST',
    headers: { 'stripe-signature': `t=${t},v1=${sig}` },
    body,
  });
  return worker.fetch(req, env);
}

const subEvent = (id, priceId, cusKey) => ({
  type: 'customer.subscription.created',
  data: {
    object: {
      id, customer: CUS[cusKey], status: 'active', metadata: {},
      items: { data: [{ price: { id: priceId }, current_period_end: 1799999999 }] },
    },
  },
});

const invoiceEvent = (type, id, subId, priceId, amountPaid, email) => ({
  type,
  data: {
    object: {
      id, subscription: subId, customer: 'cus_x', customer_email: email,
      amount_paid: amountPaid,
      lines: { data: [{ price: { id: priceId }, amount: amountPaid }] },
    },
  },
});

const lastPatchFor = userId => db.profilePatches.filter(p => p.userId === userId).slice(-1)[0];
const rowsFor = userId => db.ledger.filter(r => r.profile_id === userId);

// ---------- pure helpers ----------
ok(portionForBeds(6) === 20 && portionForBeds(7) === 35 && portionForBeds(15) === 35
  && portionForBeds(16) === 60 && portionForBeds(49) === 60 && portionForBeds(50) === 100,
  'portion tiers: 1-6->$20, 7-15->$35, 16-49->$60, 50+->$100');
ok(cappedPortion(PRICE_PLANS[PKG1], 30) === 20, 'pkg1 ceiling: 30 beds still a $20 portion');
ok(cappedPortion(PRICE_PLANS[PKG2], 60) === 60, 'pkg2 ceiling: 60 beds capped at $60, not the $100 tier');
ok(cappedPortion(PRICE_PLANS[PKG3], 60) === 100, 'pkg3: 60 beds reaches the $100 portion');
{
  const s = splitAmounts({ portion: 20, firstPaidMonth: true, invoiceAmount: 29 });
  ok(s.ctcDue === 20 && s.title22Keeps === 9, 'split math: pkg1 first month — CTC 20, Title22 keeps 9 of $29 (gross, before Stripe fees)');
}
{
  const s = splitAmounts({ portion: 20, firstPaidMonth: false, invoiceAmount: 29 });
  ok(s.ctcDue === 10 && s.title22Keeps === 19, 'split math: pkg1 month 2 — CTC 10, Title22 keeps 19');
}
{
  const s = splitAmounts({ portion: 100, firstPaidMonth: false, invoiceAmount: 139 });
  ok(s.ctcDue === 50 && s.title22Keeps === 89, 'split math: pkg3 steady state — CTC 50, Title22 keeps 89');
}
ok(PRICE_PLANS[PKG1].plan === 'lite' && PRICE_PLANS[PKG2].plan === 'multi-home' && PRICE_PLANS[PKG3].plan === 'multi-home',
  'price map: pkg1 -> lite, pkg2/pkg3 -> multi-home (app key: multi)');
ok(PRICE_PLANS[PKG1].training && PRICE_PLANS[PKG2].training && PRICE_PLANS[PKG3].training
  && !PRICE_PLANS[LITE].training, 'price map: training flag on packages only, not on Lite');

// ---------- subscription events: plan + training flag ----------
{
  const res = await send(subEvent('sub_a1', PKG1, 'A'));
  const p = lastPatchFor(U.A);
  ok(res.status === 200 && p && p.body.title22_plan === 'lite' && p.body.title22_training_included === true,
    'pkg1 subscription: plan lite written WITH title22_training_included');
}
{
  const res = await send(subEvent('sub_b1', PKG2, 'B'));
  const p = lastPatchFor(U.B);
  ok(res.status === 200 && p && p.body.title22_plan === 'multi' && p.body.title22_training_included === true,
    'pkg2 subscription: plan normalised to multi WITH training flag');
}
{
  const res = await send(subEvent('sub_c1', PKG3, 'C'));
  const p = lastPatchFor(U.C);
  ok(res.status === 200 && p && p.body.title22_plan === 'multi' && p.body.title22_training_included === true,
    'pkg3 subscription: plan multi WITH training flag');
}
{
  const res = await send(subEvent('sub_d1', LITE, 'D'));
  const p = lastPatchFor(U.D);
  ok(res.status === 200 && p && p.body.title22_plan === 'lite' && !('title22_training_included' in p.body),
    'legacy Lite subscription: plan lite, NO training flag key written');
}

// ---------- cap-fix: title22_package (statement 5) ----------
{
  const res = await send(subEvent('sub_a2', PKG1, 'A'));
  const p = lastPatchFor(U.A);
  ok(res.status === 200 && p && p.body.title22_package === 'pkg1',
    'cap-fix: pkg1 subscription writes title22_package = pkg1');
}
{
  const res = await send(subEvent('sub_b2', PKG2, 'B'));
  const p = lastPatchFor(U.B);
  ok(res.status === 200 && p && p.body.title22_package === 'pkg2',
    'cap-fix: pkg2 subscription writes title22_package = pkg2');
}
{
  const res = await send(subEvent('sub_c2', PKG3, 'C'));
  const p = lastPatchFor(U.C);
  ok(res.status === 200 && p && p.body.title22_package === 'pkg3',
    'cap-fix: pkg3 subscription writes title22_package = pkg3');
}
{
  const res = await send(subEvent('sub_d2', LITE, 'D'));
  const p = lastPatchFor(U.D);
  ok(res.status === 200 && p && 'title22_package' in p.body && p.body.title22_package === null,
    'cap-fix: legacy Lite subscription writes title22_package = null (key present, no package)');
}
{
  // The downgrade the null exists for: pkg3 first, then a move back to a
  // legacy price. The second event must clear the package, or the app
  // would keep a downgraded account uncapped on the stale 'pkg3'.
  await send(subEvent('sub_g2', PKG3, 'G'));
  const before = lastPatchFor(U.G);
  const res = await send({ ...subEvent('sub_g3', MULTI, 'G'), type: 'customer.subscription.updated' });
  const p = lastPatchFor(U.G);
  ok(before && before.body.title22_package === 'pkg3' && res.status === 200
    && p && p.body.title22_plan === 'multi' && p.body.title22_package === null,
    'cap-fix: package -> legacy switch clears title22_package to null');
}
{
  // Cancellation mirrors the deployed handler exactly: it stamps only the
  // period end. title22_plan, the training flag and the package are all
  // left in place — access is locked by title22_plan_expires_at, and the
  // app lifts the pkg3 cap only for an entitled account, so the stale
  // package column cannot uncap a cancelled account. See cap-fix notes.
  const res = await send({ type: 'customer.subscription.deleted', data: { object: {
    id: 'sub_a1', customer: CUS.A, status: 'canceled',
    items: { data: [{ price: { id: PKG1 }, current_period_end: 1799999999 }] },
  } } });
  const p = lastPatchFor(U.A);
  ok(res.status === 200 && p && !!p.body.title22_plan_expires_at
    && !('title22_package' in p.body) && !('title22_training_included' in p.body) && !('title22_plan' in p.body),
    'cap-fix: cancellation stamps only the period end — package and flag left in place, as deployed');
}

// ---------- invoice events: the ledger ----------
{
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_a1', 'sub_a1', PKG1, 2900, EMAIL.A));
  const rows = rowsFor(U.A);
  ok(res.status === 200 && rows.length === 1, 'pkg1 invoice 1: one ledger row written');
  const r = rows[0] || {};
  ok(r.homes_count === 1 && r.pooled_beds === 6, 'pkg1 invoice 1: demo home excluded — 1 home, 6 pooled beds');
  ok(r.portion === 20 && r.first_paid_month === true && r.ctc_due === 20 && r.title22_keeps === 9 && r.invoice_amount === 29,
    'pkg1 invoice 1 (first month): portion 20, CTC due 20, Title22 keeps 9');
}
{
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_a2', 'sub_a1', PKG1, 2900, EMAIL.A));
  const rows = rowsFor(U.A);
  const r = rows[1] || {};
  ok(res.status === 200 && rows.length === 2 && r.first_paid_month === false && r.ctc_due === 10 && r.title22_keeps === 19,
    'pkg1 invoice 2 (month 2): 50/50 — CTC due 10, Title22 keeps 19');
}
{
  // Idempotency: the same invoice redelivered, then again under the twin
  // event name. Still exactly two rows for A.
  await send(invoiceEvent('invoice.payment_succeeded', 'in_a2', 'sub_a1', PKG1, 2900, EMAIL.A));
  await send(invoiceEvent('invoice.paid', 'in_a2', 'sub_a1', PKG1, 2900, EMAIL.A));
  ok(rowsFor(U.A).length === 2, 'idempotency: same invoice twice (+ twin event name) — still one row per invoice');
}
{
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_b1', 'sub_b1', PKG2, 7900, EMAIL.B));
  const r = rowsFor(U.B)[0] || {};
  ok(res.status === 200 && r.homes_count === 5 && r.pooled_beds === 30 && r.portion === 60
    && r.first_paid_month === true && r.ctc_due === 60 && r.title22_keeps === 19,
    'pkg2 invoice: 5 homes pooled to 30 beds — portion 60, first month CTC 60, keeps 19');
}
{
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_e1', 'sub_e1', PKG2, 7900, EMAIL.E));
  const r = rowsFor(U.E)[0] || {};
  ok(res.status === 200 && r.pooled_beds === 60 && r.portion === 60 && r.ctc_due === 60,
    'ceiling: pkg2 with 60 pooled beds — portion capped at $60 (tier alone would be $100)');
}
{
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_c1', 'sub_c1', PKG3, 13900, EMAIL.C));
  const r = rowsFor(U.C)[0] || {};
  ok(res.status === 200 && r.portion === 100 && r.first_paid_month === true && r.ctc_due === 100 && r.title22_keeps === 39,
    'pkg3 invoice 1 (XL, first month): portion 100, CTC 100, keeps 39');
  const res2 = await send(invoiceEvent('invoice.payment_succeeded', 'in_c2', 'sub_c1', PKG3, 13900, EMAIL.C));
  const r2 = rowsFor(U.C)[1] || {};
  ok(res2.status === 200 && r2.first_paid_month === false && r2.ctc_due === 50 && r2.title22_keeps === 89,
    'pkg3 invoice 2: 50/50 — CTC 50, keeps 89');
}
{
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_f1', 'sub_f1', PKG1, 2900, EMAIL.F));
  const r = rowsFor(U.F)[0] || {};
  ok(res.status === 200 && r.pooled_beds === 30 && r.portion === 20 && r.ctc_due === 20,
    'ceiling: pkg1 single 30-bed home — portion capped at $20 inside the $29 package');
}
{
  const before = db.ledger.length;
  await send(invoiceEvent('invoice.payment_succeeded', 'in_d1', 'sub_d1', LITE, 2900, EMAIL.D));
  ok(db.ledger.length === before, 'non-package invoice (Lite): no ledger row');
  await send(invoiceEvent('invoice.payment_succeeded', 'in_a0', 'sub_a1', PKG1, 0, EMAIL.A));
  ok(db.ledger.length === before, '$0 package invoice (trial start): no ledger row');
}

// ---------- failure isolation ----------
{
  db.ledgerFail = true;
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_g1', 'sub_g1', PKG1, 2900, EMAIL.G));
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && typeof body.warning === 'string' && body.warning.includes('CTC LEDGER FAILED'),
    'ledger insert fails: invoice delivery still 200, warning rides in the body');
  ok(rowsFor(U.G).length === 0, 'ledger insert fails: no partial row stored');
  const res2 = await send(subEvent('sub_g1', PKG1, 'G'));
  const p = lastPatchFor(U.G);
  ok(res2.status === 200 && p && p.body.title22_plan === 'lite' && p.body.title22_training_included === true,
    'ledger down: plan activation on the subscription event is unaffected');
  db.ledgerFail = false;
}
{
  const res = await send(invoiceEvent('invoice.payment_succeeded', 'in_x1', 'sub_nope', PKG1, 2900, 'nobody@example.com'));
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && typeof body.warning === 'string' && body.warning.includes('CTC LEDGER SKIPPED'),
    'unattributed package invoice: 200 with a SKIPPED warning, no crash, no row');
}

// ---------- Resident Binder add-on: the agreement guard ----------
// No binder price exists yet, so every binder subscription below is
// recognised ONLY by its metadata (product_kind=binder_addon) on an
// unmapped price — exactly the shape the future Payment Link will send.
// The test env carries no EMAIL_WORKER_URL / EMAIL_SERVICE_SECRET, so
// notifyBlockedAlert returns its SKIPPED note and the handler surfaces
// it in the response warning — that is what "the blocked alert was
// attempted" is asserted on.
const BINDER_PRICE = 'price_binder_unmapped_test';
const binderSubEvent = (id, cusKey) => ({
  type: 'customer.subscription.created',
  data: {
    object: {
      id, customer: CUS[cusKey], status: 'active', metadata: { product_kind: 'binder_addon' },
      items: { data: [{ price: { id: BINDER_PRICE }, current_period_end: 1799999999 }] },
    },
  },
});
const patchesSince = n => db.profilePatches.slice(n);

ok(AGREEMENT_ADDON_PRICES && AGREEMENT_ADDON_PRICES['price_1Ug6wxAH9qPFLg89CFw5tymd'] === 'with-package'
  && AGREEMENT_ADDON_PRICES['price_1Ug6z2AH9qPFLg8916PYrvMJ'] === 'standalone'
  && AGREEMENT_ADDON_PRICES['price_1UhGJDAH9qPFLg89wVJ3Zryu'] === 'per-resident'
  && Object.keys(AGREEMENT_ADDON_PRICES).length === 3,
  'binder guard: AGREEMENT_ADDON_PRICES holds exactly the three Resident Binder prices (Nov 26 pair + the Nov 29 per-resident price)');
{
  const r = agreementAddonFromSubscription(binderSubEvent('sub_probe', 'A').data.object);
  ok(r && r.viaFallback === 'metadata' && r.priceId === BINDER_PRICE,
    'binder guard: recognizer names the metadata fallback and the price');
  ok(agreementAddonFromSubscription(subEvent('sub_probe2', PKG1, 'A').data.object) === null,
    'binder guard: recognizer returns null for a package subscription');
  ok(await hasFiledBinderAgreement(env, U.B) === false,
    'binder guard: hasFiledBinderAgreement is false when no agreement row exists');
}
{
  // (a) Binder subscription, NO agreement on file: handled (200, NOT
  // the 422 an unmapped price would otherwise get), nothing stamped,
  // and the blocked alert was attempted.
  const before = db.profilePatches.length;
  const res = await send(binderSubEvent('sub_binder_b', 'B'));
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200, 'binder guard (a): no agreement on file — 200, not 422');
  ok(!patchesSince(before).some(p => 'title22_binder_addon' in p.body),
    'binder guard (a): no agreement on file — title22_binder_addon NOT stamped');
  ok(typeof body.warning === 'string' && body.warning.includes('ADDON BLOCKED ALERT SKIPPED'),
    'binder guard (a): blocked alert attempted — SKIPPED note rides in the warning');
}
{
  // (b) Same subscription, WITH an agreement row on one of the
  // account's facilities (A has fa1 + fa-demo): the flag is stamped.
  db.agreements.add('fa1');
  ok(await hasFiledBinderAgreement(env, U.A) === true,
    'binder guard (b): hasFiledBinderAgreement is true with a row on fa1');
  const before = db.profilePatches.length;
  const res = await send(binderSubEvent('sub_binder_a', 'A'));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === true),
    'binder guard (b): agreement on file — title22_binder_addon: true stamped');
}
{
  // (c) Binder subscription for an account with NO facilities at all
  // (D has none in db.facilities): there is nowhere an agreement could
  // be filed, so it is blocked and nothing is stamped.
  const before = db.profilePatches.length;
  const res = await send(binderSubEvent('sub_binder_d', 'D'));
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && !patchesSince(before).some(p => 'title22_binder_addon' in p.body)
    && typeof body.warning === 'string' && body.warning.includes('ADDON BLOCKED ALERT SKIPPED'),
    'binder guard (c): account with no facilities — blocked, no stamp, alert attempted');
}
{
  // Cancellation of a binder subscription clears ONLY the binder flag —
  // it never reaches the generic path's plan-expiry stamp.
  const res = await send({ type: 'customer.subscription.deleted', data: { object: {
    id: 'sub_binder_a', customer: CUS.A, status: 'canceled', metadata: { product_kind: 'binder_addon' },
    items: { data: [{ price: { id: BINDER_PRICE }, current_period_end: 1799999999 }] },
  } } });
  const p = lastPatchFor(U.A);
  ok(res.status === 200 && p && p.body.title22_binder_addon === false && !('title22_plan_expires_at' in p.body),
    'binder guard: cancellation clears title22_binder_addon only — no plan-expiry stamp');
}

// ---------- One checkout (2026-11-25): maps, staff, multi-line, /checkout ----------
const STAFF = 'price_1UZHsXAH9qPFLg89SZaz4ISX';
const TRAIN_SMALL = 'price_1UV0GvAH9qPFLg89xaIcDW3j';

// The checkout map must agree with the maps the webhook stamps from —
// two copies of an ID that drift apart is the September bug again.
ok(CHECKOUT_PRICES.pkg1 === PKG1 && CHECKOUT_PRICES.pkg2 === PKG2 && CHECKOUT_PRICES.pkg3 === PKG3,
  'one checkout: CHECKOUT_PRICES package IDs match PRICE_PLANS');
ok(ADDON_PRICES[CHECKOUT_PRICES.training.small] === 'small' && ADDON_PRICES[CHECKOUT_PRICES.training.medium] === 'medium'
  && ADDON_PRICES[CHECKOUT_PRICES.training.large] === 'large' && ADDON_PRICES[CHECKOUT_PRICES.training.xl] === 'xl',
  'one checkout: CHECKOUT_PRICES training IDs match ADDON_PRICES, tier for tier');
ok(CHECKOUT_PRICES.staffRegular === STAFF && STAFF_PRICES[STAFF] === 'regular',
  'one checkout: the Tello Staff $10 price is the same ID in CHECKOUT_PRICES and STAFF_PRICES');
ok(CHECKOUT_PRICES.binderWithPackage === 'price_1Ug6wxAH9qPFLg89CFw5tymd' && CHECKOUT_PRICES.binderStandalone === 'price_1Ug6z2AH9qPFLg8916PYrvMJ' && CHECKOUT_PRICES.staffBundle === 'price_1Ug73VAH9qPFLg894objAdv5',
  'one checkout: binder $20/$30 and staff-bundle $5 slots hold the Stripe prices Eli created Nov 26, 2026');
ok(STAFF_PRICES[CHECKOUT_PRICES.staffBundle] === 'bundle' && AGREEMENT_ADDON_PRICES[CHECKOUT_PRICES.binderWithPackage] === 'with-package'
  && AGREEMENT_ADDON_PRICES[CHECKOUT_PRICES.binderStandalone] === 'standalone',
  'one checkout: the same three IDs are recognised in STAFF_PRICES and AGREEMENT_ADDON_PRICES — no drift between maps');
{
  const s = staffFromSubscription({ items: { data: [{ price: { id: STAFF } }] } });
  ok(s && s.kind === 'regular' && s.priceId === STAFF, 'staff recognizer: the $10 price names a regular staff line');
  ok(staffFromSubscription(subEvent('sub_probe3', PKG1, 'A').data.object) === null,
    'staff recognizer: null for a package subscription');
}

// computeCheckoutLines — the pure pricing/refusal core of the route.
const ACCT_NONE = { packageOnAccount: false, trainingIncluded: false, binderOnAccount: false, staffOnAccount: false, agreementFiled: false, packageAgreementFiled: true };
{
  const r = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 0, staffHomes: 0 }, ACCT_NONE);
  ok(r.items.length === 0 && r.errors.length === 1, 'cart math: an empty cart is refused as empty');
}
{
  const r = computeCheckoutLines({ package: 'pkg1', trainingTier: null, binderHomes: 0, staffHomes: 0 }, ACCT_NONE);
  ok(r.items.length === 1 && r.items[0].price === PKG1 && r.items[0].quantity === 1 && !r.errors.length,
    'cart math: package-only cart prices exactly as today');
}
{
  const r = computeCheckoutLines({ package: 'pkg2', trainingTier: 'small', binderHomes: 0, staffHomes: 0 }, ACCT_NONE);
  ok(r.errors.some(e => e.includes('already inside your package')) && !r.items.some(i => i.kind === 'training'),
    'cart math: training beside a package is refused — never charged twice');
}
{
  const r = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 1, staffHomes: 0 }, ACCT_NONE);
  ok(r.errors.some(e => e.includes('signed agreement first')), 'cart math: binder without a filed agreement is refused, naming the agreement');
}
{
  const r = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 2, staffHomes: 0 }, { ...ACCT_NONE, agreementFiled: true });
  ok(r.unpriced.length === 0 && r.items.length === 1 && r.items[0].price === 'price_1UhGJDAH9qPFLg89wVJ3Zryu' && r.items[0].quantity === 2,
    'cart math: binder with an agreement and no declared residents prices per resident, floored at one per home');
}
{
  const r = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 1, binderResidents: 6, staffHomes: 0 }, { ...ACCT_NONE, agreementFiled: true });
  ok(r.unpriced.length === 0 && r.items.length === 1 && r.items[0].price === 'price_1UhGJDAH9qPFLg89wVJ3Zryu' && r.items[0].quantity === 6,
    'cart math: standalone binder prices at the $5 per-resident price, quantity = declared residents');
}
{
  const r = computeCheckoutLines({ package: 'pkg1', trainingTier: null, binderHomes: 2, binderResidents: 9, staffHomes: 0 }, { ...ACCT_NONE, agreementFiled: true });
  ok(r.unpriced.length === 0 && r.items.some(i => i.price === 'price_1Ug6wxAH9qPFLg89CFw5tymd' && i.quantity === 2),
    'cart math: binder beside a package keeps the $20 per-home package price (option A)');
}
{
  const r = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 1, binderResidents: 4, staffHomes: 0 }, { ...ACCT_NONE, agreementFiled: true, packageOnAccount: true });
  ok(r.items.some(i => i.price === 'price_1Ug6wxAH9qPFLg89CFw5tymd' && i.quantity === 1),
    'cart math: binder on an account that already has a package keeps the $20 per-home price');
}
ok(normaliseCheckoutCart({ package: null, trainingTier: null, binderHomes: 1, staffHomes: 0, binderResidents: 501 }) === null
  && normaliseCheckoutCart({ package: null, trainingTier: null, binderHomes: 1, staffHomes: 0, binderResidents: -1 }) === null
  && normaliseCheckoutCart({ package: null, trainingTier: null, binderHomes: 1, staffHomes: 0, binderResidents: 2.5 }) === null
  && normaliseCheckoutCart({ package: null, trainingTier: null, binderHomes: 1, staffHomes: 0 }).binderResidents === 0
  && normaliseCheckoutCart({ package: null, trainingTier: null, binderHomes: 1, staffHomes: 0, binderResidents: 12 }).binderResidents === 12,
  'cart shape: resident counts are whole numbers 0-500; a missing count reads as 0');
{
  const a = agreementAddonFromSubscription({ items: { data: [{ price: { id: 'price_1UhGJDAH9qPFLg89wVJ3Zryu' } }] } });
  ok(a && a.priceId === 'price_1UhGJDAH9qPFLg89wVJ3Zryu' && AGREEMENT_ADDON_PRICES[a.priceId] === 'per-resident',
    'agreement add-on recognizer: the $5 per-resident price names a binder line');
}
{
  const r = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 1, staffHomes: 1 }, { ...ACCT_NONE, agreementFiled: true });
  ok(r.unpriced.length === 0 && r.items.some(i => i.price === 'price_1UhGJDAH9qPFLg89wVJ3Zryu')
    && r.items.some(i => i.price === 'price_1Ug73VAH9qPFLg894objAdv5'),
    'cart math: binder + staff prices both lines — binder per resident, staff at the $5 binder price');
}
{
  const r = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 0, staffHomes: 3 }, ACCT_NONE);
  ok(r.items.length === 1 && r.items[0].price === STAFF && r.items[0].quantity === 3,
    'cart math: staff alone prices at the regular $10 price, per home');
}
{
  const r = computeCheckoutLines({ package: 'pkg3', trainingTier: null, binderHomes: 0, staffHomes: 0 }, { ...ACCT_NONE, packageOnAccount: true });
  ok(r.errors.some(e => e.includes('already has a Title22 package')), 'cart math: a second package on one account is refused');
}
ok(normaliseCheckoutCart({ package: 'pkg9', trainingTier: null, binderHomes: 0, staffHomes: 0 }) === null
  && normaliseCheckoutCart({ package: null, trainingTier: null, binderHomes: 1.5, staffHomes: 0 }) === null
  && !!normaliseCheckoutCart({ package: 'pkg1', trainingTier: null, binderHomes: 1, staffHomes: 0 }),
  'cart shape: unknown package keys and fractional home counts are refused whole; a plain cart passes');

// Multi-line subscription events — the one-checkout shape. Each
// component stamps by its own branch's rules; nothing is dropped
// because another component rode in the same subscription.
const multiSubEvent = (type, id, cusKey, priceIds, metadata = {}) => ({
  type,
  data: {
    object: {
      id, customer: CUS[cusKey], status: 'active', metadata,
      items: { data: priceIds.map(pid => ({ price: { id: pid }, current_period_end: 1799999999 })) },
    },
  },
});
db.agreements.add('fa1');  // A has a filed agreement (also set by the guard suite above)
{
  const before = db.profilePatches.length;
  const res = await send(multiSubEvent('customer.subscription.created', 'sub_m1', 'A', [PKG1, BINDER_PRICE], { product_kind: 'binder_addon' }));
  const ps = patchesSince(before);
  ok(res.status === 200 && ps.some(p => p.userId === U.A && p.body.title22_plan === 'lite' && p.body.title22_package === 'pkg1')
    && ps.some(p => p.userId === U.A && p.body.title22_binder_addon === true),
    'multi-line: package + binder (agreement filed) — plan AND binder flag both stamped');
}
{
  const before = db.profilePatches.length;
  const res = await send(multiSubEvent('customer.subscription.created', 'sub_m2', 'B', [PKG1, BINDER_PRICE], { product_kind: 'binder_addon' }));
  const body = await res.json().catch(() => ({}));
  const ps = patchesSince(before);
  ok(res.status === 200 && ps.some(p => p.userId === U.B && p.body.title22_plan === 'lite')
    && !ps.some(p => 'title22_binder_addon' in p.body)
    && typeof body.warning === 'string' && body.warning.includes('ADDON BLOCKED ALERT SKIPPED'),
    'multi-line: package + binder (NO agreement) — package stamps, binder blocked, alert attempted');
}
{
  const before = db.profilePatches.length;
  const res = await send(multiSubEvent('customer.subscription.created', 'sub_m3', 'A', [BINDER_PRICE, TRAIN_SMALL, STAFF], { product_kind: 'binder_addon' }));
  const ps = patchesSince(before);
  ok(res.status === 200 && ps.some(p => p.body.title22_training_included === true)
    && ps.some(p => p.body.title22_binder_addon === true) && ps.some(p => p.body.title22_staff_addon === true)
    && !ps.some(p => 'title22_plan' in p.body),
    'multi-line: binder-first cart (binder + training + staff) — all three flags stamped, no plan written');
}
{
  const before = db.profilePatches.length;
  const res = await send(multiSubEvent('customer.subscription.created', 'sub_m4', 'C', [PKG2, STAFF]));
  const ps = patchesSince(before);
  ok(res.status === 200 && ps.some(p => p.userId === U.C && p.body.title22_plan === 'multi')
    && ps.some(p => p.userId === U.C && p.body.title22_staff_addon === true),
    'multi-line: package + staff — plan multi AND staff flag stamped');
}
{
  // A LONE staff subscription: handled by its own branch now, not
  // refused 422 as an unmapped price.
  const before = db.profilePatches.length;
  const res = await send(multiSubEvent('customer.subscription.created', 'sub_m5', 'D', [STAFF]));
  const ps = patchesSince(before);
  ok(res.status === 200 && ps.some(p => p.userId === U.D && p.body.title22_staff_addon === true),
    'staff alone: 200, staff flag stamped — no longer an unmapped-price refusal');
}
{
  // Cancelling a cart subscription ends every component on it: the
  // staff flag comes off AND the plan component takes the generic
  // period-end path.
  const res = await send({ ...multiSubEvent('customer.subscription.deleted', 'sub_m4', 'C', [PKG2, STAFF]), data: { object: { ...multiSubEvent('customer.subscription.deleted', 'sub_m4', 'C', [PKG2, STAFF]).data.object, status: 'canceled' } } });
  const p = lastPatchFor(U.C);
  const ps = db.profilePatches.filter(x => x.userId === U.C);
  ok(res.status === 200 && ps.some(x => x.body.title22_staff_addon === false)
    && p && !!p.body.title22_plan_expires_at,
    'multi-line cancellation: staff flag off AND plan expiry stamped');
}
{
  const before = db.profilePatches.length;
  const res = await send({ type: 'customer.subscription.deleted', data: { object: {
    id: 'sub_m5', customer: CUS.D, status: 'canceled',
    items: { data: [{ price: { id: STAFF }, current_period_end: 1799999999 }] },
  } } });
  const ps = patchesSince(before);
  ok(res.status === 200 && ps.some(p => p.userId === U.D && p.body.title22_staff_addon === false)
    && !ps.some(p => 'title22_plan_expires_at' in p.body),
    'staff cancellation alone: staff flag off only — no plan-expiry stamp');
}

// The /checkout route. Requests carry a Supabase session token, never
// a Stripe signature — the stub maps tok-<key> to the suite's users.
const checkoutReq = (method, { token, body } = {}) => new Request('https://worker.example/checkout', {
  method,
  headers: {
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    'Content-Type': 'application/json',
    Origin: 'https://title22.app',
  },
  body: body ? JSON.stringify(body) : undefined,
});
{
  const res = await worker.fetch(checkoutReq('GET', {}), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.ok === true, 'checkout route: GET probe answers 200 — how the app knows the route is live');
}
{
  const res = await worker.fetch(checkoutReq('POST', { body: { cart: { package: 'pkg1' } } }), env);
  ok(res.status === 401, 'checkout route: no session token — 401, nothing created');
}
db.profileRows[U.B] = { title22_package: null, title22_training_included: false, title22_binder_addon: false, title22_staff_addon: false };
{
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-B', body: { cart: { package: 'pkg1', trainingTier: null, binderHomes: 0, staffHomes: 0 }, facility_ids: ['fb0', 'not-mine'] } }), env);
  const body = await res.json().catch(() => ({}));
  const f = db.lastCheckoutForm;
  ok(res.status === 200 && body.url === 'https://checkout.stripe.com/pay/cs_test_123',
    'checkout route: package-only cart returns a Stripe checkout URL');
  ok(f && f.get('mode') === 'subscription' && f.get('line_items[0][price]') === PKG1 && f.get('line_items[0][quantity]') === '1',
    'checkout route: the session carries the package line, subscription mode');
  ok(f && f.get('client_reference_id') === U.B && f.get('metadata[account_id]') === U.B
    && f.get('subscription_data[metadata][account_id]') === U.B,
    'checkout route: the account id rides client_reference_id AND both metadata slots');
  const rec = db.checkoutSessions.find(r => r.stripe_session_id === 'cs_test_123');
  ok(rec && rec.account_id === U.B && rec.state === 'created' && rec.lines[0].kind === 'package'
    && JSON.stringify(rec.facility_ids) === JSON.stringify(['fb0']),
    'checkout route: the session record is written — account, lines, and only the account\'s own facility ids');
}
{
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-B', body: { cart: { package: null, trainingTier: null, binderHomes: 0, staffHomes: 2 } } }), env);
  const f = db.lastCheckoutForm;
  ok(res.status === 200 && f && f.get('line_items[0][price]') === STAFF && f.get('line_items[0][quantity]') === '2',
    'checkout route: staff-only cart prices at the $10 price, quantity per home');
}
{
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-B', body: { cart: { package: null, trainingTier: null, binderHomes: 1, staffHomes: 0 } } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 422 && typeof body.error === 'string' && body.error.includes('signed agreement first'),
    'checkout route: binder before the agreement is refused, naming the agreement');
}
db.agreements.add('fb0');  // B signs, in the app, between the two attempts
{
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-B', body: { cart: { package: null, trainingTier: null, binderHomes: 1, staffHomes: 0 } } }), env);
  const f = db.lastCheckoutForm;
  ok(res.status === 200 && f && f.get('line_items[0][price]') === 'price_1UhGJDAH9qPFLg89wVJ3Zryu' && f.get('line_items[0][quantity]') === '1',
    'checkout route: binder after signing checks out at the $5 per-resident price, floored at one resident for the home');
}
{
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-B', body: { cart: { package: null, trainingTier: null, binderHomes: 1, staffHomes: 1 } } }), env);
  const f = db.lastCheckoutForm;
  const sentPrices = f ? [f.get('line_items[0][price]'), f.get('line_items[1][price]')] : [];
  ok(res.status === 200 && sentPrices.includes('price_1UhGJDAH9qPFLg89wVJ3Zryu') && sentPrices.includes('price_1Ug73VAH9qPFLg894objAdv5'),
    'checkout route: binder + staff checks out with both lines — binder per resident, staff at the $5 binder price');
}
{
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-B', body: { cart: { package: 'pkg2', trainingTier: 'small', binderHomes: 0, staffHomes: 0 } } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 422 && body.error.includes('already inside your package'),
    'checkout route: package + training is refused — training is inside the package');
}
db.profileRows[U.C] = { title22_package: 'pkg1', title22_training_included: true, title22_binder_addon: false, title22_staff_addon: false };
{
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-C', body: { cart: { package: 'pkg2', trainingTier: null, binderHomes: 0, staffHomes: 0 } } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 422 && body.error.includes('already has a Title22 package'),
    'checkout route: an account with a package cannot buy a second one');
}
{
  // The completed session resolves from its metadata account_id —
  // no client_reference_id, an email that matches nobody — and the
  // checkout record walks forward to completed.
  const res = await send({ type: 'checkout.session.completed', data: { object: {
    id: 'cs_test_123', subscription: 'sub_meta1',
    metadata: { account_id: U.D },
    customer_details: { email: 'nobody@example.com' },
  } } });
  const p = lastPatchFor(U.D);
  const rec = db.checkoutSessions.find(r => r.stripe_session_id === 'cs_test_123');
  ok(res.status === 200 && p && p.body.title22_subscription_id === 'sub_meta1',
    'checkout completed: metadata account_id attributes the purchase with no email match');
  ok(rec && rec.state === 'completed' && rec.stripe_subscription_id === 'sub_meta1',
    'checkout completed: the session record walks forward — subscription linked, state completed');
}

// --- The package agreement door, server side (2026-11-25) ---
// Every package selected in the cart requires its signed Title22
// Package Agreement before checkout (Eli, Nov 25, 2026) — enforced in
// computeCheckoutLines and end-to-end through the route. Add-on-only
// carts carry no agreement, exactly as before.
{
  const unfiled = computeCheckoutLines({ package: 'pkg1', trainingTier: null, binderHomes: 0, staffHomes: 0 }, { ...ACCT_NONE, packageAgreementFiled: false });
  ok(unfiled.items.length === 0 && unfiled.errors.length === 1 && unfiled.errors[0].includes('signed agreement first'),
    'package door (compute): a package with no filed package agreement is refused, naming the agreement');
  const filed = computeCheckoutLines({ package: 'pkg1', trainingTier: null, binderHomes: 0, staffHomes: 0 }, ACCT_NONE);
  ok(filed.errors.length === 0 && filed.items.length === 1 && filed.items[0].kind === 'package',
    'package door (compute): the same cart with the agreement filed prices the package');
  const addonOnly = computeCheckoutLines({ package: null, trainingTier: null, binderHomes: 0, staffHomes: 2 }, { ...ACCT_NONE, packageAgreementFiled: false });
  ok(addonOnly.errors.length === 0 && addonOnly.items.length === 1 && addonOnly.items[0].kind === 'staff',
    'package door (compute): an add-on-only cart needs no package agreement');
  const alreadyHas = computeCheckoutLines({ package: 'pkg2', trainingTier: null, binderHomes: 0, staffHomes: 0 }, { ...ACCT_NONE, packageOnAccount: true, packageAgreementFiled: false });
  ok(alreadyHas.errors.length === 1 && alreadyHas.errors[0].includes('already has a Title22 package'),
    'package door (compute): the already-has-a-package refusal still speaks first');
}
db.profileRows[U.D] = { title22_package: null, title22_training_included: false, title22_binder_addon: false, title22_staff_addon: false };
{
  // D has no facilities and no filed package agreement: the route
  // refuses the package cart, naming the agreement.
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-D', body: { cart: { package: 'pkg1', trainingTier: null, binderHomes: 0, staffHomes: 0 }, facility_ids: [] } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 422 && String(body.error || '').includes('signed agreement first'),
    'package door (route): no filed package agreement -> 422 naming the agreement, nothing charged');
}
{
  // D signs (a facility appears with a filed agreement): the same
  // cart now checks out.
  db.facilities[U.D] = [{ id: 'fd0', capacity: 6, is_demo: false }];
  db.pkgAgreements.add('fd0');
  const res = await worker.fetch(checkoutReq('POST', { token: 'tok-D', body: { cart: { package: 'pkg1', trainingTier: null, binderHomes: 0, staffHomes: 0 }, facility_ids: ['fd0'] } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && !!body.url,
    'package door (route): with the agreement filed, the package cart checks out');
}


{
  // (d) Standalone binder on the REAL $30 price, agreement on file:
  // stamped, and the binder_confirmed buyer email was attempted --
  // observable here as its SKIPPED note (the test env has no email
  // config), naming the template. No price-map warning competes:
  // the price is mapped.
  const BINDER30 = CHECKOUT_PRICES.binderStandalone;
  const before = db.profilePatches.length;
  const res = await send({ type: 'customer.subscription.created', data: { object: {
    id: 'sub_binder_30', customer: CUS.A, status: 'active', metadata: {},
    items: { data: [{ price: { id: BINDER30 }, current_period_end: 1799999999 }] },
  } } });
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === true),
    'binder email (d): standalone $30 binder, agreement on file -- stamped');
  ok(typeof body.warning === 'string' && body.warning.includes('CUSTOMER EMAIL SKIPPED') && body.warning.includes('binder_confirmed'),
    'binder email (d): binder_confirmed buyer email attempted');
}
{
  // (e) The Nov 26 cart shape -- binder + Tello Staff bundle, no
  // package, no training add-on: both flags stamp, and the binder
  // buyer email is attempted even though no subscription_confirmed
  // email exists for this cart.
  const before = db.profilePatches.length;
  const res = await send({ type: 'customer.subscription.created', data: { object: {
    id: 'sub_cart_bs', customer: CUS.A, status: 'active', metadata: {},
    items: { data: [
      { price: { id: CHECKOUT_PRICES.binderStandalone }, current_period_end: 1799999999 },
      { price: { id: CHECKOUT_PRICES.staffBundle }, current_period_end: 1799999999 },
    ] },
  } } });
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === true)
    && patchesSince(before).some(p => p.userId === U.A && p.body.title22_staff_addon === true),
    'binder email (e): binder+staff cart -- both flags stamped');
  ok(typeof body.warning === 'string' && body.warning.includes('binder_confirmed'),
    'binder email (e): binder_confirmed attempted for a binder-only cart');
}
{
  // (f) Package + binder cart (binder at the $20 with-package
  // price): plan and binder both stamp. (In this env only the first
  // email's SKIPPED note survives in the warning -- the two sends
  // are independent in production, each under its own dedupe key.)
  const before = db.profilePatches.length;
  const res = await send({ type: 'customer.subscription.created', data: { object: {
    id: 'sub_cart_pb', customer: CUS.A, status: 'active', metadata: {},
    items: { data: [
      { price: { id: PKG1 }, current_period_end: 1799999999 },
      { price: { id: CHECKOUT_PRICES.binderWithPackage }, current_period_end: 1799999999 },
    ] },
  } } });
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === true)
    && patchesSince(before).some(p => p.userId === U.A && 'title22_package' in p.body),
    'binder email (f): package+binder cart -- plan and binder both stamped');
}


// ---------- Which account gets the plan, and failed saves (2026-12-10) ----------
{
  const baseFetch = globalThis.fetch;
  let sessions = [], lookupStatus = 200, failProfile = false, raceOnce = false;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url), method = init.method || 'GET';
    if (u.startsWith('https://api.stripe.com/v1/checkout/sessions?subscription=')) {
      return new Response(JSON.stringify({ data: sessions }), { status: lookupStatus });
    }
    if (failProfile && method === 'PATCH' && u.startsWith('https://db.example/rest/v1/profiles')) {
      return new Response('column does not exist', { status: 400 });
    }
    if (raceOnce && method === 'POST' && u.startsWith('https://db.example/rest/v1/subscriptions')) {
      raceOnce = false;
      const row = JSON.parse(init.body);
      db.subs[row.stripe_subscription_id] = { user_id: row.user_id, stripe_subscription_id: row.stripe_subscription_id };
      return new Response('duplicate key', { status: 409 });
    }
    return baseFetch(url, init);
  };
  const touched = since => db.profilePatches.slice(since).map(p => p.userId);

  // Subscription event first; the payment email belongs to A, B was signed in.
  sessions = [{ client_reference_id: U.B, metadata: {} }];
  let before = db.profilePatches.length;
  let res = await send(subEvent('sub_order', PKG1, 'A'));
  ok(res.status === 200 && touched(before).includes(U.B) && !touched(before).includes(U.A),
    'account: the signed-in account wins over the payment email');

  // The session names nobody: the payment email still works.
  sessions = [{ client_reference_id: null, metadata: {} }];
  before = db.profilePatches.length;
  res = await send(subEvent('sub_anon', PKG1, 'A'));
  ok(res.status === 200 && touched(before).includes(U.A), 'account: no signed-in account -> payment email');

  lookupStatus = 500;
  before = db.profilePatches.length;
  res = await send(subEvent('sub_down', PKG1, 'A'));
  ok(res.status === 409 && db.profilePatches.length === before,
    'account: session lookup down -> 409 retry, nothing written, no guess by email');
  lookupStatus = 200;

  failProfile = true;
  res = await send(subEvent('sub_fail', PKG1, 'A'));
  ok(res.status === 500 && (await res.text()).includes('profiles'), 'save: a refused profile write answers 500');
  failProfile = false;

  raceOnce = true;
  res = await send(subEvent('sub_race', PKG1, 'A'));
  ok(res.status === 200 && db.subs.sub_race.plan === 'lite', 'save: losing the insert race still records the plan');

  globalThis.fetch = baseFetch;
}

// One subscriptions row per user, as the live table enforces it.
{
  const baseFetch = globalThis.fetch;
  let row;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url)), method = init.method || 'GET';
    if (u.href.startsWith('https://api.stripe.com/v1/checkout/sessions?subscription=')) {
      return new Response(JSON.stringify({ data: [{ client_reference_id: U.G, metadata: {} }] }), { status: 200 });
    }
    if (u.href.startsWith('https://db.example/rest/v1/subscriptions')) {
      const bySub = eq(u.searchParams, 'stripe_subscription_id'), byUser = eq(u.searchParams, 'user_id');
      const hit = (bySub && row.stripe_subscription_id === bySub) || byUser === row.user_id;
      if (method === 'GET') return new Response(JSON.stringify(hit ? [row] : []), { status: 200 });
      if (method === 'PATCH') {
        if (hit) Object.assign(row, JSON.parse(init.body));
        return new Response(JSON.stringify(hit ? [row] : []), { status: 200 });
      }
      return new Response('duplicate key value violates "subscriptions_user_id_key"', { status: 409 });
    }
    return baseFetch(url, init);
  };
  const old = (extra) => ({ user_id: U.G, stripe_subscription_id: 'sub_old', plan: 'starter', status: 'active', current_period_end: '2026-07-22T00:00:00Z', ...extra });
  const checkout = (id) => ({ type: 'checkout.session.completed', data: { object: { id: 'cs_' + id, subscription: id, client_reference_id: U.G } } });

  row = old();
  let res = await send(subEvent('sub_back', PKG1, 'G'));
  ok(res.status === 200 && row.stripe_subscription_id === 'sub_back' && row.plan === 'lite',
    'one row: a returning subscriber takes over the old row');

  row = old({ status: 'canceled' });
  res = await send(checkout('sub_back2'));
  ok(res.status === 200 && row.stripe_subscription_id === 'sub_back2' && row.plan === null && row.current_period_end === null,
    'one row: checkout first clears the old plan and date');

  row = old({ current_period_end: '2099-01-01T00:00:00Z' });
  res = await send(checkout('sub_addon'));
  ok(res.status === 200 && row.stripe_subscription_id === 'sub_old' && row.plan === 'starter',
    'one row: a plan-less checkout leaves a running plan alone');

  row = old({ current_period_end: '2099-01-01T00:00:00Z' });
  const late = subEvent('sub_dead', PKG1, 'G');
  late.type = 'customer.subscription.updated';
  late.data.object.status = 'canceled';
  res = await send(late);
  ok(res.status === 200 && row.stripe_subscription_id === 'sub_old' && row.status === 'active',
    'one row: a cancelled subscription cannot overwrite a running one');

  globalThis.fetch = baseFetch;
}

// ---------- Line-aware refunds (2026-11-27): binder + staff lines ----------
// The suite's fetch stub has no Stripe invoice/subscription reads, so
// this section installs an augmented stub for its own cases and
// restores the original afterwards. The test env has no email config,
// so email sends surface as SKIPPED notes in the response warning.
const stripeData = { invoices: {}, subsById: {}, subsByCustomer: {} };
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const method = init.method || 'GET';
  if (url.startsWith('https://api.stripe.com/v1/invoices/')) {
    const id = decodeURIComponent(url.split('/').pop());
    const inv = stripeData.invoices[id];
    return new Response(JSON.stringify(inv || {}), { status: inv ? 200 : 404 });
  }
  if (url.startsWith('https://api.stripe.com/v1/subscriptions?customer=')) {
    const cid = new URL(url).searchParams.get('customer');
    return new Response(JSON.stringify({ data: stripeData.subsByCustomer[cid] || [] }), { status: 200 });
  }
  if (url.startsWith('https://api.stripe.com/v1/subscriptions/') && method === 'POST') {
    const id = decodeURIComponent(url.split('/').pop());
    return new Response(JSON.stringify(stripeData.subsById[id] || { id }), { status: 200 });
  }
  if (url.startsWith('https://api.stripe.com/v1/subscriptions/')) {
    const id = decodeURIComponent(url.split('/').pop());
    const sub = stripeData.subsById[id];
    return new Response(JSON.stringify(sub || {}), { status: sub ? 200 : 404 });
  }
  return origFetch(url, init);
};
const BINDER30P = CHECKOUT_PRICES.binderStandalone;
const BINDER20P = CHECKOUT_PRICES.binderWithPackage;
const STAFF5P = CHECKOUT_PRICES.staffBundle;
const refundCharge = (id, cusKey, amount, refunded, extra = {}) => ({
  type: 'charge.refunded',
  data: { object: { id, customer: CUS[cusKey], amount, amount_refunded: refunded, payment_intent: 'pi_' + id, ...extra } },
});
{
  // (g) Binder-only full refund, invoice route: binder off, buyer
  // email attempted under its own template name.
  stripeData.invoices['inv_g'] = { id: 'inv_g', subscription: 'sub_g', customer: CUS.A, customer_email: EMAIL.A,
    lines: { data: [{ price: { id: BINDER30P }, amount: 3000 }] } };
  stripeData.subsById['sub_g'] = { id: 'sub_g', status: 'active',
    items: { data: [{ id: 'si_g1', price: { id: BINDER30P, unit_amount: 3000 }, quantity: 1 }] } };
  db.subs['sub_g'] = { user_id: U.A, stripe_subscription_id: 'sub_g' };
  const before = db.profilePatches.length;
  const res = await send(refundCharge('ch_g', 'A', 3000, 3000, { invoice: 'inv_g' }));
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === false),
    'refund (g): binder-only full refund -- binder flag off');
  ok(typeof body.warning === 'string' && body.warning.includes('refund_binder_removed'),
    'refund (g): binder buyer email attempted (SKIPPED note names the template)');
}
{
  // (h) Package + binder cart, full refund, FALLBACK route (the
  // live dahlia shape: no invoice on the charge): the package tail
  // runs AND the binder line unwinds beside it.
  const cartSub = { id: 'sub_h', customer: CUS.A, created: 100, status: 'active', latest_invoice: 'inv_h',
    items: { data: [
      { id: 'si_h1', price: { id: PKG1, unit_amount: 2900 }, quantity: 1 },
      { id: 'si_h2', price: { id: BINDER20P, unit_amount: 2000 }, quantity: 1 },
    ] } };
  stripeData.subsByCustomer[CUS.A] = [cartSub];
  stripeData.subsById['sub_h'] = cartSub;
  stripeData.invoices['inv_h'] = { id: 'inv_h', charge: 'ch_h', subscription: 'sub_h' };
  db.subs['sub_h'] = { user_id: U.A, stripe_subscription_id: 'sub_h' };
  const before = db.profilePatches.length;
  const res = await send(refundCharge('ch_h', 'A', 4900, 4900));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_training_included === false && p.body.title22_package === null),
    'refund (h): cart refund -- package tail ran (training off, package cleared)');
  ok(patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === false),
    'refund (h): cart refund -- binder line unwound beside the package');
}
{
  // (i) Binder + staff full refund, invoice route: both flags off.
  stripeData.invoices['inv_i'] = { id: 'inv_i', subscription: 'sub_i', customer: CUS.A, customer_email: EMAIL.A,
    lines: { data: [{ price: { id: BINDER30P }, amount: 3000 }, { price: { id: STAFF5P }, amount: 500 }] } };
  stripeData.subsById['sub_i'] = { id: 'sub_i', status: 'active',
    items: { data: [
      { id: 'si_i1', price: { id: BINDER30P, unit_amount: 3000 }, quantity: 1 },
      { id: 'si_i2', price: { id: STAFF5P, unit_amount: 500 }, quantity: 1 },
    ] } };
  db.subs['sub_i'] = { user_id: U.A, stripe_subscription_id: 'sub_i' };
  const before = db.profilePatches.length;
  const res = await send(refundCharge('ch_i', 'A', 3500, 3500, { invoice: 'inv_i' }));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === false)
    && patchesSince(before).some(p => p.userId === U.A && p.body.title22_staff_addon === false),
    'refund (i): binder+staff refund -- both flags off');
}
{
  // (j) Partial refund equal to the binder line only: binder off,
  // staff untouched.
  const before = db.profilePatches.length;
  const res = await send(refundCharge('ch_j', 'A', 3500, 3000, { invoice: 'inv_i' }));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.A && p.body.title22_binder_addon === false)
    && !patchesSince(before).some(p => 'title22_staff_addon' in p.body),
    'refund (j): partial = binder line -- binder off, staff untouched');
}
{
  // (k) Partial refund matching no line: nothing unwinds.
  const before = db.profilePatches.length;
  const res = await send(refundCharge('ch_k', 'A', 3500, 1200, { invoice: 'inv_i' }));
  ok(res.status === 200 && patchesSince(before).length === 0,
    'refund (k): partial matching no line -- no action');
}
{
  // (l) Binder-only full refund, FALLBACK route: the extras pick
  // finds the binder subscription the involved-reading cannot see.
  const bSub = { id: 'sub_l', customer: CUS.B, created: 50, status: 'active', latest_invoice: 'inv_l',
    items: { data: [{ id: 'si_l1', price: { id: BINDER30P, unit_amount: 3000 }, quantity: 1 }] } };
  stripeData.subsByCustomer[CUS.B] = [bSub];
  stripeData.subsById['sub_l'] = bSub;
  stripeData.invoices['inv_l'] = { id: 'inv_l', charge: 'ch_l', subscription: 'sub_l' };
  db.subs['sub_l'] = { user_id: U.B, stripe_subscription_id: 'sub_l' };
  const before = db.profilePatches.length;
  const res = await send(refundCharge('ch_l', 'B', 3000, 3000));
  ok(res.status === 200 && patchesSince(before).some(p => p.userId === U.B && p.body.title22_binder_addon === false),
    'refund (l): binder-only refund, fallback route -- binder flag off');
}

// ---------- Roster sync (2026-12-01): the /roster-sync route ----------
// The per-resident line's quantity must track the roster (SYNC-SPEC).
// This section installs its own augmented stub — corner state reads,
// Stripe subscription reads/updates, and the Supabase reads the base
// stub does not model (subscriptions by user, checkout_sessions by
// account, agreements with facility_id, the audit log) — and restores
// the original afterwards, exactly like the refund section above.
// No real subscription is ever touched: every Stripe object below is
// invented, and the corner is a fixture keyed by facility id.
const PERRES = CHECKOUT_PRICES.binderPerResident;
const rosterData = {
  corner: {},          // facility_id -> active resident count the corner serves
  cornerFail: new Set(),
  cornerCalls: [],     // { facility, active, auth }
  subsById: {},        // stripe subscription fixtures
  updates: [],         // { id, form } — every Stripe subscription POST
  auditRows: [],       // binder_roster_sync_log inserts
  auditFail: false,
};
const rosterOrigFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const method = init.method || 'GET';
  if (url.startsWith('https://s9xb7irxtl.execute-api.us-east-2.amazonaws.com/binder/state')) {
    const u = new URL(url);
    const fac = u.searchParams.get('facility');
    rosterData.cornerCalls.push({ facility: fac, active: u.searchParams.get('active'), auth: (init.headers && init.headers.Authorization) || '' });
    if (rosterData.cornerFail.has(fac)) return new Response('corner boom', { status: 500 });
    const n = rosterData.corner[fac] || 0;
    const residents = Array.from({ length: n }, (_, i) => ({ id: fac + '-r' + i }));
    return new Response(JSON.stringify({ residents, facility: {} }), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/binder_roster_sync_log')) {
    if (rosterData.auditFail) return new Response('boom', { status: 500 });
    rosterData.auditRows.push(JSON.parse(init.body));
    return new Response('', { status: 201 });
  }
  if (url.startsWith('https://db.example/rest/v1/subscriptions') && method === 'GET' && url.includes('user_id=eq.')) {
    const userId = eq(new URL(url).searchParams, 'user_id');
    const rows = Object.values(db.subs).filter(r => r.user_id === userId)
      .map(r => ({ stripe_subscription_id: r.stripe_subscription_id }));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/checkout_sessions') && method === 'GET') {
    const acct = eq(new URL(url).searchParams, 'account_id');
    const rows = db.checkoutSessions.filter(r => r.account_id === acct)
      .map(r => ({ stripe_subscription_id: r.stripe_subscription_id || null }));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/binder_agreements')) {
    const raw = new URL(url).searchParams.get('facility_id') || '';
    const ids = raw.startsWith('in.(') && raw.endsWith(')') ? raw.slice(4, -1).split(',').filter(Boolean) : [];
    const rows = ids.filter(id => db.agreements.has(id)).map(id => ({ facility_id: id }));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (url.startsWith('https://api.stripe.com/v1/subscriptions/') && method === 'POST') {
    const id = decodeURIComponent(url.split('/').pop().split('?')[0]);
    const form = new URLSearchParams(String(init.body || ''));
    rosterData.updates.push({ id, form });
    const sub = rosterData.subsById[id];
    if (sub) {
      for (const [k, v] of form.entries()) {
        const m = k.match(/^items\[(\d+)\]\[quantity\]$/);
        if (m) sub.items.data[Number(m[1])].quantity = Number(v);
      }
    }
    return new Response(JSON.stringify(sub || { id }), { status: 200 });
  }
  if (url.startsWith('https://api.stripe.com/v1/subscriptions/')) {
    const id = decodeURIComponent(url.split('/').pop().split('?')[0]);
    const sub = rosterData.subsById[id];
    return new Response(JSON.stringify(sub || {}), { status: sub ? 200 : 404 });
  }
  return rosterOrigFetch(url, init);
};
const rosterReq = (method, { token, body } = {}) => new Request('https://worker.example/roster-sync', {
  method,
  headers: {
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    'Content-Type': 'application/json',
    Origin: 'https://binder.title22.app',
  },
  body: body ? JSON.stringify(body) : undefined,
});
const perResSub = (id, quantity, status = 'active', extraItems = []) => ({
  id, status,
  items: { data: [...extraItems, { id: 'si_' + id, price: { id: PERRES }, quantity }] },
});
{ // GET probe — how a deployed route proves itself apart from the webhook 405.
  const res = await worker.fetch(rosterReq('GET', {}), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.ok === true && body.route === 'roster-sync',
    'roster-sync: GET probe answers 200');
}
{ // No token: refused before anything is read or written.
  const calls = rosterData.cornerCalls.length, ups = rosterData.updates.length;
  const res = await worker.fetch(rosterReq('POST', { body: { facility_id: 'fa1' } }), env);
  ok(res.status === 401 && rosterData.cornerCalls.length === calls && rosterData.updates.length === ups,
    'roster-sync: no sign-in — 401, corner and Stripe untouched');
}
{ // A body naming no home is a 400, not a silent no-op.
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-A', body: {} }), env);
  ok(res.status === 400, 'roster-sync: missing facility_id — 400');
}
{ // Another account's home: 403, and the corner is never even asked.
  const calls = rosterData.cornerCalls.length;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-A', body: { facility_id: 'fb0' } }), env);
  ok(res.status === 403 && rosterData.cornerCalls.length === calls,
    'roster-sync: a home on another account — 403, nothing read');
}
{ // Happy path, one home: 1 declared at purchase, 3 on the roster now.
  db.agreements.add('fa1');
  rosterData.corner['fa1'] = 3;
  db.subs['sub_r1'] = { user_id: U.A, stripe_subscription_id: 'sub_r1' };
  rosterData.subsById['sub_r1'] = perResSub('sub_r1', 1);
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-A', body: { facility_id: 'fa1' } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.synced === true && body.changed === true && body.quantity === 3 && body.previous_quantity === 1,
    'roster-sync: roster grew 1 -> 3, quantity follows');
  const up = rosterData.updates[rosterData.updates.length - 1];
  ok(up && up.id === 'sub_r1' && up.form.get('items[0][id]') === 'si_sub_r1'
    && up.form.get('items[0][quantity]') === '3' && up.form.get('proration_behavior') === 'none',
    'roster-sync: the Stripe write names the per-resident item, proration none');
  const row = rosterData.auditRows[rosterData.auditRows.length - 1];
  ok(row && row.account_id === U.A && row.facility_id === 'fa1' && row.old_quantity === 1 && row.new_quantity === 3
    && row.active_residents === 3 && row.source === 'trigger',
    'roster-sync: the change wrote its audit row (facility, old, new, source)');
  const call = rosterData.cornerCalls[rosterData.cornerCalls.length - 1];
  ok(call && call.facility === 'fa1' && call.active === '1' && call.auth === 'Bearer tok-A',
    'roster-sync: the corner was read active-only, with the owner token forwarded');
}
{ // Same roster again: no Stripe write, no audit row — a change is the
  // only thing either is for.
  const ups = rosterData.updates.length, rows = rosterData.auditRows.length;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-A', body: { facility_id: 'fa1' } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.synced === true && body.changed === false && body.quantity === 3
    && rosterData.updates.length === ups && rosterData.auditRows.length === rows,
    'roster-sync: quantity already true — no write, no audit row');
}
{ // The roster empties: the floor bills $5 for the home, never $0.
  rosterData.corner['fa1'] = 0;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-A', body: { facility_id: 'fa1' } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.changed === true && body.quantity === 1
    && rosterData.subsById['sub_r1'].items.data[0].quantity === 1,
    'roster-sync: empty roster — quantity floors at 1 per home');
}
{ // Multi-home: the line is the account's, so the count is the total
  // across the account's binder homes — and a home with no agreement
  // is not counted even though the corner holds a roster for it.
  db.agreements.add('fb0'); db.agreements.add('fb1');
  rosterData.corner['fb0'] = 2; rosterData.corner['fb1'] = 4; rosterData.corner['fb2'] = 9;
  db.subs['sub_r2'] = { user_id: U.B, stripe_subscription_id: 'sub_r2' };
  rosterData.subsById['sub_r2'] = perResSub('sub_r2', 1);
  const callsBefore = rosterData.cornerCalls.length;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-B', body: { facility_id: 'fb0' } }), env);
  const body = await res.json().catch(() => ({}));
  const called = rosterData.cornerCalls.slice(callsBefore).map(c => c.facility);
  ok(res.status === 200 && body.quantity === 6 && body.homes === 2 && body.active_residents === 6,
    'roster-sync: two binder homes — quantity is the total roster (2 + 4)');
  ok(!called.includes('fb2'), 'roster-sync: a home with no binder agreement is never counted');
  rosterData.corner['fb0'] = 0; rosterData.corner['fb1'] = 0;
  const res2 = await worker.fetch(rosterReq('POST', { token: 'tok-B', body: { facility_id: 'fb1' } }), env);
  const body2 = await res2.json().catch(() => ({}));
  ok(res2.status === 200 && body2.quantity === 2,
    'roster-sync: two empty homes — floor is one per home (2)');
}
{ // The flat guard: a $30 standalone subscription (Diko's shape, with
  // a staff line beside it) and a $20 with-package binder line are
  // never quantity-synced — the search finds no per-resident price.
  db.agreements.add('fc1');
  rosterData.corner['fc1'] = 5;
  db.subs['sub_r3'] = { user_id: U.C, stripe_subscription_id: 'sub_r3' };
  rosterData.subsById['sub_r3'] = { id: 'sub_r3', status: 'active', items: { data: [
    { id: 'si_r3a', price: { id: CHECKOUT_PRICES.binderStandalone }, quantity: 1 },
    { id: 'si_r3b', price: { id: CHECKOUT_PRICES.staffBundle }, quantity: 1 },
  ] } };
  const ups = rosterData.updates.length;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-C', body: { facility_id: 'fc1' } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.synced === false && body.reason === 'no-per-resident-line'
    && rosterData.updates.length === ups,
    'roster-sync: flat $30 + staff subscription — untouched, by construction');
  db.subs['sub_r4'] = { user_id: U.C, stripe_subscription_id: 'sub_r4' };
  rosterData.subsById['sub_r4'] = { id: 'sub_r4', status: 'active', items: { data: [
    { id: 'si_r4a', price: { id: PKG1 }, quantity: 1 },
    { id: 'si_r4b', price: { id: CHECKOUT_PRICES.binderWithPackage }, quantity: 2 },
  ] } };
  const res2 = await worker.fetch(rosterReq('POST', { token: 'tok-C', body: { facility_id: 'fc1' } }), env);
  const body2 = await res2.json().catch(() => ({}));
  ok(res2.status === 200 && body2.synced === false && rosterData.updates.length === ups,
    'roster-sync: package + $20 binder line — untouched');
}
{ // A corner read that fails aborts the sync whole: no partial count,
  // no Stripe write, no audit row.
  rosterData.cornerFail.add('fa1');
  const ups = rosterData.updates.length, rows = rosterData.auditRows.length;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-A', body: { facility_id: 'fa1' } }), env);
  ok(res.status === 502 && rosterData.updates.length === ups && rosterData.auditRows.length === rows,
    'roster-sync: corner unreadable — 502, nothing written');
  rosterData.cornerFail.delete('fa1');
}
{ // The audit table not yet migrated: the sync still lands (the audit
  // is traceability, not entitlement — recordCheckoutSession's rule).
  rosterData.corner['fa1'] = 4;
  rosterData.auditFail = true;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-A', body: { facility_id: 'fa1' } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.changed === true && body.quantity === 4
    && rosterData.subsById['sub_r1'].items.data[0].quantity === 4,
    'roster-sync: audit insert failing — the quantity still syncs');
  rosterData.auditFail = false;
}
{ // A canceled subscription carrying the line is skipped; the live
  // one is synced. (Both are candidates from the subscriptions table.)
  db.agreements.add('ff1');
  rosterData.corner['ff1'] = 2;
  db.subs['sub_f_dead'] = { user_id: U.F, stripe_subscription_id: 'sub_f_dead' };
  db.subs['sub_f_live'] = { user_id: U.F, stripe_subscription_id: 'sub_f_live' };
  rosterData.subsById['sub_f_dead'] = perResSub('sub_f_dead', 9, 'canceled');
  rosterData.subsById['sub_f_live'] = perResSub('sub_f_live', 1);
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-F', body: { facility_id: 'ff1' } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.quantity === 2
    && rosterData.subsById['sub_f_live'].items.data[0].quantity === 2
    && rosterData.subsById['sub_f_dead'].items.data[0].quantity === 9,
    'roster-sync: canceled subscription skipped, the live one synced');
}
{ // Resolution through the checkout_sessions ledger alone (no
  // subscriptions-table row), on a trialing subscription.
  db.agreements.add('fe0');
  rosterData.corner['fe0'] = 3;
  db.checkoutSessions.push({ account_id: U.E, stripe_session_id: 'cs_e1', stripe_subscription_id: 'sub_e1', state: 'completed' });
  rosterData.subsById['sub_e1'] = perResSub('sub_e1', 1, 'trialing');
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-E', body: { facility_id: 'fe0' } }), env);
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.changed === true && body.quantity === 3
    && rosterData.subsById['sub_e1'].items.data[0].quantity === 3,
    'roster-sync: subscription found through checkout_sessions, trialing syncs');
}
{ // Mixed cart: the per-resident item is items[1]; the write names
  // index 1 and leaves the package item alone.
  rosterData.corner['fc1'] = 5;
  delete db.subs['sub_r3']; delete db.subs['sub_r4'];
  db.subs['sub_r5'] = { user_id: U.C, stripe_subscription_id: 'sub_r5' };
  rosterData.subsById['sub_r5'] = { id: 'sub_r5', status: 'active', items: { data: [
    { id: 'si_r5a', price: { id: PKG1 }, quantity: 1 },
    { id: 'si_r5b', price: { id: PERRES }, quantity: 2 },
  ] } };
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-C', body: { facility_id: 'fc1' } }), env);
  const body = await res.json().catch(() => ({}));
  const up = rosterData.updates[rosterData.updates.length - 1];
  ok(res.status === 200 && body.quantity === 5 && up && up.form.get('items[1][id]') === 'si_r5b'
    && up.form.get('items[1][quantity]') === '5' && !up.form.get('items[0][quantity]'),
    'roster-sync: mixed cart — only the per-resident item is written');
}
{ // Practice homes never count (SYNC-SPEC guard, Dec 2, 2026): a home
  // signed FIRST and marked practice AFTER still holds a filed
  // agreement — the billing layer drops it before counting anyway.
  // fg1 carries no is_practice key at all (flag absent = counted as
  // before, today's behavior); fg-prac is flagged and signed.
  db.facilities[U.G] = [
    { id: 'fg1', capacity: 6, is_demo: false },
    { id: 'fg-prac', capacity: 6, is_demo: false, is_practice: true },
  ];
  db.agreements.add('fg1'); db.agreements.add('fg-prac');
  rosterData.corner['fg1'] = 2; rosterData.corner['fg-prac'] = 7;
  db.subs['sub_g1'] = { user_id: U.G, stripe_subscription_id: 'sub_g1' };
  rosterData.subsById['sub_g1'] = perResSub('sub_g1', 1);
  const callsBefore = rosterData.cornerCalls.length;
  const res = await worker.fetch(rosterReq('POST', { token: 'tok-G', body: { facility_id: 'fg1' } }), env);
  const body = await res.json().catch(() => ({}));
  const called = rosterData.cornerCalls.slice(callsBefore).map(c => c.facility);
  ok(res.status === 200 && body.quantity === 2 && body.homes === 1 && body.active_residents === 2,
    'roster-sync: signed practice home excluded — quantity is the real home roster only (2)');
  ok(!called.includes('fg-prac'),
    'roster-sync: the practice home roster is never even read');
  // The practice home as the account's ONLY signed home: no binder
  // homes at all, so nothing syncs and nothing is written — its 7
  // rehearsal residents move the quantity in neither direction.
  db.agreements.delete('fg1');
  const ups = rosterData.updates.length;
  const res2 = await worker.fetch(rosterReq('POST', { token: 'tok-G', body: { facility_id: 'fg-prac' } }), env);
  const body2 = await res2.json().catch(() => ({}));
  ok(res2.status === 200 && body2.synced === false && body2.reason === 'no-binder-homes'
    && rosterData.updates.length === ups,
    'roster-sync: practice home alone — no binder homes, nothing written');
  db.agreements.add('fg1');
  // An explicit is_practice: false counts exactly as before.
  db.facilities[U.G][0] = { id: 'fg1', capacity: 6, is_demo: false, is_practice: false };
  rosterData.corner['fg1'] = 3;
  const res3 = await worker.fetch(rosterReq('POST', { token: 'tok-G', body: { facility_id: 'fg1' } }), env);
  const body3 = await res3.json().catch(() => ({}));
  ok(res3.status === 200 && body3.quantity === 3 && body3.homes === 1,
    'roster-sync: is_practice false — counted as before');
}
globalThis.fetch = rosterOrigFetch;

console.log(fails ? `\n${fails} FAILURES` : '\nALL PASS');
process.exit(fails ? 1 : 0);
