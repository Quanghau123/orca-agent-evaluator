# Agent Evaluator (`agent-evaluator`)

Plugin cho **Orca** giúp theo dõi hiệu quả làm việc thực tế của các AI Agent (`Antigravity`, `Claude`, `Codex`, `Gemini`, `Copilot`...) theo từng loại công việc và đánh giá mức độ hữu ích của bộ **Skills**, từ đó trả lời câu hỏi: **"Việc gì nên giao cho Agent nào và dùng Skill nào?"**.

---

## Sơ đồ luồng hoạt động (Theo dõi tự động + Chấm sâu DeepEval)

Plugin hoạt động theo **2 lớp phối hợp**: **lớp tự động chạy ngầm** (thu thập sự kiện, git diff, test, token) và **lớp kiểm chứng sâu bằng DeepEval** (đọc ngữ nghĩa cuộc hội thoại để chấm chính xác).

```mermaid
flowchart TD
    A["1. Bạn gửi yêu cầu cho Agent"] --> B["Orca Worker bắt sự kiện ngầm<br/>(Phân loại việc, gắn Skill, chụp mốc git)"]
    B --> C["2. Agent thực thi<br/>(Đếm thời gian, số lần kẹt, lặp lệnh)"]
    C --> D["3. Agent báo xong"]
    D --> E{"Có bằng chứng<br/>Test hoặc Code sửa?"}

    E -- "Có (Test đạt/lỗi)" --> F["Chấm điểm chính thức (1.0 - 5.0 sao)<br/>Nhãn: Đã kiểm chứng"]
    E -- "Chỉ có git diff / Vote" --> G["Chấm thận trọng (tối đa 4.2 sao)<br/>Nhãn: Kiểm chứng một phần"]
    E -- "Chưa có bằng chứng<br/>(hoặc lịch sử cũ)" --> H["Giữ điểm tạm 3.0 sao<br/>Nhãn: Chưa kiểm chứng"]

    H --> I["4. Bạn bấm nút 'Chấm DeepEval' (tùy chọn)"]
    G --> I
    I --> J["Trích xuất tóm tắt hội thoại<br/>(User / Tool / Assistant) + lấy API Key từ Keyring"]
    J --> K["DeepEval (GEval + Gemini / OpenAI)<br/>Đánh giá độ đúng yêu cầu & bước kiểm tra"]
    K --> L["Cập nhật điểm chính thức + Nhận xét tiếng Việt<br/>Nâng nhãn lên: Đã chấm DeepEval"]

    F --> M["5. Tổng hợp Bảng Ma trận Agent & Hiệu quả Skill<br/>(Xếp hạng & Gợi ý chọn Agent cho việc tiếp theo)"]
    L --> M
```

### Luồng kết hợp với DeepEval hoạt động như thế nào?
1. **Khi làm việc bình thường (0 tốn thêm chi phí):** Plugin tự chạy ngầm đo thời gian, token, `git diff`, kết quả chạy test trong terminal và xem bạn có phải nhắc sửa lại trong 10 phút hay không. Nếu phiên nào chưa có test hay diff, plugin giữ ở `3.0★ (Chưa kiểm chứng)` để không làm sai lệch bảng xếp hạng.
2. **Khi bấm *Chấm DeepEval* (kiểm chứng chuẩn xác):**
   - Plugin đọc lại bản tóm tắt sạch các lượt `[USER]`, `[TOOL]`, `[ASSISTANT]` từ file lịch sử trên máy (không lưu nội dung chat vào database của plugin).
   - Lấy API Key đã mã hóa trong **Orca OS Keyring** truyền tạm vào tiến trình Python chạy **`deepeval` (`GEval`)**.
   - DeepEval đối chiếu *đề bài ban đầu* với *những gì Agent thực sự làm và kiểm tra*, trả về điểm sao cùng **nhận xét tiếng Việt dễ hiểu** rồi nâng phiên đó lên trạng thái **`Đã kiểm chứng`** để cập nhật lại bảng **Ma trận & Gợi ý** và **Hiệu quả Skill**.

---

## Cách plugin đánh giá Agent & Skill (Ngôn ngữ nghiệp vụ dễ hiểu)

Thay vì chấm điểm cảm tính hay chấm "ảo" mọi phiên chat đều 4–5 sao, plugin áp dụng nguyên tắc **chỉ cho điểm cao khi có bằng chứng thực tế**.

### 1. Phân loại 3 mức độ tin cậy cho mỗi phiên làm việc

| Mức độ tin cậy | Khi nào đạt mức này? | Cách tính điểm |
| :--- | :--- | :--- |
| **Chưa kiểm chứng** *(mặc định cho lịch sử cũ)* | Chỉ là đoạn chat cũ hoặc chưa có bằng chứng kiểm tra kết quả (chưa chạy test, chưa đo được code sửa, chưa chấm DeepEval). | Giữ ở mức trung tính **`3.0★`**, **không được leo lên Top bảng xếp hạng**. |
| **Kiểm chứng một phần** | Đã ghi nhận có sửa file code (`git diff`) hoặc bạn tự bấm nút đánh giá (**Tốt / Chưa ổn**). | Chấm theo mức độ gọn gàng & phản hồi của bạn (giới hạn tối đa `4.2★` nếu chưa có test/DeepEval). |
| **Đã kiểm chứng** | Có bằng chứng rõ ràng từ **kết quả chạy test** (`Test đạt / Test lỗi`) hoặc đã qua **chấm sâu bằng DeepEval**. | Điểm chính thức **`1.0★ – 5.0★`**, làm căn cứ chính cho bảng xếp hạng **Agent** và **Skill**. |

### 2. Những tiêu chí chấm điểm một phiên chạy
1. **Kết quả công việc & Kiểm thử (quan trọng nhất):**
   - Agent có hoàn thành công việc không hay bị dừng/hủy giữa chừng?
   - Lệnh test/build trong terminal có chạy đạt không?
   - Nếu dùng **DeepEval**: hệ thống đọc lại yêu cầu ban đầu, các thao tác tool đã gọi và kết quả cuối cùng để đánh giá xem Agent có làm đúng trọng tâm, đủ bước và không lạc đề hay không.
2. **Làm đúng ngay lượt đầu (`1-Pass Rate`) & Không lặp vòng:**
   - Sau khi Agent báo xong trong vòng 10 phút, nếu bạn không phải nhắn sửa lại kiểu *"vẫn lỗi rồi / làm lại đi"* thì được tính là **làm đúng ngay lượt đầu**.
   - Nếu Agent cứ chạy lặp đi lặp lại cùng một lệnh lỗi nhiều lần sẽ bị trừ điểm.
3. **Hiệu suất Token & Tốc độ xử lý:**
   - So sánh lượng token tiêu thụ với khối lượng code thực tế đã sửa (tránh trường hợp sửa vài dòng nhưng đốt quá nhiều token) và thời gian hoàn thành hợp lý.
4. **Cảm nhận thực tế của bạn (1 chạm):**
   - Bạn có thể bấm **`Tốt`** (`+0.5★`) hoặc **`Chưa ổn`** (`-0.8★`) ngay trên từng phiên để điều chỉnh điểm theo đúng trải nghiệm của mình.

### 3. Cách đánh giá "Hiệu quả Skill"
- **Gắn thẻ tự động:** Plugin tự nhận biết Skill được dùng qua slash command (`/ten-skill`), từ khóa tên skill hoặc đường dẫn đọc file `SKILL.md` (hỗ trợ cả `Claude Code` và lịch sử phiên `Antigravity`). Bạn cũng có thể gắn/sửa thủ công ngay trong chi tiết từng phiên.
- **So sánh đối chứng (Có Skill vs Không Skill):**
  - Chỉ tính so sánh trên các phiên có bằng chứng thực tế; các phiên lịch sử chưa kiểm chứng không được phép làm lệch điểm Skill.
  - Cần tối thiểu **2 phiên đã kiểm chứng** dùng cùng một Skill trước khi kết luận:
    - **`Hiệu quả`:** Điểm trung bình khi dùng Skill cao hơn rõ rệt (`>= +0.2★`) so với nhóm không dùng Skill.
    - **`Tốn token`:** Lượng token tiêu thụ tăng mạnh (`>= +30%`) nhưng chất lượng/điểm sao không cải thiện.
    - **`Trung tính`:** Chưa đủ số phiên kiểm chứng (mới có 1 phiên) hoặc kết quả tương đương khi không dùng Skill.

### 4. Bảng "Ma trận & Gợi ý"
- Gom toàn bộ kết quả theo từng **Agent × Loại việc** (`Bugfix`, `New Feature`, `Refactor`, `UI / Frontend`, `Review / Hỏi đáp`, `Ops / Debug`).
- Khi bạn chuẩn bị giao một việc mới, chỉ cần chọn loại việc ở ô gợi ý — plugin sẽ chỉ ra **Agent nào đang có điểm sao cao nhất, tỷ lệ làm đúng ngay lượt đầu cao nhất** trên chính dự án của bạn.

---

## Tính năng chính

- **Tự động thu thập ngầm:** Lắng nghe `agent.prompt.before`, `agent.tool.after`, `agent.status.changed`, đồng bộ lịch sử từ `agent.listSessions` và tự giải mã tiêu đề thật từ `~/.codex/sessions` / `agy-sessions`.
- **Quản lý theo từng Project:** Tab **Phiên chạy** gom nhóm theo từng Project (mới nhất xếp trên cùng) kèm bộ lọc theo Project, Agent và Loại việc.
- **Minh bạch lý do (Explainability):** Bấm vào bất kỳ Agent, Phiên chạy hay Skill nào đều xem được giải thích rõ ràng bằng tiếng Việt vì sao có mức điểm/xếp hạng đó.
- **Chấm sâu bằng DeepEval (tùy chọn):** Tích hợp `deepeval` (`GEval`) trả lời nhận xét hoàn toàn bằng tiếng Việt; hỗ trợ Google Gemini (`gemini-3.5-flash-lite`) và OpenAI (`gpt-4o-mini`).

---

## Hướng dẫn cấu hình DeepEval (cho người mới)

1. **Cài đặt `deepeval` (chỉ cần chạy 1 lần):**
   ```bash
   pip install deepeval
   ```
2. **Lấy API Key:**
   - **Google Gemini (khuyên dùng nếu muốn tiết kiệm):** Vào `aistudio.google.com` → **Get API key** → **Create API key** → copy key (bắt đầu bằng `AIza...` hoặc `AQ....`). Dùng model **`gemini-3.5-flash-lite`** (lưu ý `gemini-2.5-flash` không còn khả dụng cho tài khoản mới).
   - **OpenAI:** Vào `platform.openai.com/api-keys` → **Create new secret key** → copy key (`sk-...`), dùng model **`gpt-4o-mini`**.
3. **Lưu bảo mật trong Orca:**
   - Mở **Agent Evaluator → Phiên chạy → Cài đặt DeepEval**, dán API Key (lưu mã hóa trong **Orca OS Keyring** qua `secrets:own`, không lưu ra file thường) rồi bấm **Lưu cấu hình DeepEval**.
   - Nếu lỡ chọn nhầm Provider, plugin tự nhận diện key `AIza...`/`AQ....` sang Gemini và `sk-...` sang OpenAI.

---

## Kiểm thử phát triển

```bash
orca plugin validate . --json
npx tsc -p tsconfig.json --noEmit
orca plugin test . --json
orca plugin check . --json
```
