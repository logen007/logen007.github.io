import {assertPortalStudent,bindPortalStudent} from './student-eligibility.js';
import crypto from 'node:crypto';
import {appError,withTx} from './db.js';
import {normalizeEmail,isPrimaryMasterEmail} from './roles.js';
import {homeForRole} from './auth-routing.js';

const portal='https://portal.g2gcareer.com/api/v1/auth/exam/';
const verifierCookie='__Host-g2g_exam_pkce';
const proofOptions={path:'/',secure:true,httpOnly:true,sameSite:'lax',signed:true};
const opaque=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value);
const denied=()=>appError(403,'Không thể đăng nhập Exam. Hãy kiểm tra quyền và tài khoản Google liên kết trên Portal.');

async function portalRequest(action,body){
  try{
    const response=await fetch(portal+action,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!response.ok)return null;
    const p=await response.json();
    if(p.scope!=='exam'||typeof p.subject!=='string'||!/^[a-f0-9-]{36}$/.test(p.subject)||
      typeof p.email!=='string'||!p.email.includes('@')||typeof p.owner!=='boolean'||
      (p.googleId!==null&&(typeof p.googleId!=='string'||!/^\d{1,64}$/.test(p.googleId))))return null;
    return p;
  }catch{return null;}
}

function matches(user,p){
  if(!p||!user.active)return false;
  if(user.id==='portal:'+p.subject)return user.role==='teacher';
  if(!p.googleId||user.id!=='google:'+p.googleId||normalizeEmail(user.email)!==normalizeEmail(p.email))return false;
  return user.role==='teacher'||user.role==='student'||(user.role==='master'&&p.owner);
}

export async function validatePortalSession(token,user){
  const ticket=token.slice('portal.'.length);
  return opaque(ticket)&&matches(user,await portalRequest('validate',{ticket}));
}

async function resolveAccount(client,p){
  const id='portal:'+p.subject,email=normalizeEmail(p.email);
  const find=()=>client.query(`SELECT id,email,role,active FROM users WHERE id=$1 OR id=$2 OR lower(email)=$3 FOR UPDATE`,
    [id,p.googleId?'google:'+p.googleId:null,email]);
  let result=await find();
  if(!result.rowCount){
    if(isPrimaryMasterEmail(email))throw denied();
    await client.query(`INSERT INTO users(id,email,role,active,data) VALUES($1,$2,'teacher',true,$3::jsonb)
      ON CONFLICT DO NOTHING`,[id,email,JSON.stringify({name:p.name||email.split('@')[0],createdAt:new Date().toISOString()})]);
    result=await find();
  }
  if(result.rowCount!==1||!matches(result.rows[0],p))throw denied();
  return result.rows[0];
}

const resultKey=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
async function resultDestination(role,key,client){
  const home=homeForRole(role);
  if(!key)return home;
  if(role==='student')throw denied();
  // Resolve only a known receipt after SSO. Existing detail routes enforce grading permissions.
  const {rows}=await client.query(`SELECT source_key FROM portal_result_receipts
    WHERE encode(sha256(convert_to(source_key,'UTF8')),'hex')=$1 LIMIT 1`,[key]);
  const source=rows[0]?.source_key||'';
  if(source.startsWith('attempt:')){
    if(role!=='teacher')throw appError(403,'Cần tài khoản giáo viên Exam để xem bài làm.');
    return home+'?'+new URLSearchParams({view:'grading',attempt:source.slice(8)});
  }
  if(source.startsWith('speaking:')){
    return home+'?'+new URLSearchParams({view:'speaking-exams','speaking-page':'grade','speaking-session':source.split(':')[1]});
  }
  throw appError(404,'Không tìm thấy lượt thi.');
}

export function registerPortalAuth(app,{cookieOpts,sessionHash}){
  app.get('/api/auth/portal',async(request,reply)=>{
    const verifier=crypto.randomBytes(32).toString('base64url');
    const challenge=crypto.createHash('sha256').update(verifier).digest('base64url');
    const key=request.query.result;
    if(key!==undefined&&!resultKey(key))throw denied();
    reply.setCookie(verifierCookie,key?verifier+'.'+key:verifier,{...proofOptions,maxAge:180});
    reply.header('Cache-Control','no-store').header('Referrer-Policy','no-referrer');
    return reply.redirect(portal+'authorize?challenge='+challenge);
  });
  app.get('/api/auth/portal/callback',async(request,reply)=>{
    reply.header('Cache-Control','no-store').header('Referrer-Policy','no-referrer');
    const proof=request.unsignCookie(request.cookies[verifierCookie]||'');
    reply.clearCookie(verifierCookie,{path:'/',secure:true});
    const code=request.query.code;
    const [verifier,key]=String(proof.value||'').split('.');
    if(!proof.valid||!opaque(verifier)||!opaque(code)||(key!==undefined&&!resultKey(key)))throw denied();
    const p=await portalRequest('exchange',{code,verifier});
    if(!p||!opaque(p.ticket))throw denied();
    const token='portal.'+p.ticket;
    const destination=await withTx(async client=>{
      const user=await resolveAccount(client,p);
      if(user.role==='student')await bindPortalStudent(client,user.id,await assertPortalStudent(user.id,user.email,true));
      const target=await resultDestination(user.role,key,client);
      await client.query(`INSERT INTO auth_sessions(token_hash,user_id,expires_at)
        VALUES($1,$2,now()+interval '8 hours')`,[sessionHash(token),user.id]);
      return target;
    });
    const options=cookieOpts(8*3600);
    reply.clearCookie('g2g_test_role',{path:'/',domain:options.domain});
    reply.setCookie('g2g_session',token,{...options,secure:true});
    return reply.redirect(destination);
  });
}
