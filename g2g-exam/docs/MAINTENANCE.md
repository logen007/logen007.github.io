# Where to make changes

Keep UI changes separate from grading, transport and persistence changes.

| Responsibility | Owner |
| --- | --- |
| Approved exam structure, timing, scoring rules | `specs/`, loaded through `src/exam-specs/` |
| Automatic single-question arithmetic | `src/domain/question-score.js` (local + server) |
| Skill totals / pass conditions | `src/domain/gradebook.js`, `result-summary.js` |
| Published result projection / answer-key visibility | `src/domain/attempt-review.js` |
| Result loading in browser or local preview | `src/controllers/student-review.js` |
| Portal review links | `server/src/portal-auth.js` binds the receipt digest to the signed login cookie and opens the existing grading or speaking review route. |
| Portal Gmail access and published scores | `server/src/student-eligibility.js`, `student-bridge.js`, `student-results.js`. Deploy Portal 1.2.350 first. Student login pins a Portal UUID per Exam account. Existing students must sign in again to bind before results sync. Never relink on Gmail reuse. The two HTTPS origins must reach each other for one-use payload verification. Student login fails closed. Existing approvals last 30 seconds. Transport failures retry every minute. Inspect portal_result_receipts.failure for rejected or invalid entries. Only a changed result revision is sent again after rejection. |
| Result authorization and database reads | `server/src/actions/attempt-review.js` |
| Result rendering, tabs and sharing | `src/views/attempt-result.js` |
| Upload file type/name and safe inline media | `server/src/media-upload-policy.js`, upload owner `index.js`, delivery `media-routes.js` |
| Credentialed browser Origin allowlist and missing-Origin Fetch Metadata guard | `server/src/request-origin.js`, registered before API handlers in `index.js`; limits in `docs/SECURITY_DEFENSE.md` |
| API traffic budgets, baseline response headers, request query redaction | `server/src/application-defense.js`; deployment limits and verification in `docs/SECURITY_DEFENSE.md` |
| Sanitized HTTP/worker error logging | `server/src/error-reporting.js`; preserve 4xx validation messages, never log raw provider/SQL exceptions |
| Overlay keyboard lifecycle | `src/ui/dialog-keyboard.js` for existing dialogs, `src/ui/confirm.js` for confirmation settlement/focus |
| Screen state / navigation wiring | `src/app.js` — delegate rules and data loading |
| Durable answer writes / lost-receipt replay | `src/repositories/exam-outbox.js`; API transport in `src/repositories/api.js` |
| Server action routing | `server/src/actions/index.js` — delegate handlers |
| Course authoring, catalog and learning UI | `src/courses/`; reuse exam editors/renderers; acceptance in `docs/COURSES.md` |
| Course normalization, safe projections and objective practice | `src/domain/courses.js`; arithmetic delegates to shared `question-score.js` |
| Course permissions, immutable releases, enrollment/progress | `server/src/course-service.js`, registered by `course-routes.js`; additive tables in `server/schema.sql` |

## Safe change checklist

1. Identify the owner above. Extend it instead of copying its rules into a view or route.
2. Add a regression case before changing behavior. Pure domain tests do not need the VPS.
3. For structural changes run `npm test` and `sh server/check-code.sh` before and after.
4. Run `npm run test:sync` for synchronization, `npm run test:r2` for media changes.
5. When a backend import adds a shared module, update `server/Dockerfile`.
   `tests/vps-backend.test.mjs` checks the transitive shared imports are packaged.
6. Preserve snapshot precedence, server-owned attempt status, ownership checks,
   and hiding unpublished answer keys. Never fall back to catalog metadata after
   a detail request fails.

`tests/maintainability.test.mjs` covers the scoring and result-loading boundaries
with an isolated database double. It neither connects to production nor creates
real student results. Existing UI rules remain in `docs/UI_STYLE.md`.

## Auth session và nội dung dán

- `server/src/auth.js` + bảng `auth_sessions`: cookie là token ngẫu nhiên 32 byte,
  DB chỉ giữ SHA-256, hết hạn tuyệt đối sau 30 ngày. Logout xóa phiên; trigger trên
  `users.role/active` thu hồi toàn bộ phiên khi quyền/trạng thái đổi. Mỗi request
  vẫn đọc quyền hiện tại. Không chấp nhận cookie user-ID cũ: cập nhật này yêu cầu
  đăng nhập lại một lần. Schema bổ sung chạy trước khi server nhận request; rollback
  code vẫn giữ bảng nhưng người dùng cần đăng nhập lại, không phục hồi cookie cũ.
- `src/courses/knowledge-paste.js`: clipboard HTML chỉ parse trong template của
  document inert rồi dựng lại allowlist định dạng, không copy attribute/URL tùy ý.
  Dùng chung qua visual editor cho kiến thức, mô tả khóa học và đề nói; ảnh tiếp tục
  qua upload/chèn ảnh hiện có. Không thêm định dạng ngoài schema editor đang hỗ trợ.
- Regression: `production-auth.test.mjs`, SQL/HTTP `performance-http.integration.mjs`
  và DOM `knowledge-visual.test.mjs` trong CI; DOM không chứng minh browser rendering.

## Đăng nhập Portal

- `server/src/portal-auth.js` nhận mã một lần qua trình duyệt và đổi mã trực tiếp với Portal bằng PKCE. Cookie ký của Exam có thời hạn tối đa 8 giờ. Mỗi lần xác thực phiên này cần cả phiên SQL Exam và quyền hiện tại trên Portal. Đăng nhập Google độc lập.
- Khớp Google theo subject đã xác minh và email. Tài khoản cũ giữ vai trò, master cần là chủ Portal. Chặn tài khoản bị khóa hoặc trùng email chưa xác minh. Khi chưa có, tạo giáo viên theo ID nhân sự Portal. Không tự nâng quyền tài khoản học viên.
- Kiểm thử trong `tests/performance-http.integration.mjs` với Portal giả. Khi cần dừng, trả liên kết Portal về trang chủ Exam và tắt endpoint cấp mã trước khi rollback Exam.

## Cập nhật Exam trên VPS

- Timer g2g-auto-deploy chạy script từ checkout. Bản cài mới kiểm tra mỗi 10 giây. Timer đã cài giữ nguyên lịch. Dùng FETCH_HEAD của lần fetch thành công và khóa chống chạy chồng.
- Script dựng image trước khi đổi app, giữ image trước bằng tag g2g-exam-rollback:last-good và kiểm tra health/version từ trong container. Nếu bước khởi động hoặc xác minh thất bại, script thử khởi động lại image trước với cấu hình Compose hiện tại. Không hoàn tác schema hoặc dữ liệu. Quá trình thay container có thể ngắt kết nối ngắn.
- Khi SHA trùng, mỗi 5 phút đối chiếu phiên bản đang chạy. Nếu phiên bản khác thì dựng lại. Nếu không đọc được phiên bản, kiểm tra nhật ký g2g-auto-deploy.service và trạng thái app/postgres. Không tự khởi động lại dịch vụ dùng chung.
