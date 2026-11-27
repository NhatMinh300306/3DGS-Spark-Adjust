# Danh sách lỗi cần sửa & Cải tiến đề xuất cho `sequence.js`

Tài liệu này chỉ tập trung vào các **lỗi tiềm ẩn cần xử lý** và các **hạng mục có thể cải tiến** trong `dist/sequence.js` (và các điểm liên quan trực tiếp), sắp xếp theo mức độ ưu tiên.

---

## 1. Ưu tiên cao (P0) — Lỗi tiềm ẩn & Độ ổn định

### 1.1. Nguy cơ kẹt prefetch vì `evictCache()` không dọn `chunkCache` và `rawBuffers`
- **Vị trí**: `dist/sequence.js` (L220–226, L292–315, L636–648)
- **Vấn đề**:
  - `estimatedFootprint()` tính tổng bộ nhớ gồm cả `cache` (mesh đã decode), `rawBuffers` và `chunkCache` (tối đa 3 chunk).
  - Tuy nhiên `evictCache()` chỉ giải phóng `cache`, không bao giờ xóa `chunkCache` hay `rawBuffers`. Đồng thời `startFetch()` / `startChunkFetch()` không kiểm tra `budgetBytes()` trước khi tải thêm.
  - Khi ngân sách MB thấp hoặc phát `res1`, dữ liệu thô (`chunkCache + rawBuffers`) có thể chiếm gần hết ngân sách, ép xóa hết mesh đã decode và làm `decodeQueue` bị `break` (dừng decode).
- **Hướng sửa**:
  - Cho `evictCache()` giải phóng theo thứ tự ưu tiên: `chunkCache` (chunk không còn frame sắp dùng) -> `cache` ngoài `plan` -> `cache` xa nhất trong `plan`.
  - Giới hạn trần bộ nhớ dữ liệu thô (`rawBytes() <= 30% budgetBytes()`) trước khi cho phép mở thêm fetch/chunk mới.

### 1.2. Race condition ở `loadManifest()` do không có `AbortController`
- **Vị trí**: `dist/sequence.js` (L950–962)
- **Vấn đề**:
  - `fetch(manifestUrl)` không gắn `signal` và không kiểm tra `generation`.
  - Nếu người dùng chuyển sang scene khác trong lúc `manifest.json` đang tải chậm, response về sau vẫn gọi `install()` và chiếm quyền hiển thị của scene đang xem.
- **Hướng sửa**:
  - Tăng `generation` và tạo `AbortController` ngay đầu `loadManifest()`, hủy controller đó trong `reset()`, và kiểm tra `session === generation` trước khi gọi `install()`.

### 1.3. Chưa bắt lỗi chunk tải thiếu byte (truncated) & trễ frame vừa vào `plan`
- **Vị trí**: `dist/sequence.js` (L422–489)
- **Vấn đề**:
  1. Khi `reader.read()` kết thúc (`done === true`), code không kiểm tra `received < totalBytes`. Nếu kết nối mạng bị đứt sớm, buffer chứa đầy byte `0` ở cuối vẫn được lưu vào `chunkCache` và cắt ra đưa cho `SplatMesh`.
  2. Nếu trong lúc đang stream một chunk, `plan` trượt vào một frame đã tải đủ byte nhưng `nextFrameIdx` đã lướt qua trước đó, `ensureFrame()` thấy `activeChunks.has(url)` nên bị đứng chờ tới khi **toàn bộ chunk tải xong** (L489) thay vì cắt ngay từ `chunkBytes`.
- **Hướng sửa**:
  1. Kiểm tra `if (received < totalBytes) throw new Error(...)` trước khi cache và ingest cuối.
  2. Lưu `bytes: chunkBytes` và `received` trong object `job` của `activeChunks` để `ensureFrame()` cắt trực tiếp frame ngay khi `received >= offset + length`.

### 1.4. `estimateMeshBytes()` phụ thuộc thuộc tính nội bộ Spark và fallback sai lệch cho `.spz`
- **Vị trí**: `dist/sequence.js` (L105–116) và `dist/index.html` (L13)
- **Vấn đề**:
  - Đọc trực tiếp `mesh?.packedSplats?.packedArray` trong khi `index.html` đang import `@sparkjsdev/spark@latest`.
  - Nếu Spark đổi cấu trúc nội bộ, hàm fallback về `raw.rec.bytes`. Với `.spz` nén, kích thước file nhỏ hơn 5–10 lần so với bộ nhớ CPU/GPU thực tế sau giải nén -> dễ vượt `budgetMB` và gây `webglcontextlost`.
- **Hướng sửa**:
  - Pin phiên bản cố định cho `@sparkjsdev/spark` trong `index.html`.
  - Bổ sung tầng fallback theo `mesh.numSplats * BYTES_PER_SPLAT` hoặc nhân hệ số giải nén (8–10x) đối với file `.spz` khi không đọc được `packedArray`.

---

## 2. Ưu tiên trung bình (P1) — Trải nghiệm phát (UX & Streaming)

### 2.1. Đổi resolution không bị chớp đen / trống màn hình
- **Vị trí**: `dist/sequence.js` (`selectResolution`, L902–914)
- **Vấn đề**:
  - `reset()` lập tức gọi `dispose()` lên `current`, khiến khung nhìn 3D trống trơn suốt thời gian tải và decode frame đầu của resolution mới (đặc biệt lâu ở `res1`).
  - Khớp frame bằng `frame.name === frameName` sẽ nhảy về frame `0` nếu các resolution khác phần mở rộng (`.spz` vs `.splat`).
- **Hướng sửa**:
  - Giữ mesh `current` cũ hiển thị làm placeholder, chỉ `dispose()` nó ngay khi frame đầu của resolution mới sẵn sàng swap.
  - So khớp frame theo tên bỏ phần mở rộng (stem) và fallback theo chỉ số `index`.

### 2.2. Tua (scrub) tức thì bằng HTTP Range Request khi tạm dừng
- **Vị trí**: `dist/sequence.js` (`startChunkFetch`, L391–405)
- **Vấn đề**: Khi đang pause và kéo thanh `seqSeek` tới frame gần cuối của một chunk lớn, trình duyệt phải tải lại từ byte `0` của cả chunk.
- **Hướng sửa**: Tận dụng hỗ trợ `Accept-Ranges: bytes` (đã có sẵn ở `serve.py` và GitHub Pages/CDN) để gửi `Range: bytes=${offset}-${offset + length - 1}` cho thao tác seek đơn lẻ khi đang pause.

### 2.3. Tự động chọn độ phân giải (ABR — Auto-Resolution)
- **Vấn đề**: Người dùng phải tự đổi tay giữa `res8`, `res4`, `res2`, `res1`.
- **Hướng cải tiến**: Thêm chế độ `Auto` dựa trên telemetry sẵn có (`underruns`, `fetchMs`, `initMs`, `contentFps`): khởi động nhanh ở `res8` để hiện hình sớm, tự nâng bậc nếu tải & decode dư tốc độ, và tự hạ bậc khi có `underruns` liên tiếp.

### 2.4. Tùy chọn chế độ bám thời gian thực (Frame Dropping)
- **Vị trí**: `dist/sequence.js` (`tick`, L1099–1117 & `showFrame`, L857)
- **Vấn đề**: Khi máy render chậm hơn `targetFps`, engine chỉ tăng `index + 1` (chạy chậm như slow-motion), nhưng biến `M.dropped` lại ghi nhận frame trễ là frame bị drop.
- **Hướng cải tiến**: Tách rõ hai chế độ phát (*Every frame* vs *Real-time drop-frame*) và đặt lại tên/ý nghĩa chỉ số `delayed` / `dropped` cho chính xác.

---

## 3. Ưu tiên hiệu năng & Tài nguyên (P2)

### 3.1. Giảm giữ trùng lặp bộ nhớ RAM cho chunk
- **Vị trí**: `dist/sequence.js` (`startChunkFetch`, L417, L455, L487)
- **Vấn đề**: Cùng một chunk có thể tồn tại đồng thời ở `chunkBytes`, các lát cắt `.slice()` trong `rawBuffers`, và `chunkCache` (tổng RAM tạm gấp 2–3 lần kích thước chunk).
- **Hướng cải tiến**: Giải phóng mục `chunkCache` của một chunk ngay khi toàn bộ frame của chunk đó đã decode xong và nằm trong `cache` (chỉ giữ `chunkCache` khi `cache` phải evict do thiếu ngân sách).

### 3.2. Ngừng gọi `emit()` 4 lần/giây khi đứng yên
- **Vị trí**: `dist/sequence.js` (`tick`, L1127–1130)
- **Vấn đề**: `tick()` gọi `emit()` mỗi 250 ms ngay cả khi đã pause và không có tác vụ fetch/decode nào chạy, liên tục ghi DOM và tính `mean(M.loads.map(...))`.
- **Hướng sửa**: Thêm cờ `dirty` và chỉ gọi `emit()` khi trạng thái, queue, cache hoặc thống kê thực sự thay đổi.

### 3.3. Hoàn thiện `isDisplayed` và pre-warm GPU
- **Vị trí**: `dist/sequence.js` (L126, L589–591, L839) & `dist/app.js` (L553–561)
- **Vấn đề**:
  - `entry.gpuPresented` được gán nhưng không bao giờ đọc (dead code).
  - `app.js` không truyền callback `isDisplayed`, khiến `displayed_fps` và `p95_display_ms` trong file CSV xuất ra luôn bằng `0`.
  - Mesh mới decode để `visible = false` có thể chưa upload xong buffer lên GPU cho tới đúng frame hiển thị đầu tiên, gây khựng nhẹ ở vòng lặp đầu.
- **Hướng cải tiến**: Truyền callback đo hiển thị thực tế từ `app.js` (hoặc gỡ bỏ dead code nếu không dùng) và cân nhắc bước pre-warm GPU cho frame kế tiếp.

---

## 4. Tái cấu trúc & Vệ sinh mã nguồn (P3)

1. **Tách DOM ra khỏi `sequence.js`**:
   - `initSequence()` (~1.100 dòng) đang gộp chung logic streaming/cache với việc đọc/ghi trực tiếp nhiều DOM ID (`seqPlay`, `seqBuffer`, `seqStatus`...).
   - Nên tách thành engine thuần logic (nhận config, phát `onState`) và đưa phần gắn sự kiện DOM sang `app.js` hoặc một UI adapter riêng để dễ bảo trì và viết test không cần mock `document`.
2. **Chuẩn hóa các chi tiết nhỏ chưa đồng nhất**:
   - `buildChunkedGroups(manifest, manifestUrl, pageUrl)` (L55–56): nhận tham số `pageUrl` giống `buildRemoteGroups()` thay vì đọc biến toàn cục `location.href`.
   - `groupFiles()` (L9): mở rộng regex từ `res(1|2|4|8)` sang `res\d+` cho đồng nhất với `buildRemoteGroups()`.
   - `decodeConcurrency()` (L205): đang đọc `$('seqDecodeConc')` nhưng `index.html` chưa có input này (nên thêm control hoặc chỉ giữ qua `configure()`).
   - Thống kê `fetchMs` trong `startChunkFetch()` (L460): hiện chỉ gán `fetchMs` cho `nextFrameIdx === 1`, khiến `avg_fetch_ms` bị lệch hoặc mất hẳn nếu frame đầu chunk đã nằm trong `cache`.
3. **Đồng bộ lại bộ test và README với kiến trúc chunked `.spz`**:
   - `tests/sequence.test.mjs`, `tests/catalogue-app.test.mjs`, `tests/test_pages.py` và `docs/README.md` hiện vẫn giả định định dạng 120 file `.ply` rời cũ; nên bổ sung/cập nhật test cho `buildChunkedGroups()`, `loadManifest()`, streaming `ReadableStream`, `evictCache()` và `chunk_*.bin`.
