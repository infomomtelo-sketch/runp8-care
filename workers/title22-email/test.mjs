// node workers/title22-email/test.mjs — the expiry reminder email template.
import { emailTemplate } from './index.js';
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
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
