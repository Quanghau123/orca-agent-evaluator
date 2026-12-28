import type { BuildSignal, TaskMode, TaskType, TestSignal } from './protocol'

const SKILL_PATH_PATTERN = /(?:^|[\\/]+)skills[\\/]+([a-z0-9][a-z0-9_-]{1,63})[\\/]+SKILL\.md/gi
const SLASH_COMMAND_PATTERN = /(?:^|\s)\/([a-z0-9][a-z0-9_-]{1,63})\b/gi
const DOLLAR_SKILL_PATTERN = /(?:^|\s)\$([a-z][a-z0-9]*(?:-[a-z0-9]+)+)\b/gi
const EXPLICIT_SKILL_PREFIX_PATTERN = /\b((?:aiagent|toolqc|flow|code|infra|ops)-[a-z0-9-]{2,48})\b/gi

const SYNTHETIC_SKILL_PREFIX_PATTERN = /^(?:fake|mock|dummy|placeholder)[-_]/i

const SYNTHETIC_SKILL_NAMES = new Set([
  'fake-system-skill',
  'fake-skill',
  'mock-skill',
  'dummy-skill',
  'example-skill',
  'sample-skill',
  'test-skill'
])

const TRANSCRIPT_READ_TOOL_NAMES = new Set(['read_file', 'view_file', 'read'])

const TRANSCRIPT_SHELL_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'shell_command',
  'exec',
  'exec_command',
  'terminal',
  'command',
  'powershell',
  'pwsh'
])

const PURE_READONLY_SHELL_CMD_PATTERN =
  /^\s*(?:(?:pwsh|powershell|cmd|bash|sh)(?:\.exe)?\s+(?:-\w+\s+)*)?(?:Get-Content|cat|type|head|tail|sed|awk|rg|grep|git\s+(?:grep|diff|log|show|status|branch|rev-parse)|Select-String|ls|dir|Get-ChildItem|(?:&\s+\$env:ORCA_CLI_COMMAND|orca)\s+(?:orchestration|bot)\b)\b/i

const EXPLICIT_TEST_CMD_PATTERN =
  /(?:^|[;&|]\s*)(?:npx\s+|pnpm\s+|yarn\s+|npm\s+(?:run\s+)?|uv\s+run\s+|python(?:3)?\s+-m\s+)?(?:pytest\b|vitest\b|jest\b|mocha\b|unittest\b|dotnet\s+test\b|go\s+test\b|cargo\s+test\b|mvn\s+test\b|gradle\s+test\b|orca\s+plugin\s+test\b|npm\s+test\b|pnpm\s+test\b|yarn\s+test\b|node\s+--test\b)/i

const EXPLICIT_BUILD_CMD_PATTERN =
  /(?:^|[;&|]\s*)(?:npx\s+|pnpm\s+|yarn\s+|npm\s+run\s+|python(?:3)?\s+-m\s+)?(?:tsc\b|dotnet\s+build\b|cargo\s+(?:build|check)\b|go\s+(?:build|vet)\b|py_compile\b|javac\b|mvn\s+(?:compile|package|verify)\b|gradle\s+(?:build|assemble|compile\w*)\b|orca\s+plugin\s+(?:validate|check)\b|npm\s+run\s+(?:build|typecheck|lint)\b)/i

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

const ORCHESTRATION_OR_NON_CODE_PATTERN =
  /(?:điều\s+phối|phân\s+công|giao\s+việc|chạy\s+worker|giám\s+sát|báo\s+cáo\s+tiến\s+độ|kiểm\s+thử\s+qa|qa\s+kiểm\s+thử|chạy\s+qa|trace\s+(?:old[_\s]?flow|flow|luồng)|\b(?:orchestrat(?:e|ion|or)|coordinat(?:e|or|ion)|dispatch(?:ed)?\s+workers?|worker-start|swarm|teamwork|qa\s+(?:check|verify|test|audit|review)|triage)\b)/i

const NON_CODE_SKILL_NAMES = new Set([
  'orchestration',
  'aiagent-review',
  'flow-spec-review',
  'flow-old-flow-analysis',
  'flow-requirements-elicitation',
  'ops-project-discovery',
  'flow-onboard',
  'flow-delivery-report'
])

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
  /\b[1-9]\d*\s+tests?\s+failed\b/i,
  /\bFAILED\s*\((?:failures|errors)=[1-9]\d*/i,
  /\bTests\s+run:\s*\d+,\s*Failures:\s*[1-9]\d*/i,
  /\bTests\s+run:\s*\d+,\s*Failures:\s*\d+,\s*Errors:\s*[1-9]\d*/i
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
  /\b0\s+failed,\s*\d+\s+passed\b/i,
  /\bTests\s+run:\s*[1-9]\d*,\s*Failures:\s*0,\s*Errors:\s*0\b/i,
  /\bPASS\s+adapter\s+assertions=[1-9]\d*/i
]

const UNITTEST_RAN_PATTERN = /^Ran\s+[1-9]\d*\s+tests?\s+in\s+[\d.]+s$/i
const UNITTEST_OK_PATTERN = /^OK(?:\s*\([^)]*\))?$/

const BUILD_FAIL_PATTERNS: readonly RegExp[] = [
  /\berror\s+TS\d{4}:/,
  /\bFound\s+[1-9]\d*\s+errors?\./i,
  /\bBuild\s+FAILED\./i,
  /\berror\s+CS\d{4}:/,
  /\berror\[E\d{4}\]:/,
  /\bcould\s+not\s+compile\s+/i,
  /\b(?:Build\s+failed|Failed\s+to\s+compile|Transform\s+failed|BUILD\s+FAILURE|COMPILATION\s+ERROR|Scripts\s+have\s+compiler\s+errors)\b/i,
  /orca-plugin\.json:\s*(?:error|failed|invalid)\b/i,
  /^\s*[1-9]\d*\s+Error\(s\)\s*$/i
]

const BUILD_PASS_PATTERNS: readonly RegExp[] = [
  /\bFound\s+0\s+errors?\b/i,
  /\btsc\b.*(?:exited\s+with\s+code\s+0|0\s+errors?)/i,
  /\bBuild\s+succeeded\./i,
  /\bBUILD\s+SUCCESS(?:FUL)?\b/,
  /\bFinished\s+`?(?:dev|release|test)`?\s+profile\b/i,
  /\bbuilt\s+in\s+[\d.]+\s*(?:ms|s)\b/i,
  /\bCompiled\s+successfully\b/i,
  /orca-plugin\.json:\s*ok\b/i,
  /rendered\s+\d+\s+element\(s\)/i,
  /^\s*0\s+Error\(s\)\s*$/i
]

const COMMAND_LOG_SIGNAL_PATTERN =
  /(?:pass|fail|error|warn|tsc|pytest|vitest|jest|cargo|dotnet|go\s+test|orca\s+plugin|assert|exit(?:ed)?\s+with\s+code|build|compiled|test\s+result)/i

/**
 * Checks whether a prompt asks for read-only Q&A, analysis, research, QA, or worker orchestration without direct code edits.
 * Formula: Match explicit read-only or orchestration/QA phrases first, then QA intent absent write-action verbs.
 * Warning: Keeps direct code prompts like "Phân tích bug auth rồi sửa lỗi" classified as code tasks.
 */
export function isReadOnlyQaPrompt(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  if (EXPLICIT_READONLY_PATTERN.test(clean)) return true
  if (ORCHESTRATION_OR_NON_CODE_PATTERN.test(clean)) return true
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
 * Classifies whether a run operates in 'code' (code-changing) or 'qa' (read-only/orchestration/analysis) mode.
 * Formula: Observed code edits (diffFiles > 0 or write tool) force 'code'; otherwise check QA/orchestration cues or non-code skills.
 * Warning: Users can override taskMode directly from the panel if heuristic differs from intent.
 */
export function classifyTaskMode(
  text: string,
  signals?: { diffFiles?: number; hasWriteTool?: boolean; skillsUsed?: readonly string[] }
): TaskMode {
  if ((signals?.diffFiles ?? 0) > 0 || signals?.hasWriteTool) {
    return 'code'
  }
  if (isReadOnlyQaPrompt(text)) return 'qa'
  if (signals?.skillsUsed?.some((s) => NON_CODE_SKILL_NAMES.has(s.toLowerCase()))) {
    return 'qa'
  }
  return 'code'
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
 * Checks whether a token is a plausible skill identifier rather than a generic path/number/fixture segment.
 * Formula: Reject tokens < 3 chars, numeric tokens, built-in slash words, and synthetic test fixture names.
 * Warning: Used during extraction, storage normalization, and snapshot aggregation to block fixture leaks.
 */
export function isValidSkillName(token: string): boolean {
  const clean = token.trim().toLowerCase()
  if (clean.length < 3) return false
  if (/^\d+[a-z]?$/i.test(clean)) return false
  if (SYNTHETIC_SKILL_PREFIX_PATTERN.test(clean)) return false
  if (SYNTHETIC_SKILL_NAMES.has(clean)) return false
  return !NON_SKILL_SLASH_COMMANDS.has(clean)
}

/**
 * Extracts skill names referenced via SKILL.md paths, slash commands, or hyphenated $skill invocations.
 * Formula: Scan prompt/tool payloads for `skills/<name>/SKILL.md`, `/skill-name`, `$skill-name`, and known prefixes.
 * Warning: Filters out built-in IDE slash commands, PowerShell variables, and synthetic test fixture names.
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

  DOLLAR_SKILL_PATTERN.lastIndex = 0
  for (let m = DOLLAR_SKILL_PATTERN.exec(text); m; m = DOLLAR_SKILL_PATTERN.exec(text)) {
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

function unescapeJsonPathText(text: string): string {
  return text.replace(/\\\\+/g, '\\')
}

function extractSkillPathsInto(text: string, target: Set<string>): void {
  if (!text) return
  const normalized = unescapeJsonPathText(text)
  SKILL_PATH_PATTERN.lastIndex = 0
  for (let m = SKILL_PATH_PATTERN.exec(normalized); m; m = SKILL_PATH_PATTERN.exec(normalized)) {
    if (m[1] && isValidSkillName(m[1])) {
      target.add(m[1].toLowerCase())
    }
  }
}

function extractUserPromptSkillsInto(text: string, target: Set<string>): void {
  if (!text) return
  if (
    text.includes('# AGENTS.md instructions') ||
    text.includes('<environment_context>') ||
    text.includes('<skills_instructions>') ||
    text.startsWith('[Orca rules update:')
  ) {
    return
  }
  extractSkillPathsInto(text, target)
  SLASH_COMMAND_PATTERN.lastIndex = 0
  for (let m = SLASH_COMMAND_PATTERN.exec(text); m; m = SLASH_COMMAND_PATTERN.exec(text)) {
    const token = m[1]?.toLowerCase()
    if (token && token.includes('-') && isValidSkillName(token)) target.add(token)
  }
  DOLLAR_SKILL_PATTERN.lastIndex = 0
  for (let m = DOLLAR_SKILL_PATTERN.exec(text); m; m = DOLLAR_SKILL_PATTERN.exec(text)) {
    const token = m[1]?.toLowerCase()
    if (token && isValidSkillName(token)) target.add(token)
  }
}

function extractStringFromToolArgs(args: unknown, keys: readonly string[]): string {
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (trimmed.startsWith('{')) {
      try {
        return extractStringFromToolArgs(JSON.parse(trimmed), keys)
      } catch {
        return trimmed
      }
    }
    return trimmed
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return ''
  const rec = args as Record<string, unknown>
  for (const k of keys) {
    const val = rec[k]
    if (typeof val === 'string' && val.trim()) return val
  }
  return ''
}

function scanToolCallForSkills(toolName: string, args: unknown, target: Set<string>): void {
  const norm = toolName.trim().toLowerCase()
  if (TRANSCRIPT_READ_TOOL_NAMES.has(norm)) {
    const pathVal = extractStringFromToolArgs(args, ['Path', 'path', 'file_path', 'TargetFile', 'target_file'])
    extractSkillPathsInto(pathVal, target)
    return
  }
  if (TRANSCRIPT_SHELL_TOOL_NAMES.has(norm)) {
    const cmdVal = extractStringFromToolArgs(args, ['CommandLine', 'command', 'cmd', 'script'])
    extractSkillPathsInto(cmdVal || (typeof args === 'string' ? args : ''), target)
    return
  }
  if (norm === 'skill') {
    const skillVal = extractStringFromToolArgs(args, ['skill', 'name'])
    if (skillVal && isValidSkillName(skillVal)) target.add(skillVal.trim().toLowerCase())
  }
}

function flattenContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((item) => {
      if (typeof item === 'string') return item
      if (typeof item === 'object' && item !== null) {
        const rec = item as { type?: unknown; text?: unknown }
        if (typeof rec.text === 'string' && rec.type !== 'tool_result') return rec.text
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * Extracts genuinely invoked or read skills from Antigravity, Codex, and Claude JSONL transcripts.
 * Formula: Parse JSONL structurally — inspect user prompts, read_file paths, and shell/CommandExecution calls while skipping system/developer/compacted catalogs and edit_file payloads.
 * Warning: Never scrapes raw edit_file/read_file bodies so test fixtures like fake-system-skill cannot leak.
 */
export function extractSkillsFromTranscript(rawTranscript: string): string[] {
  if (!rawTranscript) return []
  const found = new Set<string>()

  for (const rawLine of rawTranscript.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (!trimmed.startsWith('{')) {
      extractSkillPathsInto(trimmed, found)
      continue
    }

    let entry: {
      type?: string
      role?: string
      content?: unknown
      tool?: string
      name?: string
      input?: unknown
      arguments?: unknown
      tool_calls?: { name?: string; args?: unknown; arguments?: unknown; input?: unknown }[]
      message?: { role?: string; content?: unknown }
      payload?: {
        type?: string
        role?: string
        name?: string
        input?: unknown
        arguments?: unknown
        content?: unknown
        item?: { type?: string; command?: unknown }
      }
    }
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }

    const role = entry.role ?? entry.message?.role ?? entry.payload?.role ?? ''
    if (
      role === 'developer' ||
      role === 'system' ||
      entry.type === 'SYSTEM_MESSAGE' ||
      entry.type === 'GENERIC' ||
      entry.type === 'session_meta' ||
      entry.type === 'turn_context' ||
      entry.type === 'world_state' ||
      entry.type === 'compacted' ||
      entry.type === 'token_usage_record' ||
      entry.payload?.type === 'additional_tools'
    ) {
      continue
    }

    // Antigravity entries
    if (entry.type === 'USER_INPUT') {
      if (typeof entry.content === 'string') extractUserPromptSkillsInto(entry.content, found)
      continue
    }
    if (entry.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (tc && typeof tc === 'object' && tc.name) {
            scanToolCallForSkills(String(tc.name), tc.args ?? tc.arguments ?? tc.input, found)
          }
        }
      }
      continue
    }

    // Codex entries
    if (entry.type === 'event_msg' && entry.payload?.type === 'item_completed') {
      const item = entry.payload.item
      if (item?.type === 'CommandExecution' && item.command) {
        const cmd = Array.isArray(item.command) ? item.command.join(' ') : String(item.command)
        extractSkillPathsInto(cmd, found)
      }
      continue
    }
    if (entry.type === 'response_item' && entry.payload) {
      const p = entry.payload
      if (p.type === 'message' && p.role === 'user') {
        extractUserPromptSkillsInto(flattenContentText(p.content), found)
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        if (p.name) scanToolCallForSkills(String(p.name), p.arguments ?? p.input, found)
      }
      continue
    }

    // Claude Code / structured content blocks
    const blocks = Array.isArray(entry.message?.content)
      ? entry.message.content
      : Array.isArray(entry.content)
        ? entry.content
        : null
    if (blocks) {
      if (role === 'user') {
        extractUserPromptSkillsInto(flattenContentText(blocks), found)
      }
      for (const rawBlock of blocks) {
        if (typeof rawBlock !== 'object' || rawBlock === null) continue
        const block = rawBlock as { type?: unknown; name?: unknown; input?: unknown; arguments?: unknown }
        if ((block.type === 'tool_use' || block.type === 'function_call') && typeof block.name === 'string') {
          scanToolCallForSkills(block.name, block.input ?? block.arguments, found)
        }
      }
      continue
    }

    if (role === 'user' && typeof entry.content === 'string') {
      extractUserPromptSkillsInto(entry.content, found)
    } else if (entry.tool || entry.name) {
      scanToolCallForSkills(String(entry.tool ?? entry.name), entry.input ?? entry.arguments, found)
    }
  }

  return Array.from(found)
}

function readNumericTokenField(obj: Record<string, unknown>, key: string): number {
  const val = obj[key]
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0
}

/**
 * Extracts total token usage across Antigravity, Codex, and Claude Code JSONL transcripts.
 * Formula: Sum Antigravity per-step PLANNER_RESPONSE tokens (input + cache_read + cache_write + output), take max Codex cumulative token_count, or sum Claude message.usage.
 * Warning: Deduplicates by step_index / message.id to avoid double-counting retried or streamed lines.
 */
export function extractTokensFromTranscript(rawTranscript: string): number {
  if (!rawTranscript) return 0
  let agyTotal = 0
  let codexMax = 0
  let claudeTotal = 0
  const seenAgySteps = new Set<number>()
  const seenClaudeMsgs = new Set<string>()

  for (const rawLine of rawTranscript.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || !trimmed.startsWith('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }

    // Antigravity PLANNER_RESPONSE per-step usage
    if (entry.type === 'PLANNER_RESPONSE') {
      const stepIdx = typeof entry.step_index === 'number' ? entry.step_index : null
      if (stepIdx !== null && seenAgySteps.has(stepIdx)) continue
      const usageObj =
        typeof entry.usage === 'object' && entry.usage !== null
          ? (entry.usage as Record<string, unknown>)
          : entry
      const stepTokens =
        readNumericTokenField(usageObj, 'input_tokens') +
        readNumericTokenField(usageObj, 'cache_read_tokens') +
        readNumericTokenField(usageObj, 'cache_write_tokens') +
        readNumericTokenField(usageObj, 'cache_creation_tokens') +
        readNumericTokenField(usageObj, 'output_tokens')
      if (stepTokens > 0) {
        if (stepIdx !== null) seenAgySteps.add(stepIdx)
        agyTotal += stepTokens
      }
      continue
    }

    // Codex cumulative token_count event
    if (entry.type === 'event_msg' && typeof entry.payload === 'object' && entry.payload !== null) {
      const pl = entry.payload as Record<string, unknown>
      if (pl.type === 'token_count' && typeof pl.info === 'object' && pl.info !== null) {
        const info = pl.info as Record<string, unknown>
        const usage =
          typeof info.total_token_usage === 'object' && info.total_token_usage !== null
            ? (info.total_token_usage as Record<string, unknown>)
            : null
        if (usage) {
          const direct = readNumericTokenField(usage, 'total_tokens')
          const summed =
            readNumericTokenField(usage, 'input_tokens') +
            readNumericTokenField(usage, 'output_tokens')
          const candidate = direct > 0 ? direct : summed
          if (candidate > codexMax) codexMax = candidate
        }
      }
      continue
    }

    // Claude Code message.usage
    if (typeof entry.message === 'object' && entry.message !== null) {
      const msg = entry.message as Record<string, unknown>
      const usage =
        typeof msg.usage === 'object' && msg.usage !== null
          ? (msg.usage as Record<string, unknown>)
          : null
      if (usage) {
        const msgId = typeof msg.id === 'string' ? msg.id : null
        if (msgId && seenClaudeMsgs.has(msgId)) continue
        const msgTokens =
          readNumericTokenField(usage, 'input_tokens') +
          readNumericTokenField(usage, 'cache_read_input_tokens') +
          readNumericTokenField(usage, 'cache_creation_input_tokens') +
          readNumericTokenField(usage, 'output_tokens')
        if (msgTokens > 0) {
          if (msgId) seenClaudeMsgs.add(msgId)
          claudeTotal += msgTokens
        }
      }
    }
  }

  return Math.max(agyTotal, codexMax, claudeTotal)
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
      } else if (UNITTEST_OK_PATTERN.test(line)) {
        const prevWindow = lines.slice(Math.max(0, i - 4), i).map((l) => (l ?? '').trim())
        if (prevWindow.some((l) => UNITTEST_RAN_PATTERN.test(l))) {
          testSignal = 'pass'
        }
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

function unquoteCommandString(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {
      return trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
}

function stripPowerShellWrapper(command: string): string {
  return command.replace(/^.*?(?:-Command|-c)\s+/i, '').trim()
}

function isPureReadOnlyShellCommand(command: string): boolean {
  const clean = stripPowerShellWrapper(unquoteCommandString(command))
  if (!clean) return false
  if (/\|/.test(clean) && (EXPLICIT_BUILD_CMD_PATTERN.test(clean) || EXPLICIT_TEST_CMD_PATTERN.test(clean))) {
    return false
  }
  return PURE_READONLY_SHELL_CMD_PATTERN.test(clean)
}

function unwrapCodexToolOutputText(output: unknown): { text: string; exitCode: number | null } {
  let raw = ''
  if (typeof output === 'string') {
    raw = output
  } else if (Array.isArray(output)) {
    raw = output
      .map((item) => {
        if (typeof item === 'string') return item
        if (typeof item === 'object' && item !== null) {
          const rec = item as { text?: unknown; content?: unknown }
          if (typeof rec.text === 'string') return rec.text
          if (typeof rec.content === 'string') return rec.content
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  const trimmed = raw.trim()
  if (!trimmed) return { text: '', exitCode: null }

  // Unwrap Codex exec JSON wrapper chunks (`{"chunk_id":...,"exit_code":0,"output":"..."}`)
  const extractedParts: string[] = []
  let exitCode: number | null = null
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim()
    if (l.startsWith('{') && l.includes('"output"')) {
      try {
        const parsed = JSON.parse(l) as {
          exit_code?: unknown
          output?: unknown
          value?: { exit_code?: unknown; output?: unknown }
        }
        const inner = parsed.value ?? parsed
        if (typeof inner.exit_code === 'number') exitCode = inner.exit_code
        if (typeof inner.output === 'string') {
          extractedParts.push(inner.output)
          continue
        }
      } catch {
        // Keep raw line when JSON is truncated.
      }
    }
    extractedParts.push(line)
  }
  return { text: extractedParts.join('\n'), exitCode }
}

/**
 * Extracts latest buildSignal, testSignal, and bounded command logs from Antigravity, Codex, or Claude transcripts.
 * Formula: Inspect only shell/command tool outputs and Antigravity background task completions, applying explicit output patterns first and command exit-code fallbacks second.
 * Warning: Skips read_file/edit_file bodies and read-only shell commands so test source code never causes false signals.
 */
export function extractVerificationSignalsFromTranscript(rawTranscript: string): {
  buildSignal: BuildSignal
  testSignal: TestSignal
  commandLogs: string
} {
  if (!rawTranscript) {
    return { buildSignal: 'unknown', testSignal: 'unknown', commandLogs: '' }
  }

  let buildSignal: BuildSignal = 'unknown'
  let testSignal: TestSignal = 'unknown'
  let sawCodexCommandExecution = false
  const collectedOutputLines: string[] = []
  const bgTaskCommands = new Map<string, string>()
  const pendingAgyCalls: { name: string; command: string }[] = []
  const pendingCodexCalls = new Map<string, { name: string; command: string }>()
  const pendingCodexQueue: { name: string; command: string }[] = []
  const pendingClaudeCalls = new Map<string, { name: string; command: string }>()
  const pendingClaudeQueue: { name: string; command: string }[] = []

  const applyCommandResult = (command: string, outputText: string, exitCode: number | null) => {
    const cleanCmd = unquoteCommandString(command)
    if (cleanCmd && isPureReadOnlyShellCommand(cleanCmd)) return

    const lines = outputText.split(/\r?\n/)
    const detected = detectVerificationSignals(lines)
    let cmdBuild = detected.buildSignal
    let cmdTest = detected.testSignal

    const unwrappedCmd = stripPowerShellWrapper(cleanCmd)
    const isTestCmd = Boolean(unwrappedCmd && EXPLICIT_TEST_CMD_PATTERN.test(unwrappedCmd))
    const isBuildCmd = Boolean(unwrappedCmd && EXPLICIT_BUILD_CMD_PATTERN.test(unwrappedCmd))
    const hasSemicolonChain = unwrappedCmd.includes(';')

    if (typeof exitCode === 'number' && !hasSemicolonChain) {
      if (exitCode === 0) {
        if (isTestCmd && cmdTest === 'unknown') cmdTest = 'pass'
        if (isBuildCmd && cmdBuild === 'unknown') cmdBuild = 'pass'
      } else {
        if (isTestCmd && !isBuildCmd && cmdTest === 'unknown') cmdTest = 'fail'
        if (isBuildCmd && !isTestCmd && cmdBuild === 'unknown') cmdBuild = 'fail'
      }
    }

    if (cmdBuild !== 'unknown') buildSignal = cmdBuild
    if (cmdTest !== 'unknown') testSignal = cmdTest

    if (cmdBuild !== 'unknown' || cmdTest !== 'unknown' || isTestCmd || isBuildCmd) {
      if (cleanCmd) collectedOutputLines.push(`$ ${cleanCmd.slice(0, 200)}`)
      for (const l of lines) {
        if (l.trim()) collectedOutputLines.push(l)
      }
    }
  }

  for (const rawLine of rawTranscript.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || !trimmed.startsWith('{')) continue
    let entry: {
      type?: string
      exit_code?: number
      content?: unknown
      tool_calls?: { name?: string; args?: unknown; arguments?: unknown; input?: unknown }[]
      message?: { content?: unknown }
      payload?: {
        type?: string
        name?: string
        call_id?: string
        arguments?: unknown
        input?: unknown
        output?: unknown
        item?: {
          type?: string
          command?: unknown
          aggregated_output?: unknown
          output?: unknown
          exit_code?: number
        }
      }
    }
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }

    // 1. Antigravity PLANNER_RESPONSE -> GENERIC / background task SYSTEM_MESSAGE
    if (entry.type === 'PLANNER_RESPONSE') {
      pendingAgyCalls.length = 0
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (!tc || typeof tc !== 'object') continue
          const name = String(tc.name ?? '').toLowerCase()
          const cmd = extractStringFromToolArgs(tc.args ?? tc.arguments ?? tc.input, [
            'CommandLine',
            'command',
            'cmd'
          ])
          pendingAgyCalls.push({ name, command: cmd })
        }
      }
      continue
    }
    if (entry.type === 'GENERIC') {
      const call = pendingAgyCalls.shift()
      if (!call) continue
      const content = typeof entry.content === 'string' ? entry.content : ''
      if (!content) continue
      const bgMatch = /with\s+task\s+id:\s*([^\s\r\n]+)/i.exec(content)
      if (bgMatch?.[1] && call.command) {
        bgTaskCommands.set(bgMatch[1].trim(), call.command)
        continue
      }
      if (TRANSCRIPT_SHELL_TOOL_NAMES.has(call.name) || call.name === 'command_status') {
        const exitMatch = /Command\s+exited\s+with\s+code\s+(\d+)/i.exec(content)
        const exitCode =
          typeof entry.exit_code === 'number'
            ? entry.exit_code
            : exitMatch
              ? Number(exitMatch[1])
              : null
        applyCommandResult(call.command, content, exitCode)
      }
      continue
    }
    if (entry.type === 'SYSTEM_MESSAGE') {
      const content = typeof entry.content === 'string' ? entry.content : ''
      const taskMatch = /Task\s+id\s+"([^"]+)"\s+finished\s+with\s+result:/i.exec(content)
      if (taskMatch?.[1]) {
        const cmd = bgTaskCommands.get(taskMatch[1].trim()) ?? ''
        const exitMatch = /Command\s+exited\s+with\s+code\s+(\d+)/i.exec(content)
        const exitCode = exitMatch ? Number(exitMatch[1]) : null
        applyCommandResult(cmd, content, exitCode)
      }
      continue
    }

    // 2. Codex CommandExecution events & shell tool calls
    if (entry.type === 'event_msg' && entry.payload?.type === 'item_completed') {
      const item = entry.payload.item
      if (item?.type === 'CommandExecution') {
        sawCodexCommandExecution = true
        const cmd = Array.isArray(item.command) ? item.command.join(' ') : String(item.command ?? '')
        const out = String(item.aggregated_output ?? item.output ?? '')
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null
        applyCommandResult(cmd, out, exitCode)
      }
      continue
    }
    if (entry.type === 'response_item' && entry.payload) {
      const p = entry.payload
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const name = String(p.name ?? '').toLowerCase()
        const cmd = extractStringFromToolArgs(p.arguments ?? p.input, ['CommandLine', 'command', 'cmd'])
        const rec = { name, command: cmd }
        if (typeof p.call_id === 'string' && p.call_id) pendingCodexCalls.set(p.call_id, rec)
        pendingCodexQueue.push(rec)
        continue
      }
      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const call =
          (typeof p.call_id === 'string' ? pendingCodexCalls.get(p.call_id) : undefined) ??
          pendingCodexQueue.shift()
        if (typeof p.call_id === 'string') pendingCodexCalls.delete(p.call_id)
        if (call && TRANSCRIPT_SHELL_TOOL_NAMES.has(call.name)) {
          if (p.type === 'custom_tool_call_output' && call.name === 'exec' && sawCodexCommandExecution) {
            continue
          }
          const { text, exitCode } = unwrapCodexToolOutputText(p.output)
          if (text) applyCommandResult(call.command, text, exitCode)
        }
        continue
      }
    }

    // 3. Claude Code content blocks (tool_use + tool_result)
    const blocks = Array.isArray(entry.message?.content)
      ? entry.message.content
      : Array.isArray(entry.content)
        ? entry.content
        : null
    if (blocks) {
      for (const rawBlock of blocks) {
        if (typeof rawBlock !== 'object' || rawBlock === null) continue
        const block = rawBlock as {
          type?: unknown
          id?: unknown
          tool_use_id?: unknown
          name?: unknown
          input?: unknown
          arguments?: unknown
          content?: unknown
          output?: unknown
          is_error?: unknown
        }
        if (block.type === 'tool_use' || block.type === 'function_call') {
          const name = String(block.name ?? '').toLowerCase()
          const cmd = extractStringFromToolArgs(block.input ?? block.arguments, ['command', 'cmd', 'CommandLine'])
          const rec = { name, command: cmd }
          if (typeof block.id === 'string' && block.id) pendingClaudeCalls.set(block.id, rec)
          pendingClaudeQueue.push(rec)
        } else if (block.type === 'tool_result' || block.type === 'function_call_output') {
          const call =
            (typeof block.tool_use_id === 'string' ? pendingClaudeCalls.get(block.tool_use_id) : undefined) ??
            pendingClaudeQueue.shift()
          if (typeof block.tool_use_id === 'string') pendingClaudeCalls.delete(block.tool_use_id)
          if (call && TRANSCRIPT_SHELL_TOOL_NAMES.has(call.name)) {
            const { text } = unwrapCodexToolOutputText(block.content ?? block.output)
            const exitCode = block.is_error === true ? 1 : block.is_error === false ? 0 : null
            if (text || exitCode !== null) applyCommandResult(call.command, text, exitCode)
          }
        }
      }
    }
  }

  return {
    buildSignal,
    testSignal,
    commandLogs: extractCommandLogsFromLines(collectedOutputLines, 3000)
  }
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
