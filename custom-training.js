// custom-training.js — a home's own trainings (policies, notices, videos):
// repeat schedule, staff acknowledgment, completion on the Training screens.
// Tables and functions: migrations/2026-12-31_title22_custom_trainings.sql.
// Until that has run, every card here stays hidden and nothing else changes.

// === CUSTOM TRAINING (pure — extracted by tests/custom-training.test.mjs) ===
const T22_CT_REPEAT={0:'Once',6:'Every 6 months',12:'Every year',24:'Every 2 years'};
const T22_CT_SOON_DAYS=30;
function t22CtAddDays(d,n){const x=new Date(d+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10);}
// Same day-of-month, held to the last day when the month is shorter.
function t22CtAddMonths(d,n){const[y,m,day]=d.split('-').map(Number);const last=new Date(Date.UTC(y,m-1+n+1,0)).getUTCDate();return new Date(Date.UTC(y,m-1+n,Math.min(day,last))).toISOString().slice(0,10);}
function t22CtSame(a,b){return String(a||'').trim().toLowerCase()===String(b||'').trim().toLowerCase();}
function t22CtApplies(item,staffId){return !!item&&item.active!==false&&(item.applies_all||(item.staff_ids||[]).includes(staffId));}
// The training log entries that belong to one of the home's items for one
// person: tied to a logged record, or carrying the item's title.
function t22CtEntries(item,staff,records,trainings){
  const ids=(records||[]).filter(r=>r.item_id===item.id&&r.staff_id===staff.id&&r.training_id).map(r=>r.training_id);
  return (trainings||[]).filter(t=>t.staff_id===staff.id&&(ids.includes(t.id)||t22CtSame(t.topic,item.title)));
}
// A training with a set due date repeats on that date: first_due, then every
// interval after it. A completion counts for the cycle that ends on the next
// date (no earlier than one interval before it). A late one clears the missed
// date and moves to the next date after it. Someone hired after the first date
// starts at the next one.
function t22CtDated(item,staff,dates,today){
  const months=Number(item.interval_months)||0,first=String(item.first_due).slice(0,10),hired=staff.hire_date||'';
  const last=dates.length?dates[dates.length-1]:null;
  if(!months){
    if(last)return{state:'done',last,due:null};
    const due=hired>first?t22CtAddDays(hired,Number(item.due_days)||0):first;
    return{state:today>due?'overdue':(today>=t22CtAddDays(due,-T22_CT_SOON_DAYS)?'due_soon':'due'),last:null,due};
  }
  const at=k=>t22CtAddMonths(first,k*months);
  let k=0,met=false;
  while(at(k)<hired)k++;
  dates.forEach(d=>{
    if(d<=t22CtAddMonths(first,(k-1)*months))return;
    met=true;
    if(d<=at(k))k++;else while(at(k)<=d)k++;
  });
  const due=at(k);
  // Once the date before this one has passed, the next one is a new training:
  // it is done only if something was completed since that date.
  const open=met&&today>at(k-1)&&last<=at(k-1);
  return{state:today>due?'overdue':(today>=t22CtAddDays(due,-T22_CT_SOON_DAYS)?'due_soon':(met&&!open?'done':'due')),last,due};
}
function t22CtDates(item,staff,records,trainings){
  const all=(records||[]).filter(r=>r.item_id===item.id&&r.staff_id===staff.id).map(r=>r.done_on)
    .concat((trainings||[]).filter(t=>t.staff_id===staff.id&&t22CtSame(t.topic,item.title)).map(t=>t.training_date))
    .filter(Boolean).map(d=>String(d).slice(0,10)).sort();
  return [...new Set(all)];
}
// Every earlier round of a repeating training, oldest first: {due, done}.
// done is null where a set date passed with nothing recorded. A set date from
// before the training was added to Title22 is never called missed.
function t22CtHistory(item,staff,records,trainings,today){
  const months=Number(item.interval_months)||0;
  if(!months)return [];
  const dates=t22CtDates(item,staff,records,trainings);
  if(!item.first_due)return dates.map((d,i)=>({due:i?t22CtAddMonths(dates[i-1],months):null,done:d}));
  const first=String(item.first_due).slice(0,10),hired=staff.hire_date||'',added=String(item.created_at||'').slice(0,10);
  const at=k=>t22CtAddMonths(first,k*months);
  const out=[];let k=0;
  while(at(k)<hired)k++;
  dates.forEach(d=>{
    if(d<=t22CtAddMonths(first,(k-1)*months)){out.push({due:null,done:d});return;}
    if(d<=at(k)){out.push({due:at(k),done:d});k++;return;}
    while(at(k)<d){out.push({due:at(k),done:null});k++;}
    if(at(k)===d){out.push({due:d,done:d});k++;}
    else out[out.length-1].done=d;   // late: it clears the date just missed
  });
  while(at(k)<today){out.push({due:at(k),done:null});k++;}
  return out.filter(h=>h.done||h.due>=added);
}
// Where one person stands on one item. Done by an acknowledgment, a logged
// record, or a training log entry whose course name is the item's title.
function t22CtStatus(item,staff,records,trainings,today){
  const dates=t22CtDates(item,staff,records,trainings);
  const last=dates.length?dates[dates.length-1]:null;
  if(item.first_due)return t22CtDated(item,staff,dates,today);
  const months=Number(item.interval_months)||0;
  if(last){
    if(!months)return{state:'done',last,due:null};
    const due=t22CtAddMonths(last,months);
    return{state:today>due?'overdue':(today>=t22CtAddDays(due,-T22_CT_SOON_DAYS)?'due_soon':'done'),last,due};
  }
  // Never done: counted from the hire date, or from the day the item was
  // added for someone already on the team.
  const added=String(item.created_at||today).slice(0,10);
  const start=staff.hire_date&&staff.hire_date>added?staff.hire_date:added;
  const due=t22CtAddDays(start,Number(item.due_days)||0);
  return{state:today>due?'overdue':'due',last:null,due};
}
// Completions that belong on the training report but have no hours entry:
// acknowledgments, and ones an administrator marked complete without hours.
// One row per training per day; the acknowledgment wins, as it may be signed.
function t22CtReportRecords(records,staffId){
  const by=new Map();
  (records||[]).filter(r=>r.staff_id===staffId&&(r.method==='acknowledged'||(r.method==='logged'&&!r.training_id))).forEach(r=>{
    const k=r.item_id+'|'+r.done_on;
    if(!by.has(k)||r.method==='acknowledged')by.set(k,r);
  });
  return [...by.values()];
}
// === END CUSTOM TRAINING ===

const T22_CT_BUCKET='training-materials';
let t22Ct={ready:false,items:[],records:[],facility:null};
let t22CtMine=[];
// The id of the training being edited, or null while the form is adding one.
let t22CtEditing=null;

function t22CtToday(){const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
function t22CtManager(){return !demoMode&&canEdit()&&(currentUserRole==='administrator'||currentUserRole==='supervisor');}
function t22CtDate(d){return d?new Date(d+'T12:00:00').toLocaleDateString():'';}

async function t22CtFetch(){
  const fid=currentFacility&&currentFacility.id;
  if(!fid||demoMode){t22Ct={ready:false,items:[],records:[],facility:null};return false;}
  try{
    const it=await sb.from('title22_ct_items').select('*').eq('facility_id',fid).eq('active',true).order('created_at');
    if(it.error)throw it.error;
    const rc=await t22SelectAll(o=>sb.from('title22_ct_records').select('id,facility_id,item_id,staff_id,method,done_on,training_id,item_snapshot',o).eq('facility_id',fid).order('done_on',{ascending:false}).order('id'));
    if(rc.error)throw rc.error;
    if(!currentFacility||currentFacility.id!==fid)return false;
    t22Ct={ready:true,items:it.data||[],records:rc.data||[],facility:fid};
    return true;
  }catch(e){t22Ct={ready:false,items:[],records:[],facility:null};return false;}
}

// ---- one person's list -------------------------------------------------
function t22CtMaterialsHtml(item){
  const d=item.description?`<div style="font-size:12px;margin-top:4px;white-space:pre-wrap;overflow-wrap:anywhere">${esc(item.description)}</div>`:'';
  const b=[];
  if(/^https?:\/\//i.test(item.link_url||''))b.push(`<a class="btn btn-outline" style="font-size:12px;padding:4px 10px" href="${esc(item.link_url)}" target="_blank" rel="noopener noreferrer">Open link</a>`);
  if(item.file_path)b.push(`<button type="button" class="btn btn-outline" style="font-size:12px;padding:4px 10px" onclick="t22CtOpenFile('${esc(item.id)}')">View document</button>`);
  return d+(b.length?`<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${b.join('')}</div>`:'');
}
function t22CtRowHtml(item,staff,trainings,opts){
  const st=t22CtStatus(item,staff,t22Ct.records,trainings,t22CtToday());
  const label={done:'Complete',due_soon:'Due soon',due:'To do',overdue:'Overdue'}[st.state];
  const color=st.state==='done'?'var(--green)':(st.state==='overdue'?'var(--red)':'var(--amber)');
  const rec=t22Ct.records.find(r=>r.item_id===item.id&&r.staff_id===staff.id&&r.done_on===st.last);
  // A round that is still open keeps the last completion under "Earlier", not
  // beside "To do".
  const shown=st.state==='done'||st.state==='due_soon'?st.last:null;
  const past=t22CtHistory(item,staff,t22Ct.records,trainings,t22CtToday()).filter(h=>!shown||h.done!==shown).reverse();
  const history=past.length?`<div style="margin-top:8px;border-top:1px solid var(--border);padding-top:6px;font-size:12px;color:var(--text2)"><div style="font-weight:600">Earlier</div>${past.map(h=>{
    const r=h.done&&t22Ct.records.find(x=>x.item_id===item.id&&x.staff_id===staff.id&&x.done_on===h.done);
    const what=h.done?(r&&r.method==='acknowledged'?'Acknowledged ':'Logged ')+esc(t22CtDate(h.done)):'<span style="color:var(--red)">Not completed</span>';
    const undo=opts.manage&&r&&r.method==='logged'&&!r.training_id?` · <button type="button" style="border:none;background:none;color:var(--red);cursor:pointer;font-size:12px;padding:0" onclick="t22CtUndo('${esc(r.id)}')">Undo</button>`:'';
    return `<div style="margin-top:2px">${h.due?'Due '+esc(t22CtDate(h.due))+' · ':''}${what}${undo}</div>`;
  }).join('')}</div>`:'';
  const how=shown?`<div style="font-size:12px;color:var(--text2);margin-top:2px">${rec&&rec.method==='acknowledged'?'Acknowledged':'Logged'} ${esc(t22CtDate(st.last))}${opts.manage&&rec&&rec.method==='logged'&&!rec.training_id?` · <button type="button" style="border:none;background:none;color:var(--red);cursor:pointer;font-size:12px;padding:0" onclick="t22CtUndo('${esc(rec.id)}')">Undo</button>`:''}</div>`:'';
  const ack=opts.self&&st.state!=='done'?`<button type="button" class="btn btn-primary" style="font-size:13px;margin-top:8px" onclick="t22CtAck('${esc(item.id)}','${esc(staff.id)}')">I have read / watched this</button>`:'';
  const tags=t22TopicTags(T22T.hoursByTopic(t22CtEntries(item,staff,t22Ct.records,trainings)));
  return tags+`<div style="margin-top:8px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius)">
    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><strong class="t22-block-title">${esc(item.title)}</strong><span style="color:${color};font-weight:600;font-size:12px">${label}${st.due?' · due '+esc(t22CtDate(st.due)):''}</span></div>
    <div style="font-size:11px;color:var(--text2);margin-top:2px">Home training · ${T22_CT_REPEAT[item.interval_months]||''}</div>
    ${how}${opts.materials?t22CtMaterialsHtml(item):''}${ack}${history}
  </div>`;
}
// Appended under each person on the administrator's "What each person still needs".
function t22CtShownFor(staff){
  if(!t22Ct.ready||!t22CtManager()||!currentFacility||t22Ct.facility!==currentFacility.id)return [];
  return t22Ct.items.filter(i=>t22CtApplies(i,staff.id));
}
// Log entries whose tag already sits on a home training card.
function t22CtTagged(items,staff,trainings){
  return items.flatMap(i=>t22CtEntries(i,staff,t22Ct.records,trainings));
}
function t22CtBlocksFor(staff){
  return t22CtShownFor(staff).map(i=>t22CtRowHtml(i,staff,trainingAll,{manage:true})).join('');
}

// ---- training report ---------------------------------------------------
function t22CtReportEntries(staffId){
  if(!t22Ct.ready||!currentFacility||t22Ct.facility!==currentFacility.id)return [];
  return t22CtReportRecords(t22Ct.records,staffId).map(r=>{
    const s=r.item_snapshot||t22Ct.items.find(i=>i.id===r.item_id)||{};
    return{record_id:r.id,staff_id:staffId,topic:s.title||'Home training',description:s.description||'',hours:null,training_date:r.done_on};
  });
}
// Puts each round's due date on the report row that completed it.
function t22CtWithDue(staff,entries){
  if(!t22Ct.ready||!currentFacility||t22Ct.facility!==currentFacility.id)return entries;
  const logged=entries.filter(t=>!t.record_id);
  const rounds=t22Ct.items.filter(i=>t22CtApplies(i,staff.id)).map(i=>({item:i,history:t22CtHistory(i,staff,t22Ct.records,logged,t22CtToday())}));
  return entries.map(t=>{
    const hit=rounds.find(x=>t22CtSame(t.topic,x.item.title)||t22Ct.records.some(r=>r.item_id===x.item.id&&(r.id===t.record_id||(t.id&&r.training_id===t.id))));
    const h=hit&&hit.history.find(h=>h.due&&h.done===String(t.training_date).slice(0,10));
    return h?{...t,description:[t.description,'Due '+t22CtDate(h.due)].filter(Boolean).join(' · ')}:t;
  });
}
async function t22CtAddSignatures(staffId,entries){
  if(!entries.some(t=>t.record_id))return;
  const{data,error}=await sb.from('title22_ct_records').select('id,signer_name,signature_image,signed_at').eq('facility_id',currentFacility.id).eq('staff_id',staffId).eq('method','acknowledged');
  if(error)return;
  const by=new Map((data||[]).map(r=>[r.id,r]));
  entries.forEach(t=>{const r=by.get(t.record_id);if(r)Object.assign(t,{signer_name:r.signer_name,signature_image:r.signature_image,signed_at:r.signed_at});});
}

// ---- administrator: the home's list ------------------------------------
function t22CtRenderManage(){
  const card=document.getElementById('ct-manage-card');
  if(!card)return;
  const show=t22Ct.ready&&t22CtManager();
  card.style.display=show?'':'none';
  const wrap=document.getElementById('tr-ct-wrap');
  if(wrap)wrap.style.display=show&&t22Ct.items.length?'':'none';
  if(!show)return;
  // Another home, or the training was removed: the form goes back to adding.
  if(t22CtEditing&&!t22Ct.items.some(i=>i.id===t22CtEditing))t22CtResetForm();
  const sel=document.getElementById('tr-ct-item');
  if(sel){const cur=sel.value;sel.innerHTML='<option value="">No, a regular course or session</option>'+t22Ct.items.map(i=>`<option value="${esc(i.id)}">${esc(i.title)}</option>`).join('');sel.value=t22Ct.items.some(i=>i.id===cur)?cur:'';}
  const note=document.getElementById('ct-rcfe-note');
  if(note)note.style.display=t22FacType()==='arf'?'none':'';
  const picks=document.getElementById('ct-staff-picks');
  if(picks){
    const had=new Set([...picks.querySelectorAll('input:checked')].map(x=>x.value));
    picks.innerHTML=trainingStaff.map(s=>`<label style="display:flex;align-items:center;gap:8px;font-size:13px;margin:4px 0"><input type="checkbox" value="${esc(s.id)}"${had.has(s.id)?' checked':''} style="width:16px;height:16px"/> ${esc(s.full_name||s.name||'Staff')}</label>`).join('')||'<div style="font-size:12px;color:var(--text2)">No staff yet.</div>';
  }
  const list=document.getElementById('ct-list');
  if(!list)return;
  list.innerHTML=t22Ct.items.map(i=>{
    const who=trainingStaff.filter(s=>t22CtApplies(i,s.id));
    const done=who.filter(s=>['done','due_soon'].includes(t22CtStatus(i,s,t22Ct.records,trainingAll,t22CtToday()).state)).length;
    return `<div style="padding:10px 0;border-bottom:1px solid var(--border)">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start"><div style="font-weight:600;font-size:13px">${esc(i.title)}</div>
      <div style="display:flex;gap:12px;flex-shrink:0"><button type="button" style="border:none;background:none;color:var(--teal);cursor:pointer;font-size:12px;padding:0" onclick="t22CtEdit('${esc(i.id)}')">Edit</button>
      <button type="button" style="border:none;background:none;color:var(--red);cursor:pointer;font-size:12px;padding:0" onclick="t22CtRemove('${esc(i.id)}')">Remove</button></div></div>
      <div style="font-size:12px;color:var(--text2);margin-top:2px">${T22_CT_REPEAT[i.interval_months]||''}${i.first_due?' · due date '+esc(t22CtDate(i.first_due)):''} · ${i.applies_all?'All staff':who.length+' selected'} · ${done} of ${who.length} up to date</div>
      <div style="font-size:12px;margin-top:4px;overflow-wrap:anywhere"><span style="color:var(--text2)">Assigned to${i.applies_all?' all staff':''}:</span> ${who.map(p=>esc(p.full_name||p.name||'Staff')).join(', ')||'no one yet'}</div>
      ${t22CtMaterialsHtml(i)}
    </div>`;
  }).join('');
}
function t22CtFormMode(item){
  const set=(id,t)=>{const el=document.getElementById(id);if(el)el.textContent=t;};
  set('ct-form-title',item?'Edit training':'+ Add a training');
  set('ct-save',item?'Save changes':'Add training');
  const c=document.getElementById('ct-cancel'),n=document.getElementById('ct-edit-note');
  if(c)c.style.display=item?'':'none';
  if(n){n.style.display=item?'':'none';n.textContent=item?'Staff who already completed it stay complete.'+(item.file_name?' Current document: '+item.file_name+'. Choose a file only to replace it.':''):'';}
}
function t22CtFill(v){
  const set=(id,x)=>{document.getElementById(id).value=x;};
  set('ct-title',v.title||'');set('ct-desc',v.description||'');set('ct-link',v.link_url||'');set('ct-file','');
  set('ct-repeat',String(v.interval_months??12));set('ct-due',String(v.due_days??30));
  set('ct-first-due',v.first_due?String(v.first_due).slice(0,10):'');
  const some=v.applies_all===false;
  set('ct-who',some?'some':'all');
  document.getElementById('ct-staff-picks').style.display=some?'':'none';
  document.querySelectorAll('#ct-staff-picks input').forEach(x=>{x.checked=some&&(v.staff_ids||[]).includes(x.value);});
}
function t22CtResetForm(){
  t22CtEditing=null;
  t22CtFill({});
  document.getElementById('ct-error').classList.remove('show');
  t22CtFormMode(null);
}
function t22CtCancelEdit(){t22CtResetForm();document.getElementById('ct-form').open=false;}
function t22CtEdit(id){
  const item=t22Ct.items.find(i=>i.id===id);
  if(!item||!t22CtManager())return;
  t22CtEditing=id;
  t22CtFill(item);
  document.getElementById('ct-error').classList.remove('show');
  t22CtFormMode(item);
  const form=document.getElementById('ct-form');
  form.open=true;
  // Centered, so the sticky header does not cover the first field.
  document.getElementById('ct-title').scrollIntoView({behavior:'smooth',block:'center'});
}
async function t22CtAdd(){
  const err=document.getElementById('ct-error'),btn=document.getElementById('ct-save');
  const fail=m=>{err.textContent=m;err.classList.add('show');};
  err.classList.remove('show');
  if(!t22CtManager())return fail('Only an administrator or supervisor can add trainings.');
  const val=id=>document.getElementById(id).value.trim();
  const title=val('ct-title'),description=val('ct-desc');
  let link=val('ct-link');
  if(!title)return fail('Enter a topic name.');
  const old=t22CtEditing?t22Ct.items.find(i=>i.id===t22CtEditing):null;
  if(t22Ct.items.some(i=>i!==old&&t22CtSame(i.title,title)))return fail('A training with that topic name is already on the list.');
  if(link&&!/^[a-z][a-z0-9+.-]*:/i.test(link))link='https://'+link;
  if(link&&!/^https?:\/\//i.test(link))return fail('The link must start with http:// or https://.');
  const phi=t22PhiBlock([['Topic',title],['Description',description]]);
  if(phi)return fail(phi);
  const all=document.getElementById('ct-who').value==='all';
  const ids=[...document.querySelectorAll('#ct-staff-picks input:checked')].map(x=>x.value);
  // Someone assigned who is not on the list right now keeps the assignment.
  const shown=new Set([...document.querySelectorAll('#ct-staff-picks input')].map(x=>x.value));
  const kept=old?(old.staff_ids||[]).filter(i=>!shown.has(i)):[];
  if(!all&&!ids.length)return fail('Tick at least one staff member.');
  if(old&&!t22CtSame(old.title,title)&&!confirm('Rename this training? Past sign-offs keep the old name, and training log entries saved under the old name may stop counting toward it.'))return;
  const file=document.getElementById('ct-file').files[0]||null;
  if(file){const bad=validateUploadFile(file);if(bad)return fail(bad);}
  const days=parseInt(val('ct-due'),10);
  btn.disabled=true;
  let path=null;
  try{
    if(file){
      const ext=(file.name.split('.').pop()||'bin').toLowerCase().replace(/[^a-z0-9]/g,'')||'bin';
      path=currentFacility.id+'/'+crypto.randomUUID()+'.'+ext;
      const up=await sb.storage.from(T22_CT_BUCKET).upload(path,file,{contentType:file.type||'application/octet-stream',upsert:false});
      if(up.error)throw up.error;
    }
    const firstDue=val('ct-first-due');
    const fields={title,description:description||null,link_url:link||null,
      interval_months:Number(document.getElementById('ct-repeat').value)||0,due_days:Number.isFinite(days)?Math.min(365,Math.max(0,days)):30,applies_all:all,staff_ids:all?[]:[...ids,...kept]};
    // first_due is sent only when set or being cleared, so a project without
    // that column still saves.
    if(firstDue||(old&&old.first_due))fields.first_due=firstDue||null;
    if(file)Object.assign(fields,{file_path:path,file_name:file.name});
    if(old){
      // A replaced document is left in storage: past sign-offs point to it.
      const{data,error}=await sb.from('title22_ct_items').update(fields).eq('id',old.id).eq('facility_id',currentFacility.id).select('id');
      if(error)throw error;
      if(!data||!data.length)throw new Error('the change was not saved. Reload and try again.');
    }else{
      const{error}=await sb.from('title22_ct_items').insert({...fields,facility_id:currentFacility.id});
      if(error)throw error;
    }
    t22CtResetForm();
    if(old)document.getElementById('ct-form').open=false;
    track(old?'custom_training_edited':'custom_training_added',{});
    await t22CtFetch();renderTrainings();
    t22Toast(old?'Training updated.':'Training added.');
  }catch(e){
    if(path)await sb.storage.from(T22_CT_BUCKET).remove([path]).catch(()=>{});
    const msg=String((e&&e.message)||e);
    fail(/first_due/.test(msg)?'The due date option is not switched on yet. Clear the date to save this training, or try again later.':'Could not save it: '+msg);
  }finally{btn.disabled=false;}
}
async function t22CtRemove(id){
  if(!confirm('Remove this training from the list? Past acknowledgments are kept.'))return;
  const{error}=await sb.from('title22_ct_items').update({active:false}).eq('id',id);
  if(error){alert(error.message);return;}
  await t22CtFetch();renderTrainings();
}
async function t22CtUndo(recordId){
  if(!confirm('Remove this completion?'))return;
  const{error}=await sb.from('title22_ct_records').delete().eq('id',recordId);
  if(error){alert(error.message);return;}
  await t22CtFetch();renderTrainings();
}
// Called by saveTraining. Returns an error message, or null when recorded.
async function t22CtLog(itemId,staffId,date,trainingId){
  const item=t22Ct.items.find(i=>i.id===itemId);
  // The title is kept with the record so the report still names it after the
  // training is removed from the list.
  const{error}=await sb.from('title22_ct_records').insert({facility_id:currentFacility.id,item_id:itemId,staff_id:staffId,method:'logged',done_on:date,training_id:trainingId||null,
    item_snapshot:item?{title:item.title,description:item.description||null}:null});
  // Already logged for that day is not a failure.
  return error&&error.code!=='23505'?error.message:null;
}
function t22CtPicked(){
  const item=t22Ct.items.find(i=>i.id===document.getElementById('tr-ct-item').value);
  if(item)document.getElementById('tr-topic').value=item.title;
}

async function t22CtOpenFile(itemId){
  const item=t22Ct.items.find(i=>i.id===itemId);
  if(!item||!item.file_path)return;
  // Opened before the await so a phone browser does not block it as a popup.
  const w=window.open('','_blank');
  try{
    const{data,error}=await sb.storage.from(T22_CT_BUCKET).createSignedUrl(item.file_path,300);
    if(error||!data||!data.signedUrl)throw error||new Error('no url');
    if(w)w.location=data.signedUrl;else window.location=data.signedUrl;
  }catch(e){if(w)w.close();alert('Could not open this document.');}
}

// ---- staff: my own list ------------------------------------------------
async function t22CtLoadMine(){
  const card=document.getElementById('ct-my-card'),out=document.getElementById('ct-my-out');
  if(!card||!out)return;
  card.style.display='none';
  if(demoMode||!currentFacility||!currentUser||t22CtManager())return;
  if(!await t22CtFetch())return;
  const{data,error}=await sb.rpc('title22_ct_my_training',{p_facility_id:currentFacility.id});
  if(error||!Array.isArray(data)||!data.length)return;
  t22CtMine=data;
  // A staff login's screen is the Lessons tab, renamed Training.
  let hasTraining=false;try{hasTraining=allowedTabs().includes('training');}catch(e){}
  const slot=document.getElementById(t22IsStaffLogin()||!hasTraining?'ct-my-slot-lessons':'ct-my-slot-training');
  if(slot&&card.parentNode!==slot)slot.appendChild(card);
  t22CtRenderMine();
  card.style.display='';
}
function t22CtRenderMine(){
  const out=document.getElementById('ct-my-out');
  const today=t22CtToday();
  out.innerHTML=t22CtMine.map(({staff,trainings})=>{
    const rows=(trainings||[]).slice();
    const items=t22Ct.items.filter(i=>t22CtApplies(i,staff.id));
    const mine=items.map(i=>t22CtRowHtml(i,staff,rows,{self:true,materials:true})).join('');
    // The state-required checks, the same ones the administrator sees, read-only.
    const admins=staff.role==='administrator'||staff.admin_cert_expiry?[staff]:[];
    const all=trainingPersonBlocks(staff,rows,admins,false,today,{html:mine,tagged:t22CtTagged(items,staff,rows)});
    // Same order as the administrator's list.
    return all;
  }).join('')||'<div style="font-size:13px;color:var(--text2)">Nothing is listed for you yet.</div>';
}
// ---- acknowledge and sign ----------------------------------------------
function t22CtConsent(title,date){return 'I have read or watched "'+title+'". The date completed, '+t22CtDate(date)+', is correct. I agree to sign this record electronically, and that my typed name and drawn signature count the same as signing on paper. I may ask to sign on paper instead.';}
let t22CtSig=null;
function t22CtCloseSign(){const m=document.getElementById('ct-sign-modal');if(m)m.remove();t22CtSig=null;}
function t22CtSignReady(){
  const b=document.getElementById('ct-sign-btn');
  if(b)b.disabled=!(t22CtSig&&t22CtSig.drawn&&t22CtSignDate()&&document.getElementById('ct-sign-name').value.trim().length>1&&document.getElementById('ct-sign-agree').checked);
}
// The day the training happened: today or earlier. The signing date is set by
// the database and shows on the report beside the signature.
function t22CtSignDate(){const el=document.getElementById('ct-sign-date');const v=el?el.value:'';return v&&v<=t22CtToday()?v:'';}
// The person agrees to the wording with the date in it, so a new date unticks.
function t22CtSignDateChange(itemId){
  const item=t22Ct.items.find(i=>i.id===itemId),d=t22CtSignDate();
  if(item)document.getElementById('ct-sign-text').textContent=t22CtConsent(item.title,d||t22CtToday());
  document.getElementById('ct-sign-agree').checked=false;
  t22CtSignReady();
}
function t22CtClearSign(){const c=document.getElementById('ct-sign-pad');if(!c||!t22CtSig)return;c.getContext('2d').clearRect(0,0,c.width,c.height);t22CtSig.drawn=false;t22CtSignReady();}
function t22CtAck(itemId,staffId){
  const item=t22Ct.items.find(i=>i.id===itemId);
  if(!item)return;
  t22CtCloseSign();
  const m=document.createElement('div');
  m.id='ct-sign-modal';
  m.style.cssText='position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:16px';
  m.innerHTML=`<div role="dialog" aria-modal="true" aria-label="Sign training" style="background:#fff;color:#1a1a18;border-radius:12px;padding:16px;width:100%;max-width:440px;max-height:100%;overflow:auto">
    <div style="font-weight:700;margin-bottom:8px">Sign: ${esc(item.title)}</div>
    <div class="form-group"><label>Date completed</label><input type="date" id="ct-sign-date" value="${t22CtToday()}" max="${t22CtToday()}" onchange="t22CtSignDateChange('${esc(itemId)}')"/></div>
    <label style="display:flex;gap:8px;font-size:13px;align-items:flex-start"><input type="checkbox" id="ct-sign-agree" onchange="t22CtSignReady()" style="width:18px;height:18px;flex:0 0 18px"/> <span id="ct-sign-text">${esc(t22CtConsent(item.title,t22CtToday()))}</span></label>
    <div class="form-group" style="margin-top:10px"><label>Your full name</label><input type="text" id="ct-sign-name" autocomplete="name" maxlength="120" oninput="t22CtSignReady()"/></div>
    <div style="font-size:12px;margin-bottom:4px">Sign in the box</div>
    <canvas id="ct-sign-pad" style="display:block;width:100%;height:160px;border:1.5px solid #999;border-radius:8px;background:#fff;touch-action:none"></canvas>
    <div id="ct-sign-error" style="display:none;color:var(--red);font-size:12px;margin-top:6px"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
      <button type="button" class="btn btn-primary" id="ct-sign-btn" disabled onclick="t22CtSign('${esc(itemId)}','${esc(staffId)}')">Sign</button>
      <button type="button" class="btn btn-outline" onclick="t22CtClearSign()">Clear</button>
      <button type="button" class="btn btn-outline" onclick="t22CtCloseSign()">Cancel</button>
    </div></div>`;
  document.body.appendChild(m);
  const c=document.getElementById('ct-sign-pad');
  c.width=c.clientWidth||400;c.height=160;
  const x=c.getContext('2d');x.lineWidth=2;x.lineCap='round';x.strokeStyle='#1a1a18';
  t22CtSig={drawn:false};
  let last=null;
  const pos=e=>{const r=c.getBoundingClientRect();return{x:(e.clientX-r.left)*c.width/r.width,y:(e.clientY-r.top)*c.height/r.height};};
  c.onpointerdown=e=>{last=pos(e);try{c.setPointerCapture(e.pointerId);}catch(err){}};
  c.onpointermove=e=>{if(!last||!t22CtSig)return;const p=pos(e);x.beginPath();x.moveTo(last.x,last.y);x.lineTo(p.x,p.y);x.stroke();last=p;t22CtSig.drawn=true;t22CtSignReady();};
  c.onpointerup=c.onpointercancel=()=>{last=null;};
}
async function t22CtSign(itemId,staffId){
  const item=t22Ct.items.find(i=>i.id===itemId);
  const btn=document.getElementById('ct-sign-btn'),err=document.getElementById('ct-sign-error');
  if(!item||!btn||btn.disabled)return;
  const date=t22CtSignDate();
  if(!date)return;
  btn.disabled=true;
  const fail=m=>{err.textContent=m;err.style.display='';btn.disabled=false;};
  const args={p_item_id:itemId,p_staff_id:staffId,p_name:document.getElementById('ct-sign-name').value.trim(),
    p_signature:document.getElementById('ct-sign-pad').toDataURL('image/png'),p_consent:t22CtConsent(item.title,date)};
  let res=await sb.rpc('title22_ct_sign',{...args,p_done_on:date});
  // Until the date-completed migration has run only today can be recorded:
  // never save a different date from the one the person agreed to.
  if(res.error&&res.error.code==='PGRST202'){
    if(date!==t22CtToday())return fail('An earlier date cannot be saved yet. Choose today, or try again later.');
    res=await sb.rpc('title22_ct_sign',args);
  }
  // Until the e-sign migration has run there is no such function: record the
  // acknowledgment alone, and say that no signature was saved.
  let unsigned=false;
  if(res.error&&res.error.code==='PGRST202'){res=await sb.rpc('title22_ct_ack',{p_item_id:itemId,p_staff_id:staffId});unsigned=true;}
  if(res.error||res.data!==true)return fail('Could not record that. Sign out and back in, then try again.');
  t22CtCloseSign();
  await t22CtFetch();
  t22CtRenderMine();
  t22Toast(unsigned?'Recorded without a signature.':'Signed and recorded.');
}
