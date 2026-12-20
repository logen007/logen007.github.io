import {createHash,randomBytes} from 'node:crypto';
import {query} from './db.js';

export const digest=value=>createHash('sha256').update(value).digest('hex');
export const gmail=value=>String(value||'').trim().toLowerCase();
export const validGmail=email=>/^[a-z0-9]+(?:\.[a-z0-9]+)*@gmail\.com$/.test(email)&&email.length<=254;

// Portal confirms a single exact request at our fixed HTTPS origin before reading the roster.
export function registerStudentProof(app){
  app.post('/api/portal-students/verify',async request=>{
    const {code,hash}=request.body||{};
    if(typeof code!=='string'||!/^[\w-]{43}$/.test(code)||typeof hash!=='string'||!/^\w{64}$/.test(hash))return {verified:false};
    const result=await query(`DELETE FROM portal_student_proofs
      WHERE digest=$1 AND payload_hash=$2 AND expires_at>now() RETURNING digest`,[digest(code),hash]);
    return {verified:result.rowCount===1};
  });
}

export async function sendStudents(entries){
  const code=randomBytes(32).toString('base64url'),payload=JSON.stringify(entries);
  await query("INSERT INTO portal_student_proofs VALUES($1,$2,now()+interval '30 seconds')",[digest(code),digest(payload)]);
  const response=await fetch('https://portal.g2gcareer.com/api/v1/exam-students/sync',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code,payload}),
    redirect:'error',signal:AbortSignal.timeout(8000),
  });
  const {accepted,studentId}=response.ok?await response.json():{};
  if(!Array.isArray(accepted)||accepted.length!==entries.length||accepted.some(v=>typeof v!=='boolean'))throw Error('Portal unavailable');
  return {accepted,studentId};
}
