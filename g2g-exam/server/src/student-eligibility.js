import {appError,query} from './db.js';
import {gmail,validGmail,sendStudents} from './student-bridge.js';

const approved=new Map();
const denied=()=>appError(403,'Vui lòng đăng nhập bằng Gmail đã đăng ký trong hồ sơ học viên trên Portal. Nếu cần, hãy liên hệ trung tâm.');

export async function bindPortalStudent(client,userId,studentId){
  await client.query('INSERT INTO portal_student_links(user_id,student_id) VALUES($1,$2) ON CONFLICT(user_id) DO NOTHING',[userId,studentId]);
  const match=await client.query('SELECT 1 FROM portal_student_links WHERE user_id=$1 AND student_id=$2',[userId,studentId]);
  if(!match.rowCount)throw denied();
}

export async function assertPortalStudent(userId,value,fresh=false){
  const email=gmail(value),key=JSON.stringify([userId,email]);
  if(!fresh&&approved.get(key)>Date.now())return;
  approved.delete(key);
  if(!validGmail(email))throw denied();
  const {accepted,studentId}=await sendStudents([{email}]).catch(()=>{
    throw appError(503,'Chưa kiểm tra được hồ sơ Portal. Vui lòng thử lại sau.');
  });
  if(!accepted[0]||typeof studentId!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(studentId))throw denied();
  const linked=await query('SELECT student_id FROM portal_student_links WHERE user_id=$1',[userId]);
  if(linked.rows[0]?.student_id!==studentId&&(linked.rowCount||!fresh))throw denied();
  if(!fresh){
    if(approved.size>=5000)approved.clear();
    approved.set(key,Date.now()+30000);
  }
  return studentId;
}
