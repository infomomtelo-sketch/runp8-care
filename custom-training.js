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
// Where one person stands on one item. Done by an acknowledgment, a logged
// record, or a training log entry whose course name is the item's title.
function t22CtStatus(item,staff,records,trainings,today){
  const dates=(records||[]).filter(r=>r.item_id===item.id&&r.staff_id===staff.id).map(r=>r.done_on)
    .concat((trainings||[]).filter(t=>t.staff_id===staff.id&&t22CtSame(t.topic,item.title)).map(t=>t.training_date))
    .filter(Boolean).sort();
  const last=dates.length?dates[dates.length-1]:null;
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
// === END CUSTOM TRAINING ===

const T22_CT_BUCKET='training-materials';
let t22Ct={ready:false,items:[],records:[],facility:null};
let t22CtMine=[];

function t22CtToday(){const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
function t22CtManager(){return !demoMode&&canEdit()&&(currentUserRole==='administrator'||currentUserRole==='supervisor');}
function t22CtDate(d){return d?new Date(d+'T12:00:00').toLocaleDateString():'';}

async function t22CtFetch(){
  const fid=currentFacility&&currentFacility.id;
  if(!fid||demoMode){t22Ct={ready:false,items:[],records:[],facility:null};return false;}
  try{
    const it=await sb.from('title22_ct_items').select('*').eq('facility_id',fid).eq('active',true).order('created_at');
    if(it.error)throw it.error;
    const rc=await t22SelectAll(o=>sb.from('title22_ct_records').select('*',o).eq('facility_id',fid).order('done_on',{ascending:false}).order('id'));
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
  const how=st.last?`<div style="font-size:12px;color:var(--text2);margin-top:2px">${rec&&rec.method==='acknowledged'?'Acknowledged':'Logged'} ${esc(t22CtDate(st.last))}${opts.manage&&rec&&rec.method==='logged'&&!rec.training_id?` · <button type="button" style="border:none;background:none;color:var(--red);cursor:pointer;font-size:12px;padding:0" onclick="t22CtUndo('${esc(rec.id)}')">Undo</button>`:''}</div>`:'';
  const ack=opts.self&&st.state!=='done'?`<button type="button" class="btn btn-primary" style="font-size:13px;margin-top:8px" onclick="t22CtAck('${esc(item.id)}','${esc(staff.id)}')">I have read / watched this</button>`:'';
  const tags=t22TopicTags(T22T.hoursByTopic(t22CtEntries(item,staff,t22Ct.records,trainings)));
  return tags+`<div style="margin-top:8px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius)">
    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><strong class="t22-block-title">${esc(item.title)}</strong><span style="color:${color};font-weight:600;font-size:12px">${label}${st.due?' · due '+esc(t22CtDate(st.due)):''}</span></div>
    <div style="font-size:11px;color:var(--text2);margin-top:2px">Home training · ${T22_CT_REPEAT[item.interval_months]||''}</div>
    ${how}${opts.materials?t22CtMaterialsHtml(item):''}${ack}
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

// ---- administrator: the home's list ------------------------------------
function t22CtRenderManage(){
  const card=document.getElementById('ct-manage-card');
  if(!card)return;
  const show=t22Ct.ready&&t22CtManager();
  card.style.display=show?'':'none';
  const wrap=document.getElementById('tr-ct-wrap');
  if(wrap)wrap.style.display=show&&t22Ct.items.length?'':'none';
  if(!show)return;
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
      <button type="button" style="border:none;background:none;color:var(--red);cursor:pointer;font-size:12px;padding:0" onclick="t22CtRemove('${esc(i.id)}')">Remove</button></div>
      <div style="font-size:12px;color:var(--text2);margin-top:2px">${T22_CT_REPEAT[i.interval_months]||''} · ${i.applies_all?'All staff':who.length+' selected'} · ${done} of ${who.length} up to date</div>
      ${t22CtMaterialsHtml(i)}
    </div>`;
  }).join('');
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
  if(t22Ct.items.some(i=>t22CtSame(i.title,title)))return fail('A training with that topic name is already on the list.');
  if(link&&!/^[a-z][a-z0-9+.-]*:/i.test(link))link='https://'+link;
  if(link&&!/^https?:\/\//i.test(link))return fail('The link must start with http:// or https://.');
  const phi=t22PhiBlock([['Topic',title],['Description',description]]);
  if(phi)return fail(phi);
  const all=document.getElementById('ct-who').value==='all';
  const ids=[...document.querySelectorAll('#ct-staff-picks input:checked')].map(x=>x.value);
  if(!all&&!ids.length)return fail('Tick at least one staff member.');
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
    const{error}=await sb.from('title22_ct_items').insert({facility_id:currentFacility.id,title,description:description||null,link_url:link||null,file_path:path,file_name:file?file.name:null,
      interval_months:Number(document.getElementById('ct-repeat').value)||0,due_days:Number.isFinite(days)?Math.min(365,Math.max(0,days)):30,applies_all:all,staff_ids:all?[]:ids});
    if(error)throw error;
    ['ct-title','ct-desc','ct-link','ct-file'].forEach(id=>{document.getElementById(id).value='';});
    document.querySelectorAll('#ct-staff-picks input').forEach(x=>{x.checked=false;});
    track('custom_training_added',{});
    await t22CtFetch();renderTrainings();
    t22Toast('Training added.');
  }catch(e){
    if(path)await sb.storage.from(T22_CT_BUCKET).remove([path]).catch(()=>{});
    fail('Could not add it: '+String((e&&e.message)||e));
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
  const{error}=await sb.from('title22_ct_records').insert({facility_id:currentFacility.id,item_id:itemId,staff_id:staffId,method:'logged',done_on:date,training_id:trainingId||null});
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
async function t22CtAck(itemId,staffId){
  const item=t22Ct.items.find(i=>i.id===itemId);
  if(!item||!confirm('I confirm I have read / watched "'+item.title+'".'))return;
  const{data,error}=await sb.rpc('title22_ct_ack',{p_item_id:itemId,p_staff_id:staffId});
  if(error||data!==true){alert('Could not record that. Sign out and back in, then try again.');return;}
  await t22CtFetch();
  t22CtRenderMine();
  t22Toast('Recorded.');
}
