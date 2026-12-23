var $=function(id){return document.getElementById(id)};
function post(path,body){return fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message);return d})})}
function fail(e){$('error').textContent=e.message;$('error').hidden=false}
// Asistente de 3 pasos: 1 conectar, 2 carpeta del slicer, 3 ajustes y 4 listo. Con sesión ya iniciada al abrir va directo al 4.
var step=0,how='here',last=null,filled=false,names=[T['welcome.step_connect'],T['welcome.step_folder'],T['welcome.step_settings']];
function show(n){
 step=n;
 for(var i=1;i<=4;i++)$('s'+i).hidden=i!==n;
 var cur=Math.min(n,3);
 $('steps').innerHTML=names.map(function(t,i){
  var k=i+1,cls=n===4||k<cur?'done':k===cur?'on':'';
  return '<div class="st '+cls+'"><i>'+(cls==='done'?'\u2713':k)+'</i><span>'+t+'</span></div>'+(i<2?'<div class="bar'+(n===4||k<cur?' done':'')+'"></div>':'');
 }).join('');
 if(last)paint(last);
}
function go(){
 $('error').hidden=true;
 post(how==='phone'?'api/qr':'api/login',{url:$('url').value}).then(load).catch(fail);
}
$('connect').onclick=go;
document.querySelectorAll('[data-how]').forEach(function(b){b.onclick=function(){
 how=b.dataset.how;document.querySelectorAll('[data-how]').forEach(function(x){x.classList.toggle('on',x===b)});
}});
document.querySelectorAll('[data-go]').forEach(function(b){b.onclick=function(){show(+b.dataset.go)}});
document.querySelectorAll('[data-tab]').forEach(function(b){b.onclick=function(){post('api/open-config',{tab:b.dataset.tab}).catch(fail)}});
function setting(key,box){box.onchange=function(){post('api/setting',{key:key,value:box.checked}).catch(fail)}}
setting('autostart',$('optAuto'));setting('popup',$('optPopup'));
// Pinta lo que cambia con el estado del agente (sin tocar un interruptor mientras se lo está usando).
function paint(s){
 $('error').hidden=!s.error;if(s.error)$('error').textContent=s.error;
 $('flow').hidden=!s.flow;
 if(s.flow){if(s.flow.qr&&!$('qrbox').firstChild){var im=document.createElement('img');im.alt=T['welcome.qr_alt'];im.src=s.flow.qr;$('qrbox').appendChild(im)}if(!s.flow.qr)$('qrbox').textContent='';$('code').textContent=s.flow.code;$('link').textContent=(s.flow.qr?T['welcome.or_go']:T['welcome.phone_go'])+s.flow.link}
 $('connect').disabled=!!s.busy;
 if(!s.connected)return;
 $('okmsg').textContent=T['welcome.connected_as'].replace('{url}',s.url)+(s.user?T['welcome.connected_user'].replace('{user}',s.user):'');
 $('folder').textContent=s.folder||T['welcome.pick_to_start'];$('folder').className=s.folder?'':'warn';
 $('folderLbl').textContent=s.folder?T['welcome.change_folder']:T['welcome.choose_folder'];
 if(document.activeElement!==$('optAuto')){$('optAuto').checked=s.autostart===true;$('optAuto').disabled=s.autostart===null}
 if(document.activeElement!==$('optPopup'))$('optPopup').checked=s.popup!==false;
 $('rowDrive').hidden=!s.drive;$('rowPopup').hidden=!s.drive;
 $('hello').textContent=s.user?T['welcome.done_user']+s.user:T['welcome.done'];
 $('where').textContent=T['welcome.linked'].replace('{url}',s.url);
}
function load(){return fetch('api/state').then(function(r){return r.json()}).then(function(s){
 last=s;
 if(!filled){$('url').value=s.url||'';filled=true}
 if(step===0)show(s.connected?4:1);
 else if(step===1&&s.connected)show(2);
 else if(!s.connected&&step>1)show(1);
 else paint(s);
}).catch(function(){})}
load();setInterval(load,2000);
