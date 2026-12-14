# AI Office · Hướng dẫn sử dụng

AI Office 0.2.0 là ứng dụng Windows x64 để chạy workflow AI, quản lý đầu ra và duyệt từng khâu trong dự án. Bạn có thể dùng dự án trống hoặc kết nối bộ Khoa’sBrain để sản xuất video.

## 1. Tải và mở ứng dụng

**Chạy từ mã nguồn.** Cài Node.js 24 kèm npm. Mở [kho AI Office](https://github.com/caothtuhuc9x/ai-office), chọn **Code → Download ZIP**, giải nén và mở PowerShell tại thư mục chứa `package.json`. Nếu đã có Git, có thể dùng lệnh dưới đây để lấy mã nguồn.

~~~powershell
git clone https://github.com/caothtuhuc9x/ai-office.git
cd ai-office
~~~

Chạy hai lệnh này trong thư mục dự án.

~~~powershell
npm.cmd ci
npm.cmd start
~~~

Nếu npm báo Electron chưa được cài, chạy `node .\node_modules\electron\install.js` rồi chạy lại `npm.cmd start`.

**Mở bản đóng gói Windows x64.** Nếu đã có ZIP chứa `AI Office.exe`, giải nén toàn bộ thư mục rồi mở EXE. Để tự tạo ZIP từ mã nguồn, chạy `npm.cmd run make` sau khi cài phụ thuộc. Tìm ZIP trong `out/<phiên bản>/make`.

## 2. Tạo dự án và chạy thử

1. Bấm **Tạo dự án**, đặt tên và chọn **Dự án trống**. Bỏ trống đường dẫn dự án để lưu vào `AI Office Projects` trong Documents của Windows.
2. Mở **Sơ đồ** để thêm bước. Nối các cổng cùng kiểu bằng dây hoặc bằng **Nối bằng biểu mẫu**. Bấm **Lưu** rồi **Chạy workflow**.
3. Mở **Chung** để xem những bước đang chờ đầu vào, quyền hoặc duyệt. Mở **Lượt chạy** để xem trạng thái và đầu ra từng bước.
4. Dùng menu ở thanh trên để đổi **Sáng**, **Tối** hoặc **Theo hệ thống**.

Nếu đã kết nối Codex và OpenCode, dùng **Sơ đồ → Nhập** trong dự án trống và chọn [workflow mẫu Codex soạn, OpenCode rà soát](assets/workflows/codex-opencode-review.workflow.json). Chạy workflow, nhập đề bài, xem phương án và báo cáo rà soát rồi duyệt kết quả. Ví dụ đề bài là “Soạn ba chủ đề cho video giới thiệu một tuyến xe buýt mới”.

## 3. Kết nối AI và chọn model

Mở **Quản lý AI** ở thanh bên. Chỉ cài hoặc kết nối các dịch vụ mà workflow của bạn sử dụng.

| Dịch vụ | Cách thiết lập |
| --- | --- |
| **Codex** | Cài Codex CLI nếu ứng dụng chưa tìm thấy, chọn tệp `.exe` trong **Cài đặt → AI engine**, sau đó bấm **Đăng nhập** và hoàn tất đăng nhập ChatGPT trong trình duyệt. |
| **OpenCode** | Chọn CLI, bấm **Đăng nhập** và chọn nhà cung cấp trong cửa sổ OpenCode. Kết thúc cửa sổ đăng nhập để AI Office kiểm tra lại. Có thể dùng model dạng `nhà-cung-cấp/model`. |
| **Claude Code và Antigravity** | Mở hướng dẫn cài bằng nút **Thiết lập** hoặc chọn tệp `.exe` nếu đã có. Hoàn tất đăng nhập của CLI rồi bấm **Kiểm tra**. |
| **VoiceStudio** | Mở dịch vụ giọng trên máy, điền địa chỉ localhost nếu khác mặc định `http://127.0.0.1:3900/`, chọn mã giọng rồi bấm **Chạy thử**. |
| **Muse** | Bấm **Đăng nhập** để mở trình duyệt. Thêm đường dẫn thread của video khi bắt đầu, rồi tải và nhập clip theo ID khi workflow yêu cầu. |
| **OpenAI-compatible** | Bấm **Thêm AI**, nhập endpoint HTTPS hoặc HTTP localhost và điền khóa vào ô API riêng. |

Bấm **Kiểm tra** để cập nhật trạng thái và danh sách model khi dịch vụ hỗ trợ. Bấm **Chạy thử** để gửi yêu cầu mẫu. Chọn model cụ thể trên thẻ AI hoặc để **Mặc định**. Một bước trong **Sơ đồ** có thể dùng model riêng.

## 4. Sản xuất video với Khoa’sBrain

Chuẩn bị bộ Khoa’sBrain riêng trên máy và chọn thư mục chứa `workflow/WORKFLOW.md` khi tạo dự án. Mục **Công cụ** cho biết những thành phần cần bổ sung cho từng khâu, chẳng hạn FFmpeg hoặc tài nguyên CapCut.

| Bạn đã có | Cách bắt đầu |
| --- | --- |
| **WAV và SRT đã chốt** | Chọn **Chạy workflow → Nhập WAV/SRT**. Thêm WAV, SRT và `chapters.json` nếu có. Có thể nhập shotlist ở bước đầu vào khi đã làm sẵn. |
| **WAV/SRT và chỉ có tài khoản Codex** | Trong dự án Brain, chọn **Sơ đồ → Nhập** rồi mở `KHOA_BRAIN_CODEX.workflow.json` do ứng dụng tạo trong thư mục dự án. Kiểm tra kết nối Codex, lưu sơ đồ rồi chọn **Nhập WAV/SRT** khi bắt đầu video. Biến thể này dùng Codex để viết hook và kế hoạch cảnh. |
| **Chủ đề và đủ dịch vụ** | Chọn **Từ chủ đề**, nhập tên video, chủ đề, mã ngôn ngữ như `vi` và tùy chọn giọng, tư liệu. Mẫu này dùng Claude Code và Codex để kiểm chéo. Chọn VoiceStudio để tạo voice/SRT qua dịch vụ cục bộ hoặc Muse để nhập kết quả theo thread của bài. |

Khi chạy từ chủ đề, duyệt thêm kịch bản và voice/SRT trước khi duyệt nội dung, nguồn và draft. Nghe thử giọng, xem infographic và bản xem trước, đối chiếu số cảnh, phụ đề và âm lượng trước khi duyệt. Nếu cần chỉnh, nhập góp ý rồi chọn **Yêu cầu chỉnh sửa** khi bước duyệt có nút này.

Với tư liệu cục bộ, dùng `MANIFEST.csv` có các cột `ID,file,source_url,license,attribution,license_url` và một dòng ID `MUSIC` cho nhạc nền. Với Envato hoặc Muse, tải đúng clip theo ID và xác minh quyền sử dụng. Nếu **Kiểm đủ nguồn** báo thiếu ID, thêm nguồn ở bước tương ứng rồi chọn **Sửa đầu vào**.

Trong **Nhân vật & Phong cách**, thêm mô tả và ảnh tham chiếu, rồi điền phong cách hình ảnh và format video. Bật **Giữ dàn nhân vật** hoặc **Giữ phong cách và format** trước khi bấm **Lưu hồ sơ**. Các video mới trong dự án dùng hồ sơ đã lưu.

Chọn **Cài vào CapCut sau khi duyệt** nếu cần mở draft trong CapCut. Đóng CapCut khi AI Office cài draft, rồi mở lại để kiểm phát. Khi hoàn tất, lấy draft, SRT lời, mốc chương, báo cáo kiểm tra và dub nếu có ở bước bàn giao.

## 5. Dữ liệu trên máy và phiên đăng nhập

AI Office lưu hồ sơ kết nối và cơ sở dữ liệu trong `%APPDATA%\AI Office`. Thư mục dự án chứa `.ai-office/workspace.json` cùng đầu ra trong `.ai-office/runs`. Biến môi trường `AI_OFFICE_DATA_DIR`, `AI_OFFICE_PROJECTS_DIR` và `AI_OFFICE_BRAIN_DIR` nhận đường dẫn tuyệt đối nếu cần đổi vị trí.

Mỗi người chạy ứng dụng cần đăng nhập và điền khóa của mình khi dịch vụ yêu cầu. Muốn ngừng sử dụng khóa cũ, thu hồi khóa trong trang quản lý của nhà cung cấp. Có thể bắt đầu với hồ sơ AI Office mới bằng cách đặt `AI_OFFICE_DATA_DIR` đến một thư mục mới trước khi mở ứng dụng.

Để gỡ phiên Codex hoặc OpenCode riêng của AI Office, đóng ứng dụng và xóa tệp xác thực của dịch vụ tương ứng trong thư mục dữ liệu.

~~~text
codex-profile\auth.json
opencode-profile\data\opencode\auth.json
~~~

Giữ `office.sqlite` để giữ lịch sử các lượt chạy. Mở lại AI Office và bấm **Kiểm tra** để cập nhật trạng thái. Với Claude Code, Antigravity và Muse, quản lý phiên từ CLI hoặc trình duyệt đã dùng để đăng nhập.

## 6. Khi workflow bị dừng

| Trạng thái | Cách xử lý |
| --- | --- |
| **Cung cấp đầu vào** | Mở **Chung**, chọn lượt đang chờ và nhập tệp hoặc nội dung được yêu cầu. |
| **Kết nối lỗi hoặc thiếu model** | Khi ứng dụng báo cần đăng nhập, hoàn tất đăng nhập của dịch vụ rồi **Kiểm tra** và **Chạy thử** model đã chọn. |
| **Chờ đối soát** | Kiểm tra xem nhà cung cấp đã nhận yêu cầu hoặc đã trả kết quả. Xác nhận trạng thái trước khi gửi lại. |
| **Lỗi công cụ cục bộ** | Xem thông báo chi tiết trong **Lượt chạy**, kiểm tra thành phần tương ứng trong **Công cụ**, rồi dùng **Chạy lại bước** sau khi sửa. |

Xem cấu hình nâng cao, công cụ dòng lệnh và MCP trong [README](README.md).
