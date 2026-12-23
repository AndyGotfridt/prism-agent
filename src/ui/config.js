var BASE = location.pathname.replace(/\/$/, '') + '/api/';
var state = { parent: '', trail: [], folders: [], chosen: null, syncs: [], prog: {} };
function $(id){ return document.getElementById(id); }
// Heroicons outline (los mismos de la app).
var ICONS = {
 home:'m2.25 12 8.954-8.955c.44-.439 1.152-.439 1.591 0L21.75 12M4.5 9.75v10.125c0 .621.504 1.125 1.125 1.125H9.75v-4.875c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125V21h4.125c.621 0 1.125-.504 1.125-1.125V9.75M8.25 21h8.25',
 sliders:'M10.5 6h9.75M10.5 6a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-9.75 0h9.75',
 upload:'M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5',
 download:'M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3',
 logout:'M15.75 9V5.25A2.25 2.25 0 0 0 13.5 3h-6a2.25 2.25 0 0 0-2.25 2.25v13.5A2.25 2.25 0 0 0 7.5 21h6a2.25 2.25 0 0 0 2.25-2.25V15m3 0 3-3m0 0-3-3m3 3H9',
 external:'M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25',
 folder:'M2.25 12.75V12A2.25 2.25 0 0 1 4.5 9.75h15A2.25 2.25 0 0 1 21.75 12v.75m-8.69-6.44-2.12-2.12a1.5 1.5 0 0 0-1.061-.44H4.5A2.25 2.25 0 0 0 2.25 6v12a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9a2.25 2.25 0 0 0-2.25-2.25h-5.379a1.5 1.5 0 0 1-1.06-.44Z',
 'folder-plus':'M12 10.5v6m3-3H9m4.06-7.19-2.12-2.12a1.5 1.5 0 0 0-1.061-.44H4.5A2.25 2.25 0 0 0 2.25 6v12a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9a2.25 2.25 0 0 0-2.25-2.25h-5.379a1.5 1.5 0 0 1-1.06-.44Z',
 sync:'M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99',
 pause:'M15.75 5.25v13.5m-7.5-13.5v13.5',
 play:'M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.347a1.125 1.125 0 0 1 0 1.972l-11.54 6.347a1.125 1.125 0 0 1-1.667-.986V5.653Z',
 trash:'m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0',
 check:'m4.5 12.75 6 6 9-13.5',
 warn:'M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z',
 doc:'M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z',
 copy:'M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 0 1 1.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 0 0-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 0 1-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 0 0-3.375-3.375h-1.5a1.125 1.125 0 0 1-1.125-1.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H9.75',
 inbox:'M2.25 13.5h3.86a2.25 2.25 0 0 1 2.012 1.244l.256.512a2.25 2.25 0 0 0 2.013 1.244h3.218a2.25 2.25 0 0 0 2.013-1.244l.256-.512a2.25 2.25 0 0 1 2.013-1.244h3.859m-19.5.338V18a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18v-4.162c0-.224-.034-.447-.1-.661L19.24 5.338a2.25 2.25 0 0 0-2.15-1.588H6.911a2.25 2.25 0 0 0-2.15 1.588L2.35 13.177a2.25 2.25 0 0 0-.1.661Z',
 menu:'M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5',
 up:'M12 16.5V9.75m0 0 3 3m-3-3-3 3M6.75 19.5a4.5 4.5 0 0 1-1.41-8.775 5.25 5.25 0 0 1 10.233-2.33 3 3 0 0 1 3.758 3.848A3.752 3.752 0 0 1 18 19.5H6.75Z'
};
function ic(name){
  var s = document.createElementNS('http://www.w3.org/2000/svg','svg');
  s.setAttribute('viewBox','0 0 24 24'); s.setAttribute('fill','none'); s.setAttribute('stroke','currentColor');
  s.setAttribute('stroke-width','1.5'); s.setAttribute('class','ic');
  var p = document.createElementNS('http://www.w3.org/2000/svg','path');
  p.setAttribute('d', ICONS[name]); p.setAttribute('stroke-linecap','round'); p.setAttribute('stroke-linejoin','round');
  s.appendChild(p); return s;
}
function lab(b, icon, text){ b.replaceChildren(ic(icon), document.createTextNode(text)); }
// Item del rail: icono y nombre (el nombre es el tooltip con el rail cerrado y el texto con el menú abierto).
function tabLab(a, icon, text){ var s = document.createElement('span'); s.textContent = text; a.replaceChildren(ic(icon), s); }
// Switch estilo iOS.
function sw(checked, onchange){
  var w = el('span',{className:'sw'}); var i = el('input',{type:'checkbox',checked:checked});
  i.onchange = function(){ onchange(i.checked); };
  w.append(i, el('i')); return w;
}
function el(tag, props, kids){ var e=document.createElement(tag); Object.assign(e, props||{}); (kids||[]).forEach(function(k){ e.append(k); }); return e; }
function show(text, bad){ var m=$('msg'); m.className='msg '+(bad?'bad':'ok'); m.textContent=text; setTimeout(function(){ if(m.textContent===text){ m.textContent=''; m.className=''; } }, 6000); }
async function call(method, path, body){
  var r = await fetch(BASE + path, { method: method, headers: {'Content-Type':'application/json'}, body: body===undefined?undefined:JSON.stringify(body) });
  var data = await r.json().catch(function(){ return {}; });
  if(!r.ok) throw new Error(data.message || ('Error ' + r.status));
  return data;
}
async function act(p){ try { var r = await p; await load(); return r; } catch(e){ show(e.message, true); } }

function pill(s){
  if(!s.enabled) return el('span',{className:'pill off',textContent:T['drive.paused']});
  var cls = s.status==='error' ? 'err' : s.status==='blocked' ? 'warn' : (s.status==='scanning'||s.status==='syncing') ? 'run' : '';
  return el('span',{className:'pill '+cls,textContent:s.status_label});
}
function stat(label, n, bad){ return el('span',{className:'stat'+(bad?' bad':'')},[el('b',{textContent:String(n)}),' '+label]); }
function progBox(s){
  var b = el('div',{className:'prog'}); b.dataset.id = s.id; fillProg(b, state.prog[s.id]); return b;
}
function fillProg(b, p){
  b.replaceChildren(); b.hidden = !p;
  if(!p) return;
  var pending = Math.max(p.planned - p.processed, 0);
  var pct = p.planned > 0 ? p.pct : null;
  var top = el('div',{className:'top'});
  if(pct === null){
    top.append(el('span',{textContent: p.walking ? T['drive.scanning'].replace('{n}',p.seen) : T['drive.uptodate']}));
  } else {
    top.append(el('span',{className:'pct',textContent:pct+'%'}), el('span',{textContent:T['drive.synced']}));
  }
  var bar = el('div',{className:'bar'+(pct===null?' ind':'')},[el('i',{style:pct===null?'':'width:'+pct+'%'})]);
  b.append(top, bar);
  if(pct !== null){
    var st = el('div',{className:'stats'},[ stat(T['drive.processed'], p.processed + ' / ' + p.planned + (p.walking?'+':'')), stat(T['drive.pending'], pending), stat(T['drive.uploaded'], p.uploaded) ]);
    if(p.failed > 0) st.append(stat(T['drive.failed'], p.failed, true));
    b.append(st);
    if(p.detail) b.append(el('div',{className:'cur',textContent:p.detail}));
    if(p.current) b.append(el('div',{className:'cur',textContent:T['drive.now'] + p.current}));
  }
}
async function loadProgress(){
  try {
    state.prog = await call('GET','progress');
    document.querySelectorAll('.prog[data-id]').forEach(function(b){ fillProg(b, state.prog[b.dataset.id]); });
    homeProgress();
  } catch(e){}
}
// Inicio: una tarjeta con las carpetas que están sincronizando; sin ninguna, no se ve.
function homeProgress(){
  var ids = Object.keys(state.prog);
  $('hDrive').hidden = !ids.length;
  $('hDriveList').replaceChildren.apply($('hDriveList'), ids.map(function(id){
    var box = el('div',{className:'prog'}); fillProg(box, state.prog[id]);
    return el('div',{},[ el('div',{className:'name',textContent:state.prog[id].name}), box ]);
  }));
}
function card(s){
  var c = el('div',{className:'card'});
  var head = el('div',{className:'row'},[
    el('div',{className:'grow'},[ el('div',{className:'name',textContent:s.name}), el('div',{className:'path',textContent:(s.direction==='both' ? s.local_path+'  ⇄  '+(s.drive_path||'Drive') : s.direction==='download' ? (s.drive_path||'Drive')+'  →  '+s.local_path : s.local_path+'  →  '+(s.drive_path||'Drive'))}) ]),
    pill(s)
  ]);
  c.append(head);
  c.append(progBox(s));
  c.append(el('div',{className:'path',textContent:s.files_count+' '+T['drive.files']+(s.this_device?'':' · '+T['drive.on_device']+' '+s.device)}));
  if(s.last_error){ var le = el('div',{className:'msg bad'}); le.style.display='flex'; le.style.gap='6px'; le.append(ic('warn'), document.createTextNode(s.last_error)); c.append(le); }
  if(s.conflicts_count>0){
    c.append(el('div',{className:'msg bad',textContent:T['drive.conflicts'].replace('{n}',s.conflicts_count)}));
  }
  if(s.direction!=='download' && s.blocked_deletions>0){
    c.append(el('div',{className:'msg bad',textContent: s.direction==='both' ? T['drive.gone_both'].replace('{n}',s.blocked_deletions) : T['drive.gone_local'].replace('{n}',s.blocked_deletions)}));
  }
  var r = el('div',{className:'row',style:'margin-top:12px'});
  function btn(icon,t,fn,cls){ var b=el('button',{className:cls||''}); lab(b,icon,t); b.onclick=fn; r.append(b); }
  if(s.direction!=='download' && s.blocked_deletions>0){
    btn('trash',T['drive.confirm_del'], function(){ act(call('POST','drive-syncs/'+s.id+'/confirm-deletions',{})); }, 'danger');
    btn('check', s.direction==='both' ? T['drive.keep'] : T['drive.keep_drive'], function(){ act(call('POST','drive-syncs/'+s.id+'/keep-deleted',{})); });
  }
  btn('sync',T['drive.sync_now'], function(){ act(call('POST','drive-syncs/'+s.id+'/scan',{}).then(function(){ show(T['drive.asked']); })); });
  btn(s.enabled?'pause':'play', s.enabled?T['drive.pause']:T['drive.resume'], function(){ act(call('PATCH','drive-syncs/'+s.id,{enabled:!s.enabled})); });
  if(s.this_device) btn('folder',T['drive.change'], async function(){
    var p = await call('POST','pick-folder',{}).catch(function(){ return {}; });
    if(p.path) act(call('PATCH','drive-syncs/'+s.id,{local_path:p.path}).then(function(){ show(T['drive.changed']); }));
  });
  btn('trash',T['drive.remove'], function(){ if(confirm(T['drive.remove_q'].replace('{name}',s.name)+' '+(s.direction==='both' ? T['drive.remove_both'] : s.direction==='download' ? T['drive.remove_down'] : T['drive.remove_up']))) act(call('DELETE','drive-syncs/'+s.id)); }, 'danger');
  c.append(el('div',{className:'swrow'},[
    sw(s.mirror_deletes, function(v){ act(call('PATCH','drive-syncs/'+s.id,{mirror_deletes:v})); }),
    el('span',{},[(s.direction==='both' ? T['drive.propagate'] : T['drive.mirror'])+' ', el('span',{className:'hint',textContent: s.direction==='both' ? T['drive.mirror_both'] : s.direction==='download' ? T['drive.mirror_down'] : T['drive.mirror_up']})])
  ]));
  c.append(r);
  return c;
}
async function load(){
  try {
    var d = await call('GET','drive-syncs');
    state.syncs = d.data;
    var list = $('list'); list.replaceChildren();
    if(!d.data.length) list.append(el('div',{className:'card',textContent:T['drive.empty']}));
    d.data.forEach(function(s){ list.append(card(s)); });
  } catch(e){ show(e.message, true); }
}

async function browse(parent){
  try {
    var d = await call('GET','drive-syncs/folders'+(parent?('?parent='+encodeURIComponent(parent)):''));
    state.trail = d.trail; state.folders = d.folders; state.parent = d.trail[d.trail.length-1].id;
    state.chosen = { id: state.parent, path: d.trail.map(function(t){ return t.name; }).join(' / ') };
    var c = $('crumbs'); c.replaceChildren();
    d.trail.forEach(function(t,i){
      if(i) c.append(' / ');
      var a = el('a',{textContent:t.name}); a.onclick=function(){ browse(t.id); }; c.append(a);
    });
    var f = $('folders'); f.replaceChildren();
    if(!d.folders.length) f.append(el('div',{textContent:T['drive.no_sub'],style:'color:#6b7280;cursor:default'}));
    d.folders.forEach(function(x){ var row = el('div',{},[ic('folder'), document.createTextNode(x.name)]); row.onclick=function(){ browse(x.id); }; f.append(row); });
    $('chosen').textContent = T['drive.dest'] + state.chosen.path;
  } catch(e){ show(e.message, true); }
}

$('toggleNew').onclick = function(){ var f=$('form'); f.hidden=!f.hidden; if(!f.hidden && !state.chosen) browse(''); };
$('cancel').onclick = function(){ $('form').hidden = true; };
$('fDir').onchange = function(){
  var dir = $('fDir').value, down = dir === 'download', both = dir === 'both';
  $('fDriveLbl').textContent = down ? T['drive.lbl_down'] : both ? T['drive.lbl_both'] : T['drive.target'];
  $('fMirrorHint').textContent = both ? T['drive.mirror_both'] : down ? T['drive.mirror_down'] : T['drive.mirror_up'];
  $('fMirror').checked = false;
};
$('pick').onclick = async function(){
  var b=$('pick'); b.disabled=true;
  try { var p = await call('POST','pick-folder',{}); if(p.path){ $('fPath').value=p.path; if(!$('fName').value) $('fName').value=p.path.split(/[\\/]/).filter(Boolean).pop()||''; } }
  catch(e){ show(e.message,true); } finally { b.disabled=false; }
};
$('mk').onclick = async function(){
  var name = prompt(T['drive.new_prompt']);
  if(!name) return;
  try { var f = await call('POST','drive-syncs/folders',{parent:state.parent,name:name}); await browse(f.id); }
  catch(e){ show(e.message,true); }
};
$('create').onclick = async function(){
  try {
    if(!state.chosen) throw new Error(T['drive.pick_drive']);
    await call('POST','drive-syncs',{ name:$('fName').value, local_path:$('fPath').value, gdrive_folder_id:state.chosen.id, direction:$('fDir').value, mirror_deletes:$('fMirror').checked });
    show(T['drive.created']);
    $('form').hidden = true; $('fName').value=''; $('fPath').value=''; state.chosen=null;
    await load();
  } catch(e){ show(e.message,true); }
};
// --- Pestañas y logs ---
var logTimer = null, logLines = [];
function setTab(t){
  var logs = t === 'logs';
  ['home','slicer','folders','logs','settings'].forEach(function(n){ $('view-'+n).hidden = n !== t; $('tab-'+n).className = n === t ? 'on' : ''; });
  $('pageTitle').textContent = $('tab-'+t).textContent;
  if(history.replaceState) history.replaceState(null, '', t === 'folders' ? '#drive' : '#' + t);
  if(t === 'slicer') loadSlicer();
  if(t === 'home' || t === 'settings') loadHome();
  clearInterval(logTimer);
  if(logs){ loadLog(); logTimer = setInterval(function(){ if($('lLive').checked) loadLog(); }, 3000); }
}
$('tab-home').onclick = function(){ setTab('home'); };
$('tab-settings').onclick = function(){ setTab('settings'); };
$('tab-slicer').onclick = function(){ setTab('slicer'); };
$('tab-folders').onclick = function(){ setTab('folders'); };
$('tab-logs').onclick = function(){ setTab('logs'); };
function isDrive(t){ return /drive[ -]sync/i.test(t); }
function renderLog(){
  var area = $('lArea').value, level = $('lLevel').value, q = $('lSearch').value.toLowerCase();
  var box = $('logbox'), atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
  var out = logLines.filter(function(l){
    if(area==='drive' && !isDrive(l.raw)) return false;
    if(area==='import' && isDrive(l.raw)) return false;
    if(level==='warn' && l.level!=='WARN' && l.level!=='ERROR') return false;
    if(level==='error' && l.level!=='ERROR') return false;
    return !q || l.raw.toLowerCase().indexOf(q) !== -1;
  }).slice(-600);
  box.replaceChildren();
  if(!out.length){ box.textContent = logLines.length ? T['log.no_match'] : (state.logMsg || T['log.empty']); return; }
  out.forEach(function(l){
    var row = el('span',{className:'ln '+l.level});
    if(l.ts){ row.append(el('span',{className:'ts',textContent:l.ts+' '}), el('span',{className:'lv',textContent:l.level.padEnd(5)+' '})); }
    row.append(document.createTextNode(l.msg)); box.append(row);
  });
  if(atEnd) box.scrollTop = box.scrollHeight;
}
async function loadLog(){
  try {
    var d = await call('GET','log');
    state.logMsg = d.message || '';
    logLines = (d.text||'').split('\n').filter(Boolean).map(function(raw){
      var m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (INFO|WARN|ERROR)\s+(.*)$/.exec(raw);
      return m ? {raw:raw, ts:m[1], level:m[2], msg:m[3]} : {raw:raw, ts:'', level:'INFO', msg:raw};
    });
    $('lInfo').textContent = d.file ? (d.file + (d.truncated ? T['log.tail'] : '')) : '';
    renderLog();
  } catch(e){ $('logbox').textContent = e.message; }
}
['lArea','lLevel'].forEach(function(i){ $(i).onchange = renderLog; });
$('lSearch').oninput = renderLog;
$('lRefresh').onclick = loadLog;
$('lCopy').onclick = function(){
  var t = $('logbox').innerText;
  (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function(){ show(T['log.copied']); }, function(){ show(T['log.copy_fail'], true); });
};
// --- Importación de modelos ---
var SW = [['only_sliced',T['import.only_sliced']],['recursive',T['import.recursive']],['notify_desktop',T['import.notify']],['open_inbox_on_ready',T['import.open_ready']]];
var sl = null;
async function loadSlicer(){
  try {
    sl = await call('GET','slicer-settings');
    $('sPath').value = sl.device_folder || sl.values.watch_folder;
    document.querySelector('input[name=sScope][value=' + (sl.device_folder ? 'device' : 'all') + ']').checked = true;
    var after = $('sAfter'); after.replaceChildren();
    Object.keys(sl.after_upload_options).forEach(function(k){
      var l = el('label',{className:'opt'}); var i = el('input',{type:'radio',name:'sAfterV',value:k,checked:sl.values.after_upload===k});
      l.append(i, document.createTextNode(T['after.'+k] || sl.after_upload_options[k])); after.append(l);
    });
    var box = $('sSwitches'); box.replaceChildren();
    SW.forEach(function(p){
      var i = el('input',{type:'checkbox',id:'sw_'+p[0],checked:!!sl.values[p[0]]});
      var w = el('span',{className:'sw'}); w.append(i, el('i'));
      box.append(el('div',{className:'swrow'},[w, el('span',{textContent:p[1]})]));
    });
    $('sStable').value = sl.values.stable_ms;
    $('sEmpty').hidden = !!$('sPath').value;
  } catch(e){ show(e.message, true); }
}
$('sPick').onclick = async function(){
  var b=$('sPick'); b.disabled=true;
  try { var p = await call('POST','pick-folder',{}); if(p.path){ $('sPath').value = p.path; $('sEmpty').hidden = true; } }
  catch(e){ show(e.message,true); } finally { b.disabled=false; }
};
$('sSave').onclick = async function(){
  try {
    var body = {
      watch_folder: $('sPath').value,
      folder_scope: document.querySelector('input[name=sScope]:checked').value,
      after_upload: (document.querySelector('input[name=sAfterV]:checked')||{}).value,
      stable_ms: parseInt($('sStable').value, 10) || 0
    };
    SW.forEach(function(p){ body[p[0]] = $('sw_'+p[0]).checked; });
    await call('PUT','slicer-settings',body);
    show(T['import.saved']);
    await loadSlicer();
  } catch(e){ show(e.message, true); }
};
lab($('sPick'),'folder',T['common.choose']); lab($('sSave'),'check',T['common.save']);
tabLab($('tab-home'),'home',T['tab.home']); tabLab($('tab-settings'),'sliders',T['tab.settings']);
tabLab($('tab-slicer'),'inbox',T['common.import']); tabLab($('tab-folders'),'up',T['drive.sync_title']); tabLab($('tab-logs'),'doc',T['log.tab']);
var onTab = document.querySelector('#nav .tabs a.on'); if(onTab) $('pageTitle').textContent = onTab.textContent;
// Idioma con el rail cerrado: un botón con el actual que pasa al otro.
var curLang = document.documentElement.lang;
$('ltog').textContent = curLang.toUpperCase();
$('ltog').title = curLang === 'es' ? 'English' : 'Español';
$('ltog').onclick = function(){ var o = document.querySelector('[data-lang]:not([data-lang="' + curLang + '"])'); if(o) o.click(); };
// Botón del menú del rail (se recuerda abierto o cerrado en este navegador).
$('rtog').replaceChildren(ic('menu'));
$('rtog').onclick = function(){
  var open = document.documentElement.dataset.rail !== 'open';
  if(open) document.documentElement.dataset.rail = 'open'; else delete document.documentElement.dataset.rail;
  try{ localStorage.setItem('hx-rail', open ? 'open' : 'closed'); }catch(e){}
};
lab($('lCopy'),'copy',T['common.copy']); lab($('lRefresh'),'sync',T['common.refresh']);
lab($('toggleNew'),'folder-plus',T['common.add']); lab($('pick'),'folder',T['common.choose']);
lab($('mk'),'folder-plus',T['drive.mk']); lab($('create'),'up',T['drive.create']);
$('pPopup').onchange = function(){
  call('PUT','prefs',{drive_progress_popup:$('pPopup').checked}).catch(function(e){ show(e.message,true); });
};
async function loadPrefs(){ try { var p = await call('GET','prefs'); if(document.activeElement!==$('pPopup')) $('pPopup').checked = p.drive_progress_popup !== false; } catch(e){} }
loadPrefs(); setInterval(loadPrefs, 4000);
load(); setInterval(load, 5000); loadProgress(); setInterval(loadProgress, 1000);
setTab({'#logs':'logs','#drive':'folders','#slicer':'slicer','#settings':'settings'}[location.hash] || 'home');
setInterval(function(){ if(!$('view-home').hidden || !$('view-settings').hidden) loadHome(); }, 3000);
// Sin las carpetas a Drive en el taller, su pestaña no existe.
call('GET','modules').then(function(m){
  if(m.drive) return;
  $('tab-folders').hidden = true; $('tab-folders').style.display = 'none'; state.noDrive = true; buildChips();
  document.title = T['config.title'];
  if(!$('view-folders').hidden) setTab('slicer');
}).catch(function(){});

// --- Inicio y Ajustes ---
$('sEmptyIc').replaceChildren(ic('folder'));
lab($('sEmptyPick'),'folder',T['import.empty_btn']);
$('sEmptyPick').onclick = function(){ $('sPick').click(); };
var home = null;
function act2(id, extra){ return call('POST','action',Object.assign({id:id}, extra||{})).then(function(){ return loadHome(); }, function(e){ show(e.message, true); }); }
function btn(icon, text, fn, cls){ var b = el('button',{className:cls||''}); lab(b, icon, text); b.onclick = fn; return b; }
function statBox(n, label, sub){ return el('div',{className:'stat3'},[el('small',{textContent:label}), el('b',{textContent:String(n)}), el('small',{textContent:sub})]); }
async function loadHome(){
  try { home = await call('GET','home'); } catch(e){
    // El agente se cierra para arrancar con la versión nueva: se avisa en vez de dejar la barra congelada.
    if(home && home.updating){ renderUpdating({ version: home.updating.version, pct: 100, detail: T['home.restarting'] }); }
    return;
  }
  renderHome(home); renderSettings(home);
  // Mientras actualiza se refresca más seguido, para que la barra avance.
  if(home.updating && !updateTimer) updateTimer = setInterval(loadHome, 700);
  if(!home.updating && updateTimer){ clearInterval(updateTimer); updateTimer = null; }
}
var updateTimer = null;
function renderUpdating(u){
  var a = $('hAlert'); a.className = 'alert info';
  var bar = el('div',{className:'bar'+(u.pct === null ? ' ind' : '')},[el('i',{style: u.pct === null ? '' : 'width:'+u.pct+'%'})]);
  var box = el('div',{className:'prog'},[ bar, el('div',{className:'cur',textContent:(u.pct === null ? '' : u.pct+'% · ')+u.detail}) ]);
  a.replaceChildren(ic('download'), el('div',{className:'grow'},[ el('b',{textContent:T['home.updating'].replace('{v}', u.version)}), box ]));
}
function renderHome(h){
  if(h.updating){ renderUpdating(h.updating); } else {
  var a = $('hAlert'), kind = 'ok', icon = 'check', text = h.status;
  var actions = [];
  if(!h.signedIn){ kind = 'warn'; icon = 'warn'; actions.push(btn('logout',T['home.login'],function(){ act2('login'); },'primary')); }
  else if(h.paused){ kind = 'warn'; icon = 'pause'; }
  else if(!h.folder && !h.bridgeOnly){ kind = 'warn'; icon = 'folder'; actions.push(btn('folder',T['import.empty_btn'],function(){ setTab('slicer'); })); }
  else if(h.update){ kind = 'info'; icon = 'download'; text = T['home.update_ready'].replace('{v}', h.update); actions.push(btn('download',T['home.update_now'],function(){ act2('update'); })); }
  a.className = 'alert ' + kind;
  var body = el('div',{className:'grow'},[el('b',{textContent:text})]);
  if(actions.length){ var r = el('div',{className:'row'}); actions.forEach(function(x){ r.append(x); }); body.append(r); }
  a.replaceChildren(ic(icon), body);
  }

  var st = $('hStats'); st.replaceChildren();
  st.append(statBox(h.pending === null ? '–' : h.pending, T['home.stat_pending'], T['home.stat_pending_sub']),
            statBox(h.unread, T['home.stat_unread'], T['home.stat_unread_sub']));
  if(h.driveCount !== null) st.append(statBox(h.driveCount, T['home.stat_drive'], h.driveConflicts ? T['home.stat_drive_review'].replace('{n}', h.driveConflicts) : T['home.stat_drive_sub']));

  var ac = $('hActions'); ac.replaceChildren();
  if(h.signedIn){
    ac.append(btn('upload',T['home.upload'],function(){ act2('upload_file'); },'primary'));
    if(h.folder) ac.append(btn('folder',T['home.open_folder'],function(){ act2('open_folder'); }));
    ac.append(btn(h.paused ? 'play' : 'pause', h.paused ? T['home.resume'] : T['home.pause'], function(){ act2('toggle_pause'); }));
    if(h.driveCount) ac.append(btn('sync',T['home.sync_now'],function(){ act2('sync_all'); }));
    ac.append(btn('inbox',T['home.open_inbox'],function(){ act2('open_inbox'); }));
  }
  var rc = $('hRecent'); rc.replaceChildren();
  if(!h.recent.length){ rc.append(el('div',{className:'hint',style:'margin-top:8px',textContent:T['home.recent_none']})); return; }
  h.recent.forEach(function(r, i){
    var cls = r.status === 'ready' || r.status === 'duplicate' ? '' : (r.status === 'failed' || r.status === 'error') ? ' r' : ' y';
    var row = el('div',{className:'rec' + (r.canOpen ? ' link' : '')},[el('span',{className:'dot'+cls}), el('span',{className:'n',textContent:r.name}), el('small',{textContent:r.label})]);
    if(r.canOpen) row.onclick = function(){ act2('open_recent',{index:i}); };
    rc.append(row);
  });
}
function renderSettings(h){
  var auto = $('stAuto'); if(document.activeElement !== auto){ auto.checked = h.autostart === true; auto.disabled = h.autostart === null; }
  $('stVersion').textContent = T['settings.version'].replace('{v}', h.version) + ' · ' + (h.update ? T['home.update_ready'].replace('{v}', h.update) : T['settings.uptodate']);
  lab($('stCheck'), h.update ? 'download' : 'sync', h.checkingUpdates ? T['settings.checking'] : (h.update ? T['home.update_now'] : T['settings.check']));
  $('stCheck').disabled = h.checkingUpdates || Boolean(h.updating); $('stCheck').onclick = function(){ act2(h.update ? 'update' : 'check_updates'); };
  var ch = $('stChannels');
  if(ch.dataset.sig !== h.channel + h.channels.map(function(c){ return c.id; }).join()){
    ch.dataset.sig = h.channel + h.channels.map(function(c){ return c.id; }).join(); ch.replaceChildren();
    h.channels.forEach(function(c){
      var l = el('label',{className:'opt'}); var i = el('input',{type:'radio',name:'stCh',value:c.id,checked:h.channel===c.id});
      i.onchange = function(){ act2('channel',{value:c.id}); };
      l.append(i, document.createTextNode(c.label)); ch.append(l);
    });
  }
  $('stUser').textContent = h.signedIn && h.user ? h.user.email + ' · ' + h.host : (h.signedIn ? h.host : T['settings.no_session']);
  $('stLogout').hidden = !h.signedIn;
}
$('stAuto').onchange = function(){ act2('autostart',{value:$('stAuto').checked}); };
$('stPopup').onchange = function(){ call('PUT','prefs',{drive_progress_popup:$('stPopup').checked}).catch(function(e){ show(e.message,true); }); };
async function loadPopup(){ try { var p = await call('GET','prefs'); if(document.activeElement!==$('stPopup')) $('stPopup').checked = p.drive_progress_popup !== false; $('pPopup').checked = $('stPopup').checked; } catch(e){} }
loadPopup(); setInterval(loadPopup, 4000);
lab($('stWeb'),'external',T['settings.open_web']); $('stWeb').onclick = function(){ act2('open_web'); };
lab($('stLogout'),'logout',T['settings.logout']); $('stLogout').onclick = function(){ act2('logout'); };
// --- Registro: filtros rápidos ---
var CHIPS = [['all','log.all',['','']],['import','common.import',['import','']],['drive','drive.sync_title',['drive','']],['warn','log.warn',['','warn']],['error','log.error',['','error']]];
function buildChips(){
  var box = $('lChips'); box.replaceChildren();
  CHIPS.forEach(function(c){
    if(c[0] === 'drive' && state.noDrive) return;
    var b = el('button',{textContent:T[c[1]]}); b.dataset.k = c[0]; if(c[0]==='all') b.className = 'on';
    b.onclick = function(){ $('lArea').value = c[2][0]; $('lLevel').value = c[2][1]; box.querySelectorAll('button').forEach(function(x){ x.className = x === b ? 'on' : ''; }); renderLog(); };
    box.append(b);
  });
}
buildChips();
