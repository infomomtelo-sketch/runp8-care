// Title22 Stripe webhook.
//
// THIS IS WHAT IS DEPLOYED. Pushed 2026-09-07 with `wrangler deploy`, serving
// https://stripe-webhook.infomomtelo.workers.dev against the Stripe
// `memorable-wonder` destination. Before that the Worker was dashboard-only
// with no committed source; edit this file and redeploy, rather than pasting
// into the dashboard, or the two diverge again.
//
// What went wrong, and what this fixed:
//
// The old webhook mapped four live price IDs to a plan (starter, pro,
// specialist, agency) and wrote profiles.title22_*. The $29 Lite price was not
// in that map. So a Lite payment arrived, the webhook could not name a plan,
// and nothing was written — the customer stayed on "Free Trial" while their
// card was charged. PRICE_PLANS below is the fix.
//
// CLOSED since: this writes profiles and subscriptions, never `users`, and it
// turned out `public.users` does not exist at all — its migration was never
// run. welcomeIsPaid() no longer reads it; it resolves the entitlement from
// the two stores that are actually written. Do not add a users upsert here to
// "finish" this — a third store is what the note above was warning about.
//
// No npm dependencies, matching the other Workers here: the Stripe signature
// is verified with Web Crypto directly rather than pulling in the SDK, because
// this repo has no build step.

// Live price ID -> plan key. The four legacy IDs are from workers/README.md.
// Add the Lite and Multi-Home prices; a price that is not in this map is
// reported and ignored rather than silently dropped, which is the bug this
// file exists to fix.
// `facilities` and `name` are documentation, not authority: the entitlement a
// subscriber actually gets comes from TIER_LIMITS in index.html, and these
// mirror it so the two can be compared without opening both files. `plan` is
// the only field read at runtime, and it goes through normalisePlan() before
// it is written anywhere — which is why 'multi-home' is safe to write here
// even though the app is keyed on 'multi'. See PLAN_ALIASES below.
const PRICE_PLANS = {
  // The first $29 price. Eli, 2026-12-14: any paid $29 includes training, so
  // it carries the same fields as the $29 package below (a full refund then
  // swaps it to $9 records-only, and CTC's share is recorded on its invoices).
  'price_1UClAiAH9qPFLg89ln6eHAVa': { plan: 'lite',       facilities: 1,        name: 'Title22 Package — 1 Home (Tracking + Training)',     training: true, pkg: 'pkg1', portionCap: 20 },   // $29, prod_VDBXSXDdmtFrmh
  'price_1UDWroAH9qPFLg89kAs9h49C': { plan: 'multi-home', facilities: 5,        name: 'Title22 Multi-Home' },  // $79, prod_VDypF9WL2wmjGO

  // The training+tracking PACKAGES, added 2026-11-19 (bundle build). Same
  // plans as Lite / Multi-Home — a package subscriber's entitlement is the
  // tier they would have had — plus two package-only fields:
  //   training: true  — the subscription handler also stamps
  //                     profiles.title22_training_included, which is what
  //                     opens the CTC courses in the app with no separate
  //                     add-on checkout (build sheet Step 3).
  //   pkg / portionCap — which package this is, and the ceiling on the CTC
  //                     training portion inside it ($29 pkg <= $20,
  //                     $79 pkg <= $60, $139 pkg <= $100). portionCap is
  //                     read only by the invoice handler that writes the
  //                     CTC split ledger; pkg is ALSO written to
  //                     profiles.title22_package by the subscription
  //                     handler below (cap-fix, 2026-11-19).
  // `facilities` stays documentation-only, as everywhere above: pkg3 reads
  // Infinity because the app gate treats 6+ homes as uncapped in v1.
  'price_1UdhR6AH9qPFLg896m0ZBAaL': { plan: 'lite',       facilities: 1,        name: 'Title22 Package — 1 Home (Tracking + Training)',     training: true, pkg: 'pkg1', portionCap: 20 },   // $29, prod_Vf1… (Pkg 1)
  // Pkg2 price ID VERIFIED char-for-char 2026-11-19 from a zoomed Stripe
  // Events screenshot: price_1UdhZgAH9qPFLg89txlNvXye (24 chars after
  // "price_"). An earlier photo read dropped the "l" in "txlNvXye".
  'price_1UdhZgAH9qPFLg89txlNvXye':  { plan: 'multi-home', facilities: 5,        name: 'Title22 Package — 2–5 Homes (Tracking + Training)', training: true, pkg: 'pkg2', portionCap: 60 },   // $79, prod_Vf1cvvKRK5hdZ7
  'price_1UdhdFAH9qPFLg89Td1Fs556': { plan: 'multi-home', facilities: Infinity, name: 'Title22 Package — 6+ Homes (Tracking + Training)',  training: true, pkg: 'pkg3', portionCap: 100 },  // $139, prod_Vf1gRkzjojGwSm
  'price_1TkIKtAH9qPFLg89SEmENr5J': { plan: 'starter',    facilities: 1,        name: 'Title22 Starter' },     // legacy subs only
  'price_1TkILaAH9qPFLg8923rgvHHb': { plan: 'pro',        facilities: 5,        name: 'Title22 Pro' },         // $79, the old link Multi-Home was sold on
  'price_1TkIMaAH9qPFLg89SPFZH0aG': { plan: 'specialist', facilities: 5,        name: 'Title22 Specialist' },  // archived, legacy subs only
  'price_1TkINiAH9qPFLg89upIhpYTy': { plan: 'agency',     facilities: Infinity, name: 'Title22 Agency' },

  // NOT MAPPED, ON PURPOSE. The two Map bundles — Lite + Map $99
  // (price_1UEHzFAH9qPFLg89BoNbAPm9) and Multi-Home + Map $149
  // (price_1UEIVpAH9qPFLg89qOs5pvRg), both created 2026-09-11 — belong to a
  // DIFFERENT BUILD, not to Title22. Eli confirmed that on 2026-09-14.
  //
  // They are listed here so nobody has to rediscover them, and so nobody adds
  // them as a "missing price" the next time a 422 shows up in the delivery log.
  // Mapping them would be the opposite of the bug this file exists to fix: it
  // would hand a Title22 account to somebody who bought a different product.
  //
  // They still reach this Worker, because the Stripe account is shared across
  // several businesses and a webhook endpoint subscribes to event TYPES, not to
  // products. So do expect 422s from them, and from Postpilots, Rekey Locks and
  // the rest of the 85 products on that account. See the note on the 422 branch
  // below: a delivery log with permanent expected red in it is a log nobody
  // reads, which is exactly how the 2026-09-13 outage survived four days.
};

// Product ID -> plan. The SECOND way to name a tier, and it exists because the
// first way failed in the stupidest possible manner.
//
// On 2026-09-13 a live $29 Lite subscription was refused with
// "Unmapped price: price_1UCIA?AH9qPFLg89?n6eHAVa". The price on the
// subscription did not byte-match the key in PRICE_PLANS, and the two
// characters in question are the ones a human cannot tell apart: capital I,
// lowercase l, and lowercase i render nearly identically in the dashboard's
// font. Somebody transcribed that ID by eye, and one hand-copied string was
// the only thing standing between a payment and an account.
//
// A product ID is a second, independent hand-copied string. That is the whole
// point: both being wrong is far less likely than one being wrong, and if both
// ARE wrong the 422 below now prints what Stripe actually sent, so the next
// person fixes it from the delivery log in one look instead of four days.
//
// Only the two sellable tiers are here. The legacy products are not, and do
// not need to be — nothing new is sold on them, and an existing subscriber's
// renewal still resolves on its price ID as it always has.
const PRODUCT_PLANS = {
  'prod_VDBXSXDdmtFrmh': 'lite',        // $29 Title22 Lite
  'prod_VDypF9WL2wmjGO': 'multi-home',  // $79 Title22 Multi-Home
};

// The Staff Training Add-On tiers (CTC agreement, Exhibit A), added
// 2026-11-22. These are NOT plans, and that is why they live in their own
// maps instead of PRICE_PLANS: planFromSubscription() reads PRICE_PLANS,
// and anything in there is one careless edit away from being granted as
// a plan. An add-on purchase stamps profiles.title22_training_included
// and NOTHING else — never title22_plan, never title22_package.
//
// Four separate PRODUCTS, one per tier — Eli built them that way in the
// Stripe dashboard on 2026-10-26, rather than one product with four
// prices. All eight IDs below were verified by a Stripe API read that
// same day and recorded in title22-outreach/tello-staff-addon.md — they
// were NOT transcribed from a dashboard screenshot (see the note above
// PRICE_PLANS for what that cost in Sept 2026). The product IDs are kept
// beside the prices for the same reason PRODUCT_PLANS exists: a second,
// independent identifier, so a re-priced tier can still be recognised.
const ADDON_TIERS = {
  small:  { beds: '1-6',   price: '$20/month',  product: 'prod_VW2LAPNkGSyH8B' },  // Staff Training Add-On - Small
  medium: { beds: '7-15',  price: '$35/month',  product: 'prod_VW2PY0Em88j6mF' },  // Staff Training Add-On - Medium
  large:  { beds: '16-49', price: '$60/month',  product: 'prod_VW2Pgm2KXmyZUe' },  // Staff Training Add-On - Large
  xl:     { beds: '50+',   price: '$100/month', product: 'prod_VW2QvONT7rp39Y' },  // Staff Training Add-On - Extra Large
};
const ADDON_PRICES = {
  'price_1UV0GvAH9qPFLg89xaIcDW3j': 'small',   // $20/mo, prod_VW2LAPNkGSyH8B
  'price_1UV0KKAH9qPFLg89zmjAtjfa': 'medium',  // $35/mo, prod_VW2PY0Em88j6mF
  'price_1UV0KzAH9qPFLg89c8oG81U7': 'large',   // $60/mo, prod_VW2Pgm2KXmyZUe
  'price_1UV0LXAH9qPFLg89talQ2iGg': 'xl',      // $100/mo, prod_VW2QvONT7rp39Y
};
const ADDON_PRODUCTS = Object.fromEntries(
  Object.entries(ADDON_TIERS).map(([tier, info]) => [info.product, tier])
);

// The Resident Binder Add-On prices (MAR + ADL + resident binders).
// Filled Nov 26, 2026, when Eli created the Resident Binder product in
// Stripe with its two prices. agreementAddonFromSubscription below
// recognises binder subscriptions by these price IDs; the subscription
// metadata (product_kind=binder_addon) remains the fallback signal, and
// the guard branch in the subscription handler is the defence in depth
// behind Eli's rule — NO signed agreement, NO add-on activation.
const AGREEMENT_ADDON_PRICES = {
  'price_1Ug6wxAH9qPFLg89CFw5tymd': 'with-package',  // $20/mo per home with a Title22 package
  'price_1Ug6z2AH9qPFLg8916PYrvMJ': 'standalone',    // $30/mo per home on its own
  'price_1UhGJDAH9qPFLg89wVJ3Zryu': 'per-resident', // $5/mo per resident on its own — created in Stripe Nov 29, 2026
};

// The Tello Staff Add-On price (one-checkout prep, 2026-11-25). Tello
// Staff has been sold since 2026-11-07 on its own Payment Link
// (buy.stripe.com/5kQ00ieqC6p0g2fbfUg360v — the link the app's Billing
// button opens), but its price was never in any map here, so a Tello
// Staff subscription event fell through to the plan path and was
// refused 422 as unmapped. A staff purchase stamps
// profiles.title22_staff_addon and NOTHING else — never a plan, never
// a package, never the training flag. The column is added by
// migrations/2026-11-25_title22_checkout_sessions.sql; until that
// migration runs, the staff stamp's PATCH fails on its own (the
// handlers below always patch the staff flag separately, so a missing
// column can never poison another component's stamp).
const STAFF_PRICES = {
  'price_1UZHsXAH9qPFLg89SZaz4ISX': 'regular',  // $10/mo per home, Tello Staff
  'price_1Ug73VAH9qPFLg894objAdv5': 'bundle',   // $5/mo per home with the Resident Binder — created in Stripe Nov 26, 2026
};

// --- One checkout: the cart price map (2026-11-25, build list steps 5 + 9) ---
//
// The single place that names every price the /checkout route below
// may sell. Packages and training tiers are the SAME IDs as
// PRICE_PLANS / ADDON_PRICES above — the maps must agree, and the test
// suite checks that they do. Three slots are EMPTY, on purpose: the
// Resident Binder prices ($20 with a package / $30 standalone) and the
// $5 Tello Staff bundle price do not exist in Stripe yet. Eli creates
// them (build list steps 1-2); their IDs go here — copied from the
// Stripe page that created them, never typed from memory — and
// T22_CART_PRICE_READY in index.html flips in the same commit. While
// a slot is empty, computeCheckoutLines() refuses any cart containing
// that line BY NAME: the line is never silently dropped, and nothing
// is charged for a cart that cannot be priced whole.
const CHECKOUT_PRICES = {
  pkg1: 'price_1UdhR6AH9qPFLg896m0ZBAaL',   // $29/mo — same ID as PRICE_PLANS
  pkg2: 'price_1UdhZgAH9qPFLg89txlNvXye',   // $79/mo — verified 2026-11-19, see PRICE_PLANS
  pkg3: 'price_1UdhdFAH9qPFLg89Td1Fs556',   // $139/mo — same ID as PRICE_PLANS
  training: {
    small: 'price_1UV0GvAH9qPFLg89xaIcDW3j',   // $20/mo — same IDs as ADDON_PRICES
    medium: 'price_1UV0KKAH9qPFLg89zmjAtjfa',  // $35/mo
    large: 'price_1UV0KzAH9qPFLg89c8oG81U7',   // $60/mo
    xl: 'price_1UV0LXAH9qPFLg89talQ2iGg',      // $100/mo
  },
  binderWithPackage: 'price_1Ug6wxAH9qPFLg89CFw5tymd',  // RETIRED Dec 9, 2026 (Eli): the $20/mo-per-home package price is gone — first 2 residents free in each home, then $5/resident. Price kept in Stripe, unused; do not delete.
  binderStandalone: 'price_1Ug6z2AH9qPFLg8916PYrvMJ',   // Resident Binder $30/mo per home — created in Stripe Nov 26, 2026
  binderPerResident: 'price_1UhGJDAH9qPFLg89wVJ3Zryu',   // Resident Binder $5/mo per resident — created in Stripe Nov 29, 2026
  staffRegular: 'price_1UZHsXAH9qPFLg89SZaz4ISX',  // $10/mo per home — STAFF_PRICES above
  staffBundle: 'price_1Ug73VAH9qPFLg894objAdv5',        // Tello Staff $5/mo per home with the binder — created in Stripe Nov 26, 2026
};

// Buyer-facing names for the unpriced refusals: they name the thing in
// the cart, not the map slot it would have come from.
const CHECKOUT_LINE_NAMES = {
  binderWithPackage: 'Resident Binder',
  binderStandalone: 'Resident Binder',
  binderPerResident: 'Resident Binder',
  staffBundle: 'Tello Staff at the $5 binder price',
};

// Pure: a cart + the account's state -> the Stripe line items, or the
// reasons this cart cannot be checked out. The /checkout route is a
// thin shell over this; the test suite drives it directly. Prices are
// COMPUTED here, never taken from the client: the binder is always
// $5/resident (Eli, Dec 9, 2026 — the first 2 residents in each home
// are free, then $5 per resident; the quantity is the BILLABLE count,
// max(0, declared residents − 2 per binder home), floored at one
// resident per home before the free allowance; the roster sync keeps
// it true after purchase). The $20/home package price is gone. Staff
// is $5/home when the binder is in the cart or already on the
// account, $10/home otherwise (FLOW.md §1 — "binder present", the
// same reading for both).
//
// cart:    { package: 'pkg1'|'pkg2'|'pkg3'|null,
//            trainingTier: 'small'|'medium'|'large'|'xl'|null,
//            binderHomes: int >= 0, staffHomes: int >= 0,
//            binderResidents: int >= 0 }
// account: { packageOnAccount, trainingIncluded, binderOnAccount,
//            staffOnAccount, agreementFiled, packageAgreementFiled }
//            (all booleans; the two agreement flags are the two doors —
//            binder_agreements for the binder line,
//            title22_package_agreements for a package line)
function computeCheckoutLines(cart, account) {
  const errors = [];
  const unpriced = [];
  const items = [];
  // True when the cart held a binder line that priced to $0 (first 2
  // free, agreement filed): the empty-cart guard below names the free
  // path for that cart instead of "your cart is empty".
  let binderFree = false;
  if (cart.package) {
    if (account.packageOnAccount) {
      errors.push('Your account already has a Title22 package — it stays as it is, and the cart cannot sell you a second one.');
    } else if (!account.packageAgreementFiled) {
      // The package agreement door (Eli, Nov 25, 2026): every package,
      // when selected, requires its signed agreement before checkout —
      // the same rule as the binder's door, enforced here as well as
      // in the panel, so the two can never disagree.
      errors.push('The Title22 package needs its signed agreement first — sign the Title22 Package Agreement in Billing, then come back to your checkout.');
    } else {
      items.push({ price: CHECKOUT_PRICES[cart.package], quantity: 1, kind: 'package' });
    }
  }
  if (cart.trainingTier) {
    if (cart.package || account.packageOnAccount) {
      errors.push('Training is already inside your package — the cart cannot charge for it twice.');
    } else if (account.trainingIncluded) {
      errors.push('Staff training is already on for your account.');
    } else {
      items.push({ price: CHECKOUT_PRICES.training[cart.trainingTier], quantity: 1, kind: 'training' });
    }
  }
  if (cart.binderHomes > 0) {
    if (account.binderOnAccount) {
      errors.push('The Resident Binder is already on for your account.');
    } else if (!account.agreementFiled) {
      errors.push('The Resident Binder needs the signed agreement first — sign it in Billing, then come back to your checkout.');
    } else {
      // One price, one rule (Eli, Dec 9, 2026): always the per-resident
      // price, package or not. The first 2 residents in each home are
      // free, so the quantity is the billable count — never less than
      // one resident per home, minus 2 per home, floored at zero.
      // A billable count of 0 sends NO binder line to Checkout:
      // Stripe Checkout takes only positive quantities, so a quantity-0
      // line would fail the whole session. A $0-only cart therefore
      // reaches the empty-cart guard below, which names the free path
      // instead of "your cart is empty". The free tier opens through
      // the /binder-free-open route (agreement alone, no Stripe item):
      // the app calls it when the agreement is signed and when the
      // binder door renders signed-but-not-subscribed, and the roster
      // sync adds the billing line when the roster first passes 2.
      if (!CHECKOUT_PRICES.binderPerResident) {
        unpriced.push(CHECKOUT_LINE_NAMES.binderPerResident);
      } else {
        const billable = Math.max(0, Math.max(cart.binderResidents || 0, cart.binderHomes) - 2 * cart.binderHomes);
        if (billable > 0) items.push({ price: CHECKOUT_PRICES.binderPerResident, quantity: billable, kind: 'binder' });
        else binderFree = true;
      }
    }
  }
  if (cart.staffHomes > 0) {
    if (account.staffOnAccount) {
      errors.push('Tello Staff is already on for your account.');
    } else {
      const slot = (cart.binderHomes > 0 || account.binderOnAccount) ? 'staffBundle' : 'staffRegular';
      if (!CHECKOUT_PRICES[slot]) unpriced.push(CHECKOUT_LINE_NAMES[slot]);
      else items.push({ price: CHECKOUT_PRICES[slot], quantity: cart.staffHomes, kind: 'staff' });
    }
  }
  if (!items.length && !errors.length && !unpriced.length) {
    if (binderFree) errors.push('MAR + ADL is free for your first 2 residents in each home — it opens on your signed agreement. Nothing to check out.');
    else errors.push('Your cart is empty.');
  }
  return { items, errors, unpriced };
}

// The cart arrives from the browser, so its shape is validated before
// any of it is trusted: package and tier against whitelists, home
// counts as whole numbers in a sane range. Anything else is refused
// whole — a half-read cart is how a buyer gets charged for the wrong
// thing.
function normaliseCheckoutCart(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pkg = raw.package == null ? null : raw.package;
  if (pkg !== null && !['pkg1', 'pkg2', 'pkg3'].includes(pkg)) return null;
  const tier = raw.trainingTier == null ? null : raw.trainingTier;
  if (tier !== null && !['small', 'medium', 'large', 'xl'].includes(tier)) return null;
  const homes = v => (Number.isInteger(v) && v >= 0 && v <= 50) ? v : null;
  const binderHomes = homes(raw.binderHomes == null ? 0 : raw.binderHomes);
  const staffHomes = homes(raw.staffHomes == null ? 0 : raw.staffHomes);
  const binderResidents = (Number.isInteger(raw.binderResidents) && raw.binderResidents >= 0 && raw.binderResidents <= 500) ? raw.binderResidents : (raw.binderResidents == null ? 0 : null);
  if (binderHomes === null || staffHomes === null || binderResidents === null) return null;
  return { package: pkg, trainingTier: tier, binderHomes, staffHomes, binderResidents };
}

// The plan keys the app actually understands. index.html's TIER_LIMITS and
// T22_PAID are keyed on exactly these, so a plan written here that is not in
// this list is worse than writing nothing: T22_PAID would not match it, so the
// subscriber reads as unpaid, and TIER_LIMITS would miss too, dropping them to
// the {facilities:1, ai:false} default — no Tello, one facility, on a plan
// they are being billed $79 for.
const KNOWN_PLANS = ['lite', 'multi', 'starter', 'pro', 'specialist', 'agency', 'edu'];

// Multi-Home is 'multi' in the app and "Multi-Home" everywhere a human writes
// it, including a Payment Link's metadata. Fold the spellings before they are
// written rather than teaching the app a second key for one tier.
const PLAN_ALIASES = {
  'multi-home': 'multi',
  'multi_home': 'multi',
  'multihome': 'multi',
  'multi home': 'multi',
};

function normalisePlan(raw) {
  if (!raw) return null;
  const k = String(raw).trim().toLowerCase();
  const plan = PLAN_ALIASES[k] || k;
  return KNOWN_PLANS.includes(plan) ? plan : null;
}

const enc = new TextEncoder();

// Stripe's signature scheme: the header is `t=<unix>,v1=<hex hmac>`, and the
// signed payload is `<t>.<raw body>`. The raw body matters — parse it only
// after this passes.
async function verifyStripe(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(
    sigHeader.split(',').map(p => p.split('=').map(x => x.trim()))
  );
  const t = parts.t, v1 = parts.v1;
  if (!t || !v1) return false;
  // Reject anything older than five minutes: without this a captured request
  // can be replayed forever.
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${rawBody}`));
  const expected = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
  // Constant-time compare.
  if (expected.length !== v1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}

function sbHeaders(env) {
  return {
    'apikey': env.SUPABASE_SERVICE_KEY,
    'Authorization': 'Bearer ' + env.SUPABASE_SERVICE_KEY,
    'Content-Type': 'application/json',
  };
}

// PATCH profiles by id. The webhook writes ONLY title22_* columns, as the
// README requires — nothing else on that row is ours to touch.
async function patchProfile(env, userId, patch) {
  // return=representation, not minimal, because a PATCH that matches no row is
  // a 200 with an empty body — it succeeds and writes nothing. That is the
  // case for anyone who paid before they had an account, and it is silent:
  // profiles never learns the plan, the app stamps them 'trial' on first
  // login, and they read as "Free Trial" having been charged. The app now
  // recovers from it on its own (planToStamp in index.html), but it should be
  // visible in the Worker tail rather than inferred from a support email.
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`,
    { method: 'PATCH', headers: { ...sbHeaders(env), 'Prefer': 'return=representation' }, body: JSON.stringify(patch) }
  );
  if (!res.ok) {
    console.error('patchProfile failed: HTTP', res.status, 'user', userId, (await res.text().catch(() => '')).slice(0, 300));
    return false;
  }
  const rows = await res.json().catch(() => null);
  if (Array.isArray(rows) && rows.length === 0) {
    console.error('patchProfile matched no profiles row for user', userId, '- plan not recorded on profiles');
  }
  return true;
}

// public.subscriptions is a second store, and the two disagreed for months
// because only profiles was ever written. Keep it current as well, so a row
// there can be trusted: the app treats a row with no current_period_end as
// unverifiable precisely because of that history.
async function upsertSubscription(env, row) {
  const q = `${env.SUPABASE_URL}/rest/v1/subscriptions?stripe_subscription_id=eq.${encodeURIComponent(row.stripe_subscription_id)}`;
  const patch = await fetch(q, {
    method: 'PATCH',
    headers: { ...sbHeaders(env), 'Prefer': 'return=representation' },
    body: JSON.stringify(row),
  });
  if (patch.ok) {
    const updated = await patch.json().catch(() => []);
    if (updated && updated.length) return true;
  }
  const insert = await fetch(`${env.SUPABASE_URL}/rest/v1/subscriptions`, {
    method: 'POST',
    headers: { ...sbHeaders(env), 'Prefer': 'return=minimal' },
    body: JSON.stringify(row),
  });
  if (insert.ok) return true;
  const why = (await insert.text().catch(() => '')).slice(0, 300);
  // Stripe sends the checkout and subscription events at nearly the same
  // moment. If the other one created the row between our PATCH and our
  // INSERT, the INSERT is refused — so PATCH once more before giving up.
  const again = await fetch(q, {
    method: 'PATCH',
    headers: { ...sbHeaders(env), 'Prefer': 'return=representation' },
    body: JSON.stringify(row),
  });
  if (again.ok) {
    const rows = await again.json().catch(() => []);
    if (rows && rows.length) return true;
  }
  // The table holds ONE row per user (unique index subscriptions_user_id_key),
  // so someone who has subscribed before cannot get a second row: their old
  // one has to be taken over. Until 2026-12-10 this insert failed unnoticed
  // and the new subscription was never recorded.
  const mine = `${env.SUPABASE_URL}/rest/v1/subscriptions?user_id=eq.${encodeURIComponent(row.user_id)}`;
  const found = await fetch(mine + '&select=plan,status,current_period_end&limit=1', { headers: sbHeaders(env) });
  const current = found.ok ? (await found.json().catch(() => []))[0] : null;
  if (current) {
    // Leave the row alone when this write is less than what is already there:
    // a cancelled subscription's late event, or an add-on / checkout write
    // (no plan) arriving over a plan that is still running.
    if (!isLive(row.status)) return true;
    const running = current.plan && isLive(current.status) &&
      (!current.current_period_end || new Date(current.current_period_end).getTime() > Date.now());
    if (!row.plan && running) return true;
    const taken = await fetch(mine, {
      method: 'PATCH',
      headers: { ...sbHeaders(env), 'Prefer': 'return=representation' },
      // The old subscription's plan and end date must not carry over.
      body: JSON.stringify({ plan: null, current_period_end: null, ...row }),
    });
    if (taken.ok) {
      const rows = await taken.json().catch(() => []);
      if (rows && rows.length) return true;
    }
  }
  console.error('upsertSubscription failed: HTTP', insert.status, row.stripe_subscription_id, why);
  return false;
}

function isLive(status) {
  return status === 'active' || status === 'trialing';
}

// A paid plan that did not save is not a success. A 2xx tells Stripe the
// event is done and it is never sent again; a 500 makes Stripe retry for
// about three days and shows the delivery red.
function saveFailed(profileOk, subscriptionOk, subscriptionId) {
  const failed = [!profileOk && 'profiles', !subscriptionOk && 'subscriptions'].filter(Boolean).join(' and ');
  return new Response(
    'Could not save to ' + failed + ' for ' + subscriptionId + ' — will retry. See the Worker log for the database error.',
    { status: 500 }
  );
}

// Which account bought this subscription. A subscription event does not
// carry client_reference_id, and the payment email is not necessarily the
// account's email: on 2026-12-10 that mismatch put a test purchase's plan
// on a different account, because this event arrived before
// checkout.session.completed had written the row. So when there is no row
// yet, ask Stripe for the checkout session, which does say who was signed
// in. The payment email is only the answer when the session names nobody.
//
// Null means "retry later" (the caller answers 409). That includes a failed
// session lookup: guessing by email then is the bug this exists to stop.
async function resolveSubscriptionUser(env, { subscription, email }) {
  const fromRow = await resolveUserId(env, { subscriptionId: subscription.id });
  if (fromRow) return fromRow;
  const fromMetadata = subscription.metadata && subscription.metadata.account_id;
  if (fromMetadata) return fromMetadata;
  const res = await fetch(
    `https://api.stripe.com/v1/checkout/sessions?subscription=${encodeURIComponent(subscription.id)}&limit=1`,
    { headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY } }
  );
  if (!res.ok) {
    console.error('Checkout session lookup failed: HTTP', res.status, 'for subscription', subscription.id);
    return null;
  }
  const list = await res.json().catch(() => null);
  if (!list) return null;
  const session = list.data && list.data[0];
  if (session) {
    const signedIn = session.client_reference_id || (session.metadata && session.metadata.account_id);
    if (signedIn) return signedIn;
    const accountEmail = checkoutAccountEmail(session);
    const byAccountEmail = accountEmail && await resolveUserId(env, { email: accountEmail });
    if (byAccountEmail) return byAccountEmail;
  }
  return resolveUserId(env, { email });
}

// A subscription event carries a customer, not a Supabase user. Three ways to
// get back to one, in order of reliability:
//   1. an existing subscriptions row for this stripe_subscription_id
//   2. the checkout session's client_reference_id — index.html's openStripe
//      sets it to currentUser.id on every payment link
//   3. the customer's email, looked up through the GoTrue admin API
async function resolveUserId(env, { subscriptionId, clientReferenceId, email }) {
  if (clientReferenceId) return clientReferenceId;
  if (subscriptionId) {
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/subscriptions?stripe_subscription_id=eq.${encodeURIComponent(subscriptionId)}&select=user_id&limit=1`,
      { headers: sbHeaders(env) }
    );
    if (res.ok) {
      const rows = await res.json().catch(() => []);
      if (rows && rows.length && rows[0].user_id) return rows[0].user_id;
    }
  }
  if (email) {
    const res = await fetch(
      `${env.SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}`,
      { headers: sbHeaders(env) }
    );
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      const users = body.users || [];
      const hit = users.find(u => (u.email || '').toLowerCase() === email.toLowerCase());
      if (hit) return hit.id;
    }
  }
  return null;
}

// The plan a subscriptions row already carries for this subscription,
// if a row exists. The refund handler's fallback redelivery route reads
// it (2026-11-23): after a swap, the subscription's items in Stripe
// name only the $9 records price, so the package it USED to be is
// recorded nowhere in Stripe — but the refund handler's own first pass
// upserted this row with the package's plan, and the plan is the one
// piece the idempotent tail still needs.
async function subscriptionRowPlan(env, subscriptionId) {
  if (!subscriptionId) return null;
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/subscriptions?stripe_subscription_id=eq.${encodeURIComponent(subscriptionId)}&select=plan&limit=1`,
    { headers: sbHeaders(env) }
  );
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  return (rows && rows.length && rows[0].plan) || null;
}

// The PRICE_PLANS entry (and its price id) for a package plan key — the
// inverse of the map, used only to rebuild a refunded package's tier
// from the plan its subscriptions row kept. Two packages share the
// 'multi' plan (pkg2, pkg3) and the row cannot tell them apart; the
// first in map order wins, which can misname the package in a re-asked
// email's payload. A re-ask happens only on redelivery, where the email
// Worker's claim has almost always already stopped the send — and the
// plan itself, the field the tail writes, is always right.
function packageTierForPlan(plan) {
  const want = normalisePlan(plan);
  if (!want) return null;
  for (const [priceId, t] of Object.entries(PRICE_PLANS)) {
    if (t.pkg && normalisePlan(t.plan) === want) return { tier: t, priceId };
  }
  return null;
}

// Retrieve a customer's email when the event does not carry one.
async function stripeCustomerEmail(env, customerId) {
  if (!customerId || !env.STRIPE_SECRET_KEY) return null;
  const res = await fetch(`https://api.stripe.com/v1/customers/${encodeURIComponent(customerId)}`, {
    headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!res.ok) return null;
  const c = await res.json().catch(() => ({}));
  return c.email || null;
}

// Retrieve a customer object (free-tier billing, Dec 9, 2026): the
// roster sync needs the customer's default payment method to decide
// whether a binder line may be added without a new checkout. Same
// shape as stripeCustomerEmail above; null when it cannot be read,
// which the caller treats as "no card on file", never as an error
// worth blocking the sync over.
async function stripeCustomer(env, customerId) {
  if (!customerId || !env.STRIPE_SECRET_KEY) return null;
  const res = await fetch(`https://api.stripe.com/v1/customers/${encodeURIComponent(customerId)}`, {
    headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

// Ask Stripe what a price actually is. Called ONLY when the price ID missed
// PRICE_PLANS, so the normal path costs nothing: no extra API call on a
// subscription whose price we already recognise.
//
// Two jobs. It can rescue the event, by reading the price's product and
// matching that instead. And whether or not it rescues anything, what it
// returns goes into the 422 body, so the delivery log names the real price,
// the real product and the real amount rather than only the string we failed
// to match.
async function stripePrice(env, priceId) {
  if (!priceId || !env.STRIPE_SECRET_KEY) return null;
  const res = await fetch(`https://api.stripe.com/v1/prices/${encodeURIComponent(priceId)}`, {
    headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

// Retrieve an invoice by ID. The charge.refunded handler (2026-11-23)
// starts from a charge, and the invoice is what names the subscription
// and — in its lines — what was actually paid for.
async function stripeInvoice(env, invoiceId) {
  if (!invoiceId || !env.STRIPE_SECRET_KEY) return null;
  const res = await fetch(`https://api.stripe.com/v1/invoices/${encodeURIComponent(invoiceId)}`, {
    headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

// Retrieve a subscription by ID — the refund handler needs the live
// object (its items carry the price being swapped away from), which the
// charge and invoice events do not embed.
async function stripeSubscription(env, subscriptionId) {
  if (!subscriptionId || !env.STRIPE_SECRET_KEY) return null;
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

// List a customer's subscriptions, every status. The charge.refunded
// handler's fallback route (2026-11-23) starts here: current-API charge
// objects carry no invoice id, so the refunded subscription has to be
// found from the customer outwards and recognised by its items — the
// same reading the subscription handler does. Returns the subscription
// array (possibly empty — that is a real answer: the customer has
// none), or null when the list could not be read at all.
async function stripeCustomerSubscriptions(env, customerId) {
  if (!customerId || !env.STRIPE_SECRET_KEY) return null;
  const res = await fetch(`https://api.stripe.com/v1/subscriptions?customer=${encodeURIComponent(customerId)}&status=all&limit=100`, {
    headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  return (body && Array.isArray(body.data)) ? body.data : null;
}

// The price id an invoice line was billed at, in any of the shapes the
// line has carried: classic lines name it at price.id (the shape every
// fixture in this repo was originally built on); current lines nest it
// at pricing.price_details.price; plan-era lines name the plan, whose
// id serves as the price id for the plans this file maps. First hit
// wins. The refund handler reads lines through this (2026-11-23)
// because the destination's pinned API version drifted the shape the
// same way it removed charge.invoice — a line read that knows only the
// classic shape recognises nothing, and says so nowhere.
function linePriceId(line) {
  if (!line) return null;
  if (line.price && line.price.id) return line.price.id;
  const pd = line.pricing && line.pricing.price_details;
  if (pd && pd.price) return typeof pd.price === 'string' ? pd.price : (pd.price.id || null);
  if (line.plan && line.plan.id) return line.plan.id;
  return null;
}

// Does this invoice name the given charge as one of its payments? The
// link lives in different places per API generation: classic invoices
// carry `charge` (and `payment_intent`) at the root; current invoices
// carry a payments list whose entries name a payment intent (and,
// expanded, its charge). Either naming counts. The refund handler's
// fallback route uses this to decide WHICH of a customer's
// subscriptions a refunded charge belongs to, when more than one
// candidate is involved.
function invoiceNamesCharge(inv, charge) {
  if (!inv || !charge || !charge.id) return false;
  if (inv.charge === charge.id) return true;
  const piOf = v => (typeof v === 'string' ? v : (v && v.id) || null);
  const chargePi = piOf(charge.payment_intent);
  if (chargePi && piOf(inv.payment_intent) === chargePi) return true;
  for (const p of (inv.payments && inv.payments.data) || []) {
    const pay = p && p.payment;
    if (!pay) continue;
    if (pay.charge === charge.id) return true;
    if (chargePi && piOf(pay.payment_intent) === chargePi) return true;
  }
  return false;
}

// Swap one item of a subscription to a different price (the refund rule,
// 2026-11-23): the subscription CONTINUES on the new price rather than
// ending. proration_behavior 'none' — the refund already settled the
// current cycle's money, so Stripe must not invent a proration on top of
// it; the new price first bites at the next renewal, which is exactly
// what the buyer email says. Returns the updated subscription, or null
// when Stripe refused — the caller degrades loudly, never silently.
async function stripeSwapSubscriptionPrice(env, sub, itemIndex, priceId) {
  if (!sub || !sub.id || !env.STRIPE_SECRET_KEY) return null;
  const item = ((sub.items && sub.items.data) || [])[itemIndex];
  if (!item || !item.id) return null;
  const form = new URLSearchParams();
  form.set(`items[${itemIndex}][id]`, item.id);
  form.set(`items[${itemIndex}][price]`, priceId);
  form.set('proration_behavior', 'none');
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(sub.id)}`, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

// Human-readable, for the 422 body: "$29.00/month".
function describePrice(price) {
  if (!price) return 'price could not be read from Stripe';
  const amount = typeof price.unit_amount === 'number'
    ? '$' + (price.unit_amount / 100).toFixed(2)
    : '(no unit_amount)';
  const interval = (price.recurring && price.recurring.interval) || 'one-time';
  const product = typeof price.product === 'string' ? price.product : (price.product && price.product.id) || '(none)';
  return `${amount}/${interval}, product ${product}`;
}

function planFromSubscription(sub) {
  const items = (sub.items && sub.items.data) || [];
  for (const it of items) {
    const priceId = it.price && it.price.id;
    const tier = priceId && PRICE_PLANS[priceId];
    // normalisePlan, not tier.plan raw: the map is written in the tier's
    // human name ('multi-home') and the app is keyed on 'multi'. It also means
    // a typo in the map is caught here — an unrecognised plan comes back null,
    // and the caller refuses the event with the price ID in the log rather
    // than writing a plan nothing matches.
    if (tier) return { plan: normalisePlan(tier.plan), priceId, tier };
  }
  // Metadata is the fallback for a Payment Link that carries plan=lite. It is
  // typed by hand in the Stripe dashboard, so it is normalised and checked
  // against KNOWN_PLANS rather than trusted: it used to be written through
  // verbatim, which means one Payment Link labelled plan=Multi-Home would have
  // put the string 'Multi-Home' in profiles.title22_plan and locked the
  // subscriber out of the tier they had just bought. An unrecognised value is
  // now null, which the caller already handles — it refuses the event loudly
  // with the price ID in the log, instead of writing a plan nothing matches.
  // Metadata is NOT returned as the plan, and that is the point of this
  // function's shape. It used to be, and doing so quietly disarmed the one
  // alarm that catches a mistyped price: a hand-typed plan=multi on the
  // Payment Link resolves the event, so the PRODUCT_PLANS rescue never runs,
  // never warns, and the map stays wrong forever. Which is exactly the bug
  // this whole file was rewritten for, re-entering by the back door of its
  // own fix.
  //
  // So the caller tries price -> product -> metadata, in falling order of how
  // far we trust the source, and says so out loud on both fallbacks.
  return {
    plan: null,
    priceId: items[0] && items[0].price && items[0].price.id,
    metaPlan: normalisePlan(sub.metadata && sub.metadata.plan),
  };
}

// Is this subscription a Staff Training Add-On purchase (2026-11-22)?
// Three signals, in falling order of how far we trust the source — the
// same discipline as planFromSubscription():
//   1. an item price in ADDON_PRICES. The map is the authority.
//   2. an item price whose PRODUCT is one of the four add-on products —
//      a tier that was re-priced in the dashboard. The purchase still
//      counts; the price map needs the new price added.
//   3. subscription metadata product_kind=ctc_addon (+ a known tier),
//      which the Payment Links stamp through subscription_data. It is
//      set by Stripe from the link's configuration, not typed per buyer
//      — the links were built from tools/setup-stripe-test.mjs's
//      paymentLinkParams, which sets exactly this metadata.
// Signals 2 and 3 come back with viaFallback set, and the caller is loud
// about them, exactly like the plan rescues: the purchase is granted, so
// nothing visibly breaks, and a silent success is how a wrong price map
// survives to the next customer. Returns null when this is not an
// add-on subscription at all.
function addonFromSubscription(sub) {
  const items = (sub.items && sub.items.data) || [];
  for (const it of items) {
    const priceId = it.price && it.price.id;
    const tier = priceId && ADDON_PRICES[priceId];
    if (tier) return { tier, priceId, viaFallback: null };
  }
  for (const it of items) {
    const p = it.price || {};
    const productId = typeof p.product === 'string' ? p.product : (p.product && p.product.id);
    const tier = productId && ADDON_PRODUCTS[productId];
    if (tier) return { tier, priceId: p.id || null, viaFallback: 'product' };
  }
  const md = sub.metadata || {};
  if (md.product_kind === 'ctc_addon' && ADDON_TIERS[md.tier]) {
    const first = items[0] && items[0].price;
    return { tier: md.tier, priceId: (first && first.id) || null, viaFallback: 'metadata' };
  }
  return null;
}

// Is this subscription a Resident Binder Add-On purchase? The mirror
// of addonFromSubscription(), with the same discipline — the price map
// is the authority, metadata is the fallback, and a fallback hit comes
// back with viaFallback named so the caller can be loud about it:
//   1. an item price in AGREEMENT_ADDON_PRICES. (Filled Nov 26, 2026
//      with the two Resident Binder prices Eli created in Stripe.)
//   2. subscription metadata product_kind=binder_addon, which the
//      future Payment Link will stamp through subscription_data,
//      exactly as the training links stamp ctc_addon.
// Returns null when this is not a binder add-on subscription at all.
function agreementAddonFromSubscription(sub) {
  const items = (sub.items && sub.items.data) || [];
  for (const it of items) {
    const priceId = it.price && it.price.id;
    if (priceId && Object.prototype.hasOwnProperty.call(AGREEMENT_ADDON_PRICES, priceId)) {
      return { priceId, viaFallback: null };
    }
  }
  const md = sub.metadata || {};
  if (md.product_kind === 'binder_addon') {
    const first = items[0] && items[0].price;
    return { priceId: (first && first.id) || null, viaFallback: 'metadata' };
  }
  return null;
}

// Is this subscription a Tello Staff Add-On purchase? Price map only,
// on purpose: a subscription's metadata is one bag shared by every
// line, so it cannot tag a single line the way the training and
// binder Payment Links tag their whole subscription — and the cart
// subscriptions this recognizer exists for are recognised by their
// prices. Returns { kind: 'regular'|'bundle', priceId } or null.
function staffFromSubscription(sub) {
  const items = (sub.items && sub.items.data) || [];
  for (const it of items) {
    const priceId = it.price && it.price.id;
    const kind = priceId && STAFF_PRICES[priceId];
    if (kind) return { kind, priceId };
  }
  return null;
}

// Has this account FILED a signed Resident Binder agreement? The
// agreement is signed inside the app and filed in public.binder_
// agreements, one row per facility. The check walks the account's
// facilities (facilities.user_id -> facilities.id) and asks whether
// ANY of them has an agreement row.
//
// FAIL CLOSED: any fetch error or non-OK response returns false. A
// lookup that cannot prove a signature must not activate the add-on —
// that is the whole rule. The failure is recoverable, not final: the
// next customer.subscription.updated redelivery re-runs this check,
// and the blocked branch's owner alert makes the block visible to a
// human in the meantime.
async function hasFiledBinderAgreement(env, userId) {
  try {
    const facRes = await fetch(
      `${env.SUPABASE_URL}/rest/v1/facilities?user_id=eq.${encodeURIComponent(userId)}&select=id`,
      { headers: sbHeaders(env) }
    );
    if (!facRes.ok) return false;
    const facRows = await facRes.json().catch(() => null);
    if (!Array.isArray(facRows) || !facRows.length) return false;
    const ids = facRows.map(f => f && f.id).filter(Boolean);
    if (!ids.length) return false;
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/binder_agreements?facility_id=in.(${encodeURIComponent(ids.join(','))})&select=id&limit=1`,
      { headers: sbHeaders(env) }
    );
    if (!res.ok) return false;
    const rows = await res.json().catch(() => null);
    return Array.isArray(rows) && rows.length > 0;
  } catch (e) {
    return false;
  }
}

// The package door's filed check — the exact mirror of
// hasFiledBinderAgreement against title22_package_agreements (the
// table arrives with migrations/2026-11-25_title22_package_agreements.sql).
// Fail-closed the same way: while the table is missing or unreadable
// this returns false and a package line cannot be checked out through
// the cart. The package payment links live today do not pass through
// here at all — this check serves only the cart's /checkout route.
async function hasFiledPackageAgreement(env, userId) {
  try {
    const facRes = await fetch(
      `${env.SUPABASE_URL}/rest/v1/facilities?user_id=eq.${encodeURIComponent(userId)}&select=id`,
      { headers: sbHeaders(env) }
    );
    if (!facRes.ok) return false;
    const facRows = await facRes.json().catch(() => null);
    if (!Array.isArray(facRows) || !facRows.length) return false;
    const ids = facRows.map(f => f && f.id).filter(Boolean);
    if (!ids.length) return false;
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/title22_package_agreements?facility_id=in.(${encodeURIComponent(ids.join(','))})&select=id&limit=1`,
      { headers: sbHeaders(env) }
    );
    if (!res.ok) return false;
    const rows = await res.json().catch(() => null);
    return Array.isArray(rows) && rows.length > 0;
  } catch (e) {
    return false;
  }
}

// Is this subscription sitting on the $9 RECORDS-ONLY price (2026-11-23)?
// That is the state Eli's refund rule leaves a package subscription in:
// the refund handler (charge.refunded, below) cancels the training and
// swaps the subscription to this price so it continues at $9. The swap
// itself fires a customer.subscription.updated carrying this price, and
// every later update for that subscription carries it too — so the
// subscription handler has to recognise it, or it refuses those events
// with the loud 422 below ("Unmapped price"): nothing would be written,
// but the delivery log would grow red rows and Stripe would keep
// retrying an event that can never resolve.
//
// The ID is read from env.RECORDS_ONLY_PRICE_ID — the same [vars] entry
// the refund handler swaps TO — so recognition and the swap can never
// disagree about which price is the records-only one. It is
// deliberately NOT in PRICE_PLANS, PRODUCT_PLANS or the ADDON_* maps:
// nothing is sold on this price (no Payment Link exists for it, so no
// checkout can ever stamp it as a purchase), and a PRICE_PLANS entry
// would hand planFromSubscription() a plan to stamp — the records-only
// state has no plan of its own. The buyer's profile keeps whatever plan
// it already had; only the training flag and the package are cleared,
// which is exactly the stamp the refund handler writes.
//
// EVERY item must be the records price. A subscription carrying it
// alongside another price is recognised by that other price instead —
// the purchasable price wins — because planFromSubscription() and
// addonFromSubscription() both scan all items and simply skip this one.
function recordsOnlyFromSubscription(env, sub) {
  const recordsPrice = String((env && env.RECORDS_ONLY_PRICE_ID) || '').trim();
  if (!recordsPrice) return null;
  const items = (sub.items && sub.items.data) || [];
  if (!items.length) return null;
  for (const it of items) {
    if (!it.price || it.price.id !== recordsPrice) return null;
  }
  return { priceId: recordsPrice };
}

// The "Title22 account email" a buyer typed at checkout. Payment Link
// custom fields live on the checkout SESSION only — subscription and
// invoice events never see them — shaped by Stripe as
// { key: 'title22_account_email', type: 'text', text: { value } }.
// The key is the one the add-on repo's tools/setup-stripe-test.mjs
// defines in CUSTOM_FIELDS, and the live links carry it as a required
// field. It exists because the address a buyer pays with is not
// necessarily the address their Title22 account is under.
function checkoutAccountEmail(session) {
  const fields = (session && session.custom_fields) || [];
  for (const f of fields) {
    if (f && f.key === 'title22_account_email') {
      const v = f.text && f.text.value;
      return typeof v === 'string' && v.trim() ? v.trim() : null;
    }
  }
  return null;
}

function isoOrNull(unixSeconds) {
  return unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null;
}

// Stripe's 2025-03-31 API version removed current_period_end from the
// subscription object and moved it onto the subscription's items. Reading only
// the root left every row this worker wrote carrying a null period end, which
// the app treats as unverifiable — so a real Lite subscriber fell through to
// profiles, and if the webhook's PATCH of profiles had matched no row (a
// customer who paid before they signed up), they read as "Free Trial" and kept
// reading that way through every refresh.
//
// Root first so an older API version keeps working unchanged, then the latest
// end across the items.
function periodEndOf(sub) {
  if (sub && sub.current_period_end) return isoOrNull(sub.current_period_end);
  const items = (sub && sub.items && sub.items.data) || [];
  let latest = null;
  for (const it of items) {
    if (it && it.current_period_end && (latest === null || it.current_period_end > latest)) {
      latest = it.current_period_end;
    }
  }
  return isoOrNull(latest);
}

// --- CTC auto-split ledger (packages only, added 2026-11-19) ---
//
// When a package invoice is paid, CTC's share of the training portion inside
// it is owed: 100% of the portion in the account's first paid month on that
// package, 50% after (the signed agreement's split). Rather than computing
// that by hand at statement time, the invoice handler below writes one row
// to public.ctc_split_ledger per paid package invoice, and the monthly
// statement is generated from those rows. The payout itself is unchanged —
// quarterly by ACH, per the agreement.

// The training portion is priced by licensed beds, on the tiers the CTC
// add-on has always used: $20 = 1-6 beds, $35 = 7-15, $60 = 16-49,
// $100 = 50+. Inside a package, the beds of all the account's homes are
// POOLED before the tier is read.
function portionForBeds(pooledBeds) {
  if (pooledBeds <= 6) return 20;
  if (pooledBeds <= 15) return 35;
  if (pooledBeds <= 49) return 60;
  return 100;
}

// The tier, with the package's ceiling applied on top: a $79 package never
// carries more than a $60 portion no matter how many beds pool into it,
// because the $100 XL portion lives only in the $139 package.
function cappedPortion(tier, pooledBeds) {
  return Math.min(portionForBeds(pooledBeds), tier.portionCap);
}

// Money in the ledger is DOLLARS, not Stripe cents: the rows feed a
// statement humans read, and the spec's math is in dollars ($20 portion,
// $9 kept). The split is computed on the GROSS amounts, the way the
// agreement's examples compute it — Stripe's processing fee is Title22's
// cost of taking the payment, not CTC's, so it is never deducted here.
// title22_keeps is what remains of the invoice after CTC's due.
function splitAmounts({ portion, firstPaidMonth, invoiceAmount }) {
  const round2 = n => Math.round(n * 100) / 100;
  const ctcDue = firstPaidMonth ? portion : round2(portion / 2);
  return { ctcDue, title22Keeps: round2(invoiceAmount - ctcDue) };
}

// The account's homes at invoice time. facilities.capacity is the licensed
// bed count the app's facility form collects; a home with no capacity
// recorded still counts as a home but contributes 0 beds. Demo/practice
// rows (is_demo) are not real homes and never count — counting the practice
// home's invented beds would inflate the portion CTC is owed on.
async function accountFacilities(env, userId) {
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/facilities?user_id=eq.${encodeURIComponent(userId)}&select=id,name,capacity,is_demo,is_practice`,
    { headers: sbHeaders(env) }
  );
  if (!res.ok) throw new Error('facilities read failed: HTTP ' + res.status);
  const rows = await res.json().catch(() => []);
  return (rows || []).filter(f => !f.is_demo);
}

async function ledgerSelect(env, query) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/ctc_split_ledger?${query}`, { headers: sbHeaders(env) });
  if (!res.ok) throw new Error('ctc_split_ledger read failed: HTTP ' + res.status);
  const rows = await res.json().catch(() => []);
  return rows || [];
}

// Idempotent by construction: invoice_id is UNIQUE in the table and the
// insert ignores a conflict, so a redelivered (or double-named) invoice
// event can never create a second row or double-count a split.
async function insertLedgerRow(env, row) {
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/ctc_split_ledger?on_conflict=invoice_id`,
    {
      method: 'POST',
      headers: { ...sbHeaders(env), 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify(row),
    }
  );
  if (!res.ok) throw new Error('ctc_split_ledger insert failed: HTTP ' + res.status);
}

// Write the ledger row for one invoice, if it is a paid package invoice.
// Returns a warning string when something a human must see went wrong, and
// null when the row was written or there was legitimately nothing to write.
// NEVER throws: this is reporting, not entitlement. The plan itself is
// written by the subscription events, so a ledger failure must not fail the
// delivery and must not touch activation — the caller surfaces the warning
// in the 200 body instead, where the delivery log will show it.
async function writeLedgerForInvoice(env, invoice) {
  try {
    const lines = (invoice.lines && invoice.lines.data) || [];
    let tier = null, priceId = null;
    for (const line of lines) {
      // Read through linePriceId(), the helper the refund handler
      // uses (2026-11-23): a classic-only read (line.price.id)
      // recognises nothing on a current-shape line — the price nested
      // at pricing.price_details.price, or named only by plan.id —
      // and the failure here is silent in the worst way: no tier, the
      // return null below, no row, no warning. A paid package invoice
      // that splits nothing and says so nowhere.
      const pid = linePriceId(line);
      if (pid && PRICE_PLANS[pid] && PRICE_PLANS[pid].pkg) { tier = PRICE_PLANS[pid]; priceId = pid; break; }
    }
    if (!tier) return null;                    // not a package invoice — nothing to split
    const amountPaid = typeof invoice.amount_paid === 'number' ? invoice.amount_paid : 0;
    if (amountPaid <= 0) return null;          // a $0 invoice (e.g. trial start) pays nobody

    const subscriptionId = typeof invoice.subscription === 'string'
      ? invoice.subscription
      : (invoice.subscription && invoice.subscription.id) || null;
    const email = invoice.customer_email || await stripeCustomerEmail(env, invoice.customer);
    const userId = await resolveUserId(env, { subscriptionId, email });
    if (!userId) {
      const note =
        `CTC LEDGER SKIPPED — paid package invoice ${invoice.id} could not be attributed ` +
        `to an account (subscription ${subscriptionId || '(none)'}, email ${email || '(none)'}). ` +
        `Write the row by hand from the Stripe invoice.`;
      console.error(note);
      return note;
    }

    // Idempotency, first layer: a redelivery of an invoice already in the
    // ledger is a no-op before any math happens.
    const dupe = await ledgerSelect(env, `invoice_id=eq.${encodeURIComponent(invoice.id)}&select=invoice_id&limit=1`);
    if (dupe.length) return null;

    const facilities = await accountFacilities(env, userId);
    const homesCount = facilities.length;
    const pooledBeds = facilities.reduce((sum, f) => sum + (typeof f.capacity === 'number' ? f.capacity : 0), 0);
    const portion = cappedPortion(tier, pooledBeds);

    // First paid month is per account AND package (build sheet Step 2): the
    // first ledger row this account has on this package is the month CTC
    // takes 100% of the portion.
    const prior = await ledgerSelect(env, `profile_id=eq.${encodeURIComponent(userId)}&package=eq.${encodeURIComponent(tier.pkg)}&select=invoice_id&limit=1`);
    const firstPaidMonth = prior.length === 0;

    const invoiceAmount = amountPaid / 100;
    const { ctcDue, title22Keeps } = splitAmounts({ portion, firstPaidMonth, invoiceAmount });

    await insertLedgerRow(env, {
      invoice_id: invoice.id,
      profile_id: userId,
      package: tier.pkg,
      package_price_id: priceId,
      homes_count: homesCount,
      pooled_beds: pooledBeds,
      portion,
      first_paid_month: firstPaidMonth,
      ctc_due: ctcDue,
      title22_keeps: title22Keeps,
      invoice_amount: invoiceAmount,
    });
    return null;
  } catch (e) {
    const note =
      `CTC LEDGER FAILED for invoice ${invoice && invoice.id}: ${(e && e.message) || String(e)} ` +
      `— plan activation is unaffected; write the row by hand or replay the event.`;
    console.error(note);
    return note;
  }
}

// --- Customer email notifications (phase 2, added 2026-11-20) ---
//
// subscription_confirmed and payment_failed are DECIDED here, where the
// payment context lives, but SENT by workers/title22-email: it owns the
// templates, the Resend key and the dedupe log (public.title22_email_log).
// This Worker POSTs to its /notify-payment route, authenticated by a shared
// secret — EMAIL_SERVICE_SECRET, a dashboard secret on BOTH Workers —
// because this Worker has no user session and the email Worker's templated
// route requires one (the JWT wall the Nov 7 bring-up flagged).
//
// The call travels over the EMAIL_WORKER service binding ([[services]] in
// wrangler.toml), NOT a fetch to the email Worker's workers.dev URL:
// Cloudflare answers a Worker-to-Worker fetch to a workers.dev address
// with a bare platform 404 — no body, and the callee's code never runs —
// so the URL fetch failed every payment email while looking like an
// application error (diagnosed live 2026-11-22 from the warning in a
// Stripe delivery body; the same route answered 401 to an outside caller
// with a wrong secret, proving the route and the Worker were healthy all
// along). External callers are unaffected, which is why /health and the
// outside probes never showed it. EMAIL_WORKER_URL stays in [vars] as
// the fallback for an environment with no binding declared, and as
// documentation of the callee's public address.
//
// The dedupe key is named HERE, by the caller, because only the caller
// knows what makes a notification unique: the subscription id for a
// confirmation (once per subscription, ever), the invoice id + attempt
// count for a failure (once per failed attempt — a redelivery of the same
// event cannot re-send, a genuinely new failed retry can).
//
// The add-on owner alert (2026-11-22) rides the same rail through its
// own route on the email Worker, /notify-addon-owner — see
// notifyOwnerAlert below.
//
// Same contract as writeLedgerForInvoice: NEVER throws, returns a warning
// string for the 200 body or null. An email problem must never fail a
// delivery or touch plan activation — the money path outranks the mail
// path. EMAIL_SERVICE_SECRET is deliberately NOT in REQUIRED_BINDINGS
// below: a missing email secret degrades to these warnings, never to a
// 500 that would stall subscription events.
// How the two helpers below reach title22-email. The service binding
// (env.EMAIL_WORKER) is the live path; the EMAIL_WORKER_URL fetch is the
// fallback for an environment with no binding declared. The host in the
// binding URL is a placeholder — the binding routes the request to the
// title22-email Worker, whose router matches on the pathname, so the
// path must stay exactly the route's path.
function emailWorkerBinding(env) {
  return env.EMAIL_WORKER && typeof env.EMAIL_WORKER.fetch === 'function' ? env.EMAIL_WORKER : null;
}

async function postToEmailWorker(env, path, payload) {
  const init = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Title22-Service-Secret': env.EMAIL_SERVICE_SECRET,
    },
    body: JSON.stringify(payload),
  };
  const binding = emailWorkerBinding(env);
  if (binding) return binding.fetch('https://title22-email' + path, init);
  return fetch(env.EMAIL_WORKER_URL.replace(/\/$/, '') + path, init);
}

async function notifyCustomerEmail(env, payload) {
  try {
    if ((!emailWorkerBinding(env) && !env.EMAIL_WORKER_URL) || !env.EMAIL_SERVICE_SECRET) {
      return 'CUSTOMER EMAIL SKIPPED — EMAIL_WORKER / EMAIL_WORKER_URL / EMAIL_SERVICE_SECRET not configured ' +
        'on stripe-webhook, so no ' + payload.template + ' email was requested for ' +
        (payload.email || payload.user_id || '(unknown customer)') + '. The payment itself is unaffected.';
    }
    const res = await postToEmailWorker(env, '/notify-payment', payload);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return 'CUSTOMER EMAIL FAILED — title22-email answered HTTP ' + res.status + ' for ' +
        payload.template + ' (' + (data.error || 'no detail') + '). The payment itself is unaffected.';
    }
    // data.skipped means the dedupe log already holds this key — the email
    // went out on an earlier delivery. That is the design working, not a
    // warning.
    return null;
  } catch (e) {
    return 'CUSTOMER EMAIL FAILED — could not reach title22-email for ' + payload.template + ': ' +
      ((e && e.message) || String(e)) + '. The payment itself is unaffected.';
  }
}

// AUTOMATIC TRAINING (2026-12-11). After a package or training add-on is
// paid, title22-learnupon enrolls the account's active staff and emails each
// their own link. Everything here NEVER throws and NEVER changes the answer
// Stripe gets: a failure becomes a warning in the delivery body, and the
// 15-minute cron on title22-learnupon plus the daily reconcile below pick up
// whatever this call missed.
function learnuponBinding(env) {
  return env.LEARNUPON_WORKER && typeof env.LEARNUPON_WORKER.fetch === 'function' ? env.LEARNUPON_WORKER : null;
}

async function kickAutoTraining(env, { userId, source, subscriptionId, mode, reason }) {
  try {
    if (!userId) return null;
    if ((!learnuponBinding(env) && !env.LEARNUPON_WORKER_URL) || !env.EMAIL_SERVICE_SECRET) {
      return 'AUTO TRAINING SKIPPED — LEARNUPON_WORKER / EMAIL_SERVICE_SECRET not configured on stripe-webhook, ' +
        'so account ' + userId + ' was not started. The reconcile run will report it.';
    }
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Title22-Service-Secret': env.EMAIL_SERVICE_SECRET },
      body: JSON.stringify(mode === 'end'
        ? { user_id: userId, mode: 'end', reason: reason || 'ended' }
        : { user_id: userId, source: source || 'package', subscription_id: subscriptionId || null }),
    };
    const path = '/api/learnupon/auto-train';
    const b = learnuponBinding(env);
    const res = b ? await b.fetch('https://title22-learnupon' + path, init)
                  : await fetch(env.LEARNUPON_WORKER_URL.replace(/\/$/, '') + path, init);
    if (!res.ok) return 'AUTO TRAINING FAILED — title22-learnupon answered HTTP ' + res.status + ' for account ' + userId + '. The payment itself is unaffected.';
    return null;
  } catch (e) {
    return 'AUTO TRAINING FAILED — could not reach title22-learnupon for account ' + userId + ': ' +
      ((e && e.message) || String(e)) + '. The payment itself is unaffected.';
  }
}

// The owner's email for a sale that has no add-on alert of its own (a package).
// Add-ons already send addon_owner_alert, so they do not call this.
async function notifyOwnerSale(env, { subscriptionId, buyerEmail, what }) {
  try {
    if ((!emailWorkerBinding(env) && !env.EMAIL_WORKER_URL) || !env.EMAIL_SERVICE_SECRET) return null;
    const res = await postToEmailWorker(env, '/notify-training', {
      template: 'training_owner_note',
      dedupe_key: 'training_sale:' + subscriptionId,
      subject: 'Training sold: ' + (buyerEmail || '(buyer email not supplied)'),
      lines: [
        'Buyer account: ' + (buyerEmail || '(not supplied)'),
        'Bought: ' + what,
        'Stripe subscription: ' + subscriptionId,
        'Their staff are being enrolled automatically. See the Paid training list in the Partners tab.',
      ],
    });
    if (!res.ok) return 'OWNER SALE EMAIL FAILED — title22-email answered HTTP ' + res.status + '. The payment itself is unaffected.';
    return null;
  } catch (e) {
    return 'OWNER SALE EMAIL FAILED — ' + ((e && e.message) || String(e)) + '. The payment itself is unaffected.';
  }
}

// The OWNER alert for a training add-on activation (2026-11-22), decided
// here and sent by title22-email through its /notify-addon-owner route —
// same secret, same never-throws contract as notifyCustomerEmail above.
// A notification only, since 2026-11-30: enrollment is set up from
// inside Title22, so there is no by-hand check for this call to assign.
// Its dedupe key is its own (addon_owner_alert:<subscription id>), so
// it can neither block nor be blocked by the buyer's confirmation.
// Failures are console.error'd here as well as returned: this alert has
// no customer watching for it, so it gets both of the file's loud
// surfaces, not one.
async function notifyOwnerAlert(env, payload) {
  try {
    if ((!emailWorkerBinding(env) && !env.EMAIL_WORKER_URL) || !env.EMAIL_SERVICE_SECRET) {
      const note = 'ADDON OWNER ALERT SKIPPED — EMAIL_WORKER / EMAIL_WORKER_URL / EMAIL_SERVICE_SECRET not configured ' +
        'on stripe-webhook, so no owner alert was requested for subscription ' +
        (payload.subscription_id || '(unknown)') + '. Activation and the buyer confirmation are unaffected.';
      console.error(note);
      return note;
    }
    const res = await postToEmailWorker(env, '/notify-addon-owner', payload);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const note = 'ADDON OWNER ALERT FAILED — title22-email answered HTTP ' + res.status + ' for subscription ' +
        (payload.subscription_id || '(unknown)') + ' (' + (data.error || 'no detail') + '). ' +
        'Activation and the buyer confirmation are unaffected; enrollment is set up in the app, not by hand.';
      console.error(note);
      return note;
    }
    // data.skipped means the dedupe log already holds this key — the
    // alert went out on an earlier delivery. The design working, not a
    // warning.
    return null;
  } catch (e) {
    const note = 'ADDON OWNER ALERT FAILED — could not reach title22-email for subscription ' +
      (payload.subscription_id || '(unknown)') + ': ' + ((e && e.message) || String(e)) +
      '. Activation and the buyer confirmation are unaffected; enrollment is set up in the app, not by hand.';
    console.error(note);
    return note;
  }
}

// The OWNER alert for a refund (2026-11-23), the mirror of
// notifyOwnerAlert above: same rail (the email Worker's own route,
// /notify-refund-owner), same secret, same never-throws contract, its
// own dedupe key (refund_owner_alert:<charge id>). A refunded buyer was
// promised nothing by hand — but their staff were ENROLLED by hand on
// activation, so a refund leaves an unenrollment only the owner can do,
// and this call is what tells him it is due. Failures are loud twice,
// like the activation alert's: console.error AND the warning string in
// the 200 body.
async function notifyRefundOwnerAlert(env, payload) {
  try {
    if ((!emailWorkerBinding(env) && !env.EMAIL_WORKER_URL) || !env.EMAIL_SERVICE_SECRET) {
      const note = 'REFUND OWNER ALERT SKIPPED — EMAIL_WORKER / EMAIL_WORKER_URL / EMAIL_SERVICE_SECRET not configured ' +
        'on stripe-webhook, so no unenrollment alert was requested for charge ' +
        (payload.charge_id || '(unknown)') + '. The refund handling itself is unaffected.';
      console.error(note);
      return note;
    }
    const res = await postToEmailWorker(env, '/notify-refund-owner', payload);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const note = 'REFUND OWNER ALERT FAILED — title22-email answered HTTP ' + res.status + ' for charge ' +
        (payload.charge_id || '(unknown)') + ' (' + (data.error || 'no detail') + '). ' +
        'The refund handling itself is unaffected; the unenrollment is still due by hand.';
      console.error(note);
      return note;
    }
    // data.skipped means the dedupe log already holds this key — the
    // alert went out on an earlier delivery. The design working, not a
    // warning.
    return null;
  } catch (e) {
    const note = 'REFUND OWNER ALERT FAILED — could not reach title22-email for charge ' +
      (payload.charge_id || '(unknown)') + ': ' + ((e && e.message) || String(e)) +
      '. The refund handling itself is unaffected; the unenrollment is still due by hand.';
    console.error(note);
    return note;
  }
}

// The OWNER alert for a BLOCKED Resident Binder add-on activation:
// the mirror of notifyOwnerAlert above — same rail (the email Worker's
// own route, /notify-addon-blocked), same secret, same never-throws
// contract, its own dedupe key (addon_blocked_no_agreement:<subscription
// id>), named by the caller. This fires when a buyer PAID for the binder
// add-on but no signed agreement is on file, so nothing was activated:
// the buyer is waiting on something that stayed off, and only a human
// can unstick it — which is why failures are console.error'd here as
// well as returned, like the activation alert's.
async function notifyBlockedAlert(env, payload) {
  try {
    if ((!emailWorkerBinding(env) && !env.EMAIL_WORKER_URL) || !env.EMAIL_SERVICE_SECRET) {
      const note = 'ADDON BLOCKED ALERT SKIPPED — EMAIL_WORKER / EMAIL_WORKER_URL / EMAIL_SERVICE_SECRET not configured ' +
        'on stripe-webhook, so no blocked-activation alert was requested for subscription ' +
        (payload.subscription_id || '(unknown)') + '. The add-on was NOT activated (no signed agreement on file); ' +
        'the block itself stands either way.';
      console.error(note);
      return note;
    }
    const res = await postToEmailWorker(env, '/notify-addon-blocked', payload);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const note = 'ADDON BLOCKED ALERT FAILED — title22-email answered HTTP ' + res.status + ' for subscription ' +
        (payload.subscription_id || '(unknown)') + ' (' + (data.error || 'no detail') + '). ' +
        'The add-on was NOT activated (no signed agreement on file); the block itself stands either way.';
      console.error(note);
      return note;
    }
    // data.skipped means the dedupe log already holds this key — the
    // alert went out on an earlier delivery. The design working, not a
    // warning.
    return null;
  } catch (e) {
    const note = 'ADDON BLOCKED ALERT FAILED — could not reach title22-email for subscription ' +
      (payload.subscription_id || '(unknown)') + ': ' + ((e && e.message) || String(e)) +
      '. The add-on was NOT activated (no signed agreement on file); the block itself stands either way.';
    console.error(note);
    return note;
  }
}

// Everything this Worker needs from its environment, checked before any of it
// is used. This exists because of the 2026-09-13 outage, and the shape of that
// outage is the argument for it:
//
// SUPABASE_URL went missing from the Worker (see wrangler.toml for how), and
// nothing said so. The deploy was green. The endpoint stayed Active. The
// signature check passed, because its secret was still there. Every event this
// Worker does not handle answered 200, because those paths touch no binding at
// all. The only symptom was that the two events that matter returned 500 with
// the body "Handler error" — `fetch(undefined + '/rest/v1/...')` throwing a
// TypeError into the catch at the bottom of this file, four frames from
// anything that names the cause.
//
// A missing binding is not a runtime error to be caught downstream. It is a
// deployment that should never have been allowed to serve, and it should say
// which one, by name, in the first thing anybody reads.
//
// STRIPE_SECRET_KEY is in this list even though the Worker technically limps
// without it — it is only read to look up a customer's email when an event
// does not carry one, which is the fallback that attributes a purchase made
// outside the app. Running without it is a decision; take it deliberately by
// removing it here, not by discovering it in a delivery log six days later.
const REQUIRED_BINDINGS = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_SECRET_KEY',
];

function missingBindings(env) {
  return REQUIRED_BINDINGS.filter(name => !env || !env[name]);
}

// --- One checkout: the /checkout route (2026-11-25, build list step 9) ---
//
// Everything above is the webhook: Stripe calls it, signature first.
// This route is the opposite direction — the signed-in app calls it to
// OPEN a checkout. It shares the Worker because this Worker already
// holds the Stripe secret and the Supabase service key; no new
// bindings, no new secrets. Its auth is the buyer's own Supabase
// session token, verified against GoTrue before anything is read or
// created: the account a checkout belongs to is the account that
// asked for it, never an id the request body claims.
//
// The session it creates carries the account id three ways —
// client_reference_id, session metadata account_id, and
// subscription_data metadata account_id — so the webhook events that
// follow resolve the account from the session itself (the completed
// handler below reads the metadata as its fallback), and the email
// matching that anonymous Payment Link buyers needed becomes the
// fallback it should always have been (FLOW.md §5).
const CHECKOUT_ORIGIN = 'https://title22.app';
// The binder mirror (Eli, Nov 28, 2026): the same cart is sold inside
// the Resident Binder app, under the same package + agreement rule —
// ADDITIONAL ONLY, nothing about the Title22 surface changes. The
// binder's origin may call this route, and a checkout it opens returns
// to the binder. No other origin gains anything: the route's auth is
// still the buyer's own Supabase session, verified the same way.
const BINDER_CHECKOUT_ORIGIN = 'https://binder.title22.app';
const CHECKOUT_ORIGINS = [CHECKOUT_ORIGIN, BINDER_CHECKOUT_ORIGIN];

function checkoutOriginFor(origin) {
  return CHECKOUT_ORIGINS.includes(origin) ? origin : null;
}

function checkoutCors(request) {
  const origin = checkoutOriginFor(request.headers.get('origin') || '');
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Vary': 'Origin',
  };
}

// Where a finished checkout lands. Default: Title22, exactly as today.
// return_to 'binder' is honoured ONLY when the request itself came
// from the binder's origin — a Title22 caller cannot send its buyers
// to the binder, and no other return address can be named at all.
function checkoutReturnUrls(request, body) {
  const origin = request.headers.get('origin') || '';
  if (body && body.return_to === 'binder' && origin === BINDER_CHECKOUT_ORIGIN) {
    return {
      success: BINDER_CHECKOUT_ORIGIN + '/app/?checkout=success',
      cancel: BINDER_CHECKOUT_ORIGIN + '/app/?checkout=cancel',
    };
  }
  return {
    success: CHECKOUT_ORIGIN + '/?checkout=success',
    cancel: CHECKOUT_ORIGIN + '/?checkout=cancel',
  };
}

function checkoutJson(request, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...checkoutCors(request) },
  });
}

// Verify a Supabase session token and return its user, or null. The
// service key is the apikey; the buyer's token is the credential.
async function supabaseUserFromToken(env, token) {
  if (!token) return null;
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + token },
  });
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  return u && u.id ? u : null;
}

// The account state computeCheckoutLines() prices against, read from
// profiles — the same columns the subscription handler stamps. The
// staff flag is read in a SECOND query on purpose: its column is
// added by the staged checkout-sessions migration, and until Eli runs
// it the column does not exist — PostgREST would refuse the whole
// select, and a not-yet-run migration must not take package checkout
// down with it. A failed staff read degrades to "not on", which is
// also what the stamp does until the column exists.
async function accountCheckoutState(env, userId) {
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=title22_package,title22_training_included,title22_binder_addon&limit=1`,
    { headers: sbHeaders(env) }
  );
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  const p = (rows && rows[0]) || {};
  let staffOnAccount = false;
  try {
    const sres = await fetch(
      `${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=title22_staff_addon&limit=1`,
      { headers: sbHeaders(env) }
    );
    if (sres.ok) {
      const srows = await sres.json().catch(() => []);
      staffOnAccount = !!(srows && srows[0] && srows[0].title22_staff_addon === true);
    }
  } catch (e) { /* column not migrated yet — staff reads as not on */ }
  return {
    packageOnAccount: !!p.title22_package,
    trainingIncluded: p.title22_training_included === true,
    binderOnAccount: p.title22_binder_addon === true,
    staffOnAccount,
  };
}

// The checkout record (build list step 4): one row per session, so a
// purchase is traceable account -> session -> subscription without
// email matching. BEST-EFFORT, and deliberately so: the table is
// staged in migrations/2026-11-25_title22_checkout_sessions.sql and
// may not be run yet when this route first serves. A failed insert is
// logged and the checkout proceeds — the record is traceability, not
// entitlement; the webhook stamps entitlement from the subscription
// itself either way.
async function recordCheckoutSession(env, row) {
  try {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/checkout_sessions`, {
      method: 'POST',
      headers: { ...sbHeaders(env), 'Prefer': 'return=minimal' },
      body: JSON.stringify(row),
    });
    if (!res.ok) {
      console.error('checkout_sessions insert failed: HTTP ' + res.status +
        ' — is migrations/2026-11-25_title22_checkout_sessions.sql run yet? The checkout itself is unaffected.');
    }
  } catch (e) {
    console.error('checkout_sessions insert failed:', (e && e.message) || String(e));
  }
}

// Training is priced by licensed beds, so the size in the cart is checked
// against the beds saved on the account's real homes. Sample and practice
// homes never count, matching the app's panel. Returns null when it matches.
async function trainingSizeError(env, userId, tier) {
  const homes = (await accountFacilities(env, userId))
    .filter(f => !f.is_practice && !['Sunrise Demo Home (Sample)', 'Sample ARF (Demo)'].includes(f.name));
  if (!homes.length || homes.some(f => !(Number.isInteger(f.capacity) && f.capacity > 0))) {
    return 'Enter the licensed beds for each home before adding Staff Training — nothing was charged.';
  }
  const beds = homes.reduce((sum, f) => sum + f.capacity, 0);
  const right = beds <= 6 ? 'small' : beds <= 15 ? 'medium' : beds <= 49 ? 'large' : 'xl';
  return tier === right ? null : 'The Staff Training size does not match your ' + beds + ' licensed beds. Reload the page and try again — nothing was charged.';
}

async function handleCheckout(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: checkoutCors(request) });
  }
  // The app probes GET before it lights the checkout button: the
  // Worker deployed before this route existed answers every GET with
  // a bare 405, so a 200 here is how the panel knows one-checkout is
  // actually switched on — the button never promises a door that is
  // not there.
  if (request.method === 'GET') return checkoutJson(request, 200, { ok: true, route: 'checkout' });
  if (request.method !== 'POST') return checkoutJson(request, 405, { error: 'Method not allowed' });

  const missing = missingBindings(env);
  if (missing.length) {
    console.error('checkout route is misconfigured — missing binding(s):', missing.join(', '));
    return checkoutJson(request, 500, { error: 'Checkout is not set up yet — email hello@title-22.com and we will take it from there.' });
  }

  const auth = request.headers.get('authorization') || '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const user = await supabaseUserFromToken(env, token);
  if (!user) return checkoutJson(request, 401, { error: 'Sign in to Title22 first, then try your checkout again.' });

  let body;
  try { body = await request.json(); } catch (e) {
    return checkoutJson(request, 400, { error: 'That checkout request could not be read — nothing was charged.' });
  }
  const cart = normaliseCheckoutCart(body && body.cart);
  if (!cart) return checkoutJson(request, 400, { error: 'That cart could not be read — nothing was charged.' });

  const account = await accountCheckoutState(env, user.id);
  if (!account) {
    return checkoutJson(request, 502, { error: 'Your account could not be read just now — nothing was charged. Try again in a moment.' });
  }
  // The agreement checks run only when their component is in the
  // cart — the binder's against binder_agreements (the same
  // fail-closed check the webhook guard runs, so the door in the flow
  // and the guard behind it can never disagree), the package's
  // against title22_package_agreements.
  account.agreementFiled = cart.binderHomes > 0 ? await hasFiledBinderAgreement(env, user.id) : false;
  account.packageAgreementFiled = cart.package ? await hasFiledPackageAgreement(env, user.id) : false;

  const { items, errors, unpriced } = computeCheckoutLines(cart, account);
  if (errors.length) return checkoutJson(request, 422, { error: errors[0], errors });
  if (unpriced.length) {
    return checkoutJson(request, 422, {
      error: unpriced.map(n => n + ' is not on sale yet — its price is still being set up. Nothing was charged.').join(' '),
      unpriced,
    });
  }

  if (items.some(i => i.kind === 'training')) {
    let sizeError;
    try { sizeError = await trainingSizeError(env, user.id, cart.trainingTier); }
    catch (e) {
      console.error('checkout bed check failed:', (e && e.message) || String(e));
      return checkoutJson(request, 502, { error: 'Your licensed beds could not be read just now — nothing was charged. Try again in a moment.' });
    }
    if (sizeError) return checkoutJson(request, 422, { error: sizeError });
  }

  // Facility ids for the record: the client's list, kept only where
  // it names one of the account's own homes (accountFacilities is the
  // ledger's reader — demo homes already excluded). A failed read
  // degrades the record to no ids; it never blocks the checkout.
  let facilityIds = [];
  if (Array.isArray(body.facility_ids) && body.facility_ids.length) {
    try {
      const own = new Set((await accountFacilities(env, user.id)).map(f => f.id));
      facilityIds = body.facility_ids.filter(id => typeof id === 'string' && own.has(id));
    } catch (e) { facilityIds = []; }
  }

  const form = new URLSearchParams();
  form.set('mode', 'subscription');
  items.forEach((it, i) => {
    form.set(`line_items[${i}][price]`, it.price);
    form.set(`line_items[${i}][quantity]`, String(it.quantity));
  });
  form.set('client_reference_id', user.id);
  form.set('metadata[account_id]', user.id);
  form.set('metadata[cart]', items.map(it => it.kind).join('+'));
  form.set('subscription_data[metadata][account_id]', user.id);
  form.set('subscription_data[metadata][cart]', items.map(it => it.kind).join('+'));
  if (user.email) form.set('customer_email', user.email);
  const returnUrls = checkoutReturnUrls(request, body);
  form.set('success_url', returnUrls.success);
  form.set('cancel_url', returnUrls.cancel);

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  const session = await res.json().catch(() => null);
  if (!res.ok || !session || !session.url) {
    console.error('checkout session creation failed: HTTP ' + res.status,
      session && session.error ? session.error.message : '(no detail)');
    return checkoutJson(request, 502, { error: 'Stripe could not open the checkout just now — nothing was charged. Try again in a moment.' });
  }

  await recordCheckoutSession(env, {
    account_id: user.id,
    facility_ids: facilityIds,
    lines: items,
    stripe_session_id: session.id,
    state: 'created',
  });
  return checkoutJson(request, 200, { url: session.url, session_id: session.id });
}

// --- Roster sync: the /roster-sync route (2026-12-01, SYNC-SPEC) ---
//
// The per-resident binder price ($5/mo, CHECKOUT_PRICES.binderPerResident)
// is honest only while the line's quantity tracks the roster: a resident
// who leaves must stop billing, and a resident who arrives must start
// (Eli, Nov 28, 2026). Checkout sets the quantity ONCE, from the count
// the buyer declared; this route is what keeps it true afterwards.
//
// The binder front end calls it after a roster change lands in the
// corner (resident added, binder closed to the back shelf, binder
// returned). Its auth is the home owner's own Supabase session token —
// the same wall as /checkout, verified the same way — and the corner is
// read with that token FORWARDED: the corner authenticates the caller
// itself, and this Worker holds no corner credential of its own.
//
// The count: SYNC-SPEC names a corner GET /binder/roster-count. That
// route is not in the corner's contract (binder-transport.js carries no
// such call), so the count is read from the read the contract DOES
// offer: GET /binder/state?facility=<id>&active=1, whose residents are
// exactly the active binders — the transport's own loadState(activeOnly)
// reads it the same way. A resident counts while their binder is
// active; a closed (back-shelf) binder does not count, and records are
// never deleted, only uncounted. If the corner grows the dedicated
// count route, cornerActiveResidents() below is the one function to
// re-point.
//
// Multi-home: the subscription is the ACCOUNT's, and its one
// per-resident line bills the account's binder homes together — the
// checkout quantity was the billable count across the whole purchase.
// So the synced quantity is the BILLABLE sum across the account's
// binder homes, where a binder home is a home a filed
// binder_agreements row names: each home contributes max(0, its
// active residents − 2), so a home with 2 or fewer residents bills
// $0 and a home whose roster empties bills $0 until residents arrive
// again — the first-2-free rule (Eli, Dec 9, 2026), restated per
// home. The facility_id in the body names the home whose roster
// changed; it must be one of the caller's own homes, and it is the
// home the audit row records.
//
// Guards, from the spec: ONLY the per-resident line is ever touched —
// the line is found by its price id, so flat $30/$20 subscriptions
// (Diko's $35 among them) have nothing here to find and are never
// quantity-synced; proration_behavior 'none' — the new count bills
// from the next invoice, never a mid-cycle micro-charge; and every
// quantity CHANGE writes an audit row (binder_roster_sync_log,
// migrations/2026-12-01_title22_binder_roster_sync.sql) — best-effort,
// exactly like recordCheckoutSession: the audit is traceability, not
// entitlement, and a not-yet-run migration must not block a sync.
// Practice homes never count: accountBinderFacilities drops a home
// flagged is_practice before the agreement intersection, so a home
// signed first and marked practice after bills none of its roster.
const BINDER_CORNER_URL = 'https://s9xb7irxtl.execute-api.us-east-2.amazonaws.com';

// Active binders at one home, read from the corner with the owner's
// token forwarded. Throws on any failure — the caller aborts the whole
// sync rather than bill from a partial roster.
async function cornerActiveResidents(token, facilityId) {
  const res = await fetch(
    `${BINDER_CORNER_URL}/binder/state?facility=${encodeURIComponent(facilityId)}&active=1`,
    { headers: { 'Authorization': 'Bearer ' + token } }
  );
  if (!res.ok) throw Object.assign(new Error('corner state read failed: HTTP ' + res.status), { status: res.status });
  const body = await res.json().catch(() => null);
  if (!body || !Array.isArray(body.residents)) throw new Error('corner state read failed: no residents list');
  return body.residents.length;
}

// The account's binder homes: its own facilities that a filed
// binder_agreements row names. hasFiledBinderAgreement() above answers
// the account-wide version (any row at all) for the checkout door; the
// sync needs the per-home set, because the count and the floor both
// run per home.
async function accountBinderFacilities(env, userId, facilities) {
  // Practice homes never count (SYNC-SPEC guard, Dec 2, 2026): a home
  // flagged is_practice is dropped BEFORE the agreement intersection,
  // so its residents never enter the per-resident count even when a
  // filed binder_agreements row names it — the signed-first,
  // marked-practice-after case. A facility whose read carries no flag
  // is not practice: today's behavior for every existing account.
  const ids = (facilities || [])
    .filter(f => !(f && f.is_practice === true))
    .map(f => f && f.id).filter(Boolean);
  if (!ids.length) return [];
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/binder_agreements?facility_id=in.(${encodeURIComponent(ids.join(','))})&select=facility_id`,
    { headers: sbHeaders(env) }
  );
  if (!res.ok) throw new Error('binder_agreements read failed: HTTP ' + res.status);
  const rows = await res.json().catch(() => []);
  const covered = new Set((rows || []).map(r => r && r.facility_id).filter(Boolean));
  return ids.filter(id => covered.has(id));
}

// Candidate subscription ids for the account, most-trusted ledger
// first: the subscriptions table (the store resolveUserId trusts in
// the other direction), then the checkout_sessions record, whose
// stripe_subscription_id the completed handler fills in. Either store
// can miss a row the other holds; the union is cheap, and the Stripe
// read in findPerResidentLine is the arbiter.
async function accountSubscriptionIds(env, userId) {
  const ids = [];
  const seen = new Set();
  const add = id => { if (id && !seen.has(id)) { seen.add(id); ids.push(id); } };
  try {
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/subscriptions?user_id=eq.${encodeURIComponent(userId)}&select=stripe_subscription_id`,
      { headers: sbHeaders(env) }
    );
    if (res.ok) {
      const rows = await res.json().catch(() => []);
      (rows || []).forEach(r => add(r && r.stripe_subscription_id));
    }
  } catch (e) { /* the sessions ledger below still gets its read */ }
  try {
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/checkout_sessions?account_id=eq.${encodeURIComponent(userId)}&select=stripe_subscription_id&order=created_at.desc&limit=25`,
      { headers: sbHeaders(env) }
    );
    if (res.ok) {
      const rows = await res.json().catch(() => []);
      (rows || []).forEach(r => add(r && r.stripe_subscription_id));
    }
  } catch (e) { /* candidates are best-effort; Stripe decides */ }
  return ids;
}

// The account's per-resident binder line, if it has one: the first
// live subscription — active, trialing, or past_due, the states a
// billing home can be in — carrying an item at the per-resident price.
// Flat binder lines are invisible to this search BY CONSTRUCTION: it
// matches the one price id, and no other price is ever returned.
async function findPerResidentLine(env, subscriptionIds) {
  const priceId = CHECKOUT_PRICES.binderPerResident;
  if (!priceId) return null;
  for (const id of subscriptionIds) {
    const sub = await stripeSubscription(env, id);
    if (!sub || !sub.id) continue;
    if (!['active', 'trialing', 'past_due'].includes(sub.status)) continue;
    const items = (sub.items && sub.items.data) || [];
    for (let i = 0; i < items.length; i++) {
      if (items[i] && items[i].price && items[i].price.id === priceId) {
        return { sub, item: items[i], itemIndex: i };
      }
    }
  }
  return null;
}

// Set one item's quantity with proration_behavior 'none' — the
// quantity twin of stripeSwapSubscriptionPrice above: the new count
// first bites at the next invoice. Returns the updated subscription,
// or null when Stripe refused.
async function stripeSetItemQuantity(env, sub, itemIndex, item, quantity) {
  if (!sub || !sub.id || !item || !item.id || !env.STRIPE_SECRET_KEY) return null;
  const form = new URLSearchParams();
  form.set(`items[${itemIndex}][id]`, item.id);
  form.set(`items[${itemIndex}][quantity]`, String(quantity));
  form.set('proration_behavior', 'none');
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(sub.id)}`, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

// Add a NEW item to a subscription (free-tier billing, Dec 9, 2026):
// items without an id are added, not updated — the twin of
// stripeSetItemQuantity above. proration_behavior 'none', the sync's
// standing rule: the new line bills from the next invoice, never a
// mid-cycle micro-charge. Returns the updated subscription, or null
// when Stripe refused — the caller degrades loudly, never silently.
async function stripeAddSubscriptionItem(env, sub, priceId, quantity) {
  if (!sub || !sub.id || !priceId || !env.STRIPE_SECRET_KEY) return null;
  const form = new URLSearchParams();
  form.set('items[0][price]', priceId);
  form.set('items[0][quantity]', String(quantity));
  form.set('proration_behavior', 'none');
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(sub.id)}`, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!res.ok) return null;
  return await res.json().catch(() => null);
}

// Does this subscription have a card on file to bill a new line
// against? The subscription's own default payment method, or the
// customer's — either one counts. A read failure answers false: the
// caller treats "cannot tell" as "no card", so billing never starts
// on an unreadable account.
async function subscriptionHasPaymentMethod(env, sub) {
  if (!sub) return false;
  if (typeof sub.default_payment_method === 'string' && sub.default_payment_method) return true;
  const customerId = typeof sub.customer === 'string' ? sub.customer : (sub.customer && sub.customer.id) || null;
  if (!customerId) return false;
  const c = await stripeCustomer(env, customerId);
  return !!(c && c.invoice_settings && typeof c.invoice_settings.default_payment_method === 'string' && c.invoice_settings.default_payment_method);
}

// The free tier grew past 2 billable residents with no per-resident
// line to update: add the line, but ONLY onto a live subscription
// (active, trialing, or past_due — the states a billing home can be
// in) that already has a payment method on file. Never a silent
// charge, never a new subscription, never a fake $0.01 charge.
// Returns { sub, itemId } on success; { hasSubscription: true,
// subscriptionId } when a live subscription exists but no card is on
// file; null when there is no live subscription at all.
async function addBinderLineToSubscription(env, userId, quantity) {
  const ids = await accountSubscriptionIds(env, userId);
  let liveSub = null;
  for (const id of ids) {
    const sub = await stripeSubscription(env, id);
    if (!sub || !sub.id) continue;
    if (!['active', 'trialing', 'past_due'].includes(sub.status)) continue;
    if (liveSub === null) liveSub = sub;
    if (await subscriptionHasPaymentMethod(env, sub)) {
      const updated = await stripeAddSubscriptionItem(env, sub, CHECKOUT_PRICES.binderPerResident, quantity);
      if (!updated) return null;
      const item = ((updated.items && updated.items.data) || []).find(i => i && i.price && i.price.id === CHECKOUT_PRICES.binderPerResident) || null;
      return { sub: updated, itemId: item ? item.id : null };
    }
  }
  if (liveSub) return { hasSubscription: true, subscriptionId: liveSub.id };
  return null;
}
// home whose roster moved, old qty, new qty, the count behind it, and
// the source. BEST-EFFORT, deliberately, like recordCheckoutSession:
// the table is staged in
// migrations/2026-12-01_title22_binder_roster_sync.sql and may not be
// run yet when this route first serves. A failed insert is logged and
// the sync stands — the audit is traceability, not entitlement.
async function recordRosterSync(env, row) {
  try {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/binder_roster_sync_log`, {
      method: 'POST',
      headers: { ...sbHeaders(env), 'Prefer': 'return=minimal' },
      body: JSON.stringify(row),
    });
    if (!res.ok) {
      console.error('binder_roster_sync_log insert failed: HTTP ' + res.status +
        ' — is migrations/2026-12-01_title22_binder_roster_sync.sql run yet? The sync itself is unaffected.');
    }
  } catch (e) {
    console.error('binder_roster_sync_log insert failed:', (e && e.message) || String(e));
  }
}

// --- Free-tier door: the /binder-free-open route (2026-12-09) ---
//
// The free home signs too (Eli, Dec 9, 2026): a home that owes $0
// (first 2 residents free in each home) still signs the binder
// agreement, and the agreement is the gate even at $0. $0 cannot go
// through Stripe Checkout, so no Stripe item can ever stamp the door
// flag for such a home — this route is the stamp instead.
//
// The decision is server-side throughout, never a client claim: the
// app calls it with the home's id and its own session token, and the
// route checks ownership, the filed agreement, and the corner roster
// itself before stamping anything. The stamp is the same
// profiles.title22_binder_addon the checkout handler writes, so the
// app door, the home_addon_access RPC (team members), and the corner
// door all read it the same way — no RPC or corner change needed.
//
// The decision runs on the ACCOUNT total, not one home: the
// subscription is the account's and its one per-resident line bills
// the account's binder homes together, exactly like the roster sync.
// A home opens free only while the whole account owes $0. The
// facility_id in the body names the home that triggered the call; it
// must be one of the caller's own binder homes, and it is the home
// the route records. Practice homes never open (they are dropped by
// accountBinderFacilities before the agreement intersection, the
// same guard the sync uses).
//
// The stamp is idempotent — stamping an already-open flag changes
// nothing — and it is never a charge: no Stripe call is made here,
// and no subscription is created. When the roster later grows past
// 2 billable residents the roster sync starts billing (adding the
// line where a card is on file, or answering needs-payment-method);
// the flag is not re-checked then, and the door does not close for
// lack of a card — the agreement is the gate, billing follows it.
async function handleBinderFreeOpen(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: checkoutCors(request) });
  }
  // The same probe as /checkout and /roster-sync: a 200 here is how a
  // deployed route proves itself apart from the webhook flow's 405.
  if (request.method === 'GET') return checkoutJson(request, 200, { ok: true, route: 'binder-free-open' });
  if (request.method !== 'POST') return checkoutJson(request, 405, { error: 'Method not allowed' });

  const missing = missingBindings(env);
  if (missing.length) {
    console.error('binder-free-open route is misconfigured — missing binding(s):', missing.join(', '));
    return checkoutJson(request, 500, { error: 'The free binder door is not set up yet — email hello@title-22.com and we will take it from there.' });
  }

  const auth = request.headers.get('authorization') || '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const user = await supabaseUserFromToken(env, token);
  if (!user) return checkoutJson(request, 401, { error: 'Sign in to Title22 first, then try again.' });

  let body;
  try { body = await request.json(); } catch (e) {
    return checkoutJson(request, 400, { error: 'That request could not be read — the binder was not opened.' });
  }
  const facilityId = body && typeof body.facility_id === 'string' ? body.facility_id.trim() : '';
  if (!facilityId) return checkoutJson(request, 400, { error: 'That request named no home — the binder was not opened.' });

  let facilities;
  try {
    facilities = await accountFacilities(env, user.id);
  } catch (e) {
    return checkoutJson(request, 502, { error: 'Your homes could not be read just now — the binder was not opened. Try again in a moment.' });
  }
  const named = (facilities || []).find(f => f && f.id === facilityId);
  if (!named) {
    return checkoutJson(request, 403, { error: 'That home is not on this account — the binder was not opened.' });
  }
  if (named.is_practice === true) {
    return checkoutJson(request, 200, { ok: true, opened: false, reason: 'practice' });
  }

  let binderHomes;
  try {
    binderHomes = await accountBinderFacilities(env, user.id, facilities);
  } catch (e) {
    return checkoutJson(request, 502, { error: 'Your binder homes could not be read just now — the binder was not opened. Try again in a moment.' });
  }
  if (!binderHomes.includes(facilityId)) {
    return checkoutJson(request, 200, { ok: true, opened: false, reason: 'no-agreement' });
  }

  // Every binder home is counted BEFORE anything is stamped: a corner
  // read that fails anywhere aborts the whole call, because a flag
  // stamped from a partial roster would open a home that owes money —
  // the one direction this route may never err in.
  let activeResidents = 0;
  let billable = 0;
  const countAll = async () => {
    activeResidents = 0;
    billable = 0;
    for (const fid of binderHomes) {
      const count = await cornerActiveResidents(token, fid);
      activeResidents += count;
      billable += Math.max(0, count - 2);
    }
  };
  try {
    try {
      await countAll();
    } catch (e) {
      // 403: the corner will not read a home whose door was never stamped, so
      // a first-time free home could not be counted and never opened. Stamp,
      // count, and take the stamp back unless the account owes nothing.
      if (!e || e.status !== 403) throw e;
      if (!await patchProfile(env, user.id, { title22_binder_addon: true })) throw e;
      let free = false;
      try {
        await countAll();
        free = billable === 0;
      } finally {
        if (!free) await patchProfile(env, user.id, { title22_binder_addon: false });
      }
    }
  } catch (e) {
    console.error('binder-free-open corner read failed:', (e && e.message) || String(e));
    return checkoutJson(request, 502, { error: 'The binder store could not be read just now — the binder was not opened. Try again in a moment.' });
  }
  if (billable > 0) {
    return checkoutJson(request, 200, {
      ok: true, opened: false, reason: 'billable',
      billable, active_residents: activeResidents, homes: binderHomes.length,
    });
  }

  const stamped = await patchProfile(env, user.id, { title22_binder_addon: true });
  if (!stamped) {
    console.error('binder-free-open stamp failed for account', user.id);
    return checkoutJson(request, 502, { error: 'The binder could not be opened just now — try again in a moment.' });
  }
  return checkoutJson(request, 200, {
    ok: true, opened: true, billable: 0,
    active_residents: activeResidents, homes: binderHomes.length,
  });
}

async function handleRosterSync(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: checkoutCors(request) });
  }
  // The same probe as /checkout: a 200 here is how a deployed route
  // proves itself apart from the webhook flow's 405, so the trigger's
  // silence before Eli's deploy is never mistaken for a broken sync.
  if (request.method === 'GET') return checkoutJson(request, 200, { ok: true, route: 'roster-sync' });
  if (request.method !== 'POST') return checkoutJson(request, 405, { error: 'Method not allowed' });

  const missing = missingBindings(env);
  if (missing.length) {
    console.error('roster-sync route is misconfigured — missing binding(s):', missing.join(', '));
    return checkoutJson(request, 500, { error: 'Roster sync is not set up yet — email hello@title-22.com and we will take it from there.' });
  }

  const auth = request.headers.get('authorization') || '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const user = await supabaseUserFromToken(env, token);
  if (!user) return checkoutJson(request, 401, { error: 'Sign in to Title22 first, then try again.' });

  let body;
  try { body = await request.json(); } catch (e) {
    return checkoutJson(request, 400, { error: 'That sync request could not be read — the count was not changed.' });
  }
  const facilityId = body && typeof body.facility_id === 'string' ? body.facility_id.trim() : '';
  if (!facilityId) return checkoutJson(request, 400, { error: 'That sync request named no home — the count was not changed.' });

  let facilities;
  try {
    facilities = await accountFacilities(env, user.id);
  } catch (e) {
    return checkoutJson(request, 502, { error: 'Your homes could not be read just now — the count was not changed. Try again in a moment.' });
  }
  // The named home must be the caller's own: the sync runs on the
  // caller's subscription, so a home the caller does not own can
  // neither move it nor be counted toward it.
  if (!facilities.some(f => f.id === facilityId)) {
    return checkoutJson(request, 403, { error: 'That home is not on this account — the count was not changed.' });
  }

  let binderHomes;
  try {
    binderHomes = await accountBinderFacilities(env, user.id, facilities);
  } catch (e) {
    return checkoutJson(request, 502, { error: 'Your binder homes could not be read just now — the count was not changed. Try again in a moment.' });
  }
  if (!binderHomes.length) {
    return checkoutJson(request, 200, { ok: true, synced: false, reason: 'no-binder-homes' });
  }

  // Every binder home is counted BEFORE anything is written: a corner
  // read that fails anywhere aborts the sync whole, because a quantity
  // computed from a partial roster would under-bill a real home — the
  // one direction this route may never err in.
  // First-2-free (Eli, Dec 9, 2026): the billable count runs PER HOME —
  // each home contributes max(0, its active residents − 2) — so the sum
  // below is billable residents, not total residents. A $0 quantity is
  // valid here: the Subscriptions API takes zero-quantity items (unlike
  // Checkout, which takes only positive quantities), so a roster that
  // drops to 2 or fewer per home bills $0 from the next invoice.
  let activeResidents = 0;
  let quantity = 0;
  try {
    for (const fid of binderHomes) {
      const count = await cornerActiveResidents(token, fid);
      activeResidents += count;
      quantity += Math.max(0, count - 2);
    }
  } catch (e) {
    console.error('roster-sync corner read failed:', (e && e.message) || String(e));
    return checkoutJson(request, 502, { error: 'The binder store could not be read just now — the count was not changed. Try again in a moment.' });
  }

  const found = await findPerResidentLine(env, await accountSubscriptionIds(env, user.id));
  if (!found) {
    // No per-resident line. When the billable count is 0 this is the
    // free tier exactly as designed — nothing is owed, nothing is
    // touched; the binder opens through /binder-free-open, not here.
    if (quantity === 0) {
      return checkoutJson(request, 200, { ok: true, synced: false, reason: 'no-per-resident-line' });
    }
    // Billable > 0 with no line: the free tier grew past 2 residents.
    // Never a silent charge — add the line only onto a live
    // subscription that already has a card on file; otherwise record
    // the need and say so, so the app can ask for a card. A $0
    // quantity is never faked into a $0.01 charge and no subscription
    // is ever created from this route.
    const added = await addBinderLineToSubscription(env, user.id, quantity);
    if (added && added.sub) {
      await recordRosterSync(env, {
        account_id: user.id,
        facility_id: facilityId,
        stripe_subscription_id: added.sub.id,
        stripe_item_id: added.itemId || null,
        old_quantity: null,
        new_quantity: quantity,
        active_residents: activeResidents,
        homes: binderHomes.length,
        source: 'line-added',
      });
      return checkoutJson(request, 200, {
        ok: true, synced: true, changed: true, quantity,
        previous_quantity: null,
        active_residents: activeResidents, homes: binderHomes.length,
        line_added: true,
      });
    }
    if (added && added.hasSubscription) {
      // A live subscription exists but no card is on file: the need
      // goes in the audit trail (the row carries the subscription, no
      // item — the quantity was NOT set, and the source says so).
      await recordRosterSync(env, {
        account_id: user.id,
        facility_id: facilityId,
        stripe_subscription_id: added.subscriptionId,
        stripe_item_id: null,
        old_quantity: null,
        new_quantity: quantity,
        active_residents: activeResidents,
        homes: binderHomes.length,
        source: 'needs-payment-method',
      });
    } else {
      // No live subscription at all: the audit table cannot record
      // this (stripe_subscription_id is NOT NULL there), so it goes
      // in the Worker tail instead — loud, and findable.
      console.error('roster-sync needs-payment-method — account', user.id, 'owes a binder line of', quantity, 'but has no live subscription to add it to.');
    }
    return checkoutJson(request, 200, {
      ok: true, synced: false, reason: 'needs-payment-method',
      billable: quantity,
      active_residents: activeResidents, homes: binderHomes.length,
    });
  }
  const { sub, item, itemIndex } = found;
  const oldQuantity = typeof item.quantity === 'number' ? item.quantity : null;
  if (oldQuantity === quantity) {
    return checkoutJson(request, 200, {
      ok: true, synced: true, changed: false, quantity,
      active_residents: activeResidents, homes: binderHomes.length,
    });
  }

  const updated = await stripeSetItemQuantity(env, sub, itemIndex, item, quantity);
  if (!updated) {
    console.error('roster-sync quantity update failed for subscription', sub.id);
    return checkoutJson(request, 502, { error: 'Stripe could not update the resident count just now — the count was not changed. Try again in a moment.' });
  }

  await recordRosterSync(env, {
    account_id: user.id,
    facility_id: facilityId,
    stripe_subscription_id: sub.id,
    stripe_item_id: item.id,
    old_quantity: oldQuantity,
    new_quantity: quantity,
    active_residents: activeResidents,
    homes: binderHomes.length,
    source: 'trigger',
  });
  return checkoutJson(request, 200, {
    ok: true, synced: true, changed: true, quantity,
    previous_quantity: oldQuantity,
    active_residents: activeResidents, homes: binderHomes.length,
  });
}

export default {
  async fetch(request, env) {
    // The one-checkout route, dispatched before the webhook flow: it
    // is not a Stripe call, carries no Stripe signature, and must not
    // be answered by the signature check below. Every other path on
    // this Worker is the webhook, exactly as before.
    let pathname = '';
    try { pathname = new URL(request.url).pathname; } catch (e) { pathname = ''; }
    if (pathname === '/checkout') return handleCheckout(request, env);
    if (pathname === '/roster-sync') return handleRosterSync(request, env);
    if (pathname === '/binder-free-open') return handleBinderFreeOpen(request, env);

    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

    // Before the signature check, deliberately. A missing STRIPE_WEBHOOK_SECRET
    // makes verifyStripe() return false, which answers 400 "Signature
    // verification failed" — blaming Stripe for our own empty environment, and
    // sending whoever reads it to rotate a signing secret that was never the
    // problem.
    //
    // All of them at once, not the first one found, so one redeploy fixes
    // everything rather than uncovering the next name each time.
    //
    // The names go in the BODY, not only the console: the body is what Stripe
    // shows in the delivery log, and the console needs `wrangler tail` to have
    // been running at the moment it happened. They are binding names, never
    // values, and they are already written out in this repo's wrangler.toml —
    // an unauthenticated POST learns nothing here it could not read on GitHub.
    //
    // 500 rather than 4xx so Stripe keeps retrying for its ~3 days: restore the
    // binding, redeploy, and the pending events deliver on their own. That is
    // the difference between a customer who activates without being asked and
    // one who needs a row written by hand.
    const missing = missingBindings(env);
    if (missing.length) {
      console.error('stripe-webhook is misconfigured — missing binding(s):', missing.join(', '));
      return new Response('Worker misconfigured — missing binding(s): ' + missing.join(', '), { status: 500 });
    }

    const raw = await request.text();
    const ok = await verifyStripe(raw, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET);
    // 400, not 500: an unverified request is Stripe's to retry only if it was
    // genuinely ours, and a 500 would have it retry forever.
    if (!ok) return new Response('Signature verification failed', { status: 400 });

    let event;
    try { event = JSON.parse(raw); } catch (e) { return new Response('Bad JSON', { status: 400 }); }
    const obj = (event.data && event.data.object) || {};
    // Present on *.updated events: the fields as they were BEFORE this
    // change. Phase 2 (2026-11-20) reads the previous status to catch the
    // trialing -> active conversion — the moment a trial becomes a paid
    // subscription — exactly once.
    const prevAttrs = (event.data && event.data.previous_attributes) || {};

    // Set when the event succeeded but something is wrong that a human must
    // fix. It rides out in the 200 body, because Stripe records the response
    // body against every delivery and that log is the only thing anybody reads
    // afterwards — console.error needs `wrangler tail` to have been running at
    // the moment it happened, which is to say it needs somebody to have already
    // suspected the problem. The whole lesson of this file is that they won't.
    let warning = null;

    try {
      switch (event.type) {

        // The buyer came back from a Payment Link. This is the only event that
        // carries client_reference_id, so it is where the user <-> subscription
        // mapping is established; the plan itself arrives on the subscription
        // event that follows.
        case 'checkout.session.completed': {
          const subscriptionId = obj.subscription;
          const email = (obj.customer_details && obj.customer_details.email) || obj.customer_email || null;
          // The add-on Payment Links (and the Tello Staff link, cloned
          // from the Small training link) collect a required "Title22
          // account email" custom field — the address the buyer says
          // their account is under, which is NOT necessarily the email
          // they pay with. On 2026-11-21 the account was
          // admin@runp8.com and the Stripe customer was
          // infomomtelo@gmail.com, so the payment email matched nothing
          // and the purchase attributed to nobody. Custom fields exist
          // only on this event, so the account email is tried FIRST
          // here; the payment email remains the fallback, unchanged for
          // every checkout that carries no custom field.
          const accountEmail = checkoutAccountEmail(obj);
          // One checkout (2026-11-25): sessions the /checkout route
          // creates carry the account id as metadata as well as
          // client_reference_id — either names the account directly,
          // ahead of every email path below.
          const sessionAccountId = obj.client_reference_id
            || (obj.metadata && obj.metadata.account_id) || null;
          let userId = await resolveUserId(env, {
            subscriptionId,
            clientReferenceId: sessionAccountId,
            email: accountEmail || email,
          });
          if (!userId && accountEmail && email && accountEmail.toLowerCase() !== email.toLowerCase()) {
            userId = await resolveUserId(env, {
              subscriptionId,
              clientReferenceId: obj.client_reference_id,
              email,
            });
          }
          if (!userId) {
            // 409, not 202. A paid checkout we cannot attribute is not a
            // success to be acknowledged and forgotten — 2xx tells Stripe the
            // event is handled and it is never sent again, so the money lands
            // and nothing is ever written. Any non-2xx makes Stripe retry with
            // backoff for about three days AND shows the delivery red in the
            // dashboard. Both matter: the retry is what heals the case where
            // somebody pays first and creates their account minutes later, and
            // the red row is what tells a human it happened at all.
            console.error('Unattributed checkout session', obj.id, 'email', email || '(none)');
            return new Response('No matching user for checkout session — will retry', { status: 409 });
          }
          if (subscriptionId) {
            const profileOk = await patchProfile(env, userId, {
              title22_subscription_id: subscriptionId,
              title22_plan_expires_at: null,
            });
            const subscriptionOk = await upsertSubscription(env, {
              user_id: userId,
              status: 'active',
              stripe_subscription_id: subscriptionId,
            });
            if (!profileOk || !subscriptionOk) return saveFailed(profileOk, subscriptionOk, subscriptionId);
            // One checkout (2026-11-25): walk the checkout record
            // forward — session -> subscription, state completed.
            // Best-effort in the same sense as the insert that
            // created the row: the staged table may not exist yet,
            // and a missing trace row must never fail the mapping
            // above, which is the part the buyer feels.
            try {
              const recRes = await fetch(
                `${env.SUPABASE_URL}/rest/v1/checkout_sessions?stripe_session_id=eq.${encodeURIComponent(obj.id)}`,
                {
                  method: 'PATCH',
                  headers: { ...sbHeaders(env), 'Prefer': 'return=minimal' },
                  body: JSON.stringify({ stripe_subscription_id: subscriptionId, state: 'completed' }),
                }
              );
              if (!recRes.ok) {
                console.error('checkout_sessions update failed: HTTP ' + recRes.status +
                  ' for session ' + obj.id + ' — the account mapping above is unaffected.');
              }
            } catch (e) {
              console.error('checkout_sessions update failed:', (e && e.message) || String(e));
            }
          }
          break;
        }

        // Where the plan is actually decided, on create, upgrade, downgrade,
        // renewal and payment failure alike.
        case 'customer.subscription.created':
        case 'customer.subscription.updated': {
          let { plan, priceId, metaPlan, tier } = planFromSubscription(obj);
          const email = await stripeCustomerEmail(env, obj.customer);
          const userId = await resolveSubscriptionUser(env, { subscription: obj, email });
          if (!userId) {
            // See the note on checkout.session.completed above. This is the
            // event that decides the plan, so an unattributed one is the
            // difference between a paying customer and someone looking at
            // "Free Trial" after being charged.
            console.error('Unattributed subscription', obj.id, 'email', email || '(none)');
            return new Response('No matching user for subscription — will retry', { status: 409 });
          }
          // One checkout (2026-11-25, build list step 5): a
          // subscription carrying MORE THAN ONE component — a
          // package with the binder riding on it, a binder with
          // staff, training beside either. The single-component
          // branches below cannot serve it: each one BREAKS after
          // stamping its own component, so a package+binder
          // subscription would stamp whichever branch ran first and
          // silently drop the other. Here every component is
          // recognised by the SAME recognizers and stamped by the
          // SAME rules as its single-component branch — the plan
          // patch is the plan path's patch, the binder passes the
          // same filed-agreement guard, the training flag and its
          // emails are the add-on branch's. No second semantics.
          // Single-component subscriptions never enter this branch:
          // componentCount is 1 and they run the exact code they ran
          // before this branch existed, 422s included.
          const staffHit = staffFromSubscription(obj);
          const multiAddon = addonFromSubscription(obj);
          const multiBagree = agreementAddonFromSubscription(obj);
          const planHit = (tier && plan) ? { plan, tier } : null;
          const componentCount = [planHit, multiAddon, multiBagree, staffHit].filter(Boolean).length;
          if (componentCount >= 2) {
            const mActive = obj.status === 'active' || obj.status === 'trialing';
            const mFirstActivation =
              obj.status === 'active' &&
              (event.type === 'customer.subscription.created' || prevAttrs.status === 'trialing');
            // (a) The plan component — the plan path's own patch and
            // subscriptions row, verbatim.
            if (planHit) {
              const periodEnd = periodEndOf(obj);
              const profileOk = await patchProfile(env, userId, {
                title22_plan: mActive ? plan : undefined,
                title22_training_included: (mActive && tier && tier.training) ? true : undefined,
                title22_package: (mActive && tier) ? (tier.pkg || null) : undefined,
                title22_trial_ends_at: mActive ? null : undefined,
                title22_subscription_id: obj.id,
                title22_plan_expires_at: obj.cancel_at_period_end ? periodEnd : null,
              });
              const subscriptionOk = await upsertSubscription(env, {
                user_id: userId,
                plan,
                status: obj.status,
                stripe_subscription_id: obj.id,
                current_period_end: periodEnd,
              });
              if (!profileOk || !subscriptionOk) return saveFailed(profileOk, subscriptionOk, obj.id);
            }
            // (b) A standalone training line beside the other
            // components: the flag, on its own patch, and the same
            // loud note when it was recognised by a fallback.
            if (multiAddon) {
              if (multiAddon.viaFallback) {
                const note =
                  `PRICE MAP IS WRONG — this add-on event was recognised via its ${multiAddon.viaFallback}, ` +
                  `not its price. Stripe sent price ${multiAddon.priceId || '(none)'} for the ${multiAddon.tier} tier. ` +
                  `Add that price to ADDON_PRICES in workers/stripe-webhook/index.js.`;
                console.error(note);
                if (!warning) warning = note;
              }
              if (mActive) await patchProfile(env, userId, { title22_training_included: true });
            }
            // (c) The binder component — the AGREEMENT GUARD,
            // unchanged: filed -> stamp; not filed -> stamp nothing
            // and fire the blocked owner alert. The other components
            // stamp either way: a package the buyer paid for is not
            // held hostage to the binder's paper.
            let binderStamped = false;
            if (multiBagree) {
              if (multiBagree.viaFallback) {
                const note =
                  `PRICE MAP IS WRONG — this binder add-on event was recognised via its ${multiBagree.viaFallback}, ` +
                  `not its price. Stripe sent price ${multiBagree.priceId || '(none)'}. ` +
                  `Add that price to AGREEMENT_ADDON_PRICES in workers/stripe-webhook/index.js.`;
                console.error(note);
                if (!warning) warning = note;
              }
              if (mActive) {
                if (await hasFiledBinderAgreement(env, userId)) {
                  await patchProfile(env, userId, { title22_binder_addon: true });
                  binderStamped = true;
                } else {
                  console.error(
                    'BINDER ADD-ON BLOCKED — subscription', obj.id,
                    'for account', userId, '(buyer', email || '(unknown email)', ')',
                    'paid for the Resident Binder add-on, but NO signed binder agreement is on file ' +
                    'for any of the account\'s facilities. title22_binder_addon was NOT stamped. ' +
                    'The home must sign the agreement in the app; the next subscription.updated ' +
                    'redelivery re-runs the check.'
                  );
                  const alertNote = await notifyBlockedAlert(env, {
                    dedupe_key: 'addon_blocked_no_agreement:' + obj.id,
                    user_id: userId,
                    buyer_email: email,
                    subscription_id: obj.id,
                    price_id: multiBagree.priceId,
                  });
                  if (alertNote) warning = warning ? warning + ' ' + alertNote : alertNote;
                }
              }
            }
            // (d) The staff component — its own patch, deliberately:
            // profiles.title22_staff_addon is added by the staged
            // checkout-sessions migration, and until Eli runs it the
            // column does not exist. A failed staff patch must fail
            // THIS stamp alone, loudly, and nothing else in the cart.
            if (staffHit && mActive) {
              const staffOk = await patchProfile(env, userId, { title22_staff_addon: true });
              if (!staffOk) {
                const note = 'STAFF STAMP FAILED — subscription ' + obj.id +
                  ': the title22_staff_addon patch was refused. Is migrations/2026-11-25_title22_checkout_sessions.sql run yet?' +
                  ' Every other component of this subscription was stamped as normal.';
                console.error(note);
                if (!warning) warning = note;
              }
            }
            // ONE confirmation email for the whole subscription.
            // The email Worker dedupes on subscription_confirmed:<id>,
            // so a second send for a second component would be
            // swallowed anyway — the payload is built once, naming
            // every component it can name. The binder is not
            // named here — it gets its own binder_confirmed email
            // below, in words that describe the binder itself.
            if (mFirstActivation && (planHit || multiAddon)) {
              const note = await notifyCustomerEmail(env, {
                template: 'subscription_confirmed',
                dedupe_key: 'subscription_confirmed:' + obj.id,
                user_id: userId,
                email,
                plan: planHit ? plan : null,
                package: (tier && tier.pkg) || null,
                training_included: !!((tier && tier.training) || multiAddon),
                addon: multiAddon ? multiAddon.tier : null,
              });
              if (note && !warning) warning = note;
              if (multiAddon) {
                const alertNote = await notifyOwnerAlert(env, {
                  dedupe_key: 'addon_owner_alert:' + obj.id,
                  user_id: userId,
                  buyer_email: email,
                  addon: multiAddon.tier,
                  subscription_id: obj.id,
                });
                if (alertNote && !warning) warning = alertNote;
              }
              if ((tier && tier.training) || multiAddon) {
                const kNote = await kickAutoTraining(env, { userId, source: multiAddon && !(tier && tier.training) ? 'addon' : 'package', subscriptionId: obj.id });
                if (kNote && !warning) warning = kNote;
                if (!multiAddon) {
                  const sNote = await notifyOwnerSale(env, { subscriptionId: obj.id, buyerEmail: email, what: (tier && tier.name) || 'a training package' });
                  if (sNote && !warning) warning = sNote;
                }
              }
            }
            // The binder component's own confirmation (2026-11-27):
            // binder_confirmed, under its own dedupe key, so it can
            // neither block nor be blocked by the subscription email
            // above. Sent only when the binder actually stamped —
            // a blocked binder (no agreement) sends the buyer nothing
            // here; the owner alert in (c) carries that case.
            if (mFirstActivation && binderStamped) {
              const bNote = await notifyCustomerEmail(env, {
                template: 'binder_confirmed',
                dedupe_key: 'binder_confirmed:' + obj.id,
                user_id: userId,
                email,
                binder: AGREEMENT_ADDON_PRICES[multiBagree.priceId] || null,
              });
              if (bNote && !warning) warning = bNote;
            }
            break;
          }
          // Resident Binder Add-On — the AGREEMENT GUARD. Eli's rule:
          // NO signed agreement, NO add-on activation. This branch sits
          // BEFORE the training add-on branch, and it has to: a binder
          // price is in NO existing map, so without it a binder
          // subscription would fall through to the 422 refusal below —
          // the buyer paid, and Title22 refused the event instead of
          // making the one decision the rule requires. The add-on
          // cannot be bought yet (AGREEMENT_ADDON_PRICES is empty and
          // no payment link exists); this is defence in depth, built
          // now so the guard is already live the moment a binder
          // price/link exists. A binder purchase stamps
          // profiles.title22_binder_addon and NOTHING else — never a
          // plan, never a package, never the training flag.
          const bagree = agreementAddonFromSubscription(obj);
          if (bagree) {
            if (bagree.viaFallback) {
              // Loud even though it worked — same rule as the other
              // rescues. The map is incomplete and somebody has to
              // complete it.
              const note =
                `PRICE MAP IS WRONG — this binder add-on event was recognised via its ${bagree.viaFallback}, ` +
                `not its price. Stripe sent price ${bagree.priceId || '(none)'}. ` +
                `Add that price to AGREEMENT_ADDON_PRICES in workers/stripe-webhook/index.js.`;
              console.error(note);
              if (!warning) warning = note;
            }
            // Non-active statuses stamp nothing and send nothing —
            // the training branch's discipline, mirrored.
            if (obj.status === 'active' || obj.status === 'trialing') {
              if (await hasFiledBinderAgreement(env, userId)) {
                await patchProfile(env, userId, { title22_binder_addon: true });
                // The buyer confirmation (2026-11-27): the binder
                // template this branch was waiting for now exists in
                // title22-email (binder_confirmed), so the buyer hears
                // from Title22 in words that name the binder -- never
                // the generic plan copy, which would misdescribe the
                // purchase. The variant is read off the price that
                // was charged. Deduped on binder_confirmed:<sub id>,
                // so a redelivery cannot send it twice.
                const bNote = await notifyCustomerEmail(env, {
                  template: 'binder_confirmed',
                  dedupe_key: 'binder_confirmed:' + obj.id,
                  user_id: userId,
                  email,
                  binder: AGREEMENT_ADDON_PRICES[bagree.priceId] || null,
                });
                if (bNote && !warning) warning = bNote;
              } else {
                // Paid, but NOT activated: no agreement on file. Stamp
                // nothing, and make the block impossible to miss — the
                // buyer paid for something that stayed off, so a human
                // must see this: a loud console line AND the owner
                // alert. The alert's note is APPENDED to any warning
                // already set (not dropped behind the price-map note
                // above), because this is the note that carries a job.
                console.error(
                  'BINDER ADD-ON BLOCKED — subscription', obj.id,
                  'for account', userId, '(buyer', email || '(unknown email)', ')',
                  'paid for the Resident Binder add-on, but NO signed binder agreement is on file ' +
                  'for any of the account\'s facilities. title22_binder_addon was NOT stamped. ' +
                  'The home must sign the agreement in the app; the next subscription.updated ' +
                  'redelivery re-runs the check.'
                );
                const alertNote = await notifyBlockedAlert(env, {
                  dedupe_key: 'addon_blocked_no_agreement:' + obj.id,
                  user_id: userId,
                  buyer_email: email,
                  subscription_id: obj.id,
                  price_id: bagree.priceId,
                });
                if (alertNote) warning = warning ? warning + ' ' + alertNote : alertNote;
              }
            }
            break;
          }
          // Staff Training Add-On (2026-11-22). A training-only purchase:
          // it stamps the training flag and NOTHING else — never
          // title22_plan, never title22_package, and no plan row in the
          // subscriptions table (a row there with no plan name would read
          // as a plan nobody can identify). Before this branch existed,
          // the four add-on prices were unmapped and this case refused
          // them with the 422 below: the buyer paid, Stripe showed an
          // active subscription, and Title22 did nothing at all — the
          // activation was a by-hand step that nobody was alerted to
          // take, and on 2026-11-21 a real $20 purchase sat unconfirmed
          // for exactly that reason.
          const addon = addonFromSubscription(obj);
          if (addon) {
            if (addon.viaFallback) {
              // Loud even though it worked — same rule as the plan
              // rescues below. The map is incomplete and somebody has
              // to complete it.
              const note =
                `PRICE MAP IS WRONG — this add-on event was recognised via its ${addon.viaFallback}, ` +
                `not its price. Stripe sent price ${addon.priceId || '(none)'} for the ${addon.tier} tier. ` +
                `Add that price to ADDON_PRICES in workers/stripe-webhook/index.js.`;
              console.error(note);
              if (!warning) warning = note;
            }
            if (obj.status === 'active' || obj.status === 'trialing') {
              await patchProfile(env, userId, { title22_training_included: true });
            }
            // The confirmation email, on the same two moments as a
            // plan's: created already active (paid on the spot), and
            // trialing -> active. The add-on links carry no trial, so in
            // practice the created event is the one — the second moment
            // is here so the rule is the same rule everywhere. The
            // dedupe key is the subscription id, so a redelivery of
            // either moment cannot re-send.
            const firstActivation =
              obj.status === 'active' &&
              (event.type === 'customer.subscription.created' || prevAttrs.status === 'trialing');
            if (firstActivation) {
              const note = await notifyCustomerEmail(env, {
                template: 'subscription_confirmed',
                dedupe_key: 'subscription_confirmed:' + obj.id,
                user_id: userId,
                email,
                plan: null,
                package: null,
                training_included: true,
                addon: addon.tier,
              });
              if (note && !warning) warning = note;
              // And the owner's half of the same moment (2026-11-22,
              // notification-only since 2026-11-30): the buyer is told
              // enrollment is set up from inside Title22, and the owner
              // is told the add-on is active — his alert, his dedupe
              // key, and a failure here changes nothing above: not the
              // flag, not the confirmation, not the 200.
              const alertNote = await notifyOwnerAlert(env, {
                dedupe_key: 'addon_owner_alert:' + obj.id,
                user_id: userId,
                buyer_email: email,
                addon: addon.tier,
                subscription_id: obj.id,
              });
              if (alertNote && !warning) warning = alertNote;
              const kNote = await kickAutoTraining(env, { userId, source: 'addon', subscriptionId: obj.id });
              if (kNote && !warning) warning = kNote;
            }
            break;
          }
          // Tello Staff Add-On (2026-11-25). A staff-only purchase:
          // it stamps profiles.title22_staff_addon and NOTHING else —
          // never a plan, never a package, never the training flag.
          // Before this branch existed, the staff price was in no map
          // at all, so a Tello Staff subscription fell through to the
          // 422 below and the purchase activated nothing here. No
          // buyer email, deliberately, on the binder branch's
          // reasoning: the only template available is
          // subscription_confirmed, whose words describe a Title22
          // plan, and Tello Staff has its own app and its own
          // sign-in — a "your Title22 plan is active" email would
          // tell the buyer the wrong thing.
          const staffSingle = staffFromSubscription(obj);
          if (staffSingle) {
            if (obj.status === 'active' || obj.status === 'trialing') {
              const staffOk = await patchProfile(env, userId, { title22_staff_addon: true });
              if (!staffOk) {
                const note = 'STAFF STAMP FAILED — subscription ' + obj.id +
                  ': the title22_staff_addon patch was refused. Is migrations/2026-11-25_title22_checkout_sessions.sql run yet?';
                console.error(note);
                if (!warning) warning = note;
              }
            }
            break;
          }
          // Records-only (2026-11-23): the subscription is sitting on
          // the $9 price the refund handler swapped it to (see
          // recordsOnlyFromSubscription above). Stamp EXACTLY the state
          // the refund handler stamps — the training off, the package
          // cleared, title22_plan left untouched — and keep the
          // subscriptions row current on the same terms as the normal
          // path below, minus the plan: this state has no plan of its
          // own to write, and the refund handler's row already carries
          // the plan the buyer kept. Idempotent by construction: a
          // redelivery, or the swap's own update arriving after the
          // refund handler already stamped, writes the same two fields
          // again and nothing else.
          //
          // NO email of any kind here, and that is load-bearing: this
          // branch breaks before the firstActivation block below, so a
          // records-only 'created' can never fire subscription_confirmed
          // and an update can never fire an alert. A $9 renewal is the
          // continuation of a refunded subscription, not an activation —
          // the buyer already got the refund email from the refund
          // handler, and a "your subscription is confirmed" arriving on
          // top of it would tell them the opposite of what happened.
          if (recordsOnlyFromSubscription(env, obj)) {
            await patchProfile(env, userId, {
              title22_training_included: false,
              title22_package: null,
            });
            await upsertSubscription(env, {
              user_id: userId,
              status: obj.status,
              stripe_subscription_id: obj.id,
              current_period_end: periodEndOf(obj),
            });
            break;
          }
          if (!plan) {
            // The price did not match. Before refusing a payment, ask Stripe
            // what this price IS and try to name the tier from its product —
            // see PRODUCT_PLANS for why a second identifier exists at all.
            const price = await stripePrice(env, priceId);
            const productId = price && (typeof price.product === 'string' ? price.product : price.product && price.product.id);
            const viaProduct = normalisePlan(PRODUCT_PLANS[productId]);
            if (viaProduct) {
              // Deliberately loud even though it worked. This is a rescue, not
              // a normal path: the map is WRONG and somebody has to correct it,
              // and a silent success is how it would stay wrong forever.
              const note =
                `PRICE MAP IS WRONG — this event was rescued via its product. ` +
                `Stripe sent price ${priceId}, product ${productId} -> ${viaProduct}. ` +
                `Add ${priceId} to PRICE_PLANS in workers/stripe-webhook/index.js.`;
              console.error(note);
              warning = note;
              plan = viaProduct;
            } else if (metaPlan) {
              // Third and last path, and the weakest: a plan typed by hand
              // into the Payment Link's subscription metadata in the Stripe
              // dashboard. It is checked against KNOWN_PLANS by normalisePlan
              // before it gets here, so it cannot write a tier the app is not
              // keyed on — but it is still somebody's typing, and reaching it
              // at all means neither identifier matched.
              //
              // Loud for the same reason the product rescue is loud: the
              // account is granted, so nothing visibly breaks, and a silent
              // success is how a wrong price map survives to the next customer.
              const note =
                `PRICE MAP IS WRONG — this event was rescued from hand-typed ` +
                `subscription metadata, after BOTH the price and the product ` +
                `failed to match. Stripe sent price ${priceId}, product ` +
                `${productId || '(unknown)'}; metadata says ${metaPlan}. ` +
                `Add ${priceId} to PRICE_PLANS in workers/stripe-webhook/index.js.`;
              console.error(note);
              warning = note;
              plan = metaPlan;
            } else {
              // Still no. Refuse — but say everything we know, in the BODY,
              // because the delivery log is what a human reads afterwards and
              // "Unmapped price: <id>" cost four days of reading it off a
              // photograph of a screen.
              const known = Object.keys(PRICE_PLANS).join(', ');
              const body =
                `Unmapped price: ${priceId}\n` +
                `Stripe says: ${describePrice(price)}\n` +
                `Known prices: ${known}\n` +
                `Known products: ${Object.keys(PRODUCT_PLANS).join(', ')}\n` +
                `Subscription metadata plan: ${(obj.metadata && obj.metadata.plan) || '(none)'}` +
                `${obj.metadata && obj.metadata.plan && !metaPlan ? ' (not a known plan)' : ''}`;
              console.error('Unmapped Stripe price', priceId, 'on subscription', obj.id, '-', describePrice(price));
              return new Response(body, { status: 422 });
            }
          }
          const periodEnd = periodEndOf(obj);
          const active = obj.status === 'active' || obj.status === 'trialing';
          const profileOk = await patchProfile(env, userId, {
            title22_plan: active ? plan : undefined,
            // Package prices only: training is inside the price, so stamp
            // the flag the app's training gate reads. `tier` is set only
            // when the price matched PRICE_PLANS directly — an event rescued
            // via product or metadata does not stamp it, which is one more
            // reason the loud rescue warnings above have to be acted on.
            // undefined on every non-package price, so JSON.stringify drops
            // the key and nothing changes for Lite/Multi-Home/legacy.
            title22_training_included: (active && tier && tier.training) ? true : undefined,
            // Which package, on the same terms as the flag above — plus one
            // difference. A directly matched package price writes its pkg
            // key ('pkg1'|'pkg2'|'pkg3'); a directly matched LEGACY price
            // writes null, clearing a stale package when a subscriber moves
            // from a package back to a legacy price. The clear matters: the
            // app lifts the facility cap on 'pkg3' alone, so a stale 'pkg3'
            // would leave a downgraded account uncapped. Rescued events
            // (tier unset) and non-active events drop the key, exactly like
            // the flag. (Cap-fix, 2026-11-19; the column is statement 5 in
            // capfix-build/statement-5.sql — it must exist before deploy.)
            title22_package: (active && tier) ? (tier.pkg || null) : undefined,
            // A paid plan is being written, so the trial is over: clear its
            // end stamp in the same patch. readEntitlement checks paid
            // plans first, but other readers of this column (the email
            // worker's owner notice prints a "Trial ends" row from it)
            // would otherwise keep calling a payer a trialist (F7).
            title22_trial_ends_at: active ? null : undefined,
            title22_subscription_id: obj.id,
            // Stamped only when Stripe says the sub is ending, so
            // resolveEntitlement locks access at period end rather than
            // immediately. An active sub carries no expiry.
            title22_plan_expires_at: obj.cancel_at_period_end ? periodEnd : null,
          });
          const subscriptionOk = await upsertSubscription(env, {
            user_id: userId,
            plan,
            status: obj.status,
            stripe_subscription_id: obj.id,
            current_period_end: periodEnd,
          });
          if (!profileOk || !subscriptionOk) return saveFailed(profileOk, subscriptionOk, obj.id);
          // Phase 2 (2026-11-20): the subscription_confirmed email, once
          // per subscription. Two moments count as the start: created
          // already active (paid on the spot), and trialing -> active (the
          // trial converted — seen via previous_attributes). A plain
          // 'created' in trialing sends nothing: no money has moved, and
          // the confirmation belongs with the first charge. The email
          // Worker dedupes on the subscription id, so even if both
          // moments somehow fired, the customer gets exactly one email.
          const firstActivation =
            obj.status === 'active' &&
            (event.type === 'customer.subscription.created' || prevAttrs.status === 'trialing');
          if (firstActivation && plan) {
            const note = await notifyCustomerEmail(env, {
              template: 'subscription_confirmed',
              dedupe_key: 'subscription_confirmed:' + obj.id,
              user_id: userId,
              email,
              plan,
              package: (tier && tier.pkg) || null,
              training_included: !!(tier && tier.training),
            });
            if (note && !warning) warning = note;
            if (tier && tier.training) {
              const kNote = await kickAutoTraining(env, { userId, source: 'package', subscriptionId: obj.id });
              if (kNote && !warning) warning = kNote;
              const sNote = await notifyOwnerSale(env, { subscriptionId: obj.id, buyerEmail: email, what: tier.name || 'a training package' });
              if (sNote && !warning) warning = sNote;
            }
          }
          break;
        }

        // The downgrade path. Access runs to the end of the paid period.
        case 'customer.subscription.deleted': {
          // A cancelled ADD-ON ends only the add-on (2026-11-22), so it
          // never reaches the generic path below: that path stamps
          // title22_plan_expires_at, which the app reads as the PLAN
          // ending — running it here would lock a package subscriber's
          // access at period end for cancelling a $20 extra. The
          // training flag is NOT cleared either, deliberately: a
          // cancellation never un-stamps title22_training_included in
          // this file, so the add-on mirrors the package path rather
          // than inventing a second semantics. Switching training off
          // when an add-on or package ENDS is a product decision that
          // has not been taken; until it is, both paths behave the
          // same way. (The one un-stamp that exists — a verified FULL
          // REFUND, charge.refunded below — is a different decision,
          // Eli's refund rule of 2026-11-23, and reaches nothing here.)
          //
          // One checkout (2026-11-25): the recognizers run over the
          // whole subscription first, because a cart subscription
          // carries several components and ends as ONE cancellation.
          // A single-component cancellation behaves exactly as it did
          // before this block existed — the training break above all —
          // and the multi-component path is marked where it diverges.
          const dAddon = addonFromSubscription(obj);
          const dBagree = agreementAddonFromSubscription(obj);
          const dStaff = staffFromSubscription(obj);
          const dPlanTier = planFromSubscription(obj).tier || null;
          const dComponents = [dPlanTier, dAddon, dBagree, dStaff].filter(Boolean).length;
          if (dAddon && dComponents < 2) break;
          const email = await stripeCustomerEmail(env, obj.customer);
          const userId = await resolveUserId(env, { subscriptionId: obj.id, email });
          // Deliberately still 202, and the only one. A cancellation we cannot
          // attribute has nothing to heal: there is no account to unlock and
          // no money at stake, so three days of retries would be noise that
          // trains everyone to ignore red rows in the delivery log. Logged,
          // acknowledged, dropped.
          if (!userId) {
            console.warn('Unattributed cancellation', obj.id, '— acknowledged, nothing to do');
            return new Response('No matching user for cancellation', { status: 202 });
          }
          // Stop NEW automatic enrollments for a cancelled training subscription.
          // Courses already assigned stay with the staff. The daily reconcile
          // restarts the account if another live training subscription exists.
          if ((dPlanTier && dPlanTier.training) || dAddon) {
            const eNote = await kickAutoTraining(env, { userId, mode: 'end', reason: 'cancelled' });
            if (eNote && !warning) warning = eNote;
          }
          // A cancelled BINDER add-on ends only the binder add-on, on
          // the same terms as the training add-on above: it never
          // reaches the generic path below (which would stamp
          // title22_plan_expires_at and read as the PLAN ending). Its
          // one stamp is the mirror of its activation — the flag the
          // guard branch set comes off.
          if (dBagree && dComponents < 2) {
            await patchProfile(env, userId, { title22_binder_addon: false });
            break;
          }
          // A cancelled Tello Staff add-on, alone, ends only itself —
          // the mirror of the binder branch above, on its own patch.
          if (dStaff && dComponents < 2) {
            await patchProfile(env, userId, { title22_staff_addon: false });
            break;
          }
          if (dComponents >= 2) {
            // The whole cart subscription was cancelled, so every
            // component on it ends together: the add-on flags come
            // off (each on its own patch, as everywhere in this
            // build), the training flag stays — the deliberate
            // no-un-stamp above applies to the package it rode in
            // on, unchanged — and a plan component takes the generic
            // path below. With no plan component there is nothing
            // further to stamp, and the cancellation is done.
            if (dBagree) await patchProfile(env, userId, { title22_binder_addon: false });
            if (dStaff) await patchProfile(env, userId, { title22_staff_addon: false });
            if (!dPlanTier) break;
          }
          const periodEnd = periodEndOf(obj) || new Date().toISOString();
          await patchProfile(env, userId, { title22_plan_expires_at: periodEnd });
          await upsertSubscription(env, {
            user_id: userId,
            status: 'canceled',
            stripe_subscription_id: obj.id,
            current_period_end: periodEnd,
          });
          break;
        }

        // A package invoice was paid. The plan itself is decided by the
        // subscription events above; this event ONLY writes the CTC split
        // ledger row (the auto-split, added 2026-11-19). Both spellings are
        // handled because Stripe has used both across API versions —
        // invoice.payment_succeeded is the name the build sheet uses, and
        // invoice.paid is its current twin; the ledger insert is idempotent
        // per invoice_id, so an invoice arriving under both names still
        // produces exactly one row. writeLedgerForInvoice never throws, so
        // a ledger problem can never fail this delivery or touch plan
        // activation — it comes back as a warning in the 200 body.
        //
        // NOTE: the `memorable-wonder` destination must be subscribed to
        // these event types in the Stripe dashboard, or this case never
        // runs. Today it subscribes only to checkout.session.completed and
        // the customer.subscription.* events (see wrangler.toml).
        case 'invoice.payment_succeeded':
        case 'invoice.paid': {
          const note = await writeLedgerForInvoice(env, obj);
          if (note && !warning) warning = note;
          break;
        }

        // A payment attempt failed (phase 2, 2026-11-20). The plan is NOT
        // touched here: Stripe retries on its own schedule, and if the
        // subscription is finally cancelled, the subscription events above
        // are what end access. This case only asks title22-email to tell
        // the customer — once per failed attempt, via the dedupe key's
        // attempt count.
        //
        // NOTE: the `memorable-wonder` destination must be subscribed to
        // invoice.payment_failed in the Stripe dashboard, or this case
        // never runs. It is NOT in the list the Nov 19 bundle build added
        // (invoice.payment_succeeded / invoice.paid) — see wrangler.toml.
        case 'invoice.payment_failed': {
          const subId = typeof obj.subscription === 'string'
            ? obj.subscription
            : (obj.subscription && obj.subscription.id) || null;
          const invEmail = obj.customer_email || await stripeCustomerEmail(env, obj.customer);
          const invUserId = await resolveUserId(env, { subscriptionId: subId, email: invEmail });
          if (!invUserId && !invEmail) {
            const note = 'PAYMENT-FAILED EMAIL SKIPPED — invoice ' + obj.id +
              ' could not be attributed to an account; no email was sent.';
            console.error(note);
            if (!warning) warning = note;
            break;
          }
          // Name the plan from the invoice's own lines when a line carries
          // a mapped price; otherwise the email template falls back to
          // generic wording. Both loops below — and the ledger — read
          // lines through linePriceId() (2026-11-23), the helper the
          // refund handler uses: a classic-only line.price.id read
          // names nothing on a current-shape line, so the failure
          // email would have fallen back to generic wording for a
          // package or add-on it could perfectly well have named.
          let invPlan = null, invPkg = null, invTraining = false;
          for (const line of (obj.lines && obj.lines.data) || []) {
            const t = PRICE_PLANS[linePriceId(line)];
            if (t) {
              invPlan = normalisePlan(t.plan);
              invPkg = t.pkg || null;
              invTraining = !!t.training;
              break;
            }
          }
          // An add-on invoice names no plan. Name the add-on instead
          // (2026-11-22), so the failure email talks about the training
          // extra that failed — and never tells an add-on buyer their
          // package ended when they may not have one.
          let invAddon = null;
          if (!invPlan) {
            for (const line of (obj.lines && obj.lines.data) || []) {
              const at = ADDON_PRICES[linePriceId(line)];
              if (at) { invAddon = at; invTraining = true; break; }
            }
          }
          const note = await notifyCustomerEmail(env, {
            template: 'payment_failed',
            dedupe_key: 'payment_failed:' + obj.id + ':' + (obj.attempt_count || 1),
            user_id: invUserId,
            email: invEmail,
            plan: invPlan,
            package: invPkg,
            training_included: invTraining,
            addon: invAddon,
            amount_due: typeof obj.amount_due === 'number' ? obj.amount_due / 100 : null,
          });
          if (note && !warning) warning = note;
          break;
        }

        // A refund (added 2026-11-23, Eli's refund rule, in his words:
        // "If refunded the subscription should continue $9 because only
        // the training is cancelled" — "They will have full refund but
        // renew the $9 and keeps offering the training add-on"). The
        // refund itself is issued in Stripe by a human or a Stripe flow;
        // this case only REACTS to it, and only to a FULL refund: the
        // training is cancelled (the flag comes off — the first and only
        // un-stamp of title22_training_included in this file, kept
        // deliberately narrow: a verified full refund, nothing else), a
        // package subscription is swapped to the $9 records-only price
        // so it CONTINUES at $9 instead of ending, and both sides are
        // emailed. The training add-on "keeps being offered" on its own:
        // the app's training gate keys off the flag, so flag-off is the
        // offer coming back — no app change, no code here for it.
        // A partial refund changes nothing: the buyer kept part of the
        // product, so the product stays.
        //
        // NOTE: the `memorable-wonder` destination must be subscribed to
        // charge.refunded in the Stripe dashboard, or this case never
        // runs — the same silent-never-runs failure mode as the invoice
        // events before it. See wrangler.toml.
        case 'charge.refunded': {
          if (typeof obj.amount !== 'number' || obj.amount <= 0) break;
          if ((obj.amount_refunded || 0) < obj.amount) {
            // PARTIAL refunds (2026-11-27, line-aware): a partial
            // unwinds ONLY when it is exactly one component line's
            // amount on the charge's invoice -- the shape of
            // "refund the binder, keep the rest" from the
            // dashboard. The package line is never partially
            // unwound: Eli's package rule (training off + the $9
            // swap) is a whole-purchase instrument. Anything else
            // stays the log-only no-action it has always been.
            const pInvoiceRef = typeof obj.invoice === 'string' ? obj.invoice
              : (obj.invoice && obj.invoice.id) || null;
            let pHandled = false;
            if (pInvoiceRef) {
              const pInvoice = (obj.invoice && typeof obj.invoice === 'object')
                ? obj.invoice : await stripeInvoice(env, pInvoiceRef);
              if (pInvoice) {
                const pLines = (pInvoice.lines && pInvoice.lines.data) || [];
                const matches = pLines.filter(l => l && l.amount === obj.amount_refunded);
                if (matches.length === 1) {
                  const pid = linePriceId(matches[0]);
                  const pBinder = pid && AGREEMENT_ADDON_PRICES[pid];
                  const pStaff = pid && STAFF_PRICES[pid];
                  const pAddon = pid && ADDON_PRICES[pid];
                  if (pBinder || pStaff || pAddon) {
                    const pSubId = typeof pInvoice.subscription === 'string' ? pInvoice.subscription
                      : (pInvoice.subscription && pInvoice.subscription.id) || null;
                    const pEmail = pInvoice.customer_email || await stripeCustomerEmail(env, pInvoice.customer || obj.customer);
                    const pUser = await resolveUserId(env, { subscriptionId: pSubId, email: pEmail });
                    if (!pUser) {
                      console.error('Unattributed partial refund', obj.id, 'email', pEmail || '(none)');
                      return new Response('No matching user for refund -- will retry', { status: 409 });
                    }
                    if (pBinder) {
                      await patchProfile(env, pUser, { title22_binder_addon: false });
                      const bNote = await notifyCustomerEmail(env, {
                        template: 'refund_binder_removed',
                        dedupe_key: 'refund_binder_buyer:' + obj.id,
                        user_id: pUser, email: pEmail,
                        binder: pBinder,
                        refund_amount: obj.amount_refunded / 100,
                      });
                      if (bNote && !warning) warning = bNote;
                      const aNote = await notifyRefundOwnerAlert(env, {
                        dedupe_key: 'refund_binder_owner_alert:' + obj.id,
                        user_id: pUser, buyer_email: pEmail,
                        kind: 'binder', binder: pBinder,
                        package: null, addon: null,
                        swap_failed: false, swap_note: null,
                        subscription_id: pSubId, charge_id: obj.id,
                      });
                      if (aNote && !warning) warning = aNote;
                    } else if (pStaff) {
                      await patchProfile(env, pUser, { title22_staff_addon: false });
                      console.log('charge.refunded: partial refund unwound the Tello Staff line on charge', obj.id);
                    } else if (pAddon) {
                      await patchProfile(env, pUser, { title22_training_included: false });
                      const bNote = await notifyCustomerEmail(env, {
                        template: 'refund_training_removed',
                        dedupe_key: 'refund_buyer:' + obj.id,
                        user_id: pUser, email: pEmail,
                        plan: null, package: null, training_included: false,
                        addon: pAddon, refund_kind: 'addon',
                        records_renewal: false,
                        refund_amount: obj.amount_refunded / 100,
                      });
                      if (bNote && !warning) warning = bNote;
                      const aNote = await notifyRefundOwnerAlert(env, {
                        dedupe_key: 'refund_owner_alert:' + obj.id,
                        user_id: pUser, buyer_email: pEmail,
                        kind: 'addon', package: null, addon: pAddon,
                        swap_failed: false, swap_note: null,
                        subscription_id: pSubId, charge_id: obj.id,
                      });
                      if (aNote && !warning) warning = aNote;
                    }
                    pHandled = true;
                  }
                }
              }
            }
            if (!pHandled) {
              console.log('charge.refunded: partial refund on charge', obj.id,
                '($' + ((obj.amount_refunded || 0) / 100).toFixed(2) + ' of $' + (obj.amount / 100).toFixed(2) +
                ') -- no action; a partial unwinds only on an exact one-line match (binder, staff or training line)');
            }
            break;
          }
          // Resolution has TWO routes, because the charge's shape
          // depends on the API version the destination is pinned to.
          // PRIMARY: the charge names its invoice (obj.invoice) — the
          // route this handler was built on. FALLBACK: it does not —
          // the 2026-03-25.dahlia shape, which removed the field —
          // and the subscription is found from the customer outwards.
          // Both routes land in the same tail: attribution, the
          // un-stamp, the swap, the emails. Only the reaching differs.
          let invoice = null, refundSubId = null, refundSub = null;
          let tier = null, pkgPriceId = null, addonTier = null;
          // Line-aware components (2026-11-27): the binder and staff
          // lines of the same purchase, detected beside the package /
          // add-on reading in both routes and unwound in the
          // component tail below. binderAmount is the binder LINE's
          // own amount in cents -- the buyer email may only ever
          // name that, never the whole charge's.
          let binderHit = false, binderVariant = null, binderAmount = null;
          let staffHit = false, staffKind = null;
          let refundEmail = null;
          // Set only by the fallback route: the refunded subscription
          // already sits on the $9 records-only price — a state only
          // the swap below ever creates — so this delivery is a
          // redelivery of a refund already processed, whose original
          // package tier could not be rebuilt (see there).
          let alreadyProcessedRecords = false;

          const invoiceRef = typeof obj.invoice === 'string' ? obj.invoice
            : (obj.invoice && obj.invoice.id) || null;
          if (invoiceRef) {
            invoice = (obj.invoice && typeof obj.invoice === 'object')
              ? obj.invoice
              : await stripeInvoice(env, invoiceRef);
            if (!invoice) {
              // The invoice EXISTS (the charge names it) but could not be
              // read — transient until proven otherwise, so fail the
              // delivery and let Stripe retry, rather than acknowledge a
              // refund we never processed.
              throw new Error('charge.refunded: invoice ' + invoiceRef + ' could not be read from Stripe');
            }
            refundSubId = typeof invoice.subscription === 'string' ? invoice.subscription
              : (invoice.subscription && invoice.subscription.id) || null;

            // What was refunded? The invoice's own lines are the record of
            // what was PAID FOR — they still name the package or add-on
            // price after the subscription's price has been swapped, which
            // is what makes a redelivery recognisable. The subscription's
            // current items are the fallback, read the same way the
            // subscription handler reads them. Line price ids are read
            // through linePriceId(): current lines nest the price at
            // pricing.price_details.price instead of price.id — the same
            // API drift as the missing charge.invoice, one level down.
            const lines = (invoice.lines && invoice.lines.data) || [];
            for (const line of lines) {
              const pid = linePriceId(line);
              const t = pid && PRICE_PLANS[pid];
              if (t && t.pkg) { tier = t; pkgPriceId = pid; break; }
            }
            if (!tier) {
              for (const line of lines) {
                const pid = linePriceId(line);
                const at = pid && ADDON_PRICES[pid];
                if (at) { addonTier = at; break; }
              }
            }
            for (const line of lines) {
              const pid = linePriceId(line);
              if (pid && AGREEMENT_ADDON_PRICES[pid]) {
                binderHit = true;
                binderVariant = AGREEMENT_ADDON_PRICES[pid];
                if (typeof line.amount === 'number') binderAmount = line.amount;
              }
              if (pid && STAFF_PRICES[pid]) { staffHit = true; staffKind = STAFF_PRICES[pid]; }
            }
            if (!tier && !addonTier && refundSubId) {
              refundSub = await stripeSubscription(env, refundSubId);
              if (refundSub) {
                const a = addonFromSubscription(refundSub);
                if (a) addonTier = a.tier;
                else {
                  const p = planFromSubscription(refundSub);
                  if (p.tier && p.tier.pkg) { tier = p.tier; pkgPriceId = p.priceId; }
                }
                const bg = agreementAddonFromSubscription(refundSub);
                if (bg) {
                  binderHit = true;
                  binderVariant = AGREEMENT_ADDON_PRICES[bg.priceId] || null;
                  const bit = ((refundSub.items && refundSub.items.data) || [])
                    .find(it => it.price && it.price.id === bg.priceId);
                  if (bit && bit.price && typeof bit.price.unit_amount === 'number') {
                    binderAmount = bit.price.unit_amount * (bit.quantity || 1);
                  }
                }
                const sf = staffFromSubscription(refundSub);
                if (sf) { staffHit = true; staffKind = sf.kind; }
              }
            }
            refundEmail = invoice.customer_email || await stripeCustomerEmail(env, invoice.customer || obj.customer);
          } else {
            // FALLBACK route (2026-11-23 — the live fix). The
            // memorable-wonder destination is pinned to Stripe API
            // 2026-03-25.dahlia, whose charge objects carry NO invoice
            // field at all, so the primary route's first step named
            // nothing and every real refund exited at the old "has no
            // invoice" break with a bare {"received": true}. Proven
            // live that day: Eli's $29 package purchase
            // (sub_1Uf48SAH9qPFLg893UfeXn6R, charge
            // ch_3Uf48QAH9qPFLg893Man0D70) was refunded in full; the
            // charge.refunded delivery and a manual resend both
            // answered the bare ack and nothing happened — no flag
            // off, no swap, no emails. The build's fixtures had
            // modelled the OLD charge shape (with invoice), which is
            // why the suite passed while live failed.
            //
            // Resolve from the customer outwards instead: list the
            // customer's subscriptions and run the SAME recognizers
            // the subscription handler runs over their items. That
            // reading is proven in the current shape — the
            // subscription handler stamped plan lite from this very
            // subscription's items the same morning.
            const customerId = typeof obj.customer === 'string' ? obj.customer
              : (obj.customer && obj.customer.id) || null;
            if (!customerId) {
              // No invoice and no customer: nothing to resolve
              // through. On this shared Stripe account that is another
              // business's one-off charge. Not ours; acknowledge quietly.
              console.log('charge.refunded: charge', obj.id, 'has no invoice and no customer — nothing to do');
              break;
            }
            const candidates = await stripeCustomerSubscriptions(env, customerId);
            if (!candidates) {
              // The list could not be read — transient until proven
              // otherwise, exactly like an unreadable invoice on the
              // primary route: fail the delivery and let Stripe retry.
              throw new Error('charge.refunded: subscriptions for customer ' + customerId + ' could not be read from Stripe');
            }
            // What each candidate IS, by the existing recognizers.
            // 'package' / 'addon': a live purchase this refund can
            // belong to. 'records': the subscription already sits
            // entirely on the $9 records-only price — only the swap
            // below ever puts one there — so this is a package refund
            // ALREADY processed, and this delivery is its redelivery.
            const involved = [];
            for (const cand of candidates) {
              const a = addonFromSubscription(cand);
              if (a) { involved.push({ sub: cand, kind: 'addon', addonTier: a.tier }); continue; }
              const p = planFromSubscription(cand);
              if (p.tier && p.tier.pkg) { involved.push({ sub: cand, kind: 'package', tier: p.tier, pkgPriceId: p.priceId }); continue; }
              if (recordsOnlyFromSubscription(env, cand)) involved.push({ sub: cand, kind: 'records' });
            }
            let chosen = null;
            if (involved.length === 1) {
              chosen = involved[0];
            } else if (involved.length > 1) {
              // The charge belongs to ONE of them. Strongest first:
              // ownership — a candidate whose latest invoice names
              // this charge (or its payment intent) is the refunded
              // one, whichever kind it is. That is also what keeps a
              // redelivery (whose subscription is the records-only
              // one, and whose latest invoice IS the refunded invoice)
              // from landing on a housemate's live subscription, and
              // vice versa. With no determinable owner, a live
              // purchase outranks a records-only tail — a fresh
              // refund's subscription still sits on its purchase
              // price — and the most recently created wins within a
              // kind.
              for (const x of involved) {
                const invRef = typeof x.sub.latest_invoice === 'string' ? x.sub.latest_invoice
                  : (x.sub.latest_invoice && x.sub.latest_invoice.id) || null;
                if (!invRef) continue;
                const inv = await stripeInvoice(env, invRef);
                if (inv && invoiceNamesCharge(inv, obj)) { chosen = x; break; }
              }
              if (!chosen) {
                const byCreatedDesc = (a, b) => (b.sub.created || 0) - (a.sub.created || 0);
                chosen = involved.filter(x => x.kind !== 'records').sort(byCreatedDesc)[0]
                  || involved.slice().sort(byCreatedDesc)[0];
              }
            }
            if (chosen) {
              refundSub = chosen.sub;
              refundSubId = chosen.sub.id;
              if (chosen.kind === 'package') { tier = chosen.tier; pkgPriceId = chosen.pkgPriceId; }
              else if (chosen.kind === 'addon') { addonTier = chosen.addonTier; }
              else {
                // REDELIVERY of a package refund already processed.
                // The items now name only the $9 price, so rebuild the
                // tier from the plan the first pass left on the
                // subscriptions row and let the package branch below
                // run its idempotent tail: the swap is skipped
                // (alreadyRecords), the state patch is a no-op write,
                // and the emails are stopped by their claims. (The
                // primary route needs no such rebuild: the invoice
                // lines still name the original price.) If the tier
                // cannot be rebuilt, alreadyProcessedRecords takes the
                // shorter tail after attribution.
                const rebuilt = packageTierForPlan(await subscriptionRowPlan(env, chosen.sub.id));
                if (rebuilt) { tier = rebuilt.tier; pkgPriceId = rebuilt.priceId; }
                else alreadyProcessedRecords = true;
              }
            }
            if (chosen) {
              const bg = agreementAddonFromSubscription(chosen.sub);
              if (bg) {
                binderHit = true;
                binderVariant = AGREEMENT_ADDON_PRICES[bg.priceId] || null;
                const bit = ((chosen.sub.items && chosen.sub.items.data) || [])
                  .find(it => it.price && it.price.id === bg.priceId);
                if (bit && bit.price && typeof bit.price.unit_amount === 'number') {
                  binderAmount = bit.price.unit_amount * (bit.quantity || 1);
                }
              }
              const sf = staffFromSubscription(chosen.sub);
              if (sf) { staffHit = true; staffKind = sf.kind; }
            } else {
              // No package / add-on / records candidate: the refunded
              // purchase may be a binder-only or staff-only
              // subscription, which the involved-reading above cannot
              // see. Pick its owner by the same discipline -- latest
              // invoice naming the charge first, then most recent --
              // and let the component tail do the whole job.
              const extras = [];
              for (const cand of candidates) {
                const bg = agreementAddonFromSubscription(cand);
                const sf = staffFromSubscription(cand);
                if (bg || sf) extras.push({ sub: cand, bg, sf });
              }
              let pick = null;
              for (const x of extras) {
                const invRef = typeof x.sub.latest_invoice === 'string' ? x.sub.latest_invoice
                  : (x.sub.latest_invoice && x.sub.latest_invoice.id) || null;
                if (!invRef) continue;
                const inv = await stripeInvoice(env, invRef);
                if (inv && invoiceNamesCharge(inv, obj)) { pick = x; break; }
              }
              if (!pick && extras.length) {
                pick = extras.slice().sort((a, b) => (b.sub.created || 0) - (a.sub.created || 0))[0];
              }
              if (pick) {
                refundSub = pick.sub;
                refundSubId = pick.sub.id;
                if (pick.bg) {
                  binderHit = true;
                  binderVariant = AGREEMENT_ADDON_PRICES[pick.bg.priceId] || null;
                  const bit = ((pick.sub.items && pick.sub.items.data) || [])
                    .find(it => it.price && it.price.id === pick.bg.priceId);
                  if (bit && bit.price && typeof bit.price.unit_amount === 'number') {
                    binderAmount = bit.price.unit_amount * (bit.quantity || 1);
                  }
                }
                if (pick.sf) { staffHit = true; staffKind = pick.sf.kind; }
              }
            }
            refundEmail = await stripeCustomerEmail(env, customerId);
          }
          if (!tier && !addonTier && !alreadyProcessedRecords && !binderHit && !staffHit) {
            // Not a package, not the training add-on, and no binder
            // or staff line either — a legacy plan (no training
            // inside it to cancel) or another product on the shared
            // account. Nothing in Eli's rules reaches it.
            console.log('charge.refunded: charge', obj.id, 'is not a package, training add-on, binder or staff charge — nothing to do');
            break;
          }

          const userId = await resolveUserId(env, { subscriptionId: refundSubId, email: refundEmail });
          if (!userId) {
            // Fail closed, exactly like the add-on path: nothing is
            // stamped, nothing is swapped, nothing is emailed — and the
            // non-2xx makes Stripe retry for ~3 days, the window in
            // which a pay-before-account buyer creates the account this
            // then heals itself for.
            console.error('Unattributed refund', obj.id, 'email', refundEmail || '(none)');
            return new Response('No matching user for refund — will retry', { status: 409 });
          }

          if (alreadyProcessedRecords) {
            // The refund was already processed — flag off, package
            // cleared, subscription swapped to $9 — and only the tier
            // rebuild failed (no subscriptions-row plan to read; the
            // first pass writes one, so this should not happen). The
            // state written below is already the records-only state;
            // re-stamp it so this answer stays true even if the first
            // pass was interrupted mid-tail, and say in the body why
            // the emails were not re-asked: without the tier their
            // payloads cannot be built honestly, and their dedupe
            // claims already stand guard over the original sends.
            await patchProfile(env, userId, {
              title22_training_included: false,
              title22_package: null,
            });
            const note = 'REFUND REDELIVERY — charge ' + obj.id + ': subscription ' + (refundSubId || '(none)') +
              ' already sits on the $9 records-only price, so this refund was already processed; the original' +
              ' package tier could not be reconstructed, state re-stamped, refund emails not re-asked.';
            console.error(note);
            warning = note;
            break;
          }

          if (tier) {
            // PACKAGE refund. The price swap is attempted BEFORE the
            // emails, so the buyer copy can say only what actually
            // happened: records_renewal is true only when the
            // subscription really sits on the $9 price afterwards.
            if (!refundSub && refundSubId) refundSub = await stripeSubscription(env, refundSubId);
            const recordsPrice = String(env.RECORDS_ONLY_PRICE_ID || '').trim();
            const items = (refundSub && refundSub.items && refundSub.items.data) || [];
            const alreadyRecords = !!recordsPrice &&
              items.some(it => it.price && it.price.id === recordsPrice);
            let swapFailed = null;
            if (!recordsPrice) {
              swapFailed = 'RECORDS_ONLY_PRICE_ID is not configured on stripe-webhook, so no $9 records-only price exists to swap to';
            } else if (!refundSub) {
              swapFailed = 'subscription ' + (refundSubId || '(none)') + ' could not be read from Stripe';
            } else if (!alreadyRecords) {
              if (!items.length) {
                swapFailed = 'subscription ' + refundSub.id + ' has no items to swap';
              } else {
                let idx = items.findIndex(it => it.price && it.price.id === pkgPriceId);
                if (idx < 0) idx = 0;
                const updated = await stripeSwapSubscriptionPrice(env, refundSub, idx, recordsPrice);
                if (!updated) swapFailed = 'Stripe refused the price swap on subscription ' + refundSub.id;
              }
            }
            const swapOk = !swapFailed;

            // The records-only state, mirroring the package stamp's
            // shape: the PLAN is untouched (tracking continues), the
            // package is cleared, the training is off. The subscriptions
            // row is kept current on the same terms as the subscription
            // handler keeps it.
            await patchProfile(env, userId, {
              title22_training_included: false,
              title22_package: null,
            });
            if (refundSub) {
              await upsertSubscription(env, {
                user_id: userId,
                plan: normalisePlan(tier.plan),
                status: refundSub.status,
                stripe_subscription_id: refundSub.id,
                current_period_end: periodEndOf(refundSub),
              });
            }
            if (swapFailed) {
              const note = 'REFUND PRICE SWAP FAILED — ' + swapFailed + ' (charge ' + obj.id +
                ', subscription ' + (refundSubId || '(none)') + '). Training was still switched off and ' +
                'both refund emails still sent; swap the subscription to the $9 records-only price by hand.';
              console.error(note);
              warning = note;
            }
            const buyerNote = await notifyCustomerEmail(env, {
              template: 'refund_training_removed',
              dedupe_key: 'refund_buyer:' + obj.id,
              user_id: userId,
              email: refundEmail,
              plan: normalisePlan(tier.plan),
              package: tier.pkg,
              training_included: false,
              refund_kind: 'package',
              records_renewal: swapOk,
              refund_amount: obj.amount / 100,
            });
            if (buyerNote && !warning) warning = buyerNote;
            const alertNote = await notifyRefundOwnerAlert(env, {
              dedupe_key: 'refund_owner_alert:' + obj.id,
              user_id: userId,
              buyer_email: refundEmail,
              kind: 'package',
              package: tier.pkg,
              addon: null,
              swap_failed: !swapOk,
              swap_note: swapFailed,
              subscription_id: refundSubId,
              charge_id: obj.id,
            });
            if (alertNote && !warning) warning = alertNote;
          }

          if (!tier && addonTier) {
            // ADD-ON refund: the add-on WAS the training, so cancelling
            // it is the whole job — flag off, both emails, and NO price
            // swap (there is no package subscription to continue). The
            // buyer's plan and package stamps are not touched, and no
            // subscriptions row is written — the add-on branch of the
            // subscription handler never writes one either.
            await patchProfile(env, userId, { title22_training_included: false });
            const buyerNote = await notifyCustomerEmail(env, {
              template: 'refund_training_removed',
              dedupe_key: 'refund_buyer:' + obj.id,
              user_id: userId,
              email: refundEmail,
              plan: null,
              package: null,
              training_included: false,
              addon: addonTier,
              refund_kind: 'addon',
              records_renewal: false,
              refund_amount: obj.amount / 100,
            });
            if (buyerNote && !warning) warning = buyerNote;
            const alertNote = await notifyRefundOwnerAlert(env, {
              dedupe_key: 'refund_owner_alert:' + obj.id,
              user_id: userId,
              buyer_email: refundEmail,
              kind: 'addon',
              package: null,
              addon: addonTier,
              swap_failed: false,
              swap_note: null,
              subscription_id: refundSubId,
              charge_id: obj.id,
            });
            if (alertNote && !warning) warning = alertNote;
          }
          // COMPONENT tail (2026-11-27, line-aware refunds): the
          // binder and staff lines of the refunded purchase, alone
          // or beside the tails above. Eli's binder rule (Nov 27,
          // "A"): a refunded binder line turns the binder OFF; the
          // records already inside stay in the corner untouched --
          // nothing is ever deleted -- and every other line keeps
          // running. The buyer email names the binder LINE's amount,
          // never the whole charge's. Staff mirrors the add-on's
          // flag-off with no buyer email, the staff branch's
          // standing stance; its owner needs no alert, because
          // there is no by-hand half to Tello Staff.
          if (binderHit) {
            await patchProfile(env, userId, { title22_binder_addon: false });
            const bNote = await notifyCustomerEmail(env, {
              template: 'refund_binder_removed',
              dedupe_key: 'refund_binder_buyer:' + obj.id,
              user_id: userId,
              email: refundEmail,
              binder: binderVariant,
              refund_amount: binderAmount != null ? binderAmount / 100 : null,
            });
            if (bNote && !warning) warning = bNote;
            const aNote = await notifyRefundOwnerAlert(env, {
              dedupe_key: 'refund_binder_owner_alert:' + obj.id,
              user_id: userId,
              buyer_email: refundEmail,
              kind: 'binder',
              binder: binderVariant,
              package: null,
              addon: null,
              swap_failed: false,
              swap_note: null,
              subscription_id: refundSubId,
              charge_id: obj.id,
            });
            if (aNote && !warning) warning = aNote;
          }
          if (staffHit) {
            await patchProfile(env, userId, { title22_staff_addon: false });
            console.log('charge.refunded: Tello Staff line unwound on charge', obj.id, 'for account', userId);
          }
          break;
        }

        default:
          // Everything else is acknowledged and ignored. Returning anything
          // other than 2xx makes Stripe retry an event we do not want.
          break;
      }
    } catch (e) {
      // 500 so Stripe retries: a Supabase blip should not cost someone the
      // plan they paid for.
      // The message in the body, not just the console. "Handler error" is what
      // this said on 2026-09-13 and it cost days: the delivery log is the only
      // record anyone can read after the fact, and it carried no cause. Nothing
      // reaches this line without a valid Stripe signature, so the only reader
      // is Stripe's own dashboard.
      const why = (e && e.message) || String(e);
      console.error('stripe-webhook failed on', event.type, why);
      return new Response('Handler error on ' + event.type + ': ' + why, { status: 500 });
    }

    // 200 either way — the event WAS handled and Stripe must not retry it. The
    // warning is cargo, not a status: it puts the problem on the delivery log
    // where a person will meet it, instead of in a console nobody is tailing.
    return new Response(JSON.stringify(warning ? { received: true, warning } : { received: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  },

  // Daily reconcile (cron in wrangler.toml). Never throws.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(reconcileTraining(env).catch(e => console.error('reconcileTraining failed:', (e && e.message) || e)));
  },
};

// DAILY RECONCILE OF PAID TRAINING (2026-12-11). Stripe is the record of who paid.
// This compares it with the accounts and reports, by email to the owner, every
// leftover: a payment whose webhook never stamped the account, a payment with no
// matching account, a failed or stuck enrollment. It also starts accounts the
// webhook missed and ends accounts whose subscription is gone.
//
// Only subscriptions created on or after AUTO_TRAINING_SINCE are ever started
// automatically; older paying customers are counted and reported, never emailed
// or enrolled by this flow.
async function reconcileTraining(env) {
  const lines = [];
  if (!env.STRIPE_SECRET_KEY || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    lines.push('Reconcile could not run: STRIPE_SECRET_KEY / SUPABASE_URL / SUPABASE_SERVICE_KEY missing on stripe-webhook.');
  } else {
    const since = Date.parse(env.AUTO_TRAINING_SINCE || '') / 1000;
    if (!Number.isFinite(since)) lines.push('AUTO_TRAINING_SINCE is not set on stripe-webhook, so no subscription is started automatically.');

    // 1. Every subscription, every status (capped).
    const subs = [];
    let after = null, complete = false;
    for (let page = 0; page < 30; page++) {
      const res = await fetch('https://api.stripe.com/v1/subscriptions?status=all&limit=100' + (after ? '&starting_after=' + after : ''), {
        headers: { 'Authorization': 'Bearer ' + env.STRIPE_SECRET_KEY },
      });
      if (!res.ok) { lines.push('Stripe subscription list failed: HTTP ' + res.status + '. Nothing was ended or started.'); break; }
      const body = await res.json().catch(() => null);
      if (!body || !Array.isArray(body.data)) break;
      subs.push(...body.data);
      if (!body.has_more) { complete = true; break; }
      after = body.data[body.data.length - 1].id;
    }

    // 2. Which of them are training subscriptions, and who owns them.
    const emails = new Map();
    const liveByUser = new Set();
    const registered = new Map();
    const rr = await fetch(env.SUPABASE_URL + '/rest/v1/title22_training_accounts?select=owner_id,state&limit=1000', { headers: sbHeaders(env) });
    if (rr.ok) for (const r of (await rr.json().catch(() => []))) registered.set(r.owner_id, r.state);
    else lines.push('Could not read title22_training_accounts (HTTP ' + rr.status + '). Has the 2026-12-11 migration been run?');

    let legacy = 0;
    for (const sub of subs) {
      const pt = planFromSubscription(sub).tier;
      const ad = addonFromSubscription(sub);
      const isTraining = (pt && pt.training) || ad;
      if (!isTraining) continue;
      const live = sub.status === 'active' || sub.status === 'trialing';
      if (!live) continue;
      let email = emails.get(sub.customer);
      if (email === undefined) { email = await stripeCustomerEmail(env, sub.customer); emails.set(sub.customer, email); }
      const userId = await resolveUserId(env, { subscriptionId: sub.id, email });
      if (!userId) { lines.push('Paid training with NO matching account: ' + (email || sub.customer) + ' (' + sub.id + ').'); continue; }
      liveByUser.add(userId);
      if (!(Number.isFinite(since) && sub.created >= since)) { legacy++; continue; }
      const prof = await accountCheckoutState(env, userId);
      if (!prof || !prof.trainingIncluded) {
        lines.push('Paid, but the account is not marked as having training (webhook missed?): ' + (email || userId) + ' (' + sub.id + ').');
        continue;
      }
      if (registered.get(userId) !== 'active') {
        const note = await kickAutoTraining(env, { userId, source: ad && !(pt && pt.training) ? 'addon' : 'package', subscriptionId: sub.id });
        lines.push(note ? 'Could not start ' + (email || userId) + ': ' + note : 'Started automatic training that the payment hook had missed: ' + (email || userId) + '.');
      }
    }
    if (legacy) lines.push(legacy + ' older paying account(s) were not started automatically (created before AUTO_TRAINING_SINCE).');

    // 3. Accounts running automatic training with no live subscription left.
    if (complete) {
      for (const [uid, state] of registered) {
        if (state === 'active' && !liveByUser.has(uid)) {
          const note = await kickAutoTraining(env, { userId: uid, mode: 'end', reason: 'cancelled' });
          lines.push(note ? 'Could not end training for ' + uid + ': ' + note : 'Stopped new enrollments for ' + uid + ': no live training subscription.');
        }
      }
    }

    // 4. Assignments that are stuck.
    const ar = await fetch(env.SUPABASE_URL + '/rest/v1/title22_training_assignments?select=owner_id,status,attempts&or=(status.eq.failed,status.eq.needs_choice)&limit=500', { headers: sbHeaders(env) });
    if (ar.ok) {
      const rows = await ar.json().catch(() => []);
      const failed = rows.filter(r => r.status === 'failed').length;
      const choice = rows.filter(r => r.status === 'needs_choice').length;
      if (failed) lines.push(failed + ' staff enrollment(s) are failing. Open Partners, Paid training, and press Retry.');
      if (choice) lines.push(choice + ' ARF home(s) have not chosen 8 or 12 hours yet.');
    }
  }
  if (!lines.length) return { sent: false };
  const day = new Date().toISOString().slice(0, 10);
  await postToEmailWorker(env, '/notify-training', {
    template: 'training_owner_note', dedupe_key: 'training_reconcile:' + day,
    subject: 'Title22 paid training: daily check', lines,
  }).catch(() => null);
  return { sent: true, lines };
}

// Named exports for the test suite (test.mjs), following the convention of
// the other Workers in this repo: the default export above is the Worker
// itself; these are the pure pieces a test can check without a network.
export { reconcileTraining, kickAutoTraining, PRICE_PLANS, ADDON_PRICES, ADDON_TIERS, addonFromSubscription, AGREEMENT_ADDON_PRICES, agreementAddonFromSubscription, STAFF_PRICES, staffFromSubscription, CHECKOUT_PRICES, computeCheckoutLines, normaliseCheckoutCart, hasFiledBinderAgreement, hasFiledPackageAgreement, recordsOnlyFromSubscription, checkoutAccountEmail, portionForBeds, cappedPortion, splitAmounts, checkoutOriginFor, checkoutReturnUrls };
