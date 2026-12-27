import type { BuildSignal, TaskMode, TaskType, TestSignal } from './protocol'

const SKILL_PATH_PATTERN = /(?:^|[\\/]+)skills[\\/]+([a-z0-9][a-z0-9_-]{1,63})[\\/]+SKILL\.md/gi
const SLASH_COMMAND_PATTERN = /(?:^|\s)\/([a-z0-9][a-z0-9_-]{1,63})\b/gi
const EXPLICIT_SKILL_PREFIX_PATTERN = /\b((?:aiagent|toolqc|flow|code|infra|ops)-[a-z0-9-]{2,48})\b/gi

const NON_SKILL_SLASH_COMMANDS = new Set([
  'help',
  'clear',
  'compact',
  'exit',
  'quit',
  'reset',
  'status',
  'model',
  'plan',
  'goal',
  'schedule',
  'browser',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'orchestrator',
  'api',
  'etc',
  'run',
  'var',
  'tmp',
  'usr',
  'bin',
  'src',
  'dist',
  'encoding'
])

const EXPLICIT_READONLY_PATTERN =
  /(?:chỉ\s+đọc|không\s+sửa\s+code|không\s+chỉnh\s+sửa|read[\s-]?only|do\s+not\s+(?:edit|modify|change)|don't\s+(?:edit|modify|change)|no\s+code\s+changes?)/i

const QA_INTENT_PATTERN =
  /(?:giải\s+thích|phân\s+tích|tại\s+sao|vì\s+sao|như\s+thế\s+nào|là\s+gì|tóm\s+tắt|nghiên\s+cứu|so\s+sánh|rà\s+soát|phản\s+biện|\b(?:explain|analy[sz]e|research|how\s+does|how\s+do|why\s+does|why\s+is|what\s+is|summari[sz]e|compare|review|audit|investigate)\b)/i

const CODE_WRITE_INTENT_PATTERN =
  /(?:triển\s+khai|viết\s+(?:unit\s+)?test|viết\s+code|viết\s+hàm|sửa\s+lỗi|sửa\s+code|sửa\s+lại|chỉnh\s+sửa|cập\s+nhật|tái\s+cấu\s+trúc|dọn\s+code|tách\s+hàm|nâng\s+cấp|thêm\s+(?:tính\s+năng|chức\s+năng|nút|cột|trường|test|api|file)|tạo\s+(?:màn\s+hình|component|file|bảng|api|endpoint|tính\s+năng|module)|vá\s+lỗi|\b(?:fix|hotfix|implement|build|create|add|write|patch|update|modify|edit|refactor|cleanup|clean\s+up|rename|extract|deduplicate|delete|remove|migrate|deploy|upgrade)\b)/i

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'apply_patch',
  'write',
  'edit',
  'notebookedit',
  'str_replace',
  'str_replace_editor',
  'create_file',
  'delete_file'
])

const TASK_PATTERNS: readonly { type: TaskType; patterns: readonly RegExp[] }[] = [
  {
    type: 'bugfix',
    patterns: [
      /(?:sửa\s+lỗi|vá\s+lỗi|không\s+chạy|bị\s+lỗi|\b(?:fix|bug|error|exception|crash|broken|fail(?:ed|ing)?|race\s+condition|hotfix)\b)/i
    ]
  },
  {
    type: 'ui',
    patterns: [
      /(?:giao\s+diện|màn\s+hình|\b(?:ui|ux|css|layout|panel|component|button|modal|table|chart|mockup)\b|nút|bảng)/i
    ]
  },
  {
    type: 'refactor',
    patterns: [
      /(?:tái\s+cấu\s+trúc|dọn\s+code|tách\s+hàm|\b(?:refactor|cleanup|clean\s+up|rename|extract|deduplicate)\b)/i
    ]
  },
  {
    type: 'review',
    patterns: [
      /(?:kiểm\s+tra|rà\s+soát|phản\s+biện|viết\s+(?:unit\s+)?test|giải\s+thích|nghiên\s+cứu|phân\s+tích|\b(?:review|audit|test|unit\s+test|spec|verify|check|explain|research|analy[sz]e|how\s+does)\b)/i
    ]
  },
  {
    type: 'ops',
    patterns: [
      /(?:cấu\s+hình|triển\s+khai|\b(?:deploy|docker|nginx|systemd|ssh|vps|ci\/cd|pipeline|log|logs|port|env)\b)/i
    ]
  }
]

const EXPLICIT_REWORK_PATTERN =
  /(?:vẫn\s+(?:lỗi|bị|sai|fail|hỏng)|sai\s+rồi|sửa\s+lại|chưa\s+(?:được|chạy|đúng|ổn|xong)|làm\s+lại|hoàn\s+tác|quay\s+lại\s+như\s+cũ|\b(?:still\s+(?:broken|fail(?:ed|ing)?|wrong|error|bug|not\s+work(?:ing)?)|try\s+again|fix\s+(?:it|this)\s+again|didn'?t\s+(?:work|fix)|not\s+working|wrong\s+(?:result|output|fix|answer)|revert|undo|regression)\b)/i

const NEW_TASK_OPENER_PATTERN =
  /(?:(?:^|\s)(?:giờ|bây\s+giờ|tiếp\s+theo|tiếp\s+tục|sang\s+phần|chuyển\s+sang|mở\s+task|task\s+mới|tính\s+năng\s+mới|lỗi\s+khác|bug\s+khác)|\b(?:next\s+task|new\s+feature|another\s+(?:bug|issue|task)|now\s+(?:fix|add|build|implement|create)|move\s+on\s+to)\b)/i

const TEST_FAIL_PATTERNS: readonly RegExp[] = [
  /ℹ\s+fail\s+[1-9]\d*/i,
  /\bfailing\s+tests:/i,
  /\bERR_ASSERTION\b/,
  /^\s*FAIL\s+\S+/,
  /\bTests?:\s+[1-9]\d*\s+failed\b/i,
  /\bTest\s+Files\s+[1-9]\d*\s+failed\b/i,
  /\b[1-9]\d*\s+failed(?:,\s+\d+\s+\w+)*\s+in\s+[\d.]+s\b/i,
  /={2,}.*\b[1-9]\d*\s+failed\b.*={2,}/i,
  /^\s*FAILED\s+\S+::\S+/,
  /^FAIL\s+\S+\s+[\d.]+s/,
  /^---\s+FAIL:\s+\S+/,
  /test\s+result:\s*FAILED\.\s*\d+\s+passed;\s*[1-9]\d*\s+failed/i,
  /\bFailed!\s*-\s*Failed:\s*[1-9]\d*/i,
  /\bFailed:\s+[1-9]\d*,\s*Passed:/i,
  /\b[1-9]\d*\s+tests?\s+failed\b/i
]

const TEST_PASS_PATTERNS: readonly RegExp[] = [
  /ℹ\s+fail\s+0\b/i,
  /\b\d+\s+test\s+file\(s\)\s+passed\b/i,
  /\ball\s+\d+\s+tests?\s+passed\b/i,
  /\bTests?:\s+(?:\d+\s+skipped,\s+)?\d+\s+passed\b/i,
  /\bTest\s+Files\s+\d+\s+passed\b/i,
  /={2,}\s*\d+\s+passed\b/i,
  /\b\d+\s+passed(?:,\s+\d+\s+(?:skipped|warnings?|xfailed))?\s+in\s+[\d.]+s\b/i,
  /^ok\s+\S+\s+(?:[\d.]+s|\(cached\))/,
  /^PASS$/,
  /test\s+result:\s*ok\.\s*\d+\s+passed;\s*0\s+failed/i,
  /\bPassed!\s*-\s*Failed:\s*0\b/i,
  /\b\d+\s+passed,\s*0\s+failed\b/i,
  /\b0\s+failed,\s*\d+\s+passed\b/i
]

const BUILD_FAIL_PATTERNS: readonly RegExp[] = [
  /\berror\s+TS\d{4}:/,
  /\bFound\s+[1-9]\d*\s+errors?\./i,
  /\bBuild\s+FAILED\./i,
  /\berror\s+CS\d{4}:/,
  /\berror\[E\d{4}\]:/,
  /\bcould\s+not\s+compile\s+/i,
  /\b(?:Build\s+failed|Failed\s+to\s+compile|Transform\s+failed)\b/i,
  /orca-plugin\.json:\s*(?:error|failed|invalid)\b/i
]

const BUILD_PASS_PATTERNS: readonly RegExp[] = [
  /\bFound\s+0\s+errors?\b/i,
  /\btsc\b.*(?:exited\s+with\s+code\s+0|0\s+errors?)/i,
  /\bBuild\s+succeeded\./i,
  /\bFinished\s+`?(?:dev|release|test)`?\s+profile\b/i,
  /\bbuilt\s+in\s+[\d.]+\s*(?:ms|s)\b/i,
  /\bCompiled\s+successfully\b/i,
  /orca-plugin\.json:\s*ok\b/i,
  /rendered\s+\d+\s+element\(s\)/i
]

const COMMAND_LOG_SIGNAL_PATTERN =
  /(?:pass|fail|error|warn|tsc|pytest|vitest|jest|cargo|dotnet|go\s+test|orca\s+plugin|assert|exit(?:ed)?\s+with\s+code|build|compiled|test\s+result)/i

/**
 * Checks whether a prompt explicitly asks for read-only Q&A/analysis without code edits.
 * Formula: Prioritize explicit read-only phrases, then QA intent absent write-action verbs.
 * Warning: Keeps mixed prompts like "Phân tích và sửa lỗi" classified as code tasks.
 */
export function isReadOnlyQaPrompt(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (EXPLICIT_READONLY_PATTERN.test(clean)) return true
  if (CODE_WRITE_INTENT_PATTERN.test(clean)) return false
  if (QA_INTENT_PATTERN.test(clean)) return true
  if (clean.endsWith('?') && clean.length >= 10) return true
  return false
}

/**
 * Determines whether a tool name represents a file-mutating code edit action.
 * Formula: Normalize tool name and check against known file-write/edit tool identifiers.
 * Warning: Shell tools are intentionally excluded because they may run read-only commands.
 */
export function isWriteToolName(toolName: string | null | undefined): boolean {
  const clean = (toolName ?? '').trim().toLowerCase()
  if (!clean) return false
  return WRITE_TOOL_NAMES.has(clean)
}

/**
 * Classifies whether a run operates in 'code' (code-changing) or 'qa' (read-only analysis) mode.
 * Formula: Observed code edits (diffFiles > 0 or write tool) force 'code'; otherwise check QA intent.
 * Warning: Users can override taskMode directly from the panel if heuristic differs from intent.
 */
export function classifyTaskMode(
  text: string,
  signals?: { diffFiles?: number; hasWriteTool?: boolean }
): TaskMode {
  if ((signals?.diffFiles ?? 0) > 0 || signals?.hasWriteTool) {
    return 'code'
  }
  return isReadOnlyQaPrompt(text) ? 'qa' : 'code'
}

/**
 * Classifies a prompt or session title into one of 6 task categories.
 * Formula: Route read-only QA prompts to 'review' first so questions about bugs do not misclassify as bugfix.
 * Warning: Heuristic only; users can override taskType from the panel if needed.
 */
export function classifyTaskType(text: string): TaskType {
  const clean = text.trim()
  if (!clean) return 'feature'
  if (isReadOnlyQaPrompt(clean)) return 'review'
  for (const rule of TASK_PATTERNS) {
    if (rule.patterns.some((re) => re.test(clean))) {
      return rule.type
    }
  }
  return 'feature'
}

/**
 * Detects whether a follow-up prompt indicates rework/correction on the previous run rather than a new task.
 * Formula: Require explicit correction phrases and ignore new-task openers like "giờ fix lỗi khác...".
 * Warning: Intentionally conservative so opening a new bugfix task within 10 minutes does not penalize the prior run.
 */
export function isLikelyReworkPrompt(prompt: string): boolean {
  const clean = prompt.trim()
  if (!clean) return false
  if (EXPLICIT_REWORK_PATTERN.test(clean)) return true
  if (NEW_TASK_OPENER_PATTERN.test(clean)) return false
  return false
}

/**
 * Checks whether a token is a plausible skill identifier rather than a generic path/number segment.
 * Formula: Reject tokens < 3 chars, numeric/duration tokens, and built-in/system slash words.
 * Warning: Used both during extraction and when sanitizing previously stored skill arrays.
 */
export function isValidSkillName(token: string): boolean {
  const clean = token.trim().toLowerCase()
  if (clean.length < 3) return false
  if (/^\d+[a-z]?$/i.test(clean)) return false
  return !NON_SKILL_SLASH_COMMANDS.has(clean)
}

/**
 * Extracts skill names referenced via slash commands or SKILL.md file paths.
 * Formula: Scan prompt/tool payloads for `skills/<name>/SKILL.md` and `/skill-name` tokens.
 * Warning: Filters out built-in IDE slash commands and generic path words.
 */
export function extractSkillsFromText(text: string): string[] {
  if (!text) return []
  const found = new Set<string>()

  SKILL_PATH_PATTERN.lastIndex = 0
  for (let m = SKILL_PATH_PATTERN.exec(text); m; m = SKILL_PATH_PATTERN.exec(text)) {
    if (m[1] && isValidSkillName(m[1])) found.add(m[1].toLowerCase())
  }

  SLASH_COMMAND_PATTERN.lastIndex = 0
  for (let m = SLASH_COMMAND_PATTERN.exec(text); m; m = SLASH_COMMAND_PATTERN.exec(text)) {
    const token = m[1]?.toLowerCase()
    if (token && isValidSkillName(token)) {
      found.add(token)
    }
  }

  EXPLICIT_SKILL_PREFIX_PATTERN.lastIndex = 0
  for (
    let m = EXPLICIT_SKILL_PREFIX_PATTERN.exec(text);
    m;
    m = EXPLICIT_SKILL_PREFIX_PATTERN.exec(text)
  ) {
    if (m[1] && isValidSkillName(m[1])) found.add(m[1].toLowerCase())
  }

  return Array.from(found)
}

/**
 * Extracts only explicit `skills/<name>/SKILL.md` references from raw session transcripts.
 * Formula: Skip system/developer prompt lines in JSONL transcripts, then match `skills/<name>/SKILL.md` paths.
 * Warning: Avoids false positives from Codex/Claude developer skill catalogs and arbitrary slash tokens.
 */
export function extractSkillsFromTranscript(rawTranscript: string): string[] {
  if (!rawTranscript) return []
  const found = new Set<string>()
  const scanText = (text: string) => {
    SKILL_PATH_PATTERN.lastIndex = 0
    for (let m = SKILL_PATH_PATTERN.exec(text); m; m = SKILL_PATH_PATTERN.exec(text)) {
      if (m[1] && isValidSkillName(m[1])) found.add(m[1].toLowerCase())
    }
  }

  for (const rawLine of rawTranscript.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (!trimmed.startsWith('{')) {
      scanText(trimmed)
      continue
    }
    try {
      const entry = JSON.parse(trimmed) as {
        type?: string
        role?: string
        message?: { role?: string }
        payload?: { type?: string; role?: string; content?: unknown }
      }
      const role = entry.role ?? entry.message?.role ?? entry.payload?.role ?? ''
      if (
        role === 'developer' ||
        role === 'system' ||
        entry.type === 'SYSTEM_MESSAGE' ||
        entry.type === 'session_meta' ||
        entry.type === 'turn_context' ||
        entry.type === 'world_state' ||
        entry.payload?.type === 'additional_tools'
      ) {
        continue
      }
      if (
        entry.type === 'response_item' &&
        role === 'user' &&
        typeof trimmed === 'string' &&
        (trimmed.includes('# AGENTS.md instructions') || trimmed.includes('<environment_context>'))
      ) {
        continue
      }
      scanText(trimmed)
    } catch {
      scanText(trimmed)
    }
  }

  return Array.from(found)
}

/**
 * Infers canonical agent name from paneKey when agent field is absent.
 * Formula: Check known agent tokens inside paneKey prefix/segments.
 * Warning: Returns 'unknown' if no known agent identifier appears.
 */
export function inferAgentFromPaneKey(paneKey: string | null | undefined): string {
  if (!paneKey) return 'unknown'
  const norm = normalizeAgentName(paneKey)
  if (norm === 'claude' || norm === 'codex' || norm === 'gemini' || norm === 'antigravity') {
    return norm
  }
  return 'unknown'
}

/**
 * Separately detects build/typecheck and unit-test verification signals from terminal lines.
 * Formula: Scan lines in reverse so the latest build and test outcomes override earlier ones.
 * Warning: Checks fail patterns before pass patterns on mixed summary lines (e.g. "1 failed, 5 passed").
 */
export function detectVerificationSignals(lines: readonly string[]): {
  buildSignal: BuildSignal
  testSignal: TestSignal
} {
  let buildSignal: BuildSignal = 'unknown'
  let testSignal: TestSignal = 'unknown'

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? '').trim()
    if (!line) continue

    if (testSignal === 'unknown') {
      if (TEST_FAIL_PATTERNS.some((re) => re.test(line))) {
        testSignal = 'fail'
      } else if (TEST_PASS_PATTERNS.some((re) => re.test(line))) {
        testSignal = 'pass'
      }
    }

    if (buildSignal === 'unknown') {
      if (BUILD_FAIL_PATTERNS.some((re) => re.test(line))) {
        buildSignal = 'fail'
      } else if (BUILD_PASS_PATTERNS.some((re) => re.test(line))) {
        buildSignal = 'pass'
      }
    }

    if (testSignal !== 'unknown' && buildSignal !== 'unknown') break
  }

  return { buildSignal, testSignal }
}

/**
 * Infers unit-test verification outcome from the tail of terminal output lines.
 * Formula: Delegates to detectVerificationSignals and returns its testSignal component.
 * Warning: Returns 'unknown' when no recognizable test runner summary appears.
 */
export function detectTestSignalFromLines(lines: readonly string[]): TestSignal {
  return detectVerificationSignals(lines).testSignal
}

/**
 * Extracts a bounded snippet of terminal command/verification output for DeepEval grounding.
 * Formula: Prioritize lines matching build/test/error keywords plus the final tail lines.
 * Warning: Bounded strictly to maxChars so storage and judge prompts remain lightweight.
 */
export function extractCommandLogsFromLines(lines: readonly string[], maxChars = 3000): string {
  const nonEmpty = lines.map((l) => l.trimEnd()).filter((l) => l.trim().length > 0)
  if (nonEmpty.length === 0) return ''

  const signalLines = nonEmpty.filter((l) => COMMAND_LOG_SIGNAL_PATTERN.test(l))
  const tailLines = nonEmpty.slice(-25)
  const merged = Array.from(new Set([...signalLines.slice(-25), ...tailLines]))
  const joined = merged.join('\n')
  return joined.length <= maxChars ? joined : joined.slice(-maxChars)
}

/**
 * Normalizes agent display names into consistent canonical identifiers.
 * Formula: Trim and lowercase known CLI families, preserving unknown names cleanly.
 * Warning: Keeps empty/missing names mapped to 'unknown' rather than throwing.
 */
export function normalizeAgentName(raw: string | null | undefined): string {
  const clean = (raw ?? '').trim().toLowerCase()
  if (!clean) return 'unknown'
  if (clean.includes('claude')) return 'claude'
  if (clean.includes('codex')) return 'codex'
  if (clean.includes('gemini')) return 'gemini'
  if (clean.includes('antigravity') || clean === 'agy') return 'antigravity'
  return clean
}
