// The payment hook's side of automatic training: kickAutoTraining and the daily reconcile. No network.
import { reconcileTraining, kickAutoTraining } from './index.js';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const U1 = '11111111-1111-1111-1111-111111111111', U2 = '22222222-2222-2222-2222-222222222222', U3 = '33333333-3333-3333-3333-333333333333';
const LITE_PKG = 'price_1UdhR6AH9qPFLg896m0ZBAaL';
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s });

// kick
{
  const calls = [];
  const env = { EMAIL_SERVICE_SECRET: 'sec', LEARNUPON_WORKER: { fetch: async (u, i) => { calls.push({ u, i }); return J({ ok: true }); } } };
  const n = await kickAutoTraining(env, { userId: U1, source: 'package', subscriptionId: 'sub_1' });
  ok(n === null && calls[0].u.endsWith('/api/learnupon/auto-train') && calls[0].i.headers['X-Title22-Service-Secret'] === 'sec' && JSON.parse(calls[0].i.body).user_id === U1, 'kick posts the account to title22-learnupon with the shared secret');
  ok(typeof (await kickAutoTraining({ EMAIL_SERVICE_SECRET: 'x', LEARNUPON_WORKER: { fetch: async () => { throw new Error('down'); } } }, { userId: U1 })) === 'string', 'a failed call comes back as a warning string, never a throw');
  ok(/SKIPPED/.test(await kickAutoTraining({}, { userId: U1 })), 'missing configuration is reported, not thrown');
  await kickAutoTraining(env, { userId: U1, mode: 'end', reason: 'cancelled' });
  ok(JSON.parse(calls[1].i.body).mode === 'end', 'end mode is sent for a cancellation');
}

// reconcile
{
  const subs = [
    { id: 'sub_new_ok', customer: 'cus_a', status: 'active', created: 1800000000, items: { data: [{ price: { id: LITE_PKG } }] } },       // registered already
    { id: 'sub_new_missed', customer: 'cus_b', status: 'active', created: 1800000000, items: { data: [{ price: { id: LITE_PKG } }] } },   // flag not stamped
    { id: 'sub_old', customer: 'cus_c', status: 'active', created: 1000000000, items: { data: [{ price: { id: LITE_PKG } }] } },          // before the cutoff
    { id: 'sub_other', customer: 'cus_d', status: 'active', created: 1800000000, items: { data: [{ price: { id: 'price_other_business' } }] } },
  ];
  const owner = { id: { cus_a: U1, cus_b: U2, cus_c: U3 } };
  const emails = { cus_a: 'a@x.com', cus_b: 'b@x.com', cus_c: 'c@x.com' };
  const sent = [], kicks = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.stripe.com/v1/subscriptions')) return J({ data: subs, has_more: false });
    const c = /customers\/(cus_\w+)/.exec(u); if (c) return J({ email: emails[c[1]] });
    if (u.includes('/auth/v1/admin/users')) { const f = decodeURIComponent(u.split('filter=')[1] || ''); const id = f === 'a@x.com' ? U1 : f === 'b@x.com' ? U2 : f === 'c@x.com' ? U3 : null; return J({ users: id ? [{ id, email: f }] : [] }); }
    if (u.includes('rest/v1/subscriptions?')) return J([]);
    if (u.includes('title22_training_accounts')) return J([{ owner_id: U1, state: 'active' }, { owner_id: U3, state: 'active' }]);
    if (u.includes('select=title22_package,title22_training_included')) { const id = /id=eq\.([\w-]+)/.exec(u)[1]; return J([{ title22_training_included: id === U1 }]); }
    if (u.includes('title22_staff_addon')) return J([{}]);
    if (u.includes('title22_training_assignments')) return J([{ owner_id: U1, status: 'failed', attempts: 20 }]);
    return J([]);
  };
  const env = {
    STRIPE_SECRET_KEY: 'sk', SUPABASE_URL: 'https://s.supabase.co', SUPABASE_SERVICE_KEY: 'k', EMAIL_SERVICE_SECRET: 'sec', AUTO_TRAINING_SINCE: '2026-12-12T00:00:00Z',
    EMAIL_WORKER: { fetch: async (u, i) => { sent.push(JSON.parse(i.body)); return J({ ok: true }); } },
    LEARNUPON_WORKER: { fetch: async (u, i) => { kicks.push(JSON.parse(i.body)); return J({ ok: true }); } },
  };
  const r = await reconcileTraining(env);
  globalThis.fetch = realFetch;
  const text = (r.lines || []).join('\n');
  ok(r.sent && /not marked as having training/.test(text) && text.includes('b@x.com'), 'a paid account whose webhook never stamped it is reported by email');
  ok(/older paying account/.test(text) && !kicks.some(k => k.user_id === U3 && k.mode !== 'end'), 'an account older than the cutoff is reported, never started');
  ok(!kicks.some(k => k.mode === 'end'), '...and a registered account with a live subscription older than cutoff is not ended wrongly');
  ok(sent.length === 1 && sent[0].template === 'training_owner_note' && sent[0].dedupe_key.startsWith('training_reconcile:'), 'one owner email per day');
  ok(/failing|failed/.test(text) || /staff enrollment/.test(text), 'stuck enrollments are listed');
}
console.log(fails ? `\n${fails} FAILURES` : '\nall passed');
process.exit(fails ? 1 : 0);
