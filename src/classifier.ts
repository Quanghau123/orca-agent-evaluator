import type { TaskType, TestSignal } from './protocol'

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

const TASK_PATTERNS: readonly { type: TaskType; patterns: readonly RegExp[] }[] = [
  {
    type: 'bugfix',
    patterns: [
      /\b(?:fix|bug|error|exception|crash|broken|fail(?:ed|ing)?|race\s+condition|hotfix|sửa\s+lỗi|lỗi|không\s+chạy)\b/i
    ]
  },
  {
    type: 'ui',
    patterns: [
      /\b(?:ui|ux|css|layout|panel|component|button|modal|table|chart|mockup|giao\s+diện|màn\s+hình|nút|bảng)\b/i
    ]
  },
  {
    type: 'refactor',
    patterns: [
      /\b(?:refactor|cleanup|clean\s+up|rename|extract|deduplicate|tái\s+cấu\s+trúc|dọn\s+code|tách\s+hàm|gộp)\b/i
    ]
  },
  {
    type: 'review',
    patterns: [
      /\b(?:review|audit|test|unit\s+test|spec|verify|check|explain|research|analyze|how\s+does|kiểm\s+tra|rà\s+soát|phản\s+biện|viết\s+test|giải\s+thích|nghiên\s+cứu|phân\s+tích)\b/i
    ]
  },
  {
    type: 'ops',
    patterns: [
      /\b(?:deploy|docker|nginx|systemd|ssh|vps|ci\/cd|pipeline|log|logs|port|env|cấu\s+hình|triển\s+khai)\b/i
    ]
  }
]

const FOLLOWUP_REWORK_PATTERN =
  /\b(?:still|again|wrong|broken|fail(?:ed|ing)?|revert|undo|not\s+work|vẫn\s+lỗi|sai\s+rồi|sửa\s+lại|chưa\s+được|làm\s+lại)\b/i

const TEST_PASS_PATTERNS: readonly RegExp[] = [
  /(?:\ball\s+\d+\s+tests?\s+passed\b|ℹ\s+fail\s+0\b|\b0\s+failed\b|\bTests:\s+\d+\s+passed\b|\bPassed!\s+-\s+Failed:\s+0\b)/i
]

const TEST_FAIL_PATTERNS: readonly RegExp[] = [
  /\bFAIL\b/,
  /(?:\bfailing\s+tests:|\bERR_ASSERTION\b|\bCommand\s+exited\s+with\s+code\s+[1-9]|\bFailed:\s+[1-9]\d*|ℹ\s+fail\s+[1-9]\d*)/i
]

/**
 * Classifies a prompt or session title into one of 6 task categories.
 * Formula: Match ordered regex rules (bugfix -> ui -> refactor -> review -> ops); default to feature.
 * Warning: Heuristic only; users can override taskType from the panel if needed.
 */
export function classifyTaskType(text: string): TaskType {
  const clean = text.trim()
  if (!clean) return 'feature'
  for (const rule of TASK_PATTERNS) {
    if (rule.patterns.some((re) => re.test(clean))) {
      return rule.type
    }
  }
  return 'feature'
}

/**
 * Detects whether a follow-up prompt indicates rework/correction on the previous run.
 * Formula: Check bounded negative correction keywords in prompt text.
 * Warning: Intentionally conservative so normal next-step prompts do not penalize previous runs.
 */
export function isLikelyReworkPrompt(prompt: string): boolean {
  return FOLLOWUP_REWORK_PATTERN.test(prompt.trim())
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
  for (let m = EXPLICIT_SKILL_PREFIX_PATTERN.exec(text); m; m = EXPLICIT_SKILL_PREFIX_PATTERN.exec(text)) {
    if (m[1] && isValidSkillName(m[1])) found.add(m[1].toLowerCase())
  }

  return Array.from(found)
}

/**
 * Extracts only explicit `skills/<name>/SKILL.md` references from raw session transcripts.
 * Formula: Match `skills/<name>/SKILL.md` paths only, avoiding false positives from `/var`, `/tmp`, URLs.
 * Warning: Safe to run over large JSONL transcripts without matching arbitrary slash tokens.
 */
export function extractSkillsFromTranscript(rawTranscript: string): string[] {
  if (!rawTranscript) return []
  const found = new Set<string>()
  SKILL_PATH_PATTERN.lastIndex = 0
  for (let m = SKILL_PATH_PATTERN.exec(rawTranscript); m; m = SKILL_PATH_PATTERN.exec(rawTranscript)) {
    if (m[1]) found.add(m[1].toLowerCase())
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
 * Infers build/test verification outcome from the tail of terminal output lines.
 * Formula: Scan lines in reverse so the latest test run overrides earlier failures.
 * Warning: Returns 'unknown' when no recognizable test runner summary appears.
 */
export function detectTestSignalFromLines(lines: readonly string[]): TestSignal {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? ''
    if (TEST_PASS_PATTERNS.some((re) => re.test(line))) return 'pass'
    if (TEST_FAIL_PATTERNS.some((re) => re.test(line))) return 'fail'
  }
  return 'unknown'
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
