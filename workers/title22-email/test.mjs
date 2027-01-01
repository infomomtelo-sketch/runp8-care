// node workers/title22-email/test.mjs — the expiry reminder email template.
import worker, { emailTemplate } from './index.js';
let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };

const many = emailTemplate('expiry_reminder', { name: 'Pat', expiry_kind: 'expiry_7d', expiry_count: 3 });
ok(many.subject === "Title22: 3 items on your home's list expire within 7 days", 'subject, 3 items in 7 days: ' + many.subject);
const one = emailTemplate('expiry_reminder', { name: 'Pat', expiry_kind: 'expiry_today', expiry_count: 1 });
ok(one.subject === "Title22: 1 item on your home's list expires today", 'subject, 1 item today: ' + one.subject);
const evil = emailTemplate('expiry_reminder', { name: '<script>x</script>', expiry_kind: 'expiry_7d', expiry_count: 2 });
ok(!evil.html.includes('<script>') && evil.html.includes('&lt;script&gt;'), 'the name is escaped');
ok(!/requir|DSS|inspect|licens|complian|guarantee/i.test(many.html), 'states no requirement and makes no compliance claim');
ok(many.html.includes('dates saved in Title22'), 'says it covers the dates saved in Title22');
ok(many.html.includes('https://title22.app/'), 'links to the app');
// Staff logins are not signups and have no mailbox.
const env = { RESEND_API_KEY: 'x', EMAIL_FROM: 'a@b.test', SIGNUP_WEBHOOK_SECRET: 's', SIGNUP_NOTIFY_TO: 'o@b.test', SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_KEY: 'k' };
async function signup(path, email) {
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).includes('/auth/v1/admin/users/')) return new Response(JSON.stringify({ id: 'u1', email }));
    return new Response(JSON.stringify(String(url).includes('/rest/v1/') ? [{ id: 'm1' }] : { id: 'm1' }));
  };
  const res = await worker.fetch(new Request('https://w.test' + path, {
    method: 'POST', headers: { 'X-Title22-Signup-Secret': 's' },
    body: JSON.stringify({ record: { id: 'u1', title22_plan: 'trial' } }),
  }), env);
  return { status: res.status, mailed: calls.some(u => u.includes('api.resend.com')), claimed: calls.some(u => u.includes('/rest/v1/')) };
}
for (const path of ['/api/notify-signup', '/api/notify-welcome']) {
  const staff = await signup(path, 'staff-abc@staff.title22.app');
  ok(staff.status === 200 && !staff.mailed && !staff.claimed, path + ': staff login sends nothing');
  const owner = await signup(path, 'owner@example.com');
  ok(owner.status === 200 && owner.mailed, path + ': a real signup still sends');
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
