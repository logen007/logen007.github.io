import {appError} from './db.js';
import {gmail,validGmail,sendStudents} from './student-bridge.js';

const approved=new Map();
export async function assertPortalStudent(value,fresh=false){
  const email=gmail(value);
  if(!fresh&&approved.get(email)>Date.now())return;
  approved.delete(email);
  if(validGmail(email)){
    const [ok]=await sendStudents([{email}]).catch(()=>{
      throw appError(503,'Chưa kiểm tra được hồ sơ Portal. Vui lòng thử lại sau.');
    });
    if(ok){
      if(approved.size>=5000)approved.clear();
      approved.set(email,Date.now()+30000);
      return;
    }
  }
  throw appError(403,'Vui lòng dùng Gmail đã đăng ký trong hồ sơ học viên trên Portal. Nếu cần, hãy liên hệ trung tâm.');
}
