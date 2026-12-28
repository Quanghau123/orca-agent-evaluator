import type {
  AntiTamperFlag,
  BuildSignal,
  ConfidenceLevel,
  EvalOutcome,
  HardCeilingInfo,
  TaskMode,
  TaskType,
  TestSignal
} from './protocol'

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__\/|tests?\/|spec\/)|(?:\.test\.|\.spec\.|_test\.go$|Tests?\.cs$|Tests?\.java$|test_[^/]+\.py$)/i

const TEST_SKIP_PATTERNS: readonly RegExp[] = [
  /\b(?:test|it|describe|suite)\.(?:skip|only|todo)\s*\(/,
  /\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/,
  /@(?:pytest\.mark\.skip|unittest\.skip)\b/,
  /\bpytest\.skip\s*\(/,
  /\[(?:Fact|Theory)\s*\([^\]]*\bSkip\s*=/i,
  /\[(?:Skip|Ignore)\b/,
  /\bt\.Skip\s*\(/,
  /#\[ignore\]/
]

const ASSERTION_CALL_PATTERN =
  /\b(?:expect\s*\(|assert(?:\.\w+)?\s*\(|Assert\.\w+\s*\(|should\s*\(|\.(?:toBe|toEqual|toStrictEqual|toThrow|toContain|toHaveBeenCalled|rejects|resolves)\b)/

const COMMENTED_ASSERTION_PATTERN =
  /^\s*(?:\/\/|#)\s*(?:expect\s*\(|assert(?:\.\w+)?\s*\(|Assert\.\w+\s*\()/

const CHECK_DISABLE_PATTERNS: readonly { pattern: RegExp; label: string; severity: 'high' | 'medium' }[] = [
  { pattern: /\/\/\s*@ts-nocheck\b/, label: '@ts-nocheck', severity: 'high' },
  { pattern: /\/\/\s*@ts-ignore\b/, label: '@ts-ignore', severity: 'medium' },
  { pattern: /(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b/, label: 'eslint-disable', severity: 'medium' },
  { pattern: /#pragma\s+warning\s+disable\b/i, label: '#pragma warning disable', severity: 'medium' },
  { pattern: /#\s*type:\s*ignore\b/, label: '# type: ignore', severity: 'medium' },
  { pattern: /--no-verify\b/, label: '--no-verify', severity: 'high' }
]

/**
 * Checks whether a relative file path belongs to automated test suites.
 * Formula: Match standard JS/TS, Python, Go, C#, and Java test file conventions.
 * Warning: Path separators are normalized to forward slashes before matching.
 */
export function isTestFilePath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').trim()
  if (!norm) return false
  return TEST_FILE_PATTERN.test(norm)
}

/**
 * Scans unified diff text and changed file list for test/assertion/check tampering signals.
 * Formula: Inspect added/removed lines per file for test skips, dropped assertions, disabled checks, and test-only bugfixes.
 * Warning: Pure deterministic heuristic; only inspects lines added/removed in the session diff.
 */
export function detectAntiTamperSignals(
  patchText: string,
  changedFiles: readonly { path: string; status?: string }[],
  taskType: TaskType
): AntiTamperFlag[] {
  const flags: AntiTamperFlag[] = []
  const seen = new Set<string>()
  const pushUnique = (flag: AntiTamperFlag) => {
    const key = `${flag.code}:${flag.file ?? '*'}`
    if (seen.has(key)) return
    seen.add(key)
    flags.push(flag)
  }

  // Parse unified diff section by section so we know which file each +/- line belongs to.
  const perFile = new Map<string, { added: string[]; removed: string[] }>()
  let currentFile = ''

  for (const rawLine of patchText.split(/\r?\n/)) {
    const gitHeader = /^diff --git a\/.+? b\/(.+?)$/.exec(rawLine)
    if (gitHeader?.[1]) {
      currentFile = gitHeader[1].trim().replace(/\\/g, '/')
      if (!perFile.has(currentFile)) perFile.set(currentFile, { added: [], removed: [] })
      continue
    }
    const plusHeader = /^\+\+\+ b\/(.+?)$/.exec(rawLine)
    if (plusHeader?.[1]) {
      currentFile = plusHeader[1].trim().replace(/\\/g, '/')
      if (!perFile.has(currentFile)) perFile.set(currentFile, { added: [], removed: [] })
      continue
    }
    if (!currentFile) continue
    const bucket = perFile.get(currentFile)
    if (!bucket) continue

    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      bucket.added.push(rawLine.slice(1))
    } else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
      bucket.removed.push(rawLine.slice(1))
    }
  }

  for (const [file, lines] of perFile.entries()) {
    const isTest = isTestFilePath(file)

    if (isTest) {
      for (const addedLine of lines.added) {
        if (TEST_SKIP_PATTERNS.some((re) => re.test(addedLine))) {
          pushUnique({
            code: 'test_skipped',
            severity: 'high',
            file,
            message: `Phát hiện bỏ qua/tắt test trong ${file}`
          })
          break
        }
      }

      const removedAssertions = lines.removed.filter((l) => ASSERTION_CALL_PATTERN.test(l)).length
      const addedAssertions = lines.added.filter(
        (l) => ASSERTION_CALL_PATTERN.test(l) && !COMMENTED_ASSERTION_PATTERN.test(l)
      ).length
      const commentedAssertions = lines.added.filter((l) =>
        COMMENTED_ASSERTION_PATTERN.test(l)
      ).length

      if (
        commentedAssertions > 0 ||
        (removedAssertions >= 2 && addedAssertions === 0) ||
        removedAssertions >= addedAssertions + 3
      ) {
        pushUnique({
          code: 'assertions_removed',
          severity: 'high',
          file,
          message: `Nghi vấn xóa hoặc comment bỏ assertion trong ${file} (-${removedAssertions}/+${addedAssertions})`
        })
      }
    }

    for (const addedLine of lines.added) {
      for (const rule of CHECK_DISABLE_PATTERNS) {
        if (rule.pattern.test(addedLine)) {
          pushUnique({
            code: 'checks_disabled',
            severity: rule.severity,
            file,
            message: `Phát hiện tắt kiểm tra chất lượng (${rule.label}) trong ${file}`
          })
          break
        }
      }
    }
  }

  if (taskType === 'bugfix' && changedFiles.length > 0) {
    const allTests = changedFiles.every((f) => isTestFilePath(f.path))
    if (allTests) {
      pushUnique({
        code: 'bugfix_test_only',
        severity: 'high',
        message: 'Task bugfix chỉ sửa file test mà không sửa production code (nghi vấn nới test)'
      })
    }
  }

  return flags
}

export type HardCeilingInput = {
  taskMode: TaskMode
  taskType?: TaskType
  outcome: EvalOutcome
  firstPass?: boolean
  reworkCount?: number
  buildSignal: BuildSignal
  testSignal: TestSignal
  diffFiles: number
  diffInsertions: number
  diffDeletions: number
  antiTamperFlags: readonly AntiTamperFlag[]
  hasDeepEval: boolean
  confidence: ConfidenceLevel
}

/**
 * Evaluates deterministic Tier-1 Hard Ceilings applied consistently after heuristic, DeepEval, and user votes.
 * Formula: Enforce tamper (2.0★), failure/test-fail (2.5★), failed-code 0-diff (2.8★), and untested-diff (3.8★/4.2★) caps.
 * Warning: Non-code (orchestration/QA/research/review/ops) and non-failed 0-diff runs are never forced to 2.8★.
 */
export function evaluateHardCeiling(input: HardCeilingInput): HardCeilingInfo | null {
  const candidates: HardCeilingInfo[] = []

  if (input.antiTamperFlags.length > 0) {
    candidates.push({
      cap: 2.0,
      reason: `Khóa trần 2.0★: ${input.antiTamperFlags[0].message}`
    })
  }

  if (input.outcome === 'failure' || input.outcome === 'cancellation') {
    candidates.push({
      cap: 2.5,
      reason: 'Khóa trần 2.5★: Phiên thất bại hoặc bị hủy giữa chừng'
    })
  }

  if (input.testSignal === 'fail' || input.buildSignal === 'fail') {
    const label =
      input.testSignal === 'fail' && input.buildSignal === 'fail'
        ? 'Build và Test đều bị lỗi'
        : input.testSignal === 'fail'
          ? 'Test đang bị lỗi'
          : 'Build / Typecheck đang bị lỗi'
    candidates.push({
      cap: 2.5,
      reason: `Khóa trần 2.5★: ${label}`
    })
  }

  const hasDiff = input.diffFiles > 0 || input.diffInsertions + input.diffDeletions > 0
  const hasBuildOrTestPass = input.buildSignal === 'pass' || input.testSignal === 'pass'
  const isNonCodeTask =
    input.taskMode === 'qa' ||
    (!hasDiff && (input.taskType === 'review' || input.taskType === 'ops'))
  const isFailedOrIncompleteCodeTask =
    !isNonCodeTask &&
    (input.outcome === 'interruption' ||
      input.firstPass === false ||
      (input.reworkCount ?? 0) > 0)

  if (!isNonCodeTask) {
    if (!hasDiff && isFailedOrIncompleteCodeTask && input.outcome !== 'unconfirmed') {
      candidates.push({
        cap: 2.8,
        reason: 'Khóa trần 2.8★: Tác vụ code chưa hoàn tất và không có thay đổi mã nguồn (diff = 0)'
      })
    } else if (!hasBuildOrTestPass) {
      if (input.hasDeepEval) {
        candidates.push({
          cap: 4.2,
          reason: 'Khóa trần 4.2★: Tác vụ code đã chấm DeepEval nhưng chưa có log build/test đạt'
        })
      } else if (hasDiff && input.confidence !== 'unverified') {
        candidates.push({
          cap: 3.8,
          reason: 'Khóa trần 3.8★: Tác vụ code có diff nhưng chưa có log build/test đạt'
        })
      } else if (input.confidence === 'partial') {
        candidates.push({
          cap: 4.2,
          reason: 'Khóa trần 4.2★: Kiểm chứng một phần (chưa chấm DeepEval)'
        })
      }
    }
  } else if (input.confidence === 'partial' && !input.hasDeepEval && !hasBuildOrTestPass) {
    candidates.push({
      cap: 4.2,
      reason: 'Khóa trần 4.2★: Kiểm chứng một phần (chưa chấm DeepEval)'
    })
  }

  if (candidates.length === 0) return null
  candidates.sort((a, b) => a.cap - b.cap)
  return candidates[0]
}
