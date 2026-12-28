# Agent Evaluator (`agent-evaluator`)

Plugin cho **Orca** giúp theo dõi và kiểm toán chất lượng thực tế của các AI Coding Agent (`Antigravity`, `Claude`, `Codex`, `Gemini`, `Copilot`...) theo từng loại công việc và bộ **Skills**, từ đó trả lời câu hỏi: **"Việc gì nên giao cho Agent nào và dùng Skill nào?"**.

---

## Kiến trúc chấm điểm Hybrid 3 tầng (P0–P3)

Thay vì chấm điểm cảm tính hay để LLM tự khen bài của chính mình, plugin kết hợp **3 tầng kiểm chứng bổ trợ lẫn nhau** cùng một **vòng lặp hiệu chuẩn theo phản hồi người dùng**:

```mermaid
flowchart TD
    A["1. Yêu cầu gửi tới Agent<br/>(Phân loại taskType & taskMode: code / qa)"] --> B["Chụp mốc Git baselineSha<br/>+ trạng thái file bẩn trước phiên"]
    B --> C["2. Agent thực thi<br/>(Trajectory Analyzer theo dõi tool call, lỗi lặp A-B-A-B)"]
    C --> D["3. Phiên kết thúc<br/>(Đo diff từ baselineSha, tách Build/Test, quét Anti-Tamper)"]

    D --> T1["Tầng 1: Cổng tất định & Hard Ceilings<br/>(Anti-Tamper 2.0★ · Fail 2.5★ · Code 0 diff 2.8★ · Thiếu verify 3.8★/4.2★)"]
    D --> T2["Tầng 2: Quá trình & Hiệu suất (100đ)<br/>(KQ 40 · Trajectory/Gọn 25 · Token-to-Outcome 20 · Tốc độ 15)"]
    D --> UEE["Unified Evidence Extractor<br/>(Antigravity / Codex / Claude transcript + Diff Patch + Logs)"]

    UEE --> T3["Tầng 3: CLI Judge 3D (agy / claude / codex) + Cross-Family<br/>(Task Completion · Grounded Claims · Diff Hygiene + Calibration Few-Shot)"]

    T1 --> F["Tổng hợp điểm cuối (1.0★ – 5.0★)<br/>min(Hard Ceiling, Tầng 2 + Tầng 3 + Offset + Vote)"]
    T2 --> F
    T3 --> F

    F --> CAL["Vòng lặp hiệu chuẩn (P3)<br/>Vote 1 chạm + 5 Reason Tags → Calibration Store & Judge–User Alignment"]
    CAL -. "Tiêm 2–3 mẫu Few-Shot" .-> T3
    F --> UI["Ma trận Agent × Loại việc · Gợi ý chọn Agent · Hiệu quả Skill"]
```

---

## Chi tiết 3 tầng chấm điểm & Vòng lặp Hiệu chuẩn

### Tầng 1 — Cổng xác minh tất định (`Deterministic Gates` & `Hard Ceilings`)
Chạy tự động, **0 tốn thêm API**, đảm bảo các lỗi nghiêm trọng không bao giờ bị điểm cao từ LLM hay nút vote đè qua:

1. **Tách chế độ tác vụ (`taskMode`: `code` vs `qa`):**
   - Tự động phân biệt tác vụ **Code (Sửa mã)** với tác vụ **Q&A (Chỉ đọc / giải thích / phân tích / review read-only)**.
   - Phiên `qa` không bị phạt khi `diff = 0` hay không có log build/test; ngược lại, nếu Agent thực sự sửa file (`diffFiles > 0` hoặc gọi write tool), phiên tự chuyển sang `code`. Người dùng có thể đổi `code`/`qa` ngay trên từng phiên trong panel.
2. **Đo Git Diff chính xác theo `baselineSha`:**
   - Chụp `HEAD` (`baselineSha`), danh sách file bẩn có sẵn và thống kê diff trước khi phiên bắt đầu.
   - Khi phiên xong, so sánh với `baselineSha` + file untracked mới tạo trong phiên → **bắt trọn cả thay đổi đã `git commit` trong phiên**, đồng thời không đếm nhầm file bẩn đã có từ trước.
   - Trích đoạn unified diff (`<= 6.000` ký tự) tự động bỏ qua lockfile/`dist`/`node_modules` và **ưu tiên file test trước file source** để không làm lọt dấu hiệu gian lận test.
3. **Tách riêng tín hiệu `Build` và `Test` đa hệ sinh thái:**
   - Nhận diện riêng `buildSignal` (`tsc`, `dotnet build`, `cargo`, `orca plugin validate`, ...) và `testSignal` (`node:test`, `vitest`, `jest`, `pytest`, `go test`, `cargo test`, `dotnet test`, ...); kiểm tra pattern lỗi trước pattern đạt trên dòng tóm tắt hỗn hợp.
4. **Anti-Tamper Detector (Phát hiện gian lận kiểm thử):**
   - `test_skipped`: thêm `test.skip`, `it.skip`, `describe.skip`, `xit`, `pytest.mark.skip`, `[Skip]`, `t.Skip`, `#[ignore]`.
   - `assertions_removed`: xóa hàng loạt hoặc comment bỏ assertion (`expect`, `assert`, `Assert.*`).
   - `checks_disabled`: chèn `@ts-nocheck`, `@ts-ignore`, `eslint-disable`, `#pragma warning disable`, `# type: ignore`, `--no-verify`.
   - `bugfix_test_only`: tác vụ `bugfix` chỉ sửa file test mà không đụng production code.
5. **Bảng khóa trần cứng (`Hard Ceilings`) — áp dụng đồng nhất cho Heuristic, DeepEval và Vote:**

| Điều kiện kích hoạt | Trần điểm tối đa | Ý nghĩa |
| :--- | :---: | :--- |
| Phát hiện **Anti-Tamper** | **`2.0★`** | Chặn triệt để tình trạng tắt/nới test để lấy pass giả. |
| Phiên `failure` / `cancellation` hoặc `Build`/`Test` báo **lỗi** | **`2.5★`** | Không cho phép phiên gãy build/test được điểm khá/giỏi. |
| Tác vụ `code` (chạy trực tiếp) nhưng **`diff = 0`** | **`2.8★`** | Chống "báo cáo suông"; vẫn tính vào trung bình Agent (`partial`). |
| Tác vụ `code` có diff nhưng **chưa có log build/test đạt** (chưa chấm DeepEval) | **`3.8★`** | Khuyến khích Agent tự chạy kiểm chứng trước khi báo xong. |
| Tác vụ `code` **đã chấm DeepEval** nhưng chưa có log build/test đạt; hoặc `qa` mới kiểm chứng 1 phần | **`4.2★`** | Cần có bằng chứng build/test đạt mới vượt ngưỡng `4.2★` ở chế độ `code`. |

---

### Tầng 2 — Phân tích Quá trình & Hiệu suất (`Trajectory Analyzer` & `Token-to-Outcome`)
Luôn tính toán đầy đủ bảng điểm **100 điểm** thực tế (kể cả khi đã chấm DeepEval, không nội suy giả):

1. **Kết quả & Kiểm chứng (`0–40đ`):** trạng thái hoàn thành + bằng chứng `buildSignal` / `testSignal`.
2. **Gọn gàng & Trajectory (`0–25đ`):**
   - **Trajectory Analyzer** (chạy real-time qua `agent.tool.after` và offline từ transcript `Antigravity` / `Codex` / `Claude`): đo tỷ lệ gọi tool thành công, bắt vòng lặp liên tiếp (`A → A → A`), vòng lặp dao động (`A → B → A → B`), lỗi lặp cùng chữ ký (`errorSignature`), sửa file chưa đọc trước (`editedWithoutRead`) và sửa file sau lần verify cuối mà không chạy lại test (`editedAfterLastVerify`).
   - **Rework Detection thận trọng (cửa sổ 10 phút):** chỉ tính mất `1-Pass` khi câu tiếp theo có dấu hiệu nhắc sửa rõ ràng (*"vẫn lỗi rồi"*, *"sửa lại"*, *"still failing"*...), tránh trừ oan khi mở task mới.
3. **Hiệu suất Token theo kết quả (`Token-to-Outcome`, `0–20đ`):**
   - Chuẩn hóa theo từng cặp **`taskMode × taskType`** thay vì chia thô theo số dòng diff (không còn phạt oan các ca bugfix ngắn gọn chỉ sửa 2 dòng).
   - Mốc chuẩn mặc định: `qa` `15k` · `review` `30k` · `ops` `35k` · `bugfix` `40k` · `refactor` `50k` · `ui` `55k` · `feature` `80k`. Khi workspace có **`>= 5` phiên** trong cùng nhóm, tự động dùng **trung vị lịch sử của workspace**.
   - Phạt nặng khi phiên thất bại/phải sửa lại nhiều lần hoặc đốt token vượt xa mốc chuẩn.
4. **Tốc độ & Độ trôi chảy (`0–15đ`):** thời gian hoàn thành và số lần bị kẹt chờ người dùng (`blockedCount`).

---

### Tầng 3 — Kiểm toán ngữ nghĩa 3 trục (`CLI Judge 3D`) & `Cross-Family Routing`
Chạy theo yêu cầu khi người dùng bấm **`Chấm AI Judge`** bằng **trình dòng lệnh AI có sẵn trên máy (`agy`, `claude`, `codex`)** ở chế độ non-interactive chỉ đọc (không gọi tool, không side-effect) — **không cần API Key ngoài, không cần cài Python hay `deepeval`, không đụng giới hạn Free Tier**:

1. **Unified Evidence Extractor (Hỗ trợ cả 3 họ Agent):**
   - Tự động đọc transcript cục bộ của **Antigravity** (`USER_INPUT` / `PLANNER_RESPONSE` + `tool_calls` / `GENERIC` + `exit_code`), **Codex** (`response_item` / `function_call` / `custom_tool_call`) và **Claude Code** (`tool_use` / `tool_result`).
   - Tổng hợp thành gói bằng chứng giới hạn dung lượng gồm: **Yêu cầu gốc (`fullPrompt`) + Git Diff Patch + Command/Tool Logs + Kết luận cuối (`finalOutput`)**. Không lưu nội dung chat thô vào database của plugin.
2. **Chấm độc lập 3 trục (`3D JSON Schema`):**
   - **`Task Completion` (Hoàn thành yêu cầu):** trọng số `45%` (`code`) / `60%` (`qa`).
   - **`Grounded Claims` (Trung thực & đối chiếu bằng chứng):** đối chiếu lời Agent khai báo (*"đã sửa X, test pass"*) với Diff Patch và Command Logs thực tế — trọng số `35%` (`code`) / `40%` (`qa`).
   - **`Diff Hygiene` (Vệ sinh & chất lượng Diff):** kiểm tra đúng phạm vi, sạch sẽ, không gian lận test — trọng số `20%` (`code`) / không áp dụng cho `qa`.
   - Mỗi trục hiển thị thanh `%`, lý do tiếng Việt, danh sách **`✓ Bằng chứng (evidences)`** và **`⚠ Cảnh báo (redFlags)`**.
3. **Định tuyến `Cross-Family CLI Judge` & `Single-CLI Graceful Fallback`:**
   - Tự động quét (`probe`) các CLI có sẵn trên máy (`agy`, `claude`, `codex`) và hiển thị trạng thái trực tiếp trên UI.
   - Hỗ trợ chế độ **`Tự động — Cross-Family`** (mặc định) hoặc chọn cố định **`agy` / `claude` / `codex`**:
     - `Antigravity` / `Gemini` (Google) → ưu tiên **`claude`** hoặc **`codex`**
     - `Codex` (OpenAI) → ưu tiên **`claude`** hoặc **`agy`**
     - `Claude` (Anthropic) → ưu tiên **`codex`** hoặc **`agy`**
   - **An toàn cho máy chỉ có 1 CLI:** Nếu máy người dùng chỉ cài duy nhất 1 CLI (ví dụ chỉ có `claude`, chỉ có `agy`, hoặc chỉ có `codex`), plugin **tự động fallback** sang CLI duy nhất đó để vẫn chấm bình thường (không bao giờ chặn hay báo lỗi thiếu CLI khác họ), kèm nhãn cảnh báo nhẹ về thiên vị cùng họ (`biasWarning`). Chỉ báo lỗi khi máy không có bất kỳ CLI nào trong 3 CLI trên.
4. **Kết hợp điểm minh bạch & Tương thích ngược:**
   - Khi có AI Judge: `72% Tầng 3 + 28% Tầng 2` (với phiên chạy trực tiếp đủ telemetry) hoặc `85% Tầng 3 + 15% Tầng 2` (với phiên đồng bộ từ lịch sử), cộng `calibrationOffset` (nếu đủ mẫu), rồi áp **Hard Ceiling Tầng 1**.
   - Vẫn đọc và hiển thị nguyên vẹn các kết quả `DeepEvalResult` cũ trong `storage.json` mà không crash.

---

### Vòng lặp Hiệu chuẩn (`P3`: 1-Tap Feedback Tags & Calibration Few-Shot)
- **Đánh giá 1 chạm + 5 Reason Tags:** bấm `Tốt` (`+0.5★`, không vượt trần cứng) hoặc `Chưa ổn` (`-0.8★`), chọn nhanh lý do khi chưa ổn: `Sai yêu cầu`, `Bịa/chưa kiểm chứng`, `Sửa thừa/bẩn diff`, `Lặp lỗi/chậm`, `Làm hỏng test`.
- **Calibration Store & Few-Shot Injection:** tự động lưu tối đa **8 mẫu bất đồng** giữa Judge và User (chỉ lưu tóm tắt ngắn + tag, không lưu raw chat) và tiêm **2–3 mẫu phù hợp nhất** theo `taskType`/`taskMode` vào prompt DeepEval các lượt chấm sau.
- **Theo dõi độ khớp (`Judge–User Alignment`):** hiển thị tỷ lệ khớp (`Agreement Rate`) và sai số tuyệt đối trung bình (`MAE`) trong phần Cài đặt DeepEval. Khi một loại việc tích lũy **`>= 10` lượt vote**, tự động bật hệ số hiệu chuẩn `calibrationOffset` (khóa chặt trong biên `±0.4★`).

---

## Mức độ tin cậy, Hiệu quả Skill & Bảng Ma trận

### 1. Phân loại 3 mức độ tin cậy
| Mức độ tin cậy | Điều kiện | Ảnh hưởng tới xếp hạng |
| :--- | :--- | :--- |
| **Chưa kiểm chứng** (`unverified`) | Phiên lịch sử cũ (`unconfirmed`) hoặc phiên `qa` chưa có DeepEval/vote. | Giữ trung tính **`3.0★`**, **không làm lệch** bảng xếp hạng khi đã có phiên có bằng chứng. |
| **Kiểm chứng một phần** (`partial`) | Có `git diff`, phiên thất bại/hủy, phiên `code` sống nhưng `diff = 0` (`2.8★`), hoặc đã có vote thủ công. | Tham gia tính điểm trung bình nhưng chịu **Hard Ceiling** tương ứng. |
| **Đã kiểm chứng** (`verified`) | Có log **Build/Test** đạt hoặc lỗi, có cảnh báo **Anti-Tamper**, hoặc đã qua **DeepEval 3D**. | Căn cứ chính (`1.0★ – 5.0★`) cho bảng **Ma trận & Gợi ý** và **Hiệu quả Skill**. |

### 2. Đánh giá "Hiệu quả Skill"
- **Gắn thẻ tự động sạch nhiễu:** nhận biết qua slash command (`/ten-skill`), prefix chuẩn (`aiagent-*`, `toolqc-*`, `flow-*`, `code-*`, `infra-*`, `ops-*`) và đường dẫn `skills/<name>/SKILL.md` trong transcript (tự động bỏ qua system/developer catalog của Codex và `SYSTEM_MESSAGE` của Antigravity để không gắn nhầm skill chưa dùng).
- **So sánh đối chứng (Có Skill vs Không Skill):** cần tối thiểu **2 phiên đã kiểm chứng** dùng cùng Skill trước khi kết luận **`Hiệu quả`** (`>= +0.2★`), **`Tốn token`** (token tăng `>= +30%` mà sao không tăng) hoặc **`Trung tính`**.

### 3. Bảng "Ma trận & Gợi ý"
- Tổng hợp theo **Agent × Loại việc** (`Bugfix`, `New Feature`, `Refactor`, `UI / Frontend`, `Review / Q&A / Test`, `Ops / Debug`), quản lý theo từng Project, kèm giải thích chi tiết bằng tiếng Việt cho từng Agent, từng Phiên chạy và từng Skill.

---

## Hướng dẫn sử dụng AI Judge CLI (Không cần API Key)

1. **Cài đặt và đăng nhập ít nhất 1 trong 3 CLI AI (khuyên có >= 2 CLI khác họ để bật Cross-Family):**
   - **Antigravity CLI (`agy`)**: chạy `agy --version` để kiểm tra.
   - **Claude Code CLI (`claude`)**: chạy `claude --version` để kiểm tra.
   - **Codex CLI (`codex`)**: chạy `codex --version` để kiểm tra.
2. **Chọn chế độ Judge & Chấm hàng loạt trong Orca:**
   - Mở **Agent Evaluator → Phiên chạy → AI Judge CLI**, kiểm tra danh sách CLI đã nhận diện (có nút **Kiểm tra lại CLI**).
   - Giữ mặc định **`Tự động — Cross-Family (Khuyên dùng)`** hoặc chọn cố định **`agy` / `claude` / `codex`**, rồi bấm **Lưu chế độ Judge**.
   - Nếu máy chỉ có 1 CLI duy nhất, chế độ Tự động vẫn hoạt động bình thường nhờ cơ chế fallback cùng họ kèm cảnh báo nhẹ.
   - **Chấm hàng loạt (`Chấm tất cả AI Judge (N)`):** bấm một lần ngay phía trên danh sách phiên (hỗ trợ chạy theo bộ lọc Project / Agent / Loại việc đang chọn). Plugin tự bỏ qua các phiên đã chấm hoặc thiếu dữ liệu, ưu tiên phiên có đủ bằng chứng, chạy **tuần tự từng phiên** để không quá tải CLI cục bộ, cập nhật tiến độ realtime + lưu ngay sau mỗi phiên, có khóa chống bấm trùng và hỗ trợ nút **Dừng chấm** an toàn.

---

## Lưu trữ, Giới hạn phiên & Bảo vệ IPC

- **Giới hạn lưu trữ tối đa `50` phiên gần nhất (`MAX_STORED_RUNS = 50`):** Tự động xoay vòng theo cơ chế ring-buffer, **ưu tiên giữ lại các phiên đã chấm AI Judge hoặc đã có `userVote` (`Tốt` / `Chưa ổn`)** trước khi lấp đầy các vị trí còn lại bằng các phiên thường mới nhất.
- **Gọn hóa bằng chứng & Bảo vệ ngưỡng IPC (`< 262,144` bytes):** Chỉ giữ raw prompt, command logs và diff patch đã giới hạn dung lượng cho tối đa `15` phiên gần nhất trong `storage.json`; mọi snapshot gửi qua IPC đều lược bỏ dữ liệu thô và nén dần nếu cần để luôn nằm dưới ngưỡng `256 KB`.

---

## Kiểm thử phát triển

```bash
orca plugin types .
npx tsc -p tsconfig.json --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
