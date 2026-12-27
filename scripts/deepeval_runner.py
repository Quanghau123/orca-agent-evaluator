import json
import os
import sys
import urllib.error
import urllib.request
import warnings

warnings.filterwarnings("ignore", category=DeprecationWarning)
os.environ.setdefault("DEEPEVAL_TELEMETRY_OPT_OUT", "YES")

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")


def _is_google_key(api_key: str) -> bool:
    return api_key.startswith(("AIza", "AQ."))


def _build_gemini_model(model_name: str, api_key: str):
    """Creates a DeepEvalBaseLLM backed by Gemini REST API without extra pip packages."""
    from deepeval.models.base_model import DeepEvalBaseLLM

    class DirectGeminiModel(DeepEvalBaseLLM):
        def __init__(self, model: str, key: str):
            self._model = model
            self._key = key
            super().__init__(model)

        def load_model(self):
            return self

        def generate(self, prompt: str, schema=None) -> str:
            url = (
                f"https://generativelanguage.googleapis.com/v1beta/models/"
                f"{self._model}:generateContent?key={self._key}"
            )
            body: dict = {
                "systemInstruction": {
                    "parts": [
                        {
                            "text": (
                                "Bạn là chuyên gia đánh giá AI Coding Agent. "
                                "Khi trả về JSON có trường reason hoặc giải thích, "
                                "BẮT BUỘC viết hoàn toàn bằng tiếng Việt tự nhiên, ngắn gọn, dễ hiểu cho người mới."
                            )
                        }
                    ]
                },
                "contents": [{"parts": [{"text": prompt}]}],
                "generationConfig": {"temperature": 0.0},
            }
            if schema is not None:
                body["generationConfig"]["responseMimeType"] = "application/json"

            req = urllib.request.Request(
                url,
                data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=45) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as http_err:
                detail = http_err.read().decode("utf-8", errors="replace")
                raise RuntimeError(f"Gemini HTTP {http_err.code}: {detail}") from http_err

            candidates = data.get("candidates") or []
            if not candidates:
                raise RuntimeError(f"Gemini trả về rỗng: {data}")
            parts = candidates[0].get("content", {}).get("parts") or []
            text = "".join(str(p.get("text", "")) for p in parts).strip()
            if schema is not None:
                return schema.model_validate_json(text)
            return text

        async def a_generate(self, prompt: str, schema=None) -> str:
            return self.generate(prompt, schema=schema)

        def get_model_name(self) -> str:
            return self._model

    return DirectGeminiModel(model_name, api_key)


def main() -> int:
    try:
        raw_input = sys.stdin.read()
        payload = json.loads(raw_input)
    except Exception as exc:
        print(json.dumps({"error": f"Invalid input JSON: {exc}"}, ensure_ascii=False))
        return 1

    try:
        from deepeval.metrics import GEval
        from deepeval.test_case import LLMTestCase

        try:
            from deepeval.test_case import SingleTurnParams as EvalParams
        except ImportError:
            from deepeval.test_case import LLMTestCaseParams as EvalParams
    except ImportError:
        print(
            json.dumps(
                {
                    "error": "Chưa cài đặt gói deepeval. Hãy chạy: pip install deepeval"
                },
                ensure_ascii=False,
            )
        )
        return 1

    provider = str(payload.get("provider") or "openai").lower()
    api_key = os.environ.get("DEEPEVAL_API_KEY", "").strip()
    if _is_google_key(api_key):
        provider = "gemini"

    model_name = str(
        payload.get("model")
        or ("gemini-3.5-flash-lite" if provider == "gemini" else "gpt-4o-mini")
    )
    if provider == "gemini" and (
        model_name.startswith("gpt-") or model_name == "gemini-2.5-flash"
    ):
        model_name = "gemini-3.5-flash-lite"

    if not api_key:
        print(
            json.dumps(
                {
                    "error": "Chưa có API Key cho DeepEval. Hãy nhập API Key trong phần Cấu hình DeepEval."
                },
                ensure_ascii=False,
            )
        )
        return 1

    if provider == "gemini":
        eval_model = _build_gemini_model(model_name, api_key)
    else:
        os.environ["OPENAI_API_KEY"] = api_key
        eval_model = model_name

    task_title = str(payload.get("taskTitle") or "Agent Task")
    task_type = str(payload.get("taskType") or "feature")
    agent_name = str(payload.get("agent") or "agent")
    diff_summary = str(payload.get("diffSummary") or "Chưa ghi nhận diff")
    test_signal = str(payload.get("testSignal") or "unknown")
    trace_excerpt = str(payload.get("traceExcerpt") or task_title)

    prompt_context = (
        f"Loại việc: {task_type}\n"
        f"Yêu cầu: {task_title}\n"
        f"Agent: {agent_name}\n"
        f"Thay đổi code: {diff_summary}\n"
        f"Kết quả test trong terminal: {test_signal}"
    )

    test_case = LLMTestCase(
        input=prompt_context,
        actual_output=trace_excerpt,
    )

    metric = GEval(
        name="Coding Agent Quality",
        criteria=(
            "Đánh giá hiệu quả thực tế của AI Coding Agent dựa trên: "
            "(1) Hoàn thành đúng yêu cầu người dùng không bỏ sót; "
            "(2) Có bằng chứng kiểm chứng thực tế (chạy test/build/validate) hay chỉ trả lời suông; "
            "(3) Cách làm gọn gàng, không lặp vòng vô ích. "
            "Hãy giải thích ngắn gọn bằng tiếng Việt dễ hiểu cho người mới."
        ),
        evaluation_params=[EvalParams.INPUT, EvalParams.ACTUAL_OUTPUT],
        model=eval_model,
        threshold=0.7,
        async_mode=False,
        verbose_mode=False,
    )

    try:
        metric.measure(test_case)
        score01 = float(metric.score if metric.score is not None else 0.5)
        score01 = max(0.0, min(1.0, score01))
        stars = round(1.0 + score01 * 4.0, 1)
        reason = str(metric.reason or "Đã chấm điểm bằng DeepEval GEval.").strip()
        print(
            json.dumps(
                {
                    "score01": score01,
                    "stars": stars,
                    "reason": reason,
                    "metric": "DeepEval GEval",
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception as exc:
        print(json.dumps({"error": f"DeepEval lỗi khi chấm: {exc}"}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
