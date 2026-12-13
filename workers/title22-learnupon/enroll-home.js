// Enrolling a paid home for Staff Training (2026-12-13).
//
// The owner of Title22 presses "Enroll home" on the Partners tab, after seeing
// that an account paid. This records the home as enrolled and tells that
// home's owner and administrators, by email, that training is ready. It
// enrolls no staff, makes no link and calls nobody's portal: the administrator
// sends their own staff the training link afterwards.
//
// Dependencies are passed in (deps.rest, deps.email) so this is tested with an
// in-memory database and no network, like auto-training.js.

const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getJson(deps, env, path) {
  const r = await deps.rest(env, path);
  if (!r.ok) throw new Error(`read ${path.split('?')[0]} failed: HTTP ${r.status}`);
  return r.json();
}

// -> { ok:false, error } | { ok:true, already, home, emailed, failed, recipients }
export async function enrollHome(env, deps, { facilityId, actorId, resend = false }) {
  if (!SAFE_ID.test(String(facilityId || ''))) return { ok: false, error: 'bad_facility' };
  const fid = encodeURIComponent(facilityId);

  const homes = await getJson(deps, env, `facilities?id=eq.${fid}&select=id,name,user_id,is_demo&limit=1`);
  const home = homes[0];
  if (!home) return { ok: false, error: 'no_home' };
  if (home.is_demo === true || /\((sample|demo)\)/i.test(String(home.name || ''))) return { ok: false, error: 'sample_home' };
  if (!home.user_id || !UUID.test(String(home.user_id))) return { ok: false, error: 'no_owner' };

  const have = await getJson(deps, env, `title22_training_homes?facility_id=eq.${fid}&select=enrolled_at&limit=1`);
  let enrolledAt = have[0] && have[0].enrolled_at;
  const already = !!enrolledAt;
  if (already && !resend) return { ok: true, already: true, home: { id: home.id, name: home.name }, emailed: 0, failed: 0, recipients: 0 };

  if (!already) {
    enrolledAt = new Date().toISOString();
    const w = await deps.rest(env, 'title22_training_homes?on_conflict=facility_id', {
      method: 'POST', headers: { 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ facility_id: home.id, owner_id: home.user_id, enrolled_at: enrolledAt, enrolled_by: actorId || null }),
    });
    if (!w.ok) return { ok: false, error: 'could_not_record' };
  }

  // Who is told: the account's owner, and the home's administrators.
  const members = await getJson(deps, env, `facility_members?facility_id=eq.${fid}&role=eq.administrator&select=user_id`);
  const ids = [...new Set([home.user_id, ...members.map(m => m && m.user_id)].filter(x => x && UUID.test(String(x))))];
  let emailed = 0, failed = 0;
  const problems = [];
  for (const uid of ids) {
    let res = null;
    try {
      res = await deps.email(env, {
        template: 'training_home_ready',
        dedupe_key: `training_home_ready:${home.id}:${uid}:${enrolledAt}`,
        user_id: uid,
        home_name: String(home.name || 'your home').slice(0, 120),
      });
    } catch { res = null; }
    if (res && res.ok) emailed++; else { failed++; problems.push(res && res.error ? String(res.error).slice(0, 60) : `status ${res && res.status != null ? res.status : 'none'}`); }
  }
  return { ok: true, already, home: { id: home.id, name: home.name }, emailed, failed, recipients: ids.length, problems: [...new Set(problems)].slice(0, 3) };
}
