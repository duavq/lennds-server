'use strict';
// Lennds Social self-hosted messaging server. Bind to 0.0.0.0 for LAN/hosted access.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const PORT = Number(process.env.LENNDS_PORT || 47821);
const HOST = process.env.LENNDS_HOST || '0.0.0.0';
const DB = process.env.LENNDS_DB || path.join(process.env.APPDATA || os.homedir(), 'Lennds Social', 'social-data.json');
let db = { users: [], sessions: [], servers: [], messages: [], friendships: [], friendRequests: [], dmMessages: [] };
db.friendships ||= []; db.friendRequests ||= []; db.dmMessages ||= [];
const voicePresence = new Map(); const voiceSignals = [];
const voiceKey = (sid,cid) => `${sid}:${cid}`;
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB, 'utf8')) }; } catch {}
const save = () => { fs.mkdirSync(path.dirname(DB), { recursive: true }); fs.writeFileSync(DB, JSON.stringify(db, null, 2)); };
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8', 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Headers':'Content-Type, Authorization', 'Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE,OPTIONS', 'Cache-Control':'no-store' }); res.end(JSON.stringify(data)); };
const read = req => new Promise((resolve,reject)=>{let b='';req.on('data',c=>{b+=c;if(b.length>1e6)reject(new Error('Слишком большой запрос'));});req.on('end',()=>{try{resolve(b?JSON.parse(b):{});}catch{reject(new Error('Некорректный JSON'));}});});
const hash = (password,salt) => crypto.pbkdf2Sync(password,salt,160000,32,'sha256').toString('hex');
const tokenFor = req => String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
const userFor = req => { const session=db.sessions.find(s=>s.token===tokenFor(req)); return session && db.users.find(u=>u.id===session.userId); };
const cleanUser = u => ({id:u.id,username:u.username,displayName:u.displayName||u.username,about:u.about||'',status:u.status||'online',createdAt:u.createdAt});
const serverView = (s,u) => ({id:s.id,name:s.name,ownerId:s.ownerId,channels:s.channels,voiceChannels:s.voiceChannels||[],members:s.members.map(id=>db.users.find(x=>x.id===id)).filter(Boolean).map(cleanUser),isOwner:s.ownerId===u.id});
const server = http.createServer(async(req,res)=>{
 if(req.method==='OPTIONS') return json(res,204,{});
 try {
  const url=new URL(req.url,'http://localhost'); const body=['POST','PUT','PATCH'].includes(req.method)?await read(req):{};
  if(req.method==='GET'&&url.pathname==='/health') return json(res,200,{ok:true,name:'Lennds Social Server',version:1});
  if(req.method==='POST'&&url.pathname==='/api/register'){
   const username=String(body.username||'').trim();const password=String(body.password||'');
   if(username.length<3||username.length>24||!/^[\p{L}\p{N}_ .-]+$/u.test(username))return json(res,400,{error:'Имя: 3–24 символа, буквы, цифры, _ . -'});
   if(password.length<8)return json(res,400,{error:'Пароль должен содержать минимум 8 символов'});
   if(db.users.some(u=>u.username.toLowerCase()===username.toLowerCase()))return json(res,409,{error:'Это имя уже занято'});
   const salt=crypto.randomBytes(16).toString('hex');const u={id:crypto.randomUUID(),username,displayName:username,about:'',status:'online',salt,passwordHash:hash(password,salt),createdAt:new Date().toISOString()};db.users.push(u);const token=crypto.randomBytes(32).toString('hex');db.sessions.push({token,userId:u.id});save();return json(res,201,{token,user:cleanUser(u)});
  }
  if(req.method==='POST'&&url.pathname==='/api/login'){
   const u=db.users.find(x=>x.username.toLowerCase()===String(body.username||'').trim().toLowerCase());if(!u||hash(String(body.password||''),u.salt)!==u.passwordHash)return json(res,401,{error:'Неверное имя пользователя или пароль'});const token=crypto.randomBytes(32).toString('hex');db.sessions=db.sessions.filter(s=>s.userId!==u.id);db.sessions.push({token,userId:u.id});save();return json(res,200,{token,user:cleanUser(u)});
  }
  const me=userFor(req);if(!me)return json(res,401,{error:'Нужно войти в аккаунт'});
  if(req.method==='POST'&&url.pathname==='/api/logout'){db.sessions=db.sessions.filter(s=>s.token!==tokenFor(req));save();return json(res,200,{ok:true});}
  if(req.method==='GET'&&url.pathname==='/api/me')return json(res,200,{user:cleanUser(me)});
  if(req.method==='PATCH'&&url.pathname==='/api/me'){const displayName=String(body.displayName??me.displayName??me.username).trim();const about=String(body.about??me.about??'').trim();const status=String(body.status??me.status??'online');if(displayName.length<2||displayName.length>32)return json(res,400,{error:'Отображаемое имя должно содержать 2–32 символа'});if(about.length>160)return json(res,400,{error:'Описание: максимум 160 символов'});if(!['online','idle','dnd','invisible'].includes(status))return json(res,400,{error:'Недопустимый статус'});me.displayName=displayName;me.about=about;me.status=status;save();return json(res,200,{user:cleanUser(me)});}
  // Friends: requests, accepted friendships, search and private messages.
  const isFriend=(a,b)=>db.friendships.some(f=>f.users.includes(a)&&f.users.includes(b));
  if(req.method==='GET'&&url.pathname==='/api/friends'){
   const friends=db.friendships.filter(f=>f.users.includes(me.id)).map(f=>db.users.find(u=>u.id===f.users.find(id=>id!==me.id))).filter(Boolean).map(cleanUser);
   const incoming=db.friendRequests.filter(r=>r.to===me.id&&r.status==='pending').map(r=>({...r,fromUser:cleanUser(db.users.find(u=>u.id===r.from)||{username:'Удалённый пользователь'})}));
   const outgoing=db.friendRequests.filter(r=>r.from===me.id&&r.status==='pending').map(r=>({...r,toUser:cleanUser(db.users.find(u=>u.id===r.to)||{username:'Удалённый пользователь'})}));
   return json(res,200,{friends,incoming,outgoing});
  }
  if(req.method==='GET'&&url.pathname==='/api/users/search'){
   const q=String(url.searchParams.get('q')||'').trim().toLowerCase();if(q.length<2)return json(res,200,{users:[]});
   const users=db.users.filter(u=>u.id!==me.id&&(u.username.toLowerCase().includes(q)||(u.displayName||'').toLowerCase().includes(q))&&!isFriend(me.id,u.id)).slice(0,20).map(u=>({...cleanUser(u),requestSent:db.friendRequests.some(r=>r.status==='pending'&&((r.from===me.id&&r.to===u.id)||(r.from===u.id&&r.to===me.id)))}));
   return json(res,200,{users});
  }
  if(req.method==='POST'&&url.pathname==='/api/friends/request'){
   const username=String(body.username||'').trim().toLowerCase();const target=db.users.find(u=>u.username.toLowerCase()===username||(u.displayName||'').toLowerCase()===username);
   if(!target)return json(res,404,{error:'Пользователь не найден. Проверь точный ник.'});if(target.id===me.id)return json(res,400,{error:'Нельзя добавить самого себя'});if(isFriend(me.id,target.id))return json(res,409,{error:'Вы уже друзья'});
   const existing=db.friendRequests.find(r=>r.status==='pending'&&((r.from===me.id&&r.to===target.id)||(r.from===target.id&&r.to===me.id)));
   if(existing){if(existing.to===me.id){existing.status='accepted';db.friendships.push({users:[me.id,target.id],createdAt:new Date().toISOString()});}else return json(res,409,{error:'Заявка уже отправлена'});}
   else db.friendRequests.push({id:crypto.randomUUID(),from:me.id,to:target.id,status:'pending',createdAt:new Date().toISOString()});save();return json(res,200,{ok:true,accepted:!!existing,user:cleanUser(target)});
  }
  const friendAction=url.pathname.match(/^\/api\/friends\/requests\/([\w-]+)\/(accept|decline)$/);
  if(req.method==='POST'&&friendAction){const r=db.friendRequests.find(x=>x.id===friendAction[1]&&x.to===me.id&&x.status==='pending');if(!r)return json(res,404,{error:'Заявка не найдена'});if(friendAction[2]==='accept'){r.status='accepted';if(!isFriend(me.id,r.from))db.friendships.push({users:[me.id,r.from],createdAt:new Date().toISOString()});}else r.status='declined';save();return json(res,200,{ok:true});}
  const outgoingCancel=url.pathname.match(/^\/api\/friends\/requests\/([\w-]+)$/);
  if(req.method==='DELETE'&&outgoingCancel){const r=db.friendRequests.find(x=>x.id===outgoingCancel[1]&&x.from===me.id&&x.status==='pending');if(!r)return json(res,404,{error:'Исходящая заявка не найдена'});r.status='cancelled';save();return json(res,200,{ok:true});}
  const friendDelete=url.pathname.match(/^\/api\/friends\/([\w-]+)$/);
  if(req.method==='DELETE'&&friendDelete){const other=friendDelete[1];const before=db.friendships.length;db.friendships=db.friendships.filter(f=>!(f.users.includes(me.id)&&f.users.includes(other)));db.friendRequests=db.friendRequests.filter(r=>!((r.from===me.id&&r.to===other)||(r.from===other&&r.to===me.id)));save();return json(res,200,{ok:true,removed:before!==db.friendships.length});}
  const dm=url.pathname.match(/^\/api\/dm\/([\w-]+)\/messages$/);
  if(dm){const other=dm[1];if(!isFriend(me.id,other))return json(res,403,{error:'Личные сообщения доступны только друзьям'});if(req.method==='GET'){const after=Number(url.searchParams.get('after')||0);const messages=db.dmMessages.filter(m=>((m.from===me.id&&m.to===other)||(m.from===other&&m.to===me.id))&&m.createdAtMs>after).slice(-100);return json(res,200,{messages});}if(req.method==='POST'){const content=String(body.content||'').trim();if(!content)return json(res,400,{error:'Пустое сообщение'});if(content.length>2000)return json(res,400,{error:'Максимум 2000 символов'});const m={id:crypto.randomUUID(),from:me.id,to:other,user:cleanUser(me),content,createdAt:new Date().toISOString(),createdAtMs:Date.now()};db.dmMessages.push(m);if(db.dmMessages.length>50000)db.dmMessages=db.dmMessages.slice(-40000);save();return json(res,201,{message:m});}}
  if(req.method==='GET'&&url.pathname==='/api/servers')return json(res,200,{servers:db.servers.filter(s=>s.members.includes(me.id)).map(s=>serverView(s,me))});
  if(req.method==='POST'&&url.pathname==='/api/servers'){
   const name=String(body.name||'').trim();if(name.length<2||name.length>48)return json(res,400,{error:'Название должно содержать от 2 до 48 символов'});
   const s={id:crypto.randomBytes(5).toString('hex').toUpperCase(),name,ownerId:me.id,members:[me.id],channels:[{id:crypto.randomUUID(),name:'general',topic:'Основной канал для общения'}],voiceChannels:[{id:crypto.randomUUID(),name:'Общий'}],createdAt:new Date().toISOString()};db.servers.push(s);save();return json(res,201,{server:serverView(s,me)});
  }
  const join=url.pathname.match(/^\/api\/servers\/([A-Fa-f0-9]+)\/join$/);
  if(req.method==='POST'&&join){const s=db.servers.find(x=>x.id.toLowerCase()===join[1].toLowerCase());if(!s)return json(res,404,{error:'Сервер с таким ID не найден'});if(!s.members.includes(me.id))s.members.push(me.id);save();return json(res,200,{server:serverView(s,me)});}
  const channel=url.pathname.match(/^\/api\/servers\/([A-Fa-f0-9]+)\/channels$/);
  if(req.method==='POST'&&channel){const s=db.servers.find(x=>x.id.toLowerCase()===channel[1].toLowerCase());if(!s||!s.members.includes(me.id))return json(res,404,{error:'Сервер не найден'});if(s.ownerId!==me.id)return json(res,403,{error:'Создавать каналы может владелец сервера'});const name=String(body.name||'').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu,'-').replace(/^-|-$/g,'').slice(0,32);if(name.length<2)return json(res,400,{error:'Название канала слишком короткое'});if(s.channels.some(c=>c.name===name))return json(res,409,{error:'Такой канал уже существует'});const c={id:crypto.randomUUID(),name,topic:String(body.topic||'').slice(0,120)};s.channels.push(c);save();return json(res,201,{channel:c});}
  const voiceCreate=url.pathname.match(/^\/api\/servers\/([A-Fa-f0-9]+)\/voice-channels$/);
  if(req.method==='POST'&&voiceCreate){const s=db.servers.find(x=>x.id.toLowerCase()===voiceCreate[1].toLowerCase());if(!s||!s.members.includes(me.id))return json(res,404,{error:'Сервер не найден'});if(s.ownerId!==me.id)return json(res,403,{error:'Создавать каналы может владелец сервера'});const name=String(body.name||'').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu,'-').replace(/^-|-$/g,'').slice(0,32);if(name.length<2)return json(res,400,{error:'Название канала слишком короткое'});s.voiceChannels=s.voiceChannels||[];if(s.voiceChannels.some(c=>c.name===name))return json(res,409,{error:'Такой голосовой канал уже существует'});const c={id:crypto.randomUUID(),name};s.voiceChannels.push(c);save();return json(res,201,{channel:c});}
  const voice=url.pathname.match(/^\/api\/voice\/([A-Fa-f0-9]+)\/([\w-]+)$/);
  if(voice){const sid=voice[1].toUpperCase(),cid=voice[2],srv=db.servers.find(x=>x.id===sid);if(!srv||!srv.members.includes(me.id)||(srv.voiceChannels||[]).every(c=>c.id!==cid))return json(res,404,{error:'Голосовой канал не найден'});const key=voiceKey(sid,cid),now=Date.now();let room=voicePresence.get(key)||new Map();for(const [uid,v] of room)if(now-v.lastSeen>15000)room.delete(uid);
   if(req.method==='POST'&&(body.action==='join'||body.action==='heartbeat')){room.set(me.id,{user:cleanUser(me),lastSeen:now});voicePresence.set(key,room);return json(res,200,{ok:true});}
   if(req.method==='POST'&&body.action==='leave'){room.delete(me.id);voiceSignals.splice(0,voiceSignals.length,...voiceSignals.filter(x=>x.to!==me.id&&x.from!==me.id));return json(res,200,{ok:true});}
   if(req.method==='POST'&&body.action==='signal'){const target=String(body.to||'');if(!room.has(target)||!['offer','answer','ice'].includes(body.type))return json(res,400,{error:'Некорректный сигнал'});if(voiceSignals.length>10000)voiceSignals.splice(0,voiceSignals.length-8000);voiceSignals.push({id:crypto.randomUUID(),key,from:me.id,to:target,type:body.type,payload:body.payload,at:now});return json(res,200,{ok:true});}
   if(req.method==='GET'){const signals=voiceSignals.filter(x=>x.key===key&&x.to===me.id);const ids=new Set(signals.map(x=>x.id));for(let i=voiceSignals.length-1;i>=0;i--)if(ids.has(voiceSignals[i].id))voiceSignals.splice(i,1);return json(res,200,{participants:[...room.values()].map(x=>x.user),signals});}
  }
  const msgs=url.pathname.match(/^\/api\/servers\/([A-Fa-f0-9]+)\/channels\/([\w-]+)\/messages$/);
  if(msgs){const s=db.servers.find(x=>x.id.toLowerCase()===msgs[1].toLowerCase());if(!s||!s.members.includes(me.id))return json(res,404,{error:'Нет доступа к серверу'});const c=s.channels.find(x=>x.id===msgs[2]);if(!c)return json(res,404,{error:'Канал не найден'});if(req.method==='GET'){const after=Number(url.searchParams.get('after')||0);const list=db.messages.filter(m=>m.channelId===c.id&&s.id===m.serverId&&m.createdAtMs>after).slice(-100);return json(res,200,{messages:list});}if(req.method==='POST'){const content=String(body.content||'').trim();if(!content)return json(res,400,{error:'Пустое сообщение'});if(content.length>2000)return json(res,400,{error:'Максимум 2000 символов'});const m={id:crypto.randomUUID(),serverId:s.id,channelId:c.id,user:cleanUser(me),content,createdAt:new Date().toISOString(),createdAtMs:Date.now()};db.messages.push(m);if(db.messages.length>50000)db.messages=db.messages.slice(-40000);save();return json(res,201,{message:m});}}
  return json(res,404,{error:'Маршрут не найден'});
 }catch(e){console.error(e);return json(res,400,{error:e.message||'Ошибка сервера'});}
});
server.on('error', e => { if (e.code === 'EADDRINUSE') console.warn(`Lennds Social port ${PORT} is already in use; using the existing server.`); else console.error('Lennds Social server error:', e); });
server.listen(PORT,HOST,()=>console.log(`Lennds Social server listening on http://${HOST}:${PORT}`));
module.exports = server;
