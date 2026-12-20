-- Isolated speaking trial. No links to attempts, grades or published exam data.
CREATE TABLE IF NOT EXISTS speaking_lab_sessions (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS speaking_lab_owner_idx ON speaking_lab_sessions(owner_id);

CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  email text UNIQUE NOT NULL,
  role text NOT NULL DEFAULT 'student' CHECK (role IN ('student','teacher','master')),
  active boolean NOT NULL DEFAULT true,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);


-- Opaque, revocable sessions. Old user-ID cookies intentionally stop authenticating.
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions(expires_at);
CREATE OR REPLACE FUNCTION revoke_changed_user_sessions() RETURNS trigger AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role OR NEW.active IS DISTINCT FROM OLD.active THEN
    DELETE FROM auth_sessions WHERE user_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS users_revoke_sessions ON users;
CREATE TRIGGER users_revoke_sessions AFTER UPDATE OF role,active ON users
FOR EACH ROW EXECUTE FUNCTION revoke_changed_user_sessions();


-- Additive course module. Releases/enrollments preserve prior learning content.
CREATE TABLE IF NOT EXISTS courses (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','archived')),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  published_version integer,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  draft jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS courses_owner_idx ON courses(owner_id,status);
CREATE INDEX IF NOT EXISTS courses_catalog_idx ON courses(status,published_version);
-- Reserve every published/custom URL so renames cannot transfer old links.
CREATE TABLE IF NOT EXISTS course_urls (
  slug text PRIMARY KEY,
  course_id text NOT NULL REFERENCES courses(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS course_urls_course_idx ON course_urls(course_id);
CREATE TABLE IF NOT EXISTS course_releases (
  course_id text NOT NULL REFERENCES courses(id),
  version integer NOT NULL CHECK(version>0),
  metadata jsonb NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(course_id,version)
);
CREATE TABLE IF NOT EXISTS course_enrollments (
  id text PRIMARY KEY,
  course_id text NOT NULL,
  student_id text NOT NULL REFERENCES users(id),
  release_version integer NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','active','rejected')),
  amount integer NOT NULL CHECK(amount>=0),
  confirmed_by text REFERENCES users(id),
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(course_id,student_id),
  FOREIGN KEY(course_id,release_version) REFERENCES course_releases(course_id,version)
);
CREATE INDEX IF NOT EXISTS course_enrollment_student_idx ON course_enrollments(student_id,status);
CREATE INDEX IF NOT EXISTS course_enrollment_course_idx ON course_enrollments(course_id,status);
CREATE TABLE IF NOT EXISTS course_progress (
  enrollment_id text NOT NULL REFERENCES course_enrollments(id),
  lesson_id text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  answers jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_operation text,
  completed_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(enrollment_id,lesson_id)
);
CREATE TABLE IF NOT EXISTS course_submissions (
  id text PRIMARY KEY,
  enrollment_id text NOT NULL REFERENCES course_enrollments(id),
  lesson_id text NOT NULL,
  request_key text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(enrollment_id,request_key)
);
CREATE INDEX IF NOT EXISTS course_submission_lesson_idx ON course_submissions(enrollment_id,lesson_id,created_at DESC);

CREATE TABLE IF NOT EXISTS questions (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'active',
  locked boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS questions_owner_idx ON questions(owner_id);

CREATE TABLE IF NOT EXISTS exams (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'draft',
  locked boolean NOT NULL DEFAULT false,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exams_owner_idx ON exams(owner_id);
CREATE INDEX IF NOT EXISTS exams_status_idx ON exams(status);

-- Immutable authoring releases. Attempts created before this expansion retain
-- their own snapshots; no existing attempt data is rewritten.
CREATE TABLE IF NOT EXISTS exam_releases (
  exam_id text NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  content_hash text NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(exam_id,version)
);

-- Paired speaking exams retain their immutable release, including after unpublish.
-- No legacy exam, attempt or trial rows are rewritten by this expansion.
CREATE TABLE IF NOT EXISTS speaking_exam_queue (
  student_id text PRIMARY KEY REFERENCES users(id),
  exam_id text NOT NULL,
  publication_version integer NOT NULL,
  level text NOT NULL,
  class_id text,
  joined_at bigint NOT NULL,
  heartbeat_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  FOREIGN KEY(exam_id,publication_version) REFERENCES exam_releases(exam_id,version)
);
CREATE INDEX IF NOT EXISTS speaking_exam_queue_match_idx
  ON speaking_exam_queue(exam_id,publication_version,level,joined_at);
CREATE INDEX IF NOT EXISTS speaking_exam_queue_expiry_idx ON speaking_exam_queue(expires_at);
CREATE TABLE IF NOT EXISTS speaking_exam_sessions (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users(id),
  exam_id text NOT NULL,
  publication_version integer NOT NULL,
  state text NOT NULL CHECK(state IN ('preparing','joining','starting','running','paused','finishing','processing','completed','cancelled','interrupted')),
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(exam_id,publication_version) REFERENCES exam_releases(exam_id,version)
);
CREATE INDEX IF NOT EXISTS speaking_exam_session_owner_idx ON speaking_exam_sessions(owner_id,created_at DESC);
CREATE INDEX IF NOT EXISTS speaking_exam_session_state_idx ON speaking_exam_sessions(state,created_at);
CREATE INDEX IF NOT EXISTS speaking_exam_session_exam_idx ON speaking_exam_sessions(exam_id,publication_version);
CREATE TABLE IF NOT EXISTS speaking_exam_members (
  session_id text NOT NULL REFERENCES speaking_exam_sessions(id),
  student_id text NOT NULL REFERENCES users(id),
  active boolean NOT NULL DEFAULT true,
  seat text NOT NULL CHECK(seat IN ('A','B')),
  PRIMARY KEY(session_id,student_id),
  UNIQUE(session_id,seat)
);
CREATE UNIQUE INDEX IF NOT EXISTS speaking_exam_member_active_idx ON speaking_exam_members(student_id) WHERE active;
CREATE INDEX IF NOT EXISTS speaking_exam_member_history_idx ON speaking_exam_members(student_id,session_id);

ALTER TABLE exams ADD COLUMN IF NOT EXISTS trashed_at timestamptz;
ALTER TABLE questions ADD COLUMN IF NOT EXISTS trashed_at timestamptz;
UPDATE exams SET trashed_at=updated_at WHERE status='trash' AND trashed_at IS NULL;
UPDATE questions SET trashed_at=updated_at WHERE status='trash' AND trashed_at IS NULL;
CREATE OR REPLACE FUNCTION track_trash_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status<>'trash' THEN NEW.trashed_at=NULL;
  ELSIF TG_OP='INSERT' THEN NEW.trashed_at=now();
  ELSIF OLD.status<>'trash' THEN NEW.trashed_at=now();
  ELSE NEW.trashed_at=OLD.trashed_at;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS exams_trash_time ON exams;
CREATE TRIGGER exams_trash_time BEFORE INSERT OR UPDATE ON exams FOR EACH ROW EXECUTE FUNCTION track_trash_time();
DROP TRIGGER IF EXISTS questions_trash_time ON questions;
CREATE TRIGGER questions_trash_time BEFORE INSERT OR UPDATE ON questions FOR EACH ROW EXECUTE FUNCTION track_trash_time();


CREATE TABLE IF NOT EXISTS attempts (
  id text PRIMARY KEY,
  student_id text NOT NULL REFERENCES users(id),
  exam_id text NOT NULL REFERENCES exams(id),
  status text NOT NULL,
  attempt_no integer NOT NULL,
  public_data jsonb NOT NULL,
  private_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(student_id, exam_id, attempt_no)
);
CREATE INDEX IF NOT EXISTS attempts_student_idx ON attempts(student_id);
CREATE INDEX IF NOT EXISTS attempts_exam_idx ON attempts(exam_id);
CREATE INDEX IF NOT EXISTS attempts_status_idx ON attempts(status);
CREATE INDEX IF NOT EXISTS attempts_deadline_idx ON attempts (((public_data->>'examDeadlineMs')::numeric)) WHERE status='in_progress';

CREATE TABLE IF NOT EXISTS writing_ai_jobs (
  id bigserial PRIMARY KEY,
  attempt_id text NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  question_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','completed','failed')),
  tries integer NOT NULL DEFAULT 0,
  model text,
  available_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(attempt_id,question_id)
);
CREATE INDEX IF NOT EXISTS writing_ai_jobs_pending_idx ON writing_ai_jobs(status,available_at);
CREATE INDEX IF NOT EXISTS writing_ai_jobs_claim_idx ON writing_ai_jobs(created_at) WHERE status='queued';
ALTER TABLE writing_ai_jobs ADD COLUMN IF NOT EXISTS model text;

CREATE TABLE IF NOT EXISTS exam_codes (
  id text PRIMARY KEY,
  exam_id text NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  code text,
  code_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS exam_code_uses (
  code_id text NOT NULL REFERENCES exam_codes(id),
  student_id text NOT NULL REFERENCES users(id),
  attempt_id text NOT NULL,
  used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(code_id,student_id)
);
CREATE INDEX IF NOT EXISTS exam_codes_expiry_idx ON exam_codes(expires_at) WHERE code IS NOT NULL;
CREATE INDEX IF NOT EXISTS exam_codes_exam_idx ON exam_codes(exam_id,expires_at);
CREATE TABLE IF NOT EXISTS exam_code_checks (
  student_id text PRIMARY KEY REFERENCES users(id),
  window_at timestamptz NOT NULL DEFAULT now(),
  checks integer NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS level_promotions (
  attempt_id text PRIMARY KEY REFERENCES attempts(id),
  student_id text NOT NULL REFERENCES users(id),
  from_level text NOT NULL,
  to_level text NOT NULL,
  acknowledged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS grading_requests (
  id text PRIMARY KEY,
  exam_id text NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES users(id),
  requester_id text NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'pending',
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS grading_exam_idx ON grading_requests(exam_id);
CREATE INDEX IF NOT EXISTS grading_requester_idx ON grading_requests(requester_id);

CREATE TABLE IF NOT EXISTS notifications (
  id text PRIMARY KEY,
  student_id text NOT NULL REFERENCES users(id),
  attempt_id text REFERENCES attempts(id),
  status text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_student_idx ON notifications(student_id);

CREATE TABLE IF NOT EXISTS settings (
  id text PRIMARY KEY,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

CREATE TABLE IF NOT EXISTS secrets (
  key text PRIMARY KEY,
  value_enc text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  user_id text,
  user_name text,
  action text NOT NULL,
  entity_type text,
  entity_id text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS audit_at_idx ON audit_log(at DESC);

CREATE TABLE IF NOT EXISTS classes (
  id text PRIMARY KEY,
  code text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS classes_code_idx ON classes(lower(code));
ALTER TABLE classes ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
ALTER TABLE classes ADD COLUMN IF NOT EXISTS teacher_ids text[] NOT NULL DEFAULT '{}';

-- Retire the legacy virtual class without deleting class or student records.
ALTER TABLE classes ALTER COLUMN created_by DROP NOT NULL;
CREATE TABLE IF NOT EXISTS retired_external_memberships (
  student_id text PRIMARY KEY, class_id text NOT NULL, migrated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO retired_external_memberships(student_id,class_id)
  SELECT id,data->>'classId' FROM users
  WHERE role='student' AND data->>'classId' IN (SELECT id FROM classes WHERE lower(code)='extend')
  ON CONFLICT DO NOTHING;
UPDATE users SET data=data||jsonb_build_object('classId',NULL::text)
  WHERE role='student' AND data->>'classId' IN (SELECT id FROM classes WHERE lower(code)='extend');
UPDATE classes SET active=false WHERE lower(code)='extend';
UPDATE users SET data=data||jsonb_build_object('level',CASE WHEN data->>'level' ~ '^[ABC][12](\.[12])?$' THEN split_part(data->>'level','.',1) ELSE 'A1' END)
  WHERE role='student' AND coalesce(data->>'level','') NOT IN ('A1','A2','B1','B2','C1','C2');
UPDATE exams SET data=data||jsonb_build_object('learningLevel',split_part(coalesce(nullif(data->>'learningLevel',''),data->>'level'),'.',1))
  WHERE coalesce(data->>'learningLevel','') NOT IN ('A1','A2','B1','B2','C1','C2')
  AND coalesce(nullif(data->>'learningLevel',''),data->>'level') ~ '^[ABC][12](\.[12])?$';

CREATE TABLE IF NOT EXISTS class_confirmation_codes (
  student_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email text NOT NULL,
  code text UNIQUE NOT NULL CHECK (code ~ '^[A-Z0-9]{5}$'),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS class_code_checks (
  student_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  checks integer NOT NULL DEFAULT 1,
  window_at timestamptz NOT NULL DEFAULT now()
);

-- Lượt thi bỏ dở không phải là lịch sử làm bài và không được lưu lâu dài.
DELETE FROM notifications WHERE attempt_id IN (SELECT id FROM attempts WHERE status='abandoned');
DELETE FROM attempts WHERE status='abandoned';
CREATE TABLE IF NOT EXISTS monitor_samples (
  sampled_at timestamptz PRIMARY KEY DEFAULT clock_timestamp(),
  cpu double precision,
  memory double precision,
  r2_bytes bigint,
  r2_error boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS portal_student_proofs (
  digest text PRIMARY KEY,
  payload_hash text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS portal_result_receipts (
  source_key text PRIMARY KEY,
  revision bigint NOT NULL,
  retry_at timestamptz
);
ALTER TABLE portal_result_receipts ADD COLUMN IF NOT EXISTS failure text;
UPDATE portal_result_receipts SET failure='rejected',retry_at=NULL WHERE retry_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS portal_student_links (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  student_id uuid NOT NULL
);
