import {query} from './db.js';
import {digest,gmail,validGmail,sendStudents} from './student-bridge.js';

// Scan only published revisions. Unmatched profiles retry later without blocking newer grades.
const pending=`WITH grades AS (
  SELECT 'attempt:'||a.id AS key,a.student_id,a.updated_at,a.attempt_no,
    a.public_data->>'examTitle' AS title,a.public_data AS marks
  FROM attempts a WHERE a.status='published'
  UNION ALL
  SELECT 'speaking:'||s.id||':'||m.student_id,m.student_id,s.updated_at,NULL,
    s.data->'examSnapshot'->>'title',s.data->'reviews'->m.student_id
  FROM speaking_exam_sessions s JOIN speaking_exam_members m ON m.session_id=s.id
  WHERE s.data->'reviews'->m.student_id->>'publishedAt' IS NOT NULL
), eligible AS (
  SELECT g.*,u.email,(extract(epoch FROM g.updated_at)*1000000)::bigint AS version
  FROM grades g JOIN users u ON u.id=g.student_id
  WHERE u.role='student' AND lower(trim(u.email)) LIKE '%@gmail.com'
)
SELECT e.key,e.email,e.version::text,e.attempt_no,e.title,e.updated_at,
  e.marks->>'publishedAt' AS published,e.marks->'totalScore' AS score,e.marks->'total' AS oral,
  e.marks->'maxScore' AS maximum,e.marks->'resultSummary'->'skills' AS skills,
  e.marks->>'result' AS outcome,e.marks->'sectionScores' AS sections,e.marks->'manualScores' AS manual,
  e.marks->'oralScore' AS speaking
FROM eligible e LEFT JOIN portal_result_receipts r ON r.source_key=e.key
WHERE r.revision IS DISTINCT FROM e.version OR r.retry_at<=now()
ORDER BY r.retry_at NULLS FIRST,e.updated_at,e.key LIMIT 25`;

const labels={reading:'Đọc',writing:'Viết',listening:'Nghe',speaking:'Nói'};
export function resultEntry(row){
  const email=gmail(row.email),oral=row.attempt_no==null;
  const score=oral?row.oral:row.score;
  if(!validGmail(email)||!Number.isFinite(score))return null;
  const title=String(row.title||'Bài thi').slice(0,180);
  const header=oral?'Nói · '+title:title+' · Lần '+row.attempt_no;
  const total=String(score)+(oral&&row.maximum?'/'+row.maximum:'');
  const details=Object.entries(row.skills||{}).filter(([,v])=>Number.isFinite(v?.score))
    .map(([key,v])=>(labels[key]||key)+' '+v.score+(v.max?'/'+v.max:''));
  if(!oral&&!details.length){
    for(const [key,value] of Object.entries({...row.sections,...row.manual,speaking:row.speaking??row.manual?.speaking})){
      if(Number.isFinite(value))details.push((labels[key]||key)+' '+value);
    }
  }
  const content=[header,['Tổng điểm '+total,row.outcome].filter(Boolean).join(' · '),details.join(' · ')].filter(Boolean).join('\n').slice(0,900);
  const at=new Date(row.published||row.updated_at);
  return {email,result:{id:digest(row.key),version:row.version,at:(Number.isFinite(at.getTime())?at:new Date(row.updated_at)).toISOString(),content}};
}

export async function syncResults(){
  await query('DELETE FROM portal_student_proofs WHERE expires_at<=now()');
  const {rows}=await query(pending);
  const entries=rows.map(resultEntry);
  const batch=entries.filter(Boolean);
  const accepted=batch.length?await sendStudents(batch):[];
  for(const [i,row] of rows.entries()){
    const ok=entries[i]&&accepted.shift();
    await query(`INSERT INTO portal_result_receipts(source_key,revision,retry_at)
      VALUES($1,$2,CASE WHEN $3::boolean THEN NULL ELSE now()+interval '15 minutes' END)
      ON CONFLICT(source_key) DO UPDATE SET revision=excluded.revision,retry_at=excluded.retry_at
      WHERE portal_result_receipts.revision<=excluded.revision`,[row.key,row.version,Boolean(ok)]);
  }
  return rows.length;
}

export function startStudentResults(log){
  let stopped=false,timer;
  async function tick(){
    let delay=60000;
    try{if(await syncResults()===25)delay=5000;}
    catch{log.warn('Portal result sync unavailable; will retry');}
    if(!stopped)timer=setTimeout(tick,delay);
  }
  timer=setTimeout(tick,10000);
  return ()=>{stopped=true;clearTimeout(timer);};
}
