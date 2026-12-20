import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import {nameChangePatch} from '../src/domain/account-name.js';
import {validateStudentName} from '../src/domain/student-profile.js';
import {loginReturnPath} from '../server/src/auth-routing.js';
import {createRepository} from '../src/repository.js';
import {ApiRepository} from '../src/repositories/api.js';

const read=path=>readFileSync(new URL(`../${path}`,import.meta.url),'utf8');
let passed=0;
async function test(name,fn){await fn();passed++;console.log(`✓ ${name}`);}

await test('Default landing is Courses for students and Dashboard for master admins',()=>{
  const source=read('src/app.js'),helper=source.match(/function defaultLanding\(user\)\{[\s\S]*?\n\}/)?.[0];assert.ok(helper);
  const context={isStudent:user=>user?.role==='student',isMaster:user=>user?.role==='master'};
  vm.createContext(context);vm.runInContext(helper+';this.landing=defaultLanding;',context);
  for(const [user,view,tab] of [[null,'login','exams'],[{role:'student'},'courses','exams'],[{role:'master'},'admin','dashboard'],[{role:'teacher'},'admin','exams']]){
    const result=context.landing(user);assert.equal(result.view,view);assert.equal(result.adminTab,tab);assert.equal(result.courseRoute.page,'catalog');
  }
  assert.match(source,/requestedView==='home'&&isStudent\(user\)\)ui.view='student-home'/,'Explicit exam catalog URLs remain available');
});

await test('Production config ignores route/demo identity and never loads the retired bypass',()=>{
  for(const pathname of ['/','/adm','/teacher','/student']){
    const window={G2G_DEMO_BYPASS:true};
    vm.runInNewContext(read('server/runtime/runtime-config.js'),{window,location:{pathname}});
    assert.equal(window.G2G_API_BASE,'/api');
    assert.equal(window.G2G_DEMO_BYPASS,false);
  }
  vm.runInNewContext(read('src/demo-bypass.js'),{});
  assert.doesNotMatch(read('vi.html'),/<script[^>]+demo-bypass/);
  assert.doesNotMatch(read('vi.html'),/>Đăng nhập bằng Google</);
  assert.match(read('src/repositories/api.js'),/\/auth\/google\?return=/);
  assert.match(read('src/app.js'),/repo.mode==='local'&&populateGoetheA1TestFixture/);
});

await test('Login returns to the correct role with safe editing links',()=>{
  assert.equal(loginReturnPath('/adm?edit=exam-123','teacher'),'/teacher?edit=exam-123');
  assert.equal(loginReturnPath('/teacher?edit=exam-123','master'),'/adm?edit=exam-123');
  assert.equal(loginReturnPath('/adm?edit=exam-123','student'),'/student');
  assert.equal(loginReturnPath('/khoa-hoc/tieng-duc-a1','student'),'/khoa-hoc/tieng-duc-a1');
  assert.equal(loginReturnPath('/khoa-hoc/../api/auth/logout','student'),'/student');
  for(const path of ['https://evil.test','//evil.test','/\\evil.test','/%2f%2fevil.test','/api/auth/logout','/\nevil.test']){
    assert.equal(loginReturnPath(path,'master'),'/adm');
  }
});

await test('API is authoritative, initial state is ready, and edits are persisted through authenticated commit',async()=>{
  const names=['fetch','G2G_API_BASE','G2G_DEMO_BYPASS','localStorage','sessionStorage'];
  const previous=new Map(names.map(name=>[name,globalThis[name]]));
  const user={id:'google:teacher',role:'teacher',active:true};
  let state={schemaVersion:6,revision:1,users:[user],exams:[],questions:[]},authenticated=true,failState=false;
  const requests=[],repos=[];
  globalThis.G2G_API_BASE='/api';globalThis.G2G_DEMO_BYPASS=true;
  globalThis.localStorage={getItem:()=>{throw Error('Must not read local data');}};
  globalThis.sessionStorage={getItem:()=>{throw Error('Must not read demo identity');}};
  globalThis.fetch=async(url,options)=>{
    requests.push({url,options});assert.equal(options.credentials,'include');
    if(url.endsWith('/auth/me'))return {ok:true,json:async()=>({user:authenticated?user:null})};
    if(url.endsWith('/state')||url.endsWith('/exam-catalog')){
      if(failState)return {ok:false,status:503,json:async()=>({error:'Database unavailable'})};
      return {ok:true,json:async()=>({...structuredClone(state),...(url.endsWith('/exam-catalog')?{scope:'catalog'}:{})})};
    }
    if(url.endsWith('/commit')){
      const {operations}=JSON.parse(options.body);
      assert.equal(operations.length,1);assert.equal(operations[0].collection,'exams');
      state.exams=[operations[0].item];state.revision++;
      return {ok:true,json:async()=>({ok:true})};
    }
    throw Error(`Unexpected ${url}`);
  };
  try{
    const repo=await createRepository();repos.push(repo);
    assert.ok(repo instanceof ApiRepository);
    assert.equal((await repo.getState()).users[0].id,user.id);
    assert.deepEqual(requests.map(r=>r.url),['/api/auth/me','/api/exam-catalog']);
    await repo.transaction(next=>{next.exams.push({id:'server-draft',ownerId:user.id,title:'Server draft'});});
    assert.equal((await repo.getState()).exams[0].id,'server-draft');
    const otherDevice=await createRepository();repos.push(otherDevice);
    assert.equal((await otherDevice.getState()).exams[0].title,'Server draft');
    failState=true;
    await assert.rejects(createRepository(),/Database unavailable/);
    failState=false;authenticated=false;requests.length=0;
    const anonymous=await createRepository();repos.push(anonymous);
    assert.equal(await anonymous.getCurrentUser(),null);
    assert.ok(requests.every(r=>r.url==='/api/auth/me'));
    assert.equal((await anonymous.getState()).exams.length,0);
  }finally{
    repos.forEach(repo=>clearInterval(repo.poll));
    for(const [name,value]of previous){if(value===undefined)delete globalThis[name];else globalThis[name]=value;}
  }
});

function authHarness({existing=null,payload=null,master=false}={}){
  payload??={sub:existing?.id?.replace(/^google:/,'')||'new',email:existing?.email||'student@example.test',email_verified:true};
  const routes=new Map(),writes=[],cookies=[];let exchanges=0,account=existing;const sessions=new Map();
  const appError=(code,text)=>Object.assign(new Error(text),{statusCode:code});
  const context={crypto,URL,process:{env:{NODE_ENV:'production',PUBLIC_URL:'https://exam.g2gcareer.com',GOOGLE_CLIENT_ID:'test-id',GOOGLE_CLIENT_SECRET:'test-secret'}},
    bindPortalStudent:async()=>{},assertPortalStudent:async()=>{},loginReturnPath,appError,externalClassId:async()=>'class-extend',now:()=>new Date().toISOString(),normalizeEmail:x=>x.trim().toLowerCase(),isPrimaryMasterEmail:()=>master,
    getSettings:async()=>({auth:{googleLoginEnabled:true,allowNewStudents:true,teacherEmails:[]}}),
    query:async(sql,args)=>{
      if(sql.startsWith('SELECT')&&sql.includes('FROM auth_sessions')){const session=sessions.get(args[0]);return {rowCount:session&&session.userId===account?.id&&session.expires>Date.now()&&account?.active?1:0,rows:session&&session.userId===account?.id&&session.expires>Date.now()&&account?.active?[account]:[]};}
      if(sql.startsWith('INSERT INTO auth_sessions')){sessions.set(args[0],{userId:args[1],expires:Date.now()+30*86400000});return {rowCount:1};}
      if(sql.startsWith('DELETE FROM auth_sessions')){if(args?.length)sessions.delete(args[0]);return {rowCount:1};}
      if(sql.startsWith('SELECT'))return {rowCount:account?1:0,rows:account?[account]:[]};
      writes.push({sql,args});if(sql.startsWith('INSERT INTO users'))account={id:args[0],email:args[1],role:args[2],active:true,data:JSON.parse(args[3])};
      if(sql.startsWith('UPDATE users'))account={...account,email:args[1],role:args[2]};return {rowCount:1};
    },
    OAuth2Client:class{
      generateAuthUrl(options){return `https://accounts.google.com/?state=${options.state}`;}
      async getToken(){exchanges++;return {tokens:{id_token:'verified-test-token'}};}
      async verifyIdToken(options){assert.equal(options.audience,'test-id');return {getPayload:()=>payload};}
    }
  };
  context.withTx=fn=>fn({query:context.query});
  const source=read('server/src/auth.js').replace(/^import .*;\n/gm,'').replace(/export /g,'');
  vm.runInNewContext(source,context);
  const registered=context.registerAuthRoutes({get:(url,fn)=>routes.set(url,fn),post:(url,fn)=>routes.set(url,fn)});
  const request={cookies:{g2g_oauth_state:'valid-state',g2g_return_to:'/adm?edit=server-draft'},query:{code:'test-code',state:'valid-state'},unsignCookie:value=>({valid:Boolean(value),value})};
  const reply={setCookie:(name,value,options)=>cookies.push({name,value,options}),clearCookie:()=>{},redirect:value=>value};
  return {routes,writes,cookies,request,reply,registered,context,sessions,exchanges:()=>exchanges};
}

await test('One Tap validates origin, signed challenge, nonce and verified identity before sharing the login path',async()=>{
  const payload={sub:'existing',email:'teacher@example.test',email_verified:true,nonce:'challenge'};
  const existing={id:'google:existing',email:payload.email,role:'teacher',active:true,data:{name:'Saved name',profileCompletedAt:'2026-01-01'}};
  const h=authHarness({payload,existing});await h.registered;
  const route=h.routes.get('/api/auth/google/one-tap');
  const req={...h.request,headers:{origin:'https://exam.g2gcareer.com'},body:{credential:'token',return:'/teacher?edit=test'},
    cookies:{g2g_one_tap:JSON.stringify({nonce:'challenge',expires:Date.now()+60000})}};
  await assert.rejects(route({...req,headers:{origin:'https://evil.test'}},h.reply),/Nguồn/);
  await assert.rejects(route({...req,cookies:{}},h.reply),/hết hạn/);
  await assert.rejects(route({...req,cookies:{g2g_one_tap:JSON.stringify({nonce:'wrong',expires:Date.now()+60000})}},h.reply),/không khớp/);
  payload.email_verified=false;await assert.rejects(route(req,h.reply),/xác minh email/);
  assert.equal(h.writes.length,0);assert.equal(h.cookies.length,0);
  payload.email_verified=true;
  const result=await route(req,h.reply);
  assert.equal(result.returnTo,'/teacher?edit=test');
  assert.equal(h.writes.length,1);assert.match(h.writes[0].sql,/^UPDATE users/);
  assert.equal(JSON.parse(h.writes[0].args[3]).name,'Saved name');
  assert.equal(h.cookies[0].name,'g2g_session');assert.equal(h.cookies[0].options.httpOnly,true);assert.match(h.cookies[0].value,/^[a-f0-9]{64}$/);
});

await test('One Tap frontend keeps fallback, posts credentials only to our server and suppresses prompt after logout',async()=>{
  let options,prompts=0,destination='',disabled=0;const calls=[];
  const context={URL,document:{getElementById:()=>({})},location:{pathname:'/teacher',search:'?edit=test',hash:'',origin:'https://exam.g2gcareer.com',assign:value=>destination=value},
    google:{accounts:{id:{initialize:value=>options=value,prompt:()=>prompts++,cancel(){},disableAutoSelect:()=>disabled++}}},
    fetch:async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>options?.method==='POST'?{returnTo:'/teacher?edit=test'}:{enabled:true,clientId:'public-id',nonce:'challenge'}};}};
  vm.runInNewContext(read('src/ui/google-one-tap.js').replace(/export /g,''),context);
  await context.startGoogleOneTap();
  assert.equal(prompts,1);assert.equal(options.nonce,'challenge');assert.equal(options.auto_select,false);
  await options.callback({credential:'verified-token'});
  assert.equal(destination,'https://exam.g2gcareer.com/teacher?edit=test');
  assert.equal(calls[1].url,'/api/auth/google/one-tap');
  assert.equal(JSON.parse(calls[1].options.body).credential,'verified-token');
  context.stopGoogleOneTap({logout:true});await context.startGoogleOneTap();
  assert.equal(prompts,1);assert.equal(disabled,1);
  const fallback={document:{},fetch:async()=>{throw Error('blocked');}};
  vm.runInNewContext(read('src/ui/google-one-tap.js').replace(/export /g,''),fallback);
  await assert.doesNotReject(fallback.startGoogleOneTap());
});

await test('Google callback verifies state and email before writing an account or session',async()=>{
  const h=authHarness();await h.registered;
  h.request.query.state='wrong';
  await assert.rejects(h.routes.get('/api/auth/google/callback')(h.request,h.reply),/không hợp lệ/);
  assert.equal(h.exchanges(),0);assert.equal(h.writes.length,0);assert.equal(h.cookies.length,0);
  for(const email_verified of [false,undefined]){
    const unverified=authHarness({payload:{sub:'new',email:'student@example.test',email_verified}});await unverified.registered;
    await assert.rejects(unverified.routes.get('/api/auth/google/callback')(unverified.request,unverified.reply),/chưa xác minh/);
    assert.equal(unverified.writes.length,0);assert.equal(unverified.cookies.length,0);
  }
});

await test('Name endpoints enforce one shared cooldown under row lock without name history',async()=>{
  const row={role:'teacher',active:true,data:{name:'Old Name'}},writes=[];
  const context={nameChangePatch,validateStudentName,appError:(statusCode,message)=>Object.assign(new Error(message),{statusCode}),
    withTx:fn=>fn({query:async(sql,args)=>{
      if(sql.startsWith('SELECT')){assert.match(sql,/FOR UPDATE/);return {rows:[row]};}
      writes.push(sql);Object.assign(row.data,JSON.parse(args[1]));return {rows:[]};
    }})};
  vm.runInNewContext(read('server/src/actions/classes.js').replace(/^import .*;\n/gm,'').replace(/export /g,''),context);
  await context.saveAccountName({id:'u',role:'teacher'},{name:'New Name'});
  assert.ok(row.data.nameChangedAt);assert.equal(writes.length,1);
  await assert.rejects(context.saveAccountName({id:'u',role:'teacher'},{name:'Other Name'}),/30 ngày/);
  await context.saveAccountName({id:'u',role:'teacher'},{name:'New Name'});
  assert.equal(writes.length,1);
  row.role='master';
  await context.saveAccountName({id:'u',role:'master'},{name:'Admin Name'});
  assert.equal(writes.length,2);
});

await test('New Google accounts are students; primary master uses server authorization and preserves deep link',async()=>{
  for(const master of [false,true]){
    const h=authHarness({master});await h.registered;
    const redirect=await h.routes.get('/api/auth/google/callback')(h.request,h.reply);
    assert.equal(redirect,master?'/adm?edit=server-draft':'/student');
    assert.equal(h.writes[0].args[2],master?'master':'student');
    if(!master){
      const profile=JSON.parse(h.writes[0].args[3]);
      assert.equal(profile.level,'A1');assert.equal(profile.classId,null);
      assert.equal(profile.profileCompletedAt,undefined);
    }
    const session=h.cookies.find(c=>c.name==='g2g_session');
    assert.match(session.value,/^[a-f0-9]{64}$/);assert.notEqual(session.value,'google:new');
    assert.ok(h.sessions.has(crypto.createHash('sha256').update(session.value).digest('hex')));
    assert.equal(session.options.httpOnly,true);assert.equal(session.options.signed,true);assert.equal(session.options.secure,true);
  }
});

await test('Inactive accounts cannot login and JSON profile cannot override authoritative database role',async()=>{
  const existing={id:'google:new',email:'student@example.test',role:'student',active:false,data:{role:'master',active:true,id:'forged'}};
  const h=authHarness({existing});await h.registered;
  const user=await h.context.userById(existing.id);
  assert.equal(user.id,existing.id);assert.equal(user.role,'student');assert.equal(user.active,false);
  await assert.rejects(h.routes.get('/api/auth/google/callback')(h.request,h.reply),/vô hiệu hóa/);
  assert.equal(h.cookies.length,0);assert.equal(h.writes.length,0);
  h.request.cookies.g2g_session=existing.id;
  assert.equal(await h.context.currentUser(h.request),null);
});

await test('Only the database master can switch the signed test role without changing stored permissions',async()=>{
  const existing={id:'google:master',email:'master@example.test',role:'master',active:true,data:{name:'Admin'}};
  const h=authHarness({existing});await h.registered;
  await h.routes.get('/api/auth/google/callback')(h.request,h.reply);h.writes.length=0;
  h.request.cookies.g2g_session=h.cookies.find(c=>c.name==='g2g_session').value;h.request.body={role:'student'};
  const result=await h.routes.get('/api/auth/test-role')(h.request,h.reply);
  assert.equal(result.user.role,'student');assert.equal(result.user.canTestRoles,true);
  const roleCookie=h.cookies.find(cookie=>cookie.name==='g2g_test_role');
  assert.equal(roleCookie.value,'student');assert.equal(roleCookie.options.signed,true);
  h.request.cookies.g2g_test_role='teacher';
  const effective=await h.context.currentUser(h.request);
  assert.equal(effective.role,'teacher');assert.equal(effective.canTestRoles,true);
  assert.equal(h.writes.length,0,'Switching test role must not update the users table.');

  const student=authHarness({existing:{...existing,id:'google:student',role:'student'}});await student.registered;
  await student.routes.get('/api/auth/google/callback')(student.request,student.reply);
  student.request.cookies.g2g_session=student.cookies.find(c=>c.name==='g2g_session').value;student.request.body={role:'teacher'};
  await assert.rejects(student.routes.get('/api/auth/test-role')(student.request,student.reply),/Chỉ tài khoản Admin/);
});

await test('Opaque sessions reject legacy IDs, forged tokens, expiry and retained cookies after logout',async()=>{
  const existing={id:'google:existing',email:'student@example.test',role:'student',active:true,data:{}};
  const h=authHarness({existing});await h.registered;
  h.request.cookies.g2g_session=existing.id;assert.equal(await h.context.currentUser(h.request),null);
  await h.routes.get('/api/auth/google/callback')(h.request,h.reply);
  const token=h.cookies.find(c=>c.name==='g2g_session').value,key=crypto.createHash('sha256').update(token).digest('hex');
  h.request.cookies.g2g_session=token;assert.equal((await h.context.currentUser(h.request)).id,existing.id);
  h.request.cookies.g2g_session='a'.repeat(64);assert.equal(await h.context.currentUser(h.request),null);
  h.request.cookies.g2g_session=token;h.sessions.get(key).expires=Date.now()-1;assert.equal(await h.context.currentUser(h.request),null);
  h.sessions.get(key).expires=Date.now()+60000;await h.routes.get('/api/auth/logout')(h.request,h.reply);
  assert.equal(await h.context.currentUser(h.request),null);assert.equal(h.sessions.has(key),false);
});

await test('Cutover backs up before app deployment and performs no browser import',()=>{
  const deploy=read('server/auto-deploy.sh');
  assert.ok(deploy.includes('pg_dump -U g2g g2g_exam')&&deploy.indexOf('pg_dump -U g2g g2g_exam')<deploy.indexOf('compose up -d --no-deps --no-build app'));
  assert.match(deploy,/backup FAILED; refusing cutover/);
  assert.match(deploy,/umask 077/);
  assert.match(deploy,/gzip -t/);
  assert.doesNotMatch(deploy,/down -v|pg_restore|TRUNCATE/);
});

console.log(`\n${passed} production login/persistence tests passed.`);

await test('Unmatched students cannot create or resume an Exam session',async()=>{
  const deny=async()=>{throw Error('Portal denied');};
  const h=authHarness();await h.registered;
  h.context.assertPortalStudent=deny;
  const login=h.routes.get('/api/auth/google/callback');
  await assert.rejects(login(h.request,h.reply),/Portal denied/);
  assert.equal(h.writes.length,0);
  assert.equal(h.sessions.size,0);
  h.context.assertPortalStudent=async()=>{};
  await login(h.request,h.reply);
  h.request.cookies.g2g_session=h.cookies.find(c=>c.name==='g2g_session').value;
  h.context.assertPortalStudent=deny;
  await assert.rejects(h.context.currentUser(h.request),/Portal denied/);
});
