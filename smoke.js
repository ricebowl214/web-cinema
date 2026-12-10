// 서버 스모크 테스트: 방/채팅/업로드/Range/동기화/방장 이전/정리 (Node 22+ 의 내장 WebSocket 사용)
const assert=require('assert');
const { spawn } = require('child_process');
const path = require('path');
const PORT = 3999;
const B = 'localhost:' + PORT;
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), MAX_UPLOAD_MB: '5' }, stdio: 'ignore' });
const done = (code) => { srv.kill(); process.exit(code); };
const mk=()=>new Promise(res=>{const ws=new WebSocket('ws://'+B+'/ws');const q=[];const w=[];ws.q=q;
 ws.onmessage=e=>{const m=JSON.parse(e.data);q.push(m);w.forEach(f=>f());};
 ws.next=(t,ms=2000)=>new Promise((ok,no)=>{const chk=()=>{const i=q.findIndex(m=>m.t===t);if(i>=0){ok(q.splice(i,1)[0]);return true}};
   if(chk())return;const f=()=>{if(chk()){w.splice(w.indexOf(f),1);clearTimeout(tm)}};w.push(f);const tm=setTimeout(()=>no(new Error('timeout '+t+' '+JSON.stringify(q.map(x=>x.t)))),ms)});
 ws.js=o=>ws.send(JSON.stringify(o));
 ws.onopen=()=>res(ws)});
(async()=>{
 await new Promise((r) => setTimeout(r, 800));
 const a=await mk(), b=await mk();
 const wa=await a.next('welcome'); await b.next('welcome');
 a.js({t:'ping',c:Date.now()}); const pg=await a.next('pong'); assert(pg.s);
 a.js({t:'create',name:'테스트방',nick:'호스트'});
 const ja=await a.next('joined'); const code=ja.room.code; assert.equal(code.length,5); assert.equal(ja.room.hostId,wa.id);
 b.js({t:'join',code:'ZZZZZ',nick:'x'}); assert((await b.next('error')).kind==='join');
 b.js({t:'join',code:code.toLowerCase(),nick:'게스트'}); const jb=await b.next('joined'); assert.equal(jb.room.users.length,2);
 await a.next('users');
 // chat
 b.js({t:'chat',text:'안녕<b>'}); let ca=await a.next('chat'); while(ca.msg.sys) ca=await a.next('chat'); assert.equal(ca.msg.text,'안녕<b>'); assert.equal(ca.msg.host,false);
 a.js({t:'chat',text:'방장입니다'}); const cb=await b.next('chat'); 
 let cb2=cb; while(cb2.msg.text!=='방장입니다') cb2=await b.next('chat'); assert.equal(cb2.msg.host,true);
 // 비방장 sync 무시 / 영상 없을때 무시
 a.js({t:'sync',kind:'play',playing:true,pos:1}); 
 // upload by non-host rejected
 const buf=Buffer.alloc(3*1024*1024,7);
 let r=await fetch('http://'+B+'/upload',{method:'POST',headers:{'x-client-id':jb.you,'x-room':code,'x-file-name':'a.mp4','content-type':'video/mp4'},body:buf});
 assert.equal(r.status,403);
 // host upload
 r=await fetch('http://'+B+'/upload',{method:'POST',headers:{'x-client-id':wa.id,'x-room':code,'x-file-name':encodeURIComponent('영화.mp4'),'content-type':'video/mp4'},body:buf});
 assert.equal(r.status,200); const {id}=await r.json();
 const vb=await b.next('video'); assert.equal(vb.video.name,'영화.mp4'); assert.equal(vb.video.id,id); assert.equal(vb.video.size,buf.length);
 // range
 r=await fetch(`http://${B}/media/${code}/${id}`,{headers:{range:'bytes=100-199'}}); assert.equal(r.status,206); assert.equal((await r.arrayBuffer()).byteLength,100);
 assert.equal(r.headers.get('content-range'),`bytes 100-199/${buf.length}`);
 r=await fetch(`http://${B}/media/${code}/${id}`,{headers:{range:'bytes=-50'}}); assert.equal((await r.arrayBuffer()).byteLength,50);
 r=await fetch(`http://${B}/media/${code}/${id}`,{headers:{range:'bytes=99999999-'}}); assert.equal(r.status,416);
 r=await fetch(`http://${B}/media/${code}/${id}`); assert.equal((await r.arrayBuffer()).byteLength,buf.length);
 // too big
 r=await fetch('http://'+B+'/upload',{method:'POST',headers:{'x-client-id':wa.id,'x-room':code,'x-file-name':'big.mp4','content-type':'video/mp4'},body:Buffer.alloc(6*1024*1024)}).catch(e=>({status:'neterr'}));
 assert([413,'neterr'].includes(r.status)); // 5MB 제한 초과는 거부
 // sync
 a.js({t:'sync',kind:'play',playing:true,pos:12.5}); let st=await b.next('state'); assert.equal(st.state.playing,true); assert.equal(st.state.pos,12.5); assert.equal(st.kind,'play');
 b.js({t:'sync',kind:'pause',playing:false,pos:99}); // guest ignored
 a.js({t:'sync',kind:'ended',playing:true,pos:60,ended:true}); st=await b.next('state'); assert.equal(st.state.ended,true); assert.equal(st.state.playing,false);
 // late joiner
 const c=await mk(); await c.next('welcome'); c.js({t:'join',code,nick:'지각'}); const jc=await c.next('joined');
 assert(jc.room.video && jc.room.state.ended===true); assert(jc.room.chat.length>=2);
 // host leaves -> transfer
 a.close(); let u=await b.next('users'); while(u.hostId!==jb.you) u=await b.next('users'); assert.equal(u.hostId,jb.you); assert.equal(u.users.length,2);
 // lobby list
 await new Promise(r=>setTimeout(r,400)); 
 const d=await mk(); const rl=await d.next('rooms'); assert.equal(rl.rooms.length,1); assert.equal(rl.rooms[0].count,2);
 // everyone leaves -> room gone
 b.close(); c.close(); await new Promise(r=>setTimeout(r,400)); r=await fetch(`http://${B}/media/${code}/${id}`); assert.equal(r.status,404);
 const idx=await fetch('http://'+B+'/'); assert.equal(idx.status,200); assert((await idx.text()).includes('웹 영화관'));
 assert.equal((await fetch('http://'+B+'/..%2Fserver.js')).status,403);
 console.log('ALL PASS'); done(0);
})().catch(e=>{console.error('FAIL',e);done(1)});
