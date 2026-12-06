var $=function(id){return document.getElementById(id)};
function post(path,body){return fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message);return d})})}
function fail(e){$('error').textContent=e.message;$('error').hidden=false}
function go(path){$('error').hidden=true;post(path,{url:$('url').value}).then(load).catch(fail)}
$('login').onclick=function(){go('api/login')};$('qr').onclick=function(){go('api/qr')};
document.querySelectorAll('[data-tab]').forEach(function(b){b.onclick=function(){post('api/open-config',{tab:b.dataset.tab}).catch(fail)}});
var filled=false;
function load(){return fetch('api/state').then(function(r){return r.json()}).then(function(s){
 $('state').hidden=!s.connected;$('in').hidden=!s.connected;$('out').hidden=s.connected;
 if(!filled){$('url').value=s.url||'';filled=true}
 $('error').hidden=!s.error;if(s.error)$('error').textContent=s.error;
 $('flow').hidden=!s.flow;$('qr').hidden=!!s.flow;
 if(s.flow){$('img').hidden=!s.flow.qr;if(s.flow.qr)$('img').src=s.flow.qr;$('code').textContent=s.flow.code;$('link').textContent=(s.flow.qr?T['welcome.or_go']:T['welcome.phone_go'])+s.flow.link}
 if(s.connected){$('hello').textContent=s.user?T['welcome.done_user']+s.user:T['welcome.done'];$('where').textContent=T['welcome.linked'].replace('{url}',s.url);$('folder').textContent=s.folder||T['welcome.pick_to_start'];$('folder').className=s.folder?'m':'m warn';$('folderBtn').textContent=s.folder?T['welcome.change_folder']:T['welcome.choose_folder'];$('drive').hidden=!s.drive}
}).catch(function(){})}
load();setInterval(load,2000);
