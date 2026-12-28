# Định dạng khoá học (Learn Academy)

Mỗi khoá học là một file JSON. Vào **Quản trị** trên website → dán/tải file → **Lưu lên Firebase**.
Khoá có cùng `id` sẽ bị ghi đè (unit không còn trong file sẽ bị xoá; tiến độ người học giữ nguyên theo task id).

Khung mẫu: `public/seed/course-template.json`. Khoá đầy đủ để tham khảo: `public/seed/data-engineer-claude.json`.

## Trường của khoá
| Trường | Bắt buộc | Ghi chú |
|---|---|---|
| `id` | có | chữ thường, số, `-`; là đường dẫn `#/c/<id>` |
| `title` | có | tên khoá |
| `heroHtml` | | tiêu đề lớn, cho phép `<br>`, `<em>` (tô màu) |
| `eyebrow`, `description`, `level`, `duration`, `tags` | | hiển thị ở trang danh mục/tổng quan |
| `order` | | số nhỏ đứng trước |
| `published` | | `false` = bản nháp, chỉ admin thấy |
| `overviewHtml` | | HTML trang tổng quan |
| `units` | có | danh sách module (`kind: "module"`) và trang tra cứu (`kind: "page"`) theo thứ tự |

## Trường của unit
Mục lục tự gom bài theo `eyebrow`: có "Giai đoạn N: Tên" thì gom theo giai đoạn, không thì theo "Tuần N".

`id` (duy nhất trong khoá), `kind`, `no` (nhãn ngắn như M0), `title`, `blurb`, `eyebrow`, `heading`, `ledeHtml`, `chips`, `contentHtml`, `tasks`.

`tasks`: `[{ "id": "m0.viec-1", "html": "..." }]` — `id` phải duy nhất trong cả khoá và **đừng đổi** sau khi đã có người học (tiến độ lưu theo id).

## Khối nội dung có sẵn style
- Prompt: `<div class="prompt"><div class="prompt-head"><span>Nhãn</span></div><pre>...</pre></div>`
- Code: `<div class="code" data-lang="bash"><pre>...</pre></div>` (escape `<`, `>`, `&`)
- Ghi chú: `<div class="note tip">` / `<div class="note warn">` với `<b>Tiêu đề</b>` đầu tiên
- Bảng: bọc `<table>` trong `<div class="table-wrap">`

Mẹo: nhờ Claude "viết khoá học về X theo định dạng trong COURSE_FORMAT.md, xuất ra file JSON".

## Quyền quản trị
Email admin nằm ở 2 chỗ: `public/firebase-config.js` (`ADMIN_EMAILS`, chỉ để hiện menu) và `firestore.rules` (`isAdmin()`, quyền thật).
Sửa xong chạy: `firebase deploy --only hosting,firestore:rules`.

## Cấu trúc Firestore
- `courses/{courseId}` — thông tin khoá + `outline` (mục lục, danh sách task id)
- `courses/{courseId}/units/{unitId}` — nội dung từng bài
- `users/{uid}/progress/{courseId}` — `{ done: {taskId: ISO time}, notes: {unitId: text}, updatedAt }`
- `users/{uid}/prefs/favorites` — `{ courses: [courseId], updatedAt }`
