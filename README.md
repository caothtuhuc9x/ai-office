# AI Office

Ứng dụng Windows x64 để điều phối các tài khoản AI và công cụ sản xuất video theo dự án. Dữ liệu và các lần chạy được lưu trên máy.

**Bắt đầu tại [Hướng dẫn sử dụng AI Office](HUONG_DAN_SU_DUNG.md)** để tải ứng dụng, tạo dự án đầu tiên và chọn cách chạy video.

## Mở ứng dụng

1. Nếu có bản ZIP Windows x64, giải nén toàn bộ ZIP vào một thư mục rồi mở **AI Office.exe**. Để chạy từ kho mã nguồn, xem mục **Chạy từ mã nguồn**.
2. Chọn **Tạo dự án**, đặt tên, chọn **Dự án trống** hoặc **Khoa’sBrain**. Để trống đường dẫn để dùng thư mục `AI Office Projects` trong Documents của Windows. Với mẫu Khoa’sBrain, chọn vị trí của bộ Brain trên máy.
3. Trong **Sơ đồ**, kéo bước từ thanh trái hoặc chọn bằng bàn phím. Nối cổng cùng loại bằng dây hoặc **Nối bằng biểu mẫu**. Bấm **Lưu**, rồi **Chạy workflow**.
4. Dùng **Chung** để mở đúng lượt đang chờ duyệt hoặc xử lý kết nối. Trình đơn ở thanh trên đổi giữa **Sáng**, **Tối** và **Theo hệ thống**.

**Mở dự án có sẵn** dùng thông tin lưu ở `.ai-office/workspace.json`. Thông tin dự án và lịch sử điều phối nằm trong `%APPDATA%\AI Office\office.sqlite`. Hồ sơ đăng nhập CLI riêng và khóa API lưu trên máy. Mỗi máy cần kết nối lại các dịch vụ sẽ dùng. Tệp của các lượt chạy nằm trong `.ai-office/runs` của từng dự án. Các bước sau điểm duyệt dùng bản sao của tệp đã được xác nhận. Nếu tệp gốc thay đổi trước khi xác nhận, ứng dụng yêu cầu duyệt lại.

## Kết nối AI

**Quản lý AI** tập hợp Codex, Claude Code, OpenCode, Antigravity, VoiceStudio và Muse. **Kiểm tra** xác minh kết nối và tải model khi nhà cung cấp hỗ trợ. **Chạy thử** gửi yêu cầu mẫu qua model đã chọn. Dropdown **Mặc định** dùng cấu hình của dịch vụ, còn bước trong Sơ đồ có thể chọn model riêng. **Thêm AI** nhận endpoint OpenAI-compatible qua HTTPS hoặc HTTP loopback.

- **Claude Code và Antigravity**. Dùng **Thiết lập** để mở nguồn chính thức hoặc dùng tệp `.exe` đã cài. Đăng nhập qua CLI, sau đó kiểm và chạy thử trong AI Office.
- **VoiceStudio**. Cài từ nguồn chính thức rồi mở dịch vụ trên máy, mặc định ở `http://127.0.0.1:3900/`. Chọn một mã giọng đã có. Để chạy từ chủ đề, VoiceStudio cần tạo được WAV và trả mốc đoạn khi nhận dạng lời nói.
- **Muse**. Kết nối và dùng thread của đúng bài. Phiên bản này chờ nhận clip theo ID hoặc WAV/SRT ở bước Muse. Trạng thái thẻ Muse cho biết đây là kết nối qua trình duyệt.

- **Codex**. Trong **Cài đặt → AI engine**, chọn **Đăng nhập** ở thẻ Codex và hoàn thành đăng nhập ChatGPT trong trình duyệt. Ứng dụng lưu hồ sơ riêng của Codex trong thư mục dữ liệu của AI Office. AI Office tự kiểm tra kết nối và cập nhật model sau khi đăng nhập. Dùng **Hủy đăng nhập** nếu muốn dừng lượt chờ trong trình duyệt.
- **OpenCode**. Trong cùng màn hình, chọn **Đăng nhập** ở thẻ OpenCode. Chọn nhà cung cấp online trong cửa sổ OpenCode. Khi cửa sổ đó kết thúc, AI Office tự kiểm tra kết nối. Giá trị model trong bước AI có thể dùng dạng `nhà-cung-cấp/model`.
- Luồng thử hai AI nằm tại `assets/workflows/codex-opencode-review.workflow.json` trong mã nguồn và `resources/assets/workflows` trong bản ZIP. Tạo dự án trống rồi dùng **Sơ đồ → Nhập**.
- Với một bước AI có tệp đầu ra, engine sẽ được yêu cầu ghi `result.json` vào thư mục lượt. Ví dụ `{"outputs":{"proposal":"proposal.md"}}`. AI Office kiểm tệp đầu ra và giữ phiên để gửi tin nhắn tiếp theo từ **Lượt chạy**.

## Khoa’sBrain

Khi chọn **Chạy workflow**, màn hình **Bắt đầu video** cho chọn **Từ chủ đề** hoặc **Nhập WAV/SRT**. Mẫu theo chủ đề thêm hai mốc duyệt kịch bản và voice/SRT trước ba mốc nội dung, nguồn và draft. Claude Code và Codex soát chéo kịch bản và shotlist. Khi bị gián đoạn đúng lúc gửi, bước hiện **Chờ đối soát** để tránh gửi trùng.

Chọn nguồn và giọng trước khi bắt đầu. Với kho cục bộ, dùng `MANIFEST.csv` chứa các cột `ID,file,source_url,license,attribution,license_url` và một dòng `MUSIC` cho nhạc của bài. Chế độ Envato tìm bằng MCP chính thức và đưa các trang mục theo ID vào phiếu. Khi dùng chứng từ cục bộ cho bài, đặt PDF hoặc TXT cạnh CSV và ghi `local:tên-tệp.pdf` vào `license_url`. **Nhân vật & Phong cách** lưu ảnh và mô tả theo phiên bản của dự án để tái dùng ở các video sau. Tùy chọn **Cài vào CapCut sau khi duyệt** đi cùng cấu hình video. CapCut cần các hiệu ứng của Brain và cần đóng trong lúc AI Office thay draft.

Dùng bộ Khoa’sBrain đã có trên máy và chọn thư mục gốc chứa `workflow/WORKFLOW.md`. Có thể đặt `AI_OFFICE_BRAIN_DIR` để AI Office dùng thư mục đó mặc định. Nhánh nhập WAV/SRT đi qua mapping, duyệt nội dung, infographic bằng code, kiểm nguồn, preview CapCut và bàn giao. Khi thiếu clip, đọc ID được báo ở bước **Kiểm đủ nguồn**, bổ sung tại bước nhập tương ứng rồi dùng **Sửa đầu vào**. Bạn có thể chọn thread Muse từ cửa sổ Bắt đầu hoặc lưu trong bước **Nhập clip Muse** của Sơ đồ.

Trong thư mục dự án, đọc `AGENTS.md`, xem skill Codex tại `.agents/skills` hoặc dùng **Sơ đồ → Nhập** với `KHOA_BRAIN_CODEX.workflow.json` để chọn biến thể có Codex viết hook và editorial plan. Quy trình nhận WAV/SRT, bản dịch và dub đã xử lý. DgtAutoTTS đang tạm gác. Kiểm tình trạng Whisper, llama.cpp, font và tài nguyên CapCut trong **Công cụ**.

Mẫu cũ có bước **Cài CapCut nếu cần**. Các video tạo qua màn hình Bắt đầu dùng lựa chọn cài đã lưu khi mở lượt. Khi có draft cùng video, AI Office kiểm thay đổi và sao lưu trước khi thay thế.

## Công cụ tùy chỉnh

- **Dòng lệnh**. Chọn tệp `.exe` hoặc nhập lệnh có trên máy như `node` hay `ffmpeg`. Mỗi phần tử của mảng JSON là một đối số. Tiến trình chạy trong thư mục lượt. Có thể truyền `{inputs.ma-cong}`, `{attemptDir}`, `{workspace}` và `{assets}`. Khai đúng mã cổng ra trong `outputs`, dùng đường dẫn tương đối tới tệp trong lượt hoặc `{stdout}` cho văn bản. Một chương trình cũng có thể tự ghi `result.json`.
- **MCP**. Đăng ký endpoint Streamable HTTP qua HTTPS hoặc HTTP loopback. Nhập đúng tên công cụ và tham số JSON. Kết quả có thể trả các mã cổng trong `structuredContent.outputs` hoặc văn bản qua `{stdout}`. Đầu ra kiểu tệp phải có mặt trong thư mục lượt trên máy.
- Chọn tài nguyên **GPU** hoặc **CapCut** cho công cụ cần độc quyền. Workflow tự chạy tối đa hai công việc cùng lúc và dùng lần chạy, phiên, nhật ký riêng cho từng bước.

## Chạy từ mã nguồn

Dùng Node.js 24 và npm trên Windows. Chạy `npm ci` rồi `npm start`. Nếu trình quản lý gói của máy bỏ qua bộ cài Electron, chạy `node .\node_modules\electron\install.js` một lần sau khi cài phụ thuộc.

- `npm run typecheck` và `npm test` kiểm TypeScript và bộ điều phối.
- `npm run build` rồi `npm run test:desktop` và `npm run test:regression:desktop` kiểm ứng dụng Electron bằng hồ sơ tạm. Đặt `AI_OFFICE_PACKAGED` tới tệp EXE đã giải nén để kiểm trực tiếp bản phát hành.
- `npm run test:login` kiểm các nút đăng nhập trên Windows với hồ sơ tạm, gồm hủy Codex và tự kiểm tra sau khi cửa sổ OpenCode kết thúc.
- `npm run test:brain` và `npm run test:regression:brain` kiểm luồng Khoa’sBrain trên máy có FFmpeg và bộ Brain. Đặt `AI_OFFICE_BRAIN_DIR` đến thư mục Brain. Kiểm thử `test:brain` dùng thêm `AI_OFFICE_BRAIN_SAMPLE_WAV` trỏ đến WAV mẫu dài 4,783 giây và tìm bản chép lời `.txt` cùng tên.
- `npm run make` đóng gói Windows x64 vào `out/<phiên bản>/make`.
- Có thể dùng `AI_OFFICE_DATA_DIR`, `AI_OFFICE_PROJECTS_DIR` và `AI_OFFICE_BRAIN_DIR` với đường dẫn tuyệt đối để chạy trong thư mục riêng.
