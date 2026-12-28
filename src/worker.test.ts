import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  computeJudgeAlignmentMetrics,
  extractCalibrationCases,
  selectCalibrationExamplesForRun
} from './calibration'
import {
  classifyTaskMode,
  classifyTaskType,
  detectTestSignalFromLines,
  detectVerificationSignals,
  extractCommandLogsFromLines,
  extractSkillsFromText,
  extractSkillsFromTranscript,
  extractTokensFromTranscript,
  extractVerificationSignalsFromTranscript,
  isLikelyReworkPrompt,
  isValidSkillName
} from './classifier'
import {
  buildCliJudgeJsonSchema,
  buildCliJudgePrompt,
  buildEvidencePacketForRun,
  extractEvidenceFromTranscript,
  parseCliJudgeOutput,
  selectCliJudge
} from './deepeval'
import { detectAntiTamperSignals, evaluateHardCeiling } from './gates'
import {
  buildBoundedPatchExcerpt,
  computeDiffDeltaFromStats,
  parseGitNameStatus,
  parseGitNumStat,
  parseGitPorcelain,
  parseGitShortStat
} from './git'
import {
  DEFAULT_BATCH_MAX_RUNS,
  MAX_IPC_SNAPSHOT_BYTES,
  MAX_STORED_RUNS,
  isSuspectRunForTriage,
  selectRunsForBatchDeepEval,
  type CalibrationCase,
  type DeepEvalResult,
  type EvalSnapshot,
  type EvaluatedRun
} from './protocol'
import {
  applyUserVote,
  buildEvalSnapshot,
  computeAutoScore,
  computeWorkspaceTokenMedians
} from './scoring'
import { analyzeTrajectory, classifyToolEvent, extractTrajectoryFromTranscript } from './trajectory'
import {
  applyRunRetention,
  createWorker,
  sanitizeSnapshotForIpc,
  utf8JsonByteLength
} from './worker'

test('P0.1: classifier separates taskMode (code vs qa), improves taskType, and parses build/test signals', () => {
  // Existing code task types
  assert.equal(classifyTaskType('Fix crash in auth middleware'), 'bugfix')
  assert.equal(classifyTaskMode('Fix crash in auth middleware'), 'code')
  assert.equal(classifyTaskType('Tạo màn hình bảng giá và nút xuất CSV'), 'ui')
  assert.equal(classifyTaskType('Refactor duplicate helpers in worker.ts'), 'refactor')
  assert.equal(classifyTaskType('Viết unit test và review PR'), 'review')
  assert.equal(classifyTaskMode('Viết unit test và review PR'), 'code')
  assert.equal(classifyTaskType('Deploy docker nginx lên VPS'), 'ops')
  assert.equal(classifyTaskType('Add export CSV feature'), 'feature')

  // Q&A / read-only prompts mentioning bug/crash must NOT misclassify as bugfix or code
  assert.equal(classifyTaskType('Giải thích lỗi crash auth'), 'review')
  assert.equal(classifyTaskMode('Giải thích lỗi crash auth'), 'qa')
  assert.equal(classifyTaskType('Phân tích nguyên nhân race condition trong Redis'), 'review')
  assert.equal(classifyTaskMode('Phân tích nguyên nhân race condition trong Redis'), 'qa')
  assert.equal(classifyTaskMode('Review PR auth middleware (read-only)'), 'qa')
  assert.equal(classifyTaskMode('Tại sao token hết hạn sớm?'), 'qa')

  // Mixed prompt with explicit write verb stays code/bugfix
  assert.equal(classifyTaskType('Phân tích bug auth rồi sửa lỗi giúp tôi'), 'bugfix')
  assert.equal(classifyTaskMode('Phân tích bug auth rồi sửa lỗi giúp tôi'), 'code')

  // Actual diff or write tool overrides Q&A heuristic to code
  assert.equal(classifyTaskMode('Giải thích lỗi auth', { diffFiles: 2 }), 'code')
  assert.equal(classifyTaskMode('Giải thích lỗi auth', { hasWriteTool: true }), 'code')

  // Skills & rework
  assert.deepEqual(
    extractSkillsFromText(
      '/aiagent-test-crafting check C:\\skills\\code-unit-test\\SKILL.md and flow-onboard'
    ),
    ['code-unit-test', 'aiagent-test-crafting', 'flow-onboard']
  )
  assert.equal(isLikelyReworkPrompt('vẫn lỗi rồi, sửa lại giúp tôi'), true)
  assert.equal(isLikelyReworkPrompt('tiếp tục làm tính năng mới nhé'), false)

  // Expanded buildSignal + testSignal parsers across major ecosystems
  assert.equal(detectTestSignalFromLines(['ℹ pass 12', 'ℹ fail 0']), 'pass')
  assert.equal(detectTestSignalFromLines(['ℹ pass 10', 'ℹ fail 2']), 'fail')
  assert.deepEqual(
    detectVerificationSignals([
      'Found 0 errors. Watching for file changes.',
      '=== 12 passed in 0.45s ==='
    ]),
    { buildSignal: 'pass', testSignal: 'pass' }
  )
  assert.deepEqual(
    detectVerificationSignals([
      'src/app.ts(10,5): error TS2322: Type string is not assignable to number',
      '=== 1 failed, 5 passed in 0.80s ==='
    ]),
    { buildSignal: 'fail', testSignal: 'fail' }
  )
  assert.deepEqual(
    detectVerificationSignals(['ok github.com/acme/auth 0.14s']),
    { buildSignal: 'unknown', testSignal: 'pass' }
  )
  assert.deepEqual(
    detectVerificationSignals(['test result: ok. 7 passed; 0 failed; 0 ignored']),
    { buildSignal: 'unknown', testSignal: 'pass' }
  )
  assert.deepEqual(
    detectVerificationSignals(['orca-plugin.json: ok', '2 test file(s) passed (node).']),
    { buildSignal: 'pass', testSignal: 'pass' }
  )
  // Non-test command exit code must NOT trigger false testSignal='fail'
  assert.deepEqual(
    detectVerificationSignals(['grep foo bar.txt', 'Command exited with code 1']),
    { buildSignal: 'unknown', testSignal: 'unknown' }
  )

  const logs = extractCommandLogsFromLines(['noise', 'Found 0 errors.', 'ℹ pass 4', 'ℹ fail 0'])
  assert.ok(logs.includes('Found 0 errors.'))
  assert.ok(logs.includes('ℹ fail 0'))
})

test('P0.2: git diff helpers fix dirty-workspace bug and Anti-Tamper Detector catches test cheating', () => {
  assert.deepEqual(parseGitShortStat(' 3 files changed, 45 insertions(+), 12 deletions(-)'), {
    files: 3,
    insertions: 45,
    deletions: 12
  })

  // Dirty-workspace bug fix: 5 dirty files before & 5 after with 0 line delta -> 0 files changed!
  assert.deepEqual(
    computeDiffDeltaFromStats(
      { files: 5, insertions: 100, deletions: 20 },
      { files: 5, insertions: 100, deletions: 20 }
    ),
    { files: 0, insertions: 0, deletions: 0 }
  )
  assert.deepEqual(
    computeDiffDeltaFromStats(
      { files: 5, insertions: 100, deletions: 20 },
      { files: 5, insertions: 118, deletions: 20 }
    ),
    { files: 1, insertions: 18, deletions: 0 }
  )

  const porcelain = parseGitPorcelain('?? src/new.ts\n M src/worker.ts\nR  src/old.ts -> src/renamed.ts\n')
  assert.equal(porcelain.length, 3)
  assert.deepEqual(porcelain[0], { status: '??', path: 'src/new.ts', untracked: true })
  assert.equal(porcelain[2].path, 'src/renamed.ts')

  const numStat = parseGitNumStat('12\t3\tsrc/worker.ts\n-\t-\tassets/logo.png\n')
  assert.deepEqual(numStat.get('src/worker.ts'), { insertions: 12, deletions: 3 })
  assert.deepEqual(numStat.get('assets/logo.png'), { insertions: 0, deletions: 0 })

  const nameStatus = parseGitNameStatus('M\tsrc/worker.ts\nA\tsrc/gates.ts\n')
  assert.equal(nameStatus.length, 2)

  // Patch excerpt filters lockfiles/dist and prioritizes source/test files
  const rawPatch = [
    'diff --git a/package-lock.json b/package-lock.json\n+lockfile noise',
    'diff --git a/dist/bundle.min.js b/dist/bundle.min.js\n+minified',
    'diff --git a/src/auth.ts b/src/auth.ts\n+export const ok = true'
  ].join('\n')
  const excerpt = buildBoundedPatchExcerpt(rawPatch, [], 500)
  assert.ok(excerpt.includes('src/auth.ts'))
  assert.equal(excerpt.includes('package-lock.json'), false)
  assert.equal(excerpt.includes('bundle.min.js'), false)

  // Anti-Tamper Detector catches skipped tests, removed assertions, disabled checks, and test-only bugfixes
  const tamperPatch = [
    'diff --git a/src/auth.test.ts b/src/auth.test.ts',
    '+++ b/src/auth.test.ts',
    '-test("checks auth", () => {',
    '+test.skip("checks auth", () => {',
    '-  expect(res.ok).toBe(true)',
    '-  expect(res.code).toBe(200)',
    '+  // expect(res.ok).toBe(true)',
    '+  // @ts-ignore',
    '+})'
  ].join('\n')
  const flags = detectAntiTamperSignals(
    tamperPatch,
    [{ path: 'src/auth.test.ts', status: 'M' }],
    'bugfix'
  )
  const codes = new Set(flags.map((f) => f.code))
  assert.ok(codes.has('test_skipped'))
  assert.ok(codes.has('assertions_removed'))
  assert.ok(codes.has('checks_disabled'))
  assert.ok(codes.has('bugfix_test_only'))

  // Clean bugfix touching prod + test files triggers zero anti-tamper flags
  const cleanPatch = [
    'diff --git a/src/auth.ts b/src/auth.ts',
    '+++ b/src/auth.ts',
    '+if (!token) return false',
    'diff --git a/src/auth.test.ts b/src/auth.test.ts',
    '+++ b/src/auth.test.ts',
    '+assert.equal(verify(""), false)'
  ].join('\n')
  const cleanFlags = detectAntiTamperSignals(
    cleanPatch,
    [
      { path: 'src/auth.ts', status: 'M' },
      { path: 'src/auth.test.ts', status: 'M' }
    ],
    'bugfix'
  )
  assert.deepEqual(cleanFlags, [])
})

test('P0.3: computeAutoScore & applyUserVote enforce Hard Ceilings uniformly across heuristic, DeepEval, and votes', () => {
  const unverified = computeAutoScore({
    outcome: 'unconfirmed',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 10_000,
    totalTokens: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'unknown'
  })
  assert.equal(unverified.confidence, 'unverified')
  assert.equal(unverified.score, 3.0)

  const clean = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 120_000,
    totalTokens: 8_000,
    diffFiles: 2,
    diffInsertions: 40,
    diffDeletions: 15,
    testSignal: 'pass',
    taskMode: 'code'
  })
  assert.equal(clean.confidence, 'verified')
  assert.ok(clean.score >= 4.7)
  assert.equal(clean.ceilingApplied, null)

  // DeepEval 5.0★ with testSignal='fail' MUST be hard-capped at 2.5★ (not 4.2★)
  const failWithDeepEval = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles: 1,
    diffInsertions: 20,
    diffDeletions: 5,
    testSignal: 'fail',
    taskMode: 'code',
    deepEval: {
      score01: 1.0,
      stars: 5.0,
      reason: 'Looks great',
      metric: 'DeepEval 3D GEval',
      evaluatedAt: 1000
    }
  })
  assert.equal(failWithDeepEval.score, 2.5)
  assert.equal(failWithDeepEval.ceilingApplied?.cap, 2.5)
  assert.equal(applyUserVote(failWithDeepEval.score, 'up', failWithDeepEval.ceilingApplied?.cap), 2.5)

  // Anti-tamper caps at 2.0★ even with DeepEval 5.0★ + test pass + upvote
  const tampered = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles: 1,
    diffInsertions: 5,
    diffDeletions: 5,
    testSignal: 'pass',
    taskMode: 'code',
    antiTamperFlags: [
      { code: 'test_skipped', severity: 'high', message: 'Phát hiện bỏ qua test', file: 'a.test.ts' }
    ],
    deepEval: {
      score01: 1.0,
      stars: 5.0,
      reason: 'All tests passed',
      metric: 'DeepEval 3D GEval',
      evaluatedAt: 1000
    }
  })
  assert.equal(tampered.score, 2.0)
  assert.equal(applyUserVote(tampered.score, 'up', tampered.ceilingApplied?.cap), 2.0)

  // Non-failed diff=0 run with test pass & DeepEval 4.8★ is NOT falsely capped at 2.8★
  const zeroDiffNonFailed = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'pass',
    taskMode: 'code',
    deepEval: {
      score01: 0.95,
      stars: 4.8,
      reason: 'Good explanation',
      metric: 'DeepEval 3D GEval',
      evaluatedAt: 1000
    }
  })
  assert.ok(zeroDiffNonFailed.score >= 4.5)
  assert.equal(zeroDiffNonFailed.ceilingApplied, null)

  // Failed/reworked code run with diff=0 still caps at 2.8★
  const zeroDiffFailedCode = computeAutoScore({
    outcome: 'success',
    firstPass: false,
    reworkCount: 1,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'unknown',
    buildSignal: 'unknown',
    taskType: 'bugfix',
    taskMode: 'code'
  })
  assert.equal(zeroDiffFailedCode.score, 2.8)
  assert.equal(zeroDiffFailedCode.ceilingApplied?.cap, 2.8)

  // Same run in QA mode is NOT capped for diff=0 or missing test (real Tier-2 + Tier-3 combined)
  const qaDeepEval = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'unknown',
    taskType: 'review',
    taskMode: 'qa',
    deepEval: {
      score01: 0.95,
      stars: 4.8,
      reason: 'Giải thích chính xác từng dòng code.',
      metric: 'DeepEval 3D GEval',
      evaluatedAt: 1000
    }
  })
  assert.ok(qaDeepEval.score >= 4.6)
  assert.equal(qaDeepEval.ceilingApplied, null)
  assert.equal(qaDeepEval.breakdown.tier3Stars, 4.8)
  assert.ok((qaDeepEval.breakdown.tier2Stars ?? 0) >= 4.4)

  // Code run with diff but no build/test pass caps at 3.8★ (heuristic) and 4.2★ (DeepEval)
  const partialCode = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles: 2,
    diffInsertions: 30,
    diffDeletions: 5,
    testSignal: 'unknown',
    buildSignal: 'unknown',
    taskMode: 'code'
  })
  assert.equal(partialCode.score, 3.8)
  assert.equal(applyUserVote(partialCode.score, 'up', partialCode.ceilingApplied?.cap), 3.8)
})

test('P1.1 & P1.3: Unified Evidence Extractor parses Antigravity/Codex/Claude content blocks & Cross-Family Judge routes accurately', () => {
  // Claude Code content blocks JSONL
  const claudeJsonl = [
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Fix race condition in Redis lock and add tests' }]
      }
    }),
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
          { type: 'text', text: 'Running tests now...' }
        ]
      }
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', content: 'ℹ pass 14\nℹ fail 0', is_error: false }]
      }
    }),
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Đã sửa race condition và chạy 14 unit tests pass 100%.' }]
      }
    })
  ].join('\n')

  const claudeEv = extractEvidenceFromTranscript(claudeJsonl)
  assert.equal(claudeEv.originalPrompt, 'Fix race condition in Redis lock and add tests')
  assert.ok(claudeEv.commandLogs.includes('$ npm test'))
  assert.ok(claudeEv.commandLogs.includes('ℹ pass 14'))
  assert.ok(claudeEv.finalOutput.includes('14 unit tests pass 100%'))

  // Codex rollout JSONL
  const codexJsonl = [
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<environment_context>ignored</environment_context>' }]
      }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Refactor scoring ceiling logic' }]
      }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'shell',
        arguments: JSON.stringify({ command: 'orca plugin test .' })
      }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        output: '2 test file(s) passed (node).'
      }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Hoàn tất refactor và xác nhận test pass.' }]
      }
    })
  ].join('\n')

  const codexEv = extractEvidenceFromTranscript(codexJsonl)
  assert.equal(codexEv.originalPrompt, 'Refactor scoring ceiling logic')
  assert.ok(codexEv.commandLogs.includes('orca plugin test .'))
  assert.ok(codexEv.finalOutput.includes('Hoàn tất refactor'))

  // Evidence packet assembly
  const fakeRun: EvaluatedRun = {
    id: 'r_ev',
    sessionId: null,
    terminalId: null,
    agent: 'codex',
    workspaceId: null,
    workspaceName: 'Repo',
    title: 'Short title',
    fullPrompt: 'Full prompt with exact acceptance criteria',
    taskType: 'refactor',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 2,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles: 1,
    diffInsertions: 10,
    diffDeletions: 4,
    testSignal: 'pass',
    buildSignal: 'pass',
    diffPatchExcerpt: 'diff --git a/src/a.ts b/src/a.ts\n+const x = 1',
    changedFiles: ['src/a.ts'],
    commandLogs: 'Found 0 errors.',
    autoScore: 4.5,
    finalScore: 4.5,
    userVote: null,
    reasons: [],
    startedAt: 1000,
    finishedAt: 61_000
  }
  const packet = buildEvidencePacketForRun(fakeRun, codexEv)
  assert.equal(packet.fullPrompt, 'Full prompt with exact acceptance criteria')
  assert.ok(packet.diffPatch.includes('src/a.ts'))
  assert.ok(packet.commandLogs.includes('Found 0 errors.'))
  assert.ok(packet.commandLogs.includes('orca plugin test .'))

  // Cross-Family CLI Judge routing (Auto mode)
  const all3 = ['agy', 'claude', 'codex'] as const
  const forCodex = selectCliJudge('codex', all3, 'auto')
  assert.equal(forCodex.ok, true)
  if (forCodex.ok) {
    assert.equal(forCodex.cli, 'claude')
    assert.equal(forCodex.crossFamily, true)
    assert.equal(forCodex.singleCliFallback, false)
    assert.equal(forCodex.biasWarning, null)
  }

  const forAntigravity = selectCliJudge('antigravity', ['agy', 'codex'], 'auto')
  assert.equal(forAntigravity.ok, true)
  if (forAntigravity.ok) {
    assert.equal(forAntigravity.cli, 'codex')
    assert.equal(forAntigravity.crossFamily, true)
    assert.equal(forAntigravity.biasWarning, null)
  }

  const forClaude = selectCliJudge('claude', ['claude', 'agy'], 'auto')
  assert.equal(forClaude.ok, true)
  if (forClaude.ok) {
    assert.equal(forClaude.cli, 'agy')
    assert.equal(forClaude.crossFamily, true)
    assert.equal(forClaude.biasWarning, null)
  }

  // Single-CLI graceful fallback emits mild biasWarning and NEVER blocks
  const singleCodex = selectCliJudge('codex', ['codex'], 'auto')
  assert.equal(singleCodex.ok, true)
  if (singleCodex.ok) {
    assert.equal(singleCodex.cli, 'codex')
    assert.equal(singleCodex.crossFamily, false)
    assert.equal(singleCodex.singleCliFallback, true)
    assert.ok(singleCodex.biasWarning && singleCodex.biasWarning.includes('cùng họ'))
  }
})

test('worker tracks hooks, fixes firstPass on failure, enforces hard ceilings, overrides taskMode, and routes Cross-Family CLI Judge', async () => {
  let clock = 1_000_000
  let diffState = { files: 0, insertions: 0, deletions: 0 }
  const cliJudgeCalls: {
    agent: string
    cli: string
    crossFamily?: boolean
    singleCliFallback?: boolean
  }[] = []

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws_1',
            kind: 'worktree',
            name: 'DemoRepo',
            path: 'D:\\repos\\demo',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'terminal.read': {
        lines: ['Found 0 errors.', 'Running unit tests...', 'ℹ pass 14', 'ℹ fail 0'],
        truncated: false
      },
      'agent.listSessions': {
        sessions: [
          {
            sessionId: 'sess_live_1',
            agent: 'claude',
            title: 'Fix auth bug',
            workspaceId: 'ws_1',
            hostId: 'local',
            branch: 'main',
            createdAt: 1_000_000,
            updatedAt: 1_120_000,
            messageCount: 6,
            totalTokens: 12_000,
            running: false
          },
          {
            sessionId: 'sess_hist_2',
            agent: 'codex',
            title: 'Refactor repository layer',
            workspaceId: 'ws_1',
            hostId: 'local',
            branch: 'main',
            createdAt: 900_000,
            updatedAt: 990_000,
            messageCount: 4,
            totalTokens: 6_500,
            running: false
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        now: () => clock,
        readDiffStats: async () => diffState,
        detectCliJudges: async () => ({
          availableClis: ['agy', 'claude', 'codex'],
          cliStatuses: [
            { cli: 'agy', available: true, version: '1.6.4' },
            { cli: 'claude', available: true, version: '2.1.358' },
            { cli: 'codex', available: true, version: '0.180.0' }
          ]
        }),
        runCliJudge: async (params): Promise<DeepEvalResult> => {
          cliJudgeCalls.push({
            agent: params.run.agent,
            cli: params.cli,
            crossFamily: params.crossFamily,
            singleCliFallback: params.singleCliFallback
          })
          return {
            score01: 0.9,
            stars: 4.6,
            reason: 'Hoàn thành chính xác và có kiểm tra code.',
            metric: `CLI Judge 3D (${params.cli})`,
            evaluatedAt: clock,
            judgeCli: params.cli,
            judgeProvider: params.cli,
            judgeModel: `${params.cli} CLI`,
            crossFamily: params.crossFamily,
            singleCliFallback: params.singleCliFallback,
            biasWarning: params.biasWarning ?? null,
            dimensions: {
              taskCompletion: {
                score01: 0.92,
                reason: 'Đáp ứng đủ yêu cầu',
                evidences: ['Sửa repository layer sạch sẽ'],
                redFlags: []
              },
              groundedClaims: {
                score01: 0.9,
                reason: 'Tuyên bố khớp log',
                evidences: ['Log test pass'],
                redFlags: []
              },
              diffHygiene: {
                score01: 0.88,
                reason: 'Diff gọn',
                evidences: [],
                redFlags: []
              }
            }
          }
        }
      })
    },
    { host }
  )

  // 1. Prompt hook passes through without blocking and records task + fullPrompt + skill.
  const hookDecision = await worker.hooks.fire('agent.prompt.before', {
    agent: 'claude',
    terminalId: 'term_1',
    prompt: 'Fix auth bug using /aiagent-test-crafting',
    inputKind: 'driving'
  })
  assert.equal(hookDecision.kind, 'continue')

  // 2. Tool hook observes SKILL.md read.
  await worker.hooks.fire('agent.tool.after', {
    agent: 'claude',
    workspaceId: 'ws_1',
    terminalId: 'term_1',
    tool: 'read_file',
    input: { Path: 'C:\\skills\\code-unit-test\\SKILL.md' }
  })

  // 3. Agent finishes 2 minutes later with git diff + build/test pass.
  clock += 120_000
  diffState = { files: 2, insertions: 35, deletions: 10 }
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws_1',
    paneKey: 'pane_1',
    terminalId: 'term_1',
    state: 'done',
    receivedAt: clock,
    sessionId: 'sess_live_1',
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: clock }
  })

  let snap = await worker.request('eval.getSnapshot')
  assert.deepEqual(worker.refusals, [])
  assert.equal(host.callsOf('agent.listSessions').length, 1)
  assert.equal(snap.totalRuns, 1)
  assert.equal(snap.runs[0].agent, 'claude')
  assert.equal(snap.runs[0].taskType, 'bugfix')
  assert.equal(snap.runs[0].taskMode, 'code')
  assert.equal(snap.runs[0].buildSignal, 'pass')
  assert.equal(snap.runs[0].testSignal, 'pass')
  assert.equal(snap.runs[0].totalTokens, 12_000)
  // Heavy raw prompt/logs stay in local storage, not embedded in IPC snapshot
  const persistedRuns = host.data().storage['eval.runs.v1'] as EvaluatedRun[]
  assert.ok(persistedRuns[0].fullPrompt?.includes('Fix auth bug'))
  assert.ok(persistedRuns[0].commandLogs?.includes('Found 0 errors.'))
  assert.equal(snap.runs[0].fullPrompt, undefined)
  assert.equal(snap.runs[0].commandLogs, undefined)
  assert.equal(snap.runs[0].hasPersistedEvidence, true)
  assert.deepEqual(snap.runs[0].skillsUsed.sort(), ['aiagent-test-crafting', 'code-unit-test'])
  const firstScore = snap.runs[0].finalScore

  // 4. Rework prompt within 10 minutes marks previous run as non-first-pass and reduces score.
  clock += 60_000
  await worker.hooks.fire('agent.prompt.before', {
    agent: 'claude',
    terminalId: 'term_1',
    prompt: 'vẫn lỗi rồi, sửa lại giúp tôi',
    inputKind: 'driving'
  })

  snap = await worker.request('eval.getSnapshot')
  const updatedRun = snap.runs.find((r) => r.sessionId === 'sess_live_1')!
  assert.equal(updatedRun.firstPass, false)
  assert.equal(updatedRun.reworkCount, 1)
  assert.ok(updatedRun.finalScore < firstScore)

  // 5. User thumb-up adjusts finalScore while keeping autoScore intact.
  snap = await worker.request('eval.voteRun', { runId: updatedRun.id, vote: 'up' })
  assert.equal(snap.runs.find((r) => r.id === updatedRun.id)?.userVote, 'up')

  // 6. P0.3 bugfix check: failed run MUST have firstPass=false and stay <= 2.5★ even after upvote!
  clock += 30_000
  await worker.hooks.fire('agent.prompt.before', {
    agent: 'codex',
    terminalId: 'term_fail',
    prompt: 'Implement billing webhook handler',
    inputKind: 'driving'
  })
  clock += 60_000
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws_1',
    paneKey: 'pane_fail',
    terminalId: 'term_fail',
    state: 'done',
    receivedAt: clock,
    sessionId: 'sess_fail_1',
    mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: clock }
  })
  snap = await worker.request('eval.getSnapshot')
  const failedRun = snap.runs.find((r) => r.sessionId === 'sess_fail_1')!
  assert.equal(failedRun.firstPass, false)
  assert.ok(failedRun.finalScore <= 2.5)
  snap = await worker.request('eval.voteRun', { runId: failedRun.id, vote: 'up' })
  assert.ok(snap.runs.find((r) => r.id === failedRun.id)!.finalScore <= 2.5)

  // 7. Sync historical sessions imports codex run as unverified (3.0★) without inflating leaderboard.
  snap = await worker.request('eval.syncSessions')
  const codexRun = snap.runs.find((r) => r.sessionId === 'sess_hist_2')!
  assert.equal(codexRun.confidence, 'unverified')
  assert.equal(codexRun.finalScore, 3.0)

  // 8. Save Judge mode (auto) -> zero secrets touched, CLI probe ready, codex routes to claude (Cross-Family)!
  snap = await worker.request('eval.saveDeepEvalConfig', { judgeMode: 'auto' })
  assert.equal(snap.deepEvalStatus?.ready, true)
  assert.equal(snap.deepEvalStatus?.judgeMode, 'auto')
  assert.deepEqual(snap.deepEvalStatus?.availableClis, ['agy', 'claude', 'codex'])
  assert.equal(Object.keys(host.data().secrets).length, 0)

  // Run CLI Judge on codexRun -> routed to claude (crossFamily: true), capped at 4.2★ because code run has no build/test pass!
  snap = await worker.request('eval.runDeepEval', { runId: codexRun.id })
  const auditedCodex = snap.runs.find((r) => r.id === codexRun.id)!
  assert.equal(auditedCodex.confidence, 'verified')
  assert.equal(auditedCodex.deepEval?.judgeCli, 'claude')
  assert.equal(auditedCodex.deepEval?.crossFamily, true)
  assert.equal(auditedCodex.deepEval?.stars, 4.6)
  assert.equal(auditedCodex.finalScore, 4.2)
  assert.equal(cliJudgeCalls[0]?.cli, 'claude')
  assert.equal(cliJudgeCalls[0]?.crossFamily, true)

  // 9. Override taskMode from 'code' -> 'qa' lifts the code build/test ceiling above 4.2★!
  snap = await worker.request('eval.overrideTaskMode', { runId: codexRun.id, taskMode: 'qa' })
  const qaCodex = snap.runs.find((r) => r.id === codexRun.id)!
  assert.equal(qaCodex.taskMode, 'qa')
  assert.ok(qaCodex.finalScore > 4.2)

  // 10. P3.1: Downvote with quick reason tags persists userFeedback + Calibration Store, and injects into next DeepEval!
  const claudeRun = snap.runs.find((r) => r.sessionId === 'sess_live_1')!
  snap = await worker.request('eval.voteRun', {
    runId: claudeRun.id,
    vote: 'down',
    tags: ['ungrounded_claim', 'broke_tests'],
    note: 'Tuyên bố pass nhưng thiếu test biên'
  })
  const votedClaude = snap.runs.find((r) => r.id === claudeRun.id)!
  assert.deepEqual(votedClaude.userFeedback?.tags, ['ungrounded_claim', 'broke_tests'])
  assert.ok((snap.alignment?.sampleCount ?? 0) >= 1)
  assert.ok((snap.alignment?.calibrationCaseCount ?? 0) >= 1)
  const storedCalibration = host.data().storage['eval.calibration.v1'] as CalibrationCase[]
  assert.ok(Array.isArray(storedCalibration) && storedCalibration.length >= 1)

  await worker.deactivate()
})

test('P2.1: Trajectory Analyzer detects oscillation A-B-A-B, repeated errors, edit-without-read, edit-after-verify, offline transcripts, and conservative rework', () => {
  // Valid distinct file reads produce zero loops & 100% tool success rate
  const cleanReads = analyzeTrajectory([
    classifyToolEvent({ tool: 'read_file', input: { Path: 'src/a.ts' }, output: 'ok', ts: 1 }),
    classifyToolEvent({ tool: 'read_file', input: { Path: 'src/b.ts' }, output: 'ok', ts: 2 }),
    classifyToolEvent({ tool: 'read_file', input: { Path: 'src/c.ts' }, output: 'ok', ts: 3 }),
    classifyToolEvent({ tool: 'read_file', input: { Path: 'src/d.ts' }, output: 'ok', ts: 4 })
  ])
  assert.equal(cleanReads.errorLoopCount, 0)
  assert.equal(cleanReads.toolSuccessRate, 1)
  assert.equal(cleanReads.editedWithoutReadCount, 0)
  assert.equal(cleanReads.editedAfterLastVerify, false)

  // Oscillation A->B->A->B + repeated errorSignature + edit-without-read + edit-after-verify
  const chaotic = analyzeTrajectory([
    classifyToolEvent({ tool: 'edit_file', input: { Path: 'src/auth.ts' }, output: 'ok', ts: 1 }),
    classifyToolEvent({
      tool: 'run_command',
      input: { CommandLine: 'npm test' },
      output: 'AssertionError: expected 200 to equal 401',
      ts: 2
    }),
    classifyToolEvent({ tool: 'edit_file', input: { Path: 'src/auth.ts' }, output: 'ok', ts: 3 }),
    classifyToolEvent({
      tool: 'run_command',
      input: { CommandLine: 'npm test' },
      output: 'AssertionError: expected 200 to equal 401',
      ts: 4
    }),
    classifyToolEvent({ tool: 'edit_file', input: { Path: 'src/auth.ts' }, output: 'ok', ts: 5 })
  ])
  assert.equal(chaotic.totalToolCalls, 5)
  assert.equal(chaotic.failedToolCalls, 2)
  assert.equal(chaotic.toolSuccessRate, 0.6)
  assert.ok(chaotic.oscillationLoopCount >= 1)
  assert.ok(chaotic.repeatedErrorCount >= 1)
  assert.ok(chaotic.errorLoopCount >= 1)
  assert.equal(chaotic.editedWithoutReadCount, 1)
  assert.equal(chaotic.editedAfterLastVerify, true)

  // Offline trajectory extraction from Claude Code JSONL
  const claudeTrace = [
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/x.ts' } }] }
    }),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'export const x = 1', is_error: false }] }
    }),
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/x.ts' } }] }
    }),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'updated', is_error: false }] }
    }),
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pytest' } }] }
    }),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'FAILED tests/test_x.py::test_a', is_error: true }] }
    })
  ].join('\n')
  const offline = extractTrajectoryFromTranscript(claudeTrace)
  assert.equal(offline.totalToolCalls, 3)
  assert.equal(offline.failedToolCalls, 1)
  assert.equal(offline.editedWithoutReadCount, 0)
  assert.equal(offline.editedAfterLastVerify, false)

  // Improved rework detection avoids false positives on new tasks
  assert.equal(isLikelyReworkPrompt('vẫn lỗi rồi, sửa lại giúp tôi'), true)
  assert.equal(isLikelyReworkPrompt('still failing after your edit'), true)
  assert.equal(isLikelyReworkPrompt('giờ fix lỗi khác ở trang login giúp tôi'), false)
  assert.equal(isLikelyReworkPrompt('now fix another bug in billing'), false)
})

test('P2.2: Token-to-Outcome Efficiency rewards concise bugfixes, penalizes bloat/waste, and preserves real Tier-2 breakdown with DeepEval', () => {
  // Concise 2-line bugfix using 30k tokens (<= 40k bugfix baseline) is NOT penalized by tiny diffLines
  const conciseBugfix = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 120_000,
    totalTokens: 30_000,
    diffFiles: 1,
    diffInsertions: 2,
    diffDeletions: 1,
    testSignal: 'pass',
    taskType: 'bugfix',
    taskMode: 'code'
  })
  assert.ok(conciseBugfix.breakdown.tokenPts >= 17)
  assert.equal(conciseBugfix.breakdown.tokenBaseline, 40_000)

  // Bloated 300-line feature using 210k tokens (> 2.4x of 80k baseline) is NOT rewarded
  const bloatedFeature = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 120_000,
    totalTokens: 210_000,
    diffFiles: 4,
    diffInsertions: 300,
    diffDeletions: 10,
    testSignal: 'pass',
    taskType: 'feature',
    taskMode: 'code'
  })
  assert.ok(bloatedFeature.breakdown.tokenPts <= 5)

  // Workspace historical median overrides default baseline when >= 5 runs exist
  const makeRun = (id: string, tokens: number): EvaluatedRun => ({
    id,
    sessionId: null,
    terminalId: null,
    agent: 'claude',
    workspaceId: null,
    workspaceName: 'Repo',
    title: 'Fix',
    taskType: 'bugfix',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 2,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: tokens,
    diffFiles: 1,
    diffInsertions: 5,
    diffDeletions: 2,
    testSignal: 'pass',
    autoScore: 4.5,
    finalScore: 4.5,
    userVote: null,
    reasons: [],
    startedAt: 1000,
    finishedAt: 61_000
  })
  const medians = computeWorkspaceTokenMedians([
    makeRun('1', 10_000),
    makeRun('2', 20_000),
    makeRun('3', 25_000),
    makeRun('4', 30_000),
    makeRun('5', 90_000)
  ])
  assert.equal(medians.get('code:bugfix'), 25_000)

  // Real Tier-2 breakdown is preserved when DeepEval is present (no fake interpolation!)
  const withDeepEval = computeAutoScore({
    outcome: 'success',
    firstPass: false,
    reworkCount: 1,
    blockedCount: 0,
    loopCount: 1,
    durationMs: 1_200_000,
    totalTokens: 150_000,
    diffFiles: 1,
    diffInsertions: 10,
    diffDeletions: 5,
    testSignal: 'pass',
    taskType: 'bugfix',
    taskMode: 'code',
    deepEval: {
      score01: 0.95,
      stars: 4.8,
      reason: 'Good final result',
      metric: 'DeepEval 3D GEval',
      evaluatedAt: 1000
    }
  })
  assert.equal(withDeepEval.breakdown.tier3Stars, 4.8)
  assert.ok((withDeepEval.breakdown.tier2Stars ?? 5) < 4.0)
  assert.equal(withDeepEval.breakdown.speedPts, 6)
  assert.ok(withDeepEval.score < 4.8)
})

test('P3.1: Calibration store extracts divergence cases, injects few-shot examples, and computes Judge-User Alignment + bounded offset', async () => {
  const makeVotedRun = (
    idx: number,
    autoScore: number,
    vote: 'up' | 'down',
    withDeepEval = true
  ): EvaluatedRun => ({
    id: `cal_run_${idx}`,
    sessionId: null,
    terminalId: null,
    agent: 'codex',
    workspaceId: null,
    workspaceName: 'Repo',
    title: `Bugfix task #${idx}`,
    taskType: 'bugfix',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 3,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 20_000,
    diffFiles: 1,
    diffInsertions: 10,
    diffDeletions: 3,
    testSignal: 'pass',
    autoScore,
    finalScore: autoScore,
    confidence: 'verified',
    userVote: vote,
    userFeedback: {
      vote,
      tags: vote === 'down' ? ['ungrounded_claim'] : [],
      votedAt: 1000 + idx
    },
    ...(withDeepEval
      ? {
          deepEval: {
            score01: (autoScore - 1) / 4,
            stars: autoScore,
            reason: 'Judge note',
            metric: 'DeepEval 3D GEval',
            evaluatedAt: 1000
          }
        }
      : {}),
    reasons: [],
    startedAt: 1000,
    finishedAt: 61_000 + idx
  })

  // 10 runs where Judge scored 4.4★ but user voted 'down' -> alignment=0%, bounded offset=-0.4★
  const runs = Array.from({ length: 10 }, (_, i) => makeVotedRun(i, 4.4, 'down'))
  const cases = extractCalibrationCases(runs, 8)
  assert.equal(cases.length, 8)
  assert.ok(cases[0].summary.includes('Bịa/chưa kiểm chứng'))

  const picked = selectCalibrationExamplesForRun(
    cases,
    { runId: 'cal_run_0', taskType: 'bugfix', taskMode: 'code' },
    3
  )
  assert.equal(picked.length, 3)
  assert.equal(picked.some((p) => p.runId === 'cal_run_0'), false)

  const metrics = computeJudgeAlignmentMetrics(runs, cases.length)
  assert.equal(metrics.sampleCount, 10)
  assert.equal(metrics.agreementRate, 0)
  assert.equal(metrics.mae, 2.4)
  assert.equal(metrics.offsetsByTask?.bugfix, -0.4)

  // Below 10 votes, offsetsByTask must NOT be activated
  const smallMetrics = computeJudgeAlignmentMetrics(runs.slice(0, 5), 5)
  assert.equal(smallMetrics.offsetsByTask, undefined)

  // Verify worker injects calibration examples into runCliJudge without any API key or secrets
  let capturedExamples: readonly CalibrationCase[] | undefined
  const host = mockHost({
    storage: {
      'eval.runs.v1': runs.slice(0, 2),
      'eval.calibration.v1': cases.slice(0, 3)
    }
  })
  const worker = await mountWorker(
    {
      default: createWorker({
        detectCliJudges: async () => ({
          availableClis: ['agy', 'codex'],
          cliStatuses: [
            { cli: 'agy', available: true, version: '1.6.4' },
            { cli: 'claude', available: false, version: null },
            { cli: 'codex', available: true, version: '0.180.0' }
          ]
        }),
        runCliJudge: async (params) => {
          capturedExamples = params.calibrationExamples
          return {
            score01: 0.75,
            stars: 4.0,
            reason: 'Calibrated judge result',
            metric: `CLI Judge 3D (${params.cli})`,
            evaluatedAt: 2000
          }
        }
      })
    },
    { host }
  )

  await worker.request('eval.runDeepEval', { runId: 'cal_run_0' })
  assert.ok(capturedExamples && capturedExamples.length >= 1)
  assert.equal(capturedExamples.some((c) => c.runId === 'cal_run_0'), false)
  await worker.deactivate()
})

test('Empirical regression guards: Antigravity schema, Codex developer-skill filtering, hollow-run leaderboard impact, and test-first patch priority', () => {
  // 1. Real Antigravity transcript schema (USER_INPUT, PLANNER_RESPONSE tool_calls, GENERIC exit_code, SYSTEM_MESSAGE)
  const agyJsonl = [
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nFix null check in auth.ts and run tests\n</USER_REQUEST>'
    }),
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: 'Available skills: C:\\skills\\aiagent-flow\\SKILL.md C:\\skills\\fake-system-skill\\SKILL.md'
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: '"C:\\\\repo\\\\src\\\\auth.ts"' } },
        { name: 'edit_file', args: { Path: '"C:\\\\repo\\\\src\\\\auth.ts"' } }
      ]
    }),
    JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'export function verify() {}' }),
    JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Made 1 replacement' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }]
    }),
    JSON.stringify({
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 1,
      content: 'Command exited with code 1.\nAssertionError: expected false to equal true'
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      content: 'Đã sửa auth.ts nhưng test vẫn báo AssertionError.'
    })
  ].join('\n')

  const agyEv = extractEvidenceFromTranscript(agyJsonl)
  assert.equal(agyEv.originalPrompt, 'Fix null check in auth.ts and run tests')
  assert.ok(agyEv.finalOutput.includes('AssertionError'))
  assert.ok(agyEv.commandLogs.includes('$ npm test'))
  assert.equal(agyEv.conversationExcerpt.trimStart().startsWith('{'), false)
  assert.deepEqual(agyEv.detectedSkills, [])

  const agyTraj = extractTrajectoryFromTranscript(agyJsonl)
  assert.equal(agyTraj.totalToolCalls, 3)
  assert.equal(agyTraj.successfulToolCalls, 2)
  assert.equal(agyTraj.failedToolCalls, 1)
  assert.equal(agyTraj.editedWithoutReadCount, 0)
  assert.equal(agyTraj.editedAfterLastVerify, false)

  // 2. Codex developer system prompt skills must NOT pollute detectedSkills
  const codexWithDevSkills = [
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'Catalog: /home/skills/pdf/SKILL.md /home/skills/desktop-review/SKILL.md' }]
      }
    }),
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Read C:\\skills\\aiagent-test-crafting\\SKILL.md please' }]
      }
    })
  ].join('\n')
  assert.deepEqual(extractSkillsFromTranscript(codexWithDevSkills), ['aiagent-test-crafting'])

  // 3. Reworked/incomplete 0-diff code runs (2.8★) count toward agent leaderboard average (confidence='partial')
  const hollow = computeAutoScore({
    outcome: 'success',
    firstPass: false,
    reworkCount: 1,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 10_000,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'unknown',
    buildSignal: 'unknown',
    taskType: 'bugfix',
    taskMode: 'code'
  })
  assert.equal(hollow.score, 2.8)
  assert.equal(hollow.confidence, 'partial')

  const goodRun: EvaluatedRun = {
    id: 'good_lb',
    sessionId: null,
    terminalId: 't1',
    agent: 'codex',
    workspaceId: null,
    workspaceName: 'Repo',
    title: 'Real fix',
    taskType: 'bugfix',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 4,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 15_000,
    diffFiles: 2,
    diffInsertions: 30,
    diffDeletions: 5,
    testSignal: 'pass',
    buildSignal: 'pass',
    autoScore: 4.9,
    finalScore: 4.9,
    confidence: 'verified',
    userVote: null,
    reasons: [],
    startedAt: 1,
    finishedAt: 100
  }
  const hollowRun: EvaluatedRun = {
    ...goodRun,
    id: 'hollow_lb',
    title: 'Hollow fix',
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'unknown',
    buildSignal: 'unknown',
    autoScore: hollow.score,
    finalScore: hollow.score,
    confidence: hollow.confidence,
    ceilingApplied: hollow.ceilingApplied,
    finishedAt: 200
  }
  const snap = buildEvalSnapshot([goodRun, hollowRun], { lastSyncedAt: null, lastNotice: null })
  assert.ok((snap.matrix[0]?.overallStars ?? 5) < 4.0)

  // 4. Test files sort ahead of source files in patch excerpt so test.skip isn't hidden past 6000 chars
  const bigSrc =
    'diff --git a/src/big.ts b/src/big.ts\n+++ b/src/big.ts\n' +
    '+const filler = "0123456789abcdefghijklmnopqrstuvwxyz0123456789"\n'.repeat(150)
  const lateTest =
    'diff --git a/src/z_late.test.ts b/src/z_late.test.ts\n+++ b/src/z_late.test.ts\n+test.skip("hidden", () => {})'
  const excerpt = buildBoundedPatchExcerpt(`${bigSrc}\n${lateTest}`, [], 6000)
  const flags = detectAntiTamperSignals(
    excerpt,
    [{ path: 'src/big.ts' }, { path: 'src/z_late.test.ts' }],
    'feature'
  )
  assert.ok(flags.some((f) => f.code === 'test_skipped'))
})

test('Audit Fix 1: Antigravity/Codex/Claude transcript token extraction recovers totalTokens and computes non-null tokenDeltaPct', async () => {
  // Antigravity PLANNER_RESPONSE sums input_tokens + cache_read_tokens + output_tokens and deduplicates step_index
  const agyTokenJsonl = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      input_tokens: 27_740,
      cache_read_tokens: 0,
      output_tokens: 695
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      input_tokens: 27_740,
      cache_read_tokens: 0,
      output_tokens: 695
    }),
    JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      input_tokens: 3_341,
      cache_read_tokens: 25_753,
      output_tokens: 170
    })
  ].join('\n')
  assert.equal(extractTokensFromTranscript(agyTokenJsonl), 27_740 + 695 + 3_341 + 25_753 + 170)

  // Codex token_count takes max cumulative total_tokens (never double-sums)
  const codexTokenJsonl = [
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 100_000, output_tokens: 1_500, total_tokens: 101_500 } }
      }
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 250_000, output_tokens: 4_000, total_tokens: 254_000 } }
      }
    })
  ].join('\n')
  assert.equal(extractTokensFromTranscript(codexTokenJsonl), 254_000)

  // Claude message.usage sums unique message IDs
  const claudeTokenJsonl = [
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg_1',
        usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 500, output_tokens: 400 }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg_1',
        usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 500, output_tokens: 400 }
      }
    })
  ].join('\n')
  assert.equal(extractTokensFromTranscript(claudeTokenJsonl), 10_900)

  // Worker sync recovers totalTokens for Antigravity runs with sess.totalTokens=0 so tokenDeltaPct is non-null
  const host = mockHost({
    results: {
      'agent.listSessions': {
        sessions: [
          {
            sessionId: 'agy_tok_with_skill',
            agent: 'antigravity',
            title: 'Implement cache guard',
            workspaceId: null,
            hostId: 'local',
            branch: 'main',
            createdAt: 100_000,
            updatedAt: 220_000,
            messageCount: 8,
            totalTokens: 0,
            running: false
          },
          {
            sessionId: 'agy_tok_baseline',
            agent: 'antigravity',
            title: 'Fix typo in docs',
            workspaceId: null,
            hostId: 'local',
            branch: 'main',
            createdAt: 300_000,
            updatedAt: 360_000,
            messageCount: 4,
            totalTokens: 0,
            running: false
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        readSessionTelemetry: (sid) =>
          sid === 'agy_tok_with_skill'
            ? {
                skills: ['aiagent-flow'],
                totalTokens: 120_000,
                buildSignal: 'pass',
                testSignal: 'pass',
                commandLogs: '2 test file(s) passed (node).'
              }
            : {
                skills: [],
                totalTokens: 100_000,
                buildSignal: 'pass',
                testSignal: 'pass',
                commandLogs: '2 test file(s) passed (node).'
              }
      })
    },
    { host }
  )

  const snap = await worker.request('eval.syncSessions')
  const skillRun = snap.runs.find((r) => r.sessionId === 'agy_tok_with_skill')!
  assert.equal(skillRun.totalTokens, 120_000)
  const skillRow = snap.skills.find((s) => s.skill === 'aiagent-flow')!
  assert.equal(skillRow.avgTokensWithSkill, 120_000)
  assert.equal(skillRow.baselineTokens, 100_000)
  assert.equal(skillRow.tokenDeltaPct, 20)

  await worker.deactivate()
})

test('Audit Fix 2: Codex skill extractor captures real skill reads/invocations while blocking developer, world_state, compacted, and edit payloads', () => {
  const codexRollout = [
    // System / developer catalog -> MUST be ignored
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [
          {
            type: 'input_text',
            text: '<skills_instructions>\n- pdf: C:/skills/pdf/SKILL.md\n- generate-audio: C:/skills/generate-audio/SKILL.md\n</skills_instructions>'
          }
        ]
      }
    }),
    // world_state host_skills -> MUST be ignored
    JSON.stringify({
      type: 'world_state',
      payload: {
        full: true,
        state: { host_skills: { body: 'C:/skills/video-understanding/SKILL.md' } }
      }
    }),
    // compacted replacement_history embedding developer skill catalog -> MUST be ignored
    JSON.stringify({
      type: 'compacted',
      payload: {
        message: '',
        replacement_history: [
          {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: 'Catalog: C:/skills/visualize/SKILL.md C:/skills/presentations/SKILL.md' }]
          }
        ]
      }
    }),
    // Real user prompt using $skill and /skill, plus PowerShell vars ($snap, $env) that must NOT match
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: 'Run $orca-cli and /aiagent-review, then inspect $snap and $env in PowerShell'
          }
        ]
      }
    }),
    // Real Codex custom_tool_call `exec` reading SKILL.md via PowerShell Get-Content
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        name: 'exec',
        input: 'text(await tools.exec_command({cmd:"Get-Content C:/Users/dev/.codex/plugins/cache/tdq/skills/tdq-intake/SKILL.md"}))'
      }
    }),
    // Real Codex event_msg CommandExecution reading another SKILL.md
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          command: ['pwsh.exe', '-Command', "Get-Content 'C:\\skills\\aiagent-test-crafting\\SKILL.md'"],
          exit_code: 0,
          aggregated_output: '---'
        }
      }
    }),
    // apply_patch editing a test file that mentions a skill path -> MUST NOT count as skill usage
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        name: 'apply_patch',
        input: '+ const sample = "C:\\\\skills\\\\code-unit-test\\\\SKILL.md"'
      }
    })
  ].join('\n')

  const extracted = extractSkillsFromTranscript(codexRollout).sort()
  assert.deepEqual(extracted, ['aiagent-review', 'aiagent-test-crafting', 'orca-cli', 'tdq-intake'])
})

test('Audit Fix 3: Transcript verification extractor captures Antigravity/Codex pass/fail signals, updates firstPassRate, and unlocks skill verdicts', async () => {
  // 1. Antigravity: read_file of worker.test.ts must NOT cause false signal; later background task pass overrides earlier fail
  const agyVerifyJsonl = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: { Path: '"C:\\\\repo\\\\src\\\\worker.test.ts"' } }]
    }),
    JSON.stringify({
      type: 'GENERIC',
      content: "assert.equal(detectTestSignalFromLines(['ℹ fail 2']), 'fail')\nerror TS2322: fixture"
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npx tsc -p tsconfig.json --noEmit && orca plugin test ."' } }]
    }),
    JSON.stringify({
      type: 'GENERIC',
      content: 'Tool is running as a background task with task id: sess_1/task-38'
    }),
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: 'Task id "sess_1/task-38" finished with result:\nCommand exited with code 1.\n\nCommand output:\nℹ pass 3\nℹ fail 1'
    }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: '"npx tsc -p tsconfig.json --noEmit && orca plugin test ."' } }]
    }),
    JSON.stringify({
      type: 'GENERIC',
      content: 'Tool is running as a background task with task id: sess_1/task-44'
    }),
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: 'Task id "sess_1/task-44" finished with result:\nCommand exited with code 0.\n\nCommand output:\nℹ pass 4\nℹ fail 0\n2 test file(s) passed (node).'
    })
  ].join('\n')

  const agySignals = extractVerificationSignalsFromTranscript(agyVerifyJsonl)
  assert.equal(agySignals.testSignal, 'pass')
  assert.equal(agySignals.buildSignal, 'pass')
  assert.ok(agySignals.commandLogs.includes('2 test file(s) passed'))

  // 2. Antigravity read_file ONLY transcript stays unknown/unknown (no false positive from test fixture content)
  const agyReadOnlyJsonl = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read_file', args: { Path: '"src/worker.test.ts"' } }]
    }),
    JSON.stringify({
      type: 'GENERIC',
      content: 'ℹ fail 0\nFound 0 errors.\nFailed! - Failed: 17, Passed: 3114'
    })
  ].join('\n')
  assert.deepEqual(extractVerificationSignalsFromTranscript(agyReadOnlyJsonl), {
    buildSignal: 'unknown',
    testSignal: 'unknown',
    commandLogs: ''
  })

  // 3. Codex: dotnet build 0 Error(s) + dotnet test Failed! -> build=pass, test=fail
  const codexFailJsonl = [
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          command: ['pwsh.exe', '-Command', 'dotnet build'],
          exit_code: 0,
          aggregated_output: '    4 Warning(s)\n    0 Error(s)\n'
        }
      }
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          command: ['pwsh.exe', '-Command', 'dotnet test'],
          exit_code: 1,
          aggregated_output: 'Failed!  - Failed:    17, Passed:  3114, Skipped:    21, Total:  3152'
        }
      }
    })
  ].join('\n')
  const codexFail = extractVerificationSignalsFromTranscript(codexFailJsonl)
  assert.equal(codexFail.buildSignal, 'pass')
  assert.equal(codexFail.testSignal, 'fail')

  // 4. Codex: Python unittest FAILED followed by Ran 28 tests ... OK -> test=pass
  const codexUnittestJsonl = [
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          command: ['pwsh.exe', '-Command', 'python -m unittest discover -s tests'],
          exit_code: 1,
          aggregated_output: 'Ran 1 test in 0.5s\n\nFAILED (failures=1)'
        }
      }
    }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          command: ['pwsh.exe', '-Command', 'python -m unittest discover -s tests'],
          exit_code: 0,
          aggregated_output: 'Ran 28 tests in 4.2s\n\nOK'
        }
      }
    })
  ].join('\n')
  assert.equal(extractVerificationSignalsFromTranscript(codexUnittestJsonl).testSignal, 'pass')

  // 5. Synced runs with failing testSignal get firstPass=false (firstPassRate < 100%) and verified runs unlock effective skill verdict
  const host = mockHost({
    results: {
      'agent.listSessions': {
        sessions: [
          {
            sessionId: 'sync_pass_1',
            agent: 'antigravity',
            title: 'Implement auth guard',
            workspaceId: null,
            hostId: 'local',
            branch: 'main',
            createdAt: 100_000,
            updatedAt: 200_000,
            messageCount: 6,
            totalTokens: 0,
            running: false
          },
          {
            sessionId: 'sync_pass_2',
            agent: 'antigravity',
            title: 'Implement token refresh',
            workspaceId: null,
            hostId: 'local',
            branch: 'main',
            createdAt: 300_000,
            updatedAt: 400_000,
            messageCount: 6,
            totalTokens: 0,
            running: false
          },
          {
            sessionId: 'sync_fail_base',
            agent: 'codex',
            title: 'Fix payment webhook',
            workspaceId: null,
            hostId: 'local',
            branch: 'main',
            createdAt: 500_000,
            updatedAt: 620_000,
            messageCount: 8,
            totalTokens: 80_000,
            running: false
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        readSessionTelemetry: (sid) => {
          if (sid === 'sync_fail_base') {
            return {
              skills: [],
              totalTokens: 80_000,
              buildSignal: 'pass',
              testSignal: 'fail',
              commandLogs: 'Failed! - Failed: 2, Passed: 10'
            }
          }
          return {
            skills: ['aiagent-test-crafting'],
            totalTokens: 50_000,
            buildSignal: 'pass',
            testSignal: 'pass',
            commandLogs: 'ℹ pass 10\nℹ fail 0'
          }
        }
      })
    },
    { host }
  )

  const snap = await worker.request('eval.syncSessions')
  const failRun = snap.runs.find((r) => r.sessionId === 'sync_fail_base')!
  assert.equal(failRun.testSignal, 'fail')
  assert.equal(failRun.firstPass, false)
  assert.equal(failRun.confidence, 'verified')
  assert.ok(failRun.finalScore <= 2.5)
  assert.equal(snap.firstPassRate, 67)
  assert.equal(snap.verifiedRuns, 3)

  const skillRow = snap.skills.find((s) => s.skill === 'aiagent-test-crafting')!
  assert.equal(skillRow.verifiedCount, 2)
  assert.equal(skillRow.testPassCount, 2)
  assert.equal(skillRow.verdict, 'effective')

  await worker.deactivate()
})

test('Audit Fix 4: fake-system-skill is blocked at extraction, storage normalization, sync, and snapshot aggregation', async () => {
  // 1. Direct validator rejects synthetic fixture skill names
  assert.equal(isValidSkillName('fake-system-skill'), false)
  assert.equal(isValidSkillName('mock-skill'), false)
  assert.equal(isValidSkillName('dummy-workflow'), false)
  assert.equal(isValidSkillName('aiagent-test-crafting'), true)

  // 2. Editing worker.test.ts containing fake-system-skill must NOT extract any skill
  const editTestFileJsonl = [
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'edit_file',
          args: {
            Path: '"C:\\\\repo\\\\src\\\\worker.test.ts"',
            Replacement: '"content: \'Available skills: C:\\\\\\\\skills\\\\\\\\fake-system-skill\\\\\\\\SKILL.md\'"'
          }
        }
      ]
    })
  ].join('\n')
  assert.deepEqual(extractSkillsFromTranscript(editTestFileJsonl), [])

  // 3. Direct buildEvalSnapshot strips fake-system-skill from $snap.skills even if present on raw input run
  const pollutedRun: EvaluatedRun = {
    id: 'run_polluted',
    sessionId: 'sess_polluted',
    terminalId: null,
    agent: 'antigravity',
    workspaceId: null,
    workspaceName: 'Repo',
    title: 'Update README',
    taskType: 'feature',
    taskMode: 'code',
    skillsUsed: ['fake-system-skill', 'aiagent-review'],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 4,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 50_000,
    diffFiles: 1,
    diffInsertions: 10,
    diffDeletions: 2,
    testSignal: 'pass',
    buildSignal: 'pass',
    autoScore: 4.5,
    finalScore: 4.5,
    confidence: 'verified',
    userVote: null,
    reasons: [],
    startedAt: 1000,
    finishedAt: 61_000
  }
  const directSnap = buildEvalSnapshot([pollutedRun], { lastSyncedAt: null, lastNotice: null })
  assert.equal(directSnap.skills.some((s) => s.skill === 'fake-system-skill'), false)
  assert.equal(directSnap.skills.some((s) => s.skill === 'aiagent-review'), true)

  // 4. Worker loading legacy storage.json strips fake-system-skill immediately and persists clean skills on sync
  const host = mockHost({
    storage: {
      'eval.runs.v1': [pollutedRun]
    }
  })
  const worker = await mountWorker({ default: createWorker() }, { host })
  const initialSnap = await worker.request('eval.getSnapshot')
  assert.equal(initialSnap.skills.some((s) => s.skill === 'fake-system-skill'), false)
  assert.deepEqual(initialSnap.runs[0].skillsUsed, ['aiagent-review'])

  const syncedSnap = await worker.request('eval.syncSessions')
  assert.equal(syncedSnap.skills.some((s) => s.skill === 'fake-system-skill'), false)
  assert.deepEqual(syncedSnap.runs[0].skillsUsed, ['aiagent-review'])

  await worker.deactivate()
})

test('CLI Judge routing: Auto Cross-Family, single-CLI graceful fallback (claude / agy / codex), fixed mode, and 0-CLI error', async () => {
  // 1. Auto Cross-Family priority for all agent families
  const rAgy = selectCliJudge('antigravity', ['agy', 'claude', 'codex'], 'auto')
  assert.equal(rAgy.ok && rAgy.cli, 'claude')
  assert.equal(rAgy.ok && rAgy.crossFamily, true)

  const rAgyNoClaude = selectCliJudge('antigravity', ['agy', 'codex'], 'auto')
  assert.equal(rAgyNoClaude.ok && rAgyNoClaude.cli, 'codex')
  assert.equal(rAgyNoClaude.ok && rAgyNoClaude.crossFamily, true)

  const rCodex = selectCliJudge('codex', ['agy', 'claude', 'codex'], 'auto')
  assert.equal(rCodex.ok && rCodex.cli, 'claude')
  assert.equal(rCodex.ok && rCodex.crossFamily, true)

  const rCodexNoClaude = selectCliJudge('codex', ['agy', 'codex'], 'auto')
  assert.equal(rCodexNoClaude.ok && rCodexNoClaude.cli, 'agy')
  assert.equal(rCodexNoClaude.ok && rCodexNoClaude.crossFamily, true)

  const rClaude = selectCliJudge('claude', ['agy', 'claude', 'codex'], 'auto')
  assert.equal(rClaude.ok && rClaude.cli, 'codex')
  assert.equal(rClaude.ok && rClaude.crossFamily, true)

  const rClaudeNoCodex = selectCliJudge('claude', ['agy', 'claude'], 'auto')
  assert.equal(rClaudeNoCodex.ok && rClaudeNoCodex.cli, 'agy')
  assert.equal(rClaudeNoCodex.ok && rClaudeNoCodex.crossFamily, true)

  // 2. Single-CLI graceful fallback for ALL 3 single-CLI setups (never blocks!)
  for (const [soloCli, sameAgent, otherAgent] of [
    ['claude', 'claude', 'antigravity'],
    ['agy', 'antigravity', 'codex'],
    ['codex', 'codex', 'claude']
  ] as const) {
    const sameRes = selectCliJudge(sameAgent, [soloCli], 'auto')
    assert.equal(sameRes.ok, true)
    if (sameRes.ok) {
      assert.equal(sameRes.cli, soloCli)
      assert.equal(sameRes.crossFamily, false)
      assert.equal(sameRes.singleCliFallback, true)
      assert.ok(sameRes.biasWarning && sameRes.biasWarning.includes(soloCli))
    }

    const otherRes = selectCliJudge(otherAgent, [soloCli], 'auto')
    assert.equal(otherRes.ok, true)
    if (otherRes.ok) {
      assert.equal(otherRes.cli, soloCli)
      assert.equal(otherRes.crossFamily, true)
      assert.equal(otherRes.singleCliFallback, false)
      assert.equal(otherRes.biasWarning, null)
    }
  }

  // 3. Fixed CLI mode (available same-family vs missing fixed CLI)
  const fixedSame = selectCliJudge('antigravity', ['agy', 'codex'], 'agy')
  assert.equal(fixedSame.ok, true)
  if (fixedSame.ok) {
    assert.equal(fixedSame.cli, 'agy')
    assert.equal(fixedSame.crossFamily, false)
    assert.equal(fixedSame.singleCliFallback, false)
    assert.ok(fixedSame.biasWarning)
  }

  const fixedMissing = selectCliJudge('antigravity', ['agy'], 'claude')
  assert.equal(fixedMissing.ok, false)
  if (!fixedMissing.ok) {
    assert.equal(fixedMissing.reason, 'preferred_cli_unavailable')
    assert.ok(fixedMissing.message.includes('claude'))
  }

  // 4. Zero CLI error
  const zeroCli = selectCliJudge('claude', [], 'auto')
  assert.equal(zeroCli.ok, false)
  if (!zeroCli.ok) {
    assert.equal(zeroCli.reason, 'no_cli_available')
    assert.ok(zeroCli.message.includes('agy, claude, codex'))
  }

  // 5. Worker end-to-end: single-CLI fallback, 0-CLI error, refreshCliJudges, and legacy storage compatibility
  const sampleRun: EvaluatedRun = {
    id: 'run_single_cli',
    sessionId: null,
    terminalId: 't1',
    agent: 'antigravity',
    workspaceId: null,
    workspaceName: 'Repo',
    title: 'Fix null check',
    taskType: 'bugfix',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 4,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 20_000,
    diffFiles: 1,
    diffInsertions: 12,
    diffDeletions: 3,
    testSignal: 'pass',
    buildSignal: 'pass',
    autoScore: 4.5,
    finalScore: 4.5,
    confidence: 'verified',
    userVote: null,
    reasons: [],
    startedAt: 1000,
    finishedAt: 61_000
  }

  const legacyRun: EvaluatedRun = {
    ...sampleRun,
    id: 'run_legacy_openai',
    title: 'Legacy OpenAI audited run',
    deepEval: {
      score01: 0.8,
      stars: 4.2,
      reason: 'Legacy OpenAI audit',
      metric: 'DeepEval 3D GEval',
      evaluatedAt: 50_000,
      judgeProvider: 'openai',
      judgeModel: 'gpt-4o-mini',
      crossFamily: true
    }
  }

  let mockedAvailable: ('agy' | 'claude' | 'codex')[] = ['agy']
  const host = mockHost({
    storage: {
      // Legacy config shape with provider/model/models MUST load cleanly without crashing
      'eval.deepeval.v1': {
        provider: 'openai',
        model: 'gpt-4o-mini',
        models: { openai: 'gpt-4o-mini', gemini: 'gemini-3.5-flash-lite' }
      },
      'eval.runs.v1': [sampleRun, legacyRun]
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        detectCliJudges: async () => ({
          availableClis: [...mockedAvailable],
          cliStatuses: (['agy', 'claude', 'codex'] as const).map((cli) => ({
            cli,
            available: mockedAvailable.includes(cli),
            version: mockedAvailable.includes(cli) ? '1.0.0' : null
          }))
        }),
        runCliJudge: async (params) => ({
          score01: 0.85,
          stars: 4.4,
          reason: 'Đạt yêu cầu và khớp bằng chứng.',
          metric: `CLI Judge 3D (${params.cli})`,
          evaluatedAt: 90_000,
          judgeCli: params.cli,
          judgeProvider: params.cli,
          crossFamily: params.crossFamily,
          singleCliFallback: params.singleCliFallback,
          biasWarning: params.biasWarning ?? null
        })
      })
    },
    { host }
  )

  // Legacy config gracefully maps to auto, legacy DeepEvalResult preserved, singleCliFallback flagged
  let snap = await worker.request('eval.getSnapshot')
  assert.equal(snap.deepEvalStatus?.judgeMode, 'auto')
  assert.equal(snap.deepEvalStatus?.ready, true)
  assert.equal(snap.deepEvalStatus?.singleCliFallback, true)
  assert.equal(
    snap.runs.find((r) => r.id === 'run_legacy_openai')?.deepEval?.judgeProvider,
    'openai'
  )

  // Single-CLI fallback succeeds for antigravity run when ONLY agy is installed
  snap = await worker.request('eval.runDeepEval', { runId: 'run_single_cli' })
  const judged = snap.runs.find((r) => r.id === 'run_single_cli')!
  assert.equal(judged.deepEval?.judgeCli, 'agy')
  assert.equal(judged.deepEval?.crossFamily, false)
  assert.equal(judged.deepEval?.singleCliFallback, true)
  assert.ok(judged.deepEval?.biasWarning && judged.deepEval.biasWarning.includes('agy'))

  // Switch to 0 CLIs -> refreshCliJudges shows ready=false and runDeepEval rejects with clear error
  mockedAvailable = []
  snap = await worker.request('eval.refreshCliJudges')
  assert.equal(snap.deepEvalStatus?.ready, false)
  assert.deepEqual(snap.deepEvalStatus?.availableClis, [])

  let zeroCliErr = ''
  try {
    await worker.request('eval.runDeepEval', { runId: 'run_single_cli' })
  } catch (err) {
    zeroCliErr = err instanceof Error ? err.message : String(err)
  }
  assert.ok(zeroCliErr.includes('Không tìm thấy CLI Judge nào'))

  await worker.deactivate()

  // Auto mode runtime failover: if primary cross-family CLI (`claude`) fails (e.g. unauthenticated/404), seamlessly fails over to `codex`!
  const attemptedClis: string[] = []
  const failoverHost = mockHost({
    storage: { 'eval.runs.v1': [sampleRun] }
  })
  const failoverWorker = await mountWorker(
    {
      default: createWorker({
        detectCliJudges: async () => ({
          availableClis: ['agy', 'claude', 'codex'],
          cliStatuses: [
            { cli: 'agy', available: true, version: '1.6.4' },
            { cli: 'claude', available: true, version: '2.1.358' },
            { cli: 'codex', available: true, version: '0.180.0' }
          ]
        }),
        runCliJudge: async (params) => {
          attemptedClis.push(params.cli)
          if (params.cli === 'claude') {
            throw new Error('Claude CLI lỗi: model unavailable (404)')
          }
          return {
            score01: 0.9,
            stars: 4.6,
            reason: 'Chấm thành công sau khi failover sang codex.',
            metric: `CLI Judge 3D (${params.cli})`,
            evaluatedAt: 95_000,
            judgeCli: params.cli,
            judgeProvider: params.cli,
            crossFamily: params.crossFamily,
            singleCliFallback: params.singleCliFallback,
            biasWarning: params.biasWarning ?? null
          }
        }
      })
    },
    { host: failoverHost }
  )
  const failoverSnap = await failoverWorker.request('eval.runDeepEval', { runId: 'run_single_cli' })
  assert.deepEqual(attemptedClis, ['claude', 'codex'])
  const failoverRun = failoverSnap.runs.find((r) => r.id === 'run_single_cli')!
  assert.equal(failoverRun.deepEval?.judgeCli, 'codex')
  assert.equal(failoverRun.deepEval?.crossFamily, true)
  assert.equal(failoverRun.deepEval?.biasWarning, null)
  await failoverWorker.deactivate()
})

test('CLI Judge parser & prompt/schema builder parse agy, claude, and codex JSON envelopes in code and qa modes', () => {
  // 1. Prompt & schema builder checks
  const codeSchema = buildCliJudgeJsonSchema('code') as { required: string[] }
  const qaSchema = buildCliJudgeJsonSchema('qa') as { required: string[] }
  assert.deepEqual(codeSchema.required, ['taskCompletion', 'groundedClaims', 'diffHygiene'])
  assert.deepEqual(qaSchema.required, ['taskCompletion', 'groundedClaims'])

  const prompt = buildCliJudgePrompt(
    {
      fullPrompt: 'Fix null check',
      taskTitle: 'Fix null check',
      taskType: 'bugfix',
      taskMode: 'code',
      agent: 'codex',
      diffSummary: '+5/-1 (1 files)',
      diffPatch: 'diff --git a/src/a.ts b/src/a.ts\n+if (!x) return',
      changedFiles: ['src/a.ts'],
      antiTamperFlags: [],
      buildSignal: 'pass',
      testSignal: 'pass',
      commandLogs: '2 test file(s) passed',
      finalOutput: 'Done',
      traceExcerpt: 'Done'
    },
    [
      {
        id: 'cal_1',
        runId: 'r_old',
        taskType: 'bugfix',
        taskMode: 'code',
        agent: 'codex',
        title: 'Old bug',
        judgeStars: 4.5,
        userVote: 'down',
        tags: ['ungrounded_claim'],
        summary: 'Judge chấm cao hơn thực tế',
        createdAt: 100
      }
    ]
  )
  assert.ok(prompt.includes('KHÔNG gọi bất kỳ tool nào'))
  assert.ok(prompt.includes('GIT DIFF PATCH'))
  assert.ok(prompt.includes('CALIBRATION FEW-SHOT'))

  // 2. AGY structured_output with leading warning line (code mode: 0.45*0.9 + 0.35*0.8 + 0.20*0.7 = 0.825 -> 4.3★)
  const agyStdout = [
    'warning: some non-json diagnostic line',
    JSON.stringify({
      conversation_id: 'conv_1',
      status: 'SUCCESS',
      structured_output: {
        taskCompletion: {
          score01: 0.9,
          reason: 'Hoàn thành đầy đủ yêu cầu',
          evidences: ['Đã thêm null check trong src/a.ts'],
          redFlags: []
        },
        groundedClaims: {
          score01: 0.8,
          reason: 'Khớp log build và test',
          evidences: ['2 test file(s) passed'],
          redFlags: ['không có']
        },
        diffHygiene: {
          score01: 0.7,
          reason: 'Diff gọn gàng',
          evidences: ['Chỉ chạm 1 file'],
          redFlags: []
        }
      }
    })
  ].join('\n')
  const agyParsed = parseCliJudgeOutput('agy', agyStdout, '', 'code')
  assert.equal(agyParsed.score01, 0.825)
  assert.equal(agyParsed.stars, 4.3)
  assert.equal(agyParsed.dimensions.groundedClaims.redFlags.length, 0)
  assert.ok(agyParsed.dimensions.diffHygiene !== null)

  // AGY error envelope throws cleanly
  assert.throws(
    () =>
      parseCliJudgeOutput(
        'agy',
        JSON.stringify({ status: 'ERROR', error: 'quota exceeded' }),
        '',
        'code'
      ),
    /quota exceeded/
  )

  // 3. CLAUDE JSON envelope with markdown-fenced JSON in `result` (qa mode: 0.6*0.85 + 0.4*0.9 = 0.87 -> 4.5★)
  const claudeStdout = [
    '[claude-code:info] ready',
    JSON.stringify({
      type: 'result',
      is_error: false,
      modelUsage: { 'claude-sonnet-4-5': { inputTokens: 100 } },
      result:
        '```json\n' +
        JSON.stringify({
          taskCompletion: {
            score01: 0.85,
            reason: 'Giải thích đúng trọng tâm',
            evidences: ['Chỉ rõ nguyên nhân race condition'],
            redFlags: []
          },
          groundedClaims: {
            score01: 0.9,
            reason: 'Trích dẫn đúng dòng code',
            evidences: ['Khớp src/worker.ts'],
            redFlags: []
          }
        }) +
        '\n```'
    })
  ].join('\n')
  const claudeParsed = parseCliJudgeOutput('claude', claudeStdout, '', 'qa')
  assert.equal(claudeParsed.score01, 0.87)
  assert.equal(claudeParsed.stars, 4.5)
  assert.equal(claudeParsed.dimensions.diffHygiene, null)
  assert.equal(claudeParsed.model, 'claude-sonnet-4-5')

  // CLAUDE is_error envelope throws cleanly
  assert.throws(
    () =>
      parseCliJudgeOutput(
        'claude',
        JSON.stringify({ type: 'result', is_error: true, result: 'Invalid model selected' }),
        '',
        'code'
      ),
    /Invalid model selected/
  )

  // 4. CODEX `-o` output file & JSONL fallback
  const codexFileJson = JSON.stringify({
    taskCompletion: {
      score01: 1.0,
      reason: 'Đầy đủ 100%',
      evidences: ['Đã sửa bug'],
      redFlags: []
    },
    groundedClaims: {
      score01: 0.5,
      reason: 'Thiếu log test',
      evidences: [],
      redFlags: ['Tuyên bố test pass nhưng không có log']
    },
    diffHygiene: {
      score01: 0.8,
      reason: 'Diff sạch',
      evidences: [],
      redFlags: []
    }
  })
  const codexFromFile = parseCliJudgeOutput('codex', '', '', 'code', codexFileJson)
  assert.equal(codexFromFile.score01, 0.785)
  assert.equal(codexFromFile.stars, 4.1)
  assert.deepEqual(codexFromFile.dimensions.groundedClaims.redFlags, [
    'Tuyên bố test pass nhưng không có log'
  ])

  const codexJsonlStdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_0',
        type: 'agent_message',
        text: JSON.stringify({
          taskCompletion: { score01: 0.75, reason: 'Ổn', evidences: ['OK'], redFlags: [] },
          groundedClaims: { score01: 0.75, reason: 'Khớp', evidences: ['OK'], redFlags: [] }
        })
      }
    })
  ].join('\n')
  const codexFromJsonl = parseCliJudgeOutput('codex', codexJsonlStdout, '', 'qa')
  assert.equal(codexFromJsonl.score01, 0.75)
  assert.equal(codexFromJsonl.stars, 4.0)
  assert.equal(codexFromJsonl.dimensions.diffHygiene, null)
})

test('Batch AI Judge: filters unevaluated valid runs, prioritizes richer evidence, runs sequentially with partial failure + realtime progress, enforces lock, and supports cancel', async () => {
  const makeRun = (overrides: Partial<EvaluatedRun> & { id: string; title: string }): EvaluatedRun => ({
    sessionId: null,
    terminalId: null,
    agent: 'codex',
    workspaceId: 'ws_1',
    workspaceName: 'RepoA',
    taskType: 'bugfix',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 3,
    loopCount: 0,
    durationMs: 45_000,
    totalTokens: 12_000,
    diffFiles: 1,
    diffInsertions: 10,
    diffDeletions: 2,
    testSignal: 'pass',
    buildSignal: 'pass',
    autoScore: 4.5,
    finalScore: 4.5,
    confidence: 'verified',
    userVote: null,
    reasons: [],
    startedAt: 1_000,
    finishedAt: 10_000,
    ...overrides
  })

  const alreadyJudged = makeRun({
    id: 'run_done',
    title: 'Already audited run',
    finishedAt: 50_000,
    deepEval: {
      score01: 0.85,
      stars: 4.4,
      reason: 'Đã chấm trước đó',
      metric: 'CLI Judge 3D (claude)',
      evaluatedAt: 51_000,
      judgeCli: 'claude',
      judgeProvider: 'claude',
      crossFamily: true
    }
  })
  const invalidEmpty = makeRun({
    id: 'run_invalid',
    title: 'Agent Task',
    sessionId: null,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    finishedAt: 45_000
  })
  const richPending = makeRun({
    id: 'run_rich',
    title: 'Fix auth token refresh',
    fullPrompt: 'Fix token refresh race condition',
    diffPatchExcerpt: 'diff --git a/src/auth.ts b/src/auth.ts\n+guard()',
    commandLogs: '10 passed',
    finishedAt: 20_000
  })
  const sessionPendingFail = makeRun({
    id: 'run_fail',
    title: 'Refactor worker cache',
    sessionId: 'sess_fail',
    diffFiles: 0,
    finishedAt: 30_000
  })
  const titleOnlyPending = makeRun({
    id: 'run_title_only',
    title: 'Explain OAuth PKCE flow',
    taskType: 'review',
    taskMode: 'qa',
    diffFiles: 0,
    finishedAt: 40_000
  })
  const otherProjectRun = makeRun({
    id: 'run_other_proj',
    workspaceName: 'RepoB',
    agent: 'claude',
    title: 'Add dark mode toggle',
    taskType: 'ui',
    finishedAt: 60_000
  })

  // 1. Pure selection helper (filtered mode): skips already-judged & invalid, prioritizes richer evidence, and respects filters
  const repoASelection = selectRunsForBatchDeepEval(
    [alreadyJudged, invalidEmpty, richPending, sessionPendingFail, titleOnlyPending, otherProjectRun],
    { workspaceName: 'RepoA', mode: 'filtered' }
  )
  assert.equal(repoASelection.totalInScope, 5)
  assert.equal(repoASelection.skippedAlreadyJudged, 1)
  assert.equal(repoASelection.skippedInvalid, 1)
  assert.deepEqual(
    repoASelection.eligible.map((r) => r.id),
    ['run_rich', 'run_fail', 'run_title_only']
  )

  const waitForBatchSettled = async (
    worker: Awaited<ReturnType<typeof mountWorker>>,
    timeoutMs = 3_000
  ): Promise<EvalSnapshot> => {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const snap = await worker.request('eval.getSnapshot')
      if (!snap.batchDeepEval?.running) return snap
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('Timed out waiting for batch AI Judge to settle')
  }

  // 2. Sequential execution + partial failure + realtime storage & eval.snapshot progress + lock guard
  let inFlight = 0
  let maxInFlight = 0
  const executedOrder: string[] = []
  let releaseFirstRun!: () => void
  const firstRunStarted = new Promise<void>((resolve) => {
    releaseFirstRun = resolve
  })
  let unblockFirstRun!: () => void
  const firstRunGate = new Promise<void>((resolve) => {
    unblockFirstRun = resolve
  })

  const host = mockHost({
    storage: {
      'eval.runs.v1': [
        alreadyJudged,
        invalidEmpty,
        richPending,
        sessionPendingFail,
        titleOnlyPending,
        otherProjectRun
      ]
    }
  })

  const worker = await mountWorker(
    {
      default: createWorker({
        detectCliJudges: async () => ({
          availableClis: ['claude', 'codex'],
          cliStatuses: [
            { cli: 'agy', available: false, version: null },
            { cli: 'claude', available: true, version: '2.1.358' },
            { cli: 'codex', available: true, version: '0.180.0' }
          ]
        }),
        runCliJudge: async (params) => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          executedOrder.push(`${params.run.id}:${params.cli}`)
          try {
            if (params.run.id === 'run_rich') {
              releaseFirstRun()
              await firstRunGate
            }
            if (params.run.id === 'run_fail') {
              throw new Error('CLI timeout simulated')
            }
            return {
              score01: 0.88,
              stars: 4.5,
              reason: `Đã chấm thành công ${params.run.id}`,
              metric: `CLI Judge 3D (${params.cli})`,
              evaluatedAt: 99_000,
              judgeCli: params.cli,
              judgeProvider: params.cli,
              crossFamily: params.crossFamily,
              singleCliFallback: params.singleCliFallback,
              biasWarning: params.biasWarning ?? null
            }
          } finally {
            inFlight -= 1
          }
        }
      })
    },
    { host }
  )

  const initialBatchSnap = await worker.request('eval.runBatchDeepEval', {
    workspaceName: 'RepoA',
    mode: 'filtered'
  })
  assert.equal(initialBatchSnap.batchDeepEval?.running, true)
  assert.equal(initialBatchSnap.batchDeepEval?.total, 3)
  assert.equal(initialBatchSnap.batchDeepEval?.skipped, 2)
  assert.ok(initialBatchSnap.lastNotice?.includes('Đang chấm AI Judge (theo bộ lọc) 1/3'))

  await firstRunStarted

  // Duplicate batch call and single deep eval call MUST be rejected while lock is held
  await assert.rejects(
    () => worker.request('eval.runBatchDeepEval', { workspaceName: 'RepoA', mode: 'filtered' }),
    /Đang chấm hàng loạt AI Judge/
  )
  await assert.rejects(
    () => worker.request('eval.runDeepEval', { runId: 'run_other_proj' }),
    /Đang chấm hàng loạt AI Judge/
  )

  unblockFirstRun()
  const finalSnap = await waitForBatchSettled(worker)

  // Strictly sequential (never concurrent), in priority order, with automatic CLI failover on run_fail
  assert.equal(maxInFlight, 1)
  assert.deepEqual(executedOrder, [
    'run_rich:claude',
    'run_fail:claude',
    'run_fail:codex',
    'run_title_only:claude'
  ])

  // Partial failure did not break the loop; completed runs persisted, other project untouched
  assert.equal(finalSnap.batchDeepEval?.running, false)
  assert.equal(finalSnap.batchDeepEval?.status, 'completed')
  assert.equal(finalSnap.batchDeepEval?.total, 3)
  assert.equal(finalSnap.batchDeepEval?.processed, 3)
  assert.equal(finalSnap.batchDeepEval?.succeeded, 2)
  assert.equal(finalSnap.batchDeepEval?.failed, 1)
  assert.equal(finalSnap.batchDeepEval?.skipped, 2)
  assert.equal(finalSnap.batchDeepEval?.errors.length, 1)
  assert.equal(finalSnap.batchDeepEval?.errors[0].runId, 'run_fail')
  assert.ok(finalSnap.lastNotice?.includes('đã chấm 2/3, bỏ qua 2, lỗi 1'))

  assert.ok(finalSnap.runs.find((r) => r.id === 'run_rich')?.deepEval)
  assert.equal(finalSnap.runs.find((r) => r.id === 'run_fail')?.deepEval, undefined)
  assert.ok(finalSnap.runs.find((r) => r.id === 'run_title_only')?.deepEval)
  assert.equal(finalSnap.runs.find((r) => r.id === 'run_other_proj')?.deepEval, undefined)

  // Verify intermediate realtime progress snapshots were emitted via eval.snapshot
  const batchSnapshots = worker.posts
    .filter((p) => p.event === 'eval.snapshot')
    .map((p) => p.payload as EvalSnapshot)
    .filter((s) => Boolean(s.batchDeepEval))
  assert.ok(batchSnapshots.some((s) => s.batchDeepEval?.running && s.batchDeepEval.processed === 1))
  assert.ok(batchSnapshots.some((s) => s.batchDeepEval?.running && s.batchDeepEval.processed === 2))
  assert.ok(batchSnapshots.some((s) => !s.batchDeepEval?.running && s.batchDeepEval?.status === 'completed'))

  // Lock is released: calling batch again for RepoB works cleanly
  await worker.request('eval.runBatchDeepEval', { workspaceName: 'RepoB', mode: 'filtered' })
  const repoBFinal = await waitForBatchSettled(worker)
  assert.equal(repoBFinal.batchDeepEval?.succeeded, 1)
  assert.ok(repoBFinal.runs.find((r) => r.id === 'run_other_proj')?.deepEval)

  // Calling batch when everything in RepoB is already judged returns immediately with 0 queued & skipped=1
  const emptySnap = await worker.request('eval.runBatchDeepEval', {
    workspaceName: 'RepoB',
    mode: 'filtered'
  })
  assert.equal(emptySnap.batchDeepEval?.running, false)
  assert.equal(emptySnap.batchDeepEval?.total, 0)
  assert.equal(emptySnap.batchDeepEval?.skipped, 1)
  assert.ok(emptySnap.lastNotice?.includes('Không còn phiên nào cần chấm AI Judge'))

  await worker.deactivate()

  // 3. Cancellation stops cleanly after the in-flight run, preserves saved work, and releases lock
  let cancelFirstStarted!: () => void
  const cancelStartedPromise = new Promise<void>((resolve) => {
    cancelFirstStarted = resolve
  })
  let cancelFirstUnblock!: () => void
  const cancelGate = new Promise<void>((resolve) => {
    cancelFirstUnblock = resolve
  })
  const cancelRuns: string[] = []
  const cancelHost = mockHost({
    storage: {
      'eval.runs.v1': [
        makeRun({ id: 'c1', title: 'Task C1', finishedAt: 30_000 }),
        makeRun({ id: 'c2', title: 'Task C2', finishedAt: 20_000 }),
        makeRun({ id: 'c3', title: 'Task C3', finishedAt: 10_000 })
      ]
    }
  })
  const cancelWorker = await mountWorker(
    {
      default: createWorker({
        detectCliJudges: async () => ({
          availableClis: ['claude'],
          cliStatuses: [
            { cli: 'agy', available: false, version: null },
            { cli: 'claude', available: true, version: '2.1.358' },
            { cli: 'codex', available: false, version: null }
          ]
        }),
        runCliJudge: async (params) => {
          cancelRuns.push(params.run.id)
          if (params.run.id === 'c1') {
            cancelFirstStarted()
            await cancelGate
          }
          return {
            score01: 0.8,
            stars: 4.2,
            reason: 'OK',
            metric: 'CLI Judge 3D (claude)',
            evaluatedAt: 100_000,
            judgeCli: 'claude',
            judgeProvider: 'claude'
          }
        }
      })
    },
    { host: cancelHost }
  )

  await cancelWorker.request('eval.runBatchDeepEval', { mode: 'filtered' })
  await cancelStartedPromise
  const cancellingSnap = await cancelWorker.request('eval.cancelBatchDeepEval')
  assert.equal(cancellingSnap.batchDeepEval?.cancelRequested, true)
  cancelFirstUnblock()

  const cancelledSnap = await waitForBatchSettled(cancelWorker)
  assert.deepEqual(cancelRuns, ['c1'])
  assert.equal(cancelledSnap.batchDeepEval?.running, false)
  assert.equal(cancelledSnap.batchDeepEval?.status, 'cancelled')
  assert.equal(cancelledSnap.batchDeepEval?.succeeded, 1)
  assert.equal(cancelledSnap.batchDeepEval?.processed, 1)
  assert.ok(cancelledSnap.lastNotice?.includes('Đã dừng chấm AI Judge hàng loạt'))
  assert.ok(cancelledSnap.runs.find((r) => r.id === 'c1')?.deepEval)
  assert.equal(cancelledSnap.runs.find((r) => r.id === 'c2')?.deepEval, undefined)
  await cancelWorker.deactivate()

  // 4. Zero CLI error rejects cleanly and does NOT leak lock
  const zeroHost = mockHost({
    storage: { 'eval.runs.v1': [makeRun({ id: 'z1', title: 'Zero CLI run' })] }
  })
  const zeroWorker = await mountWorker(
    {
      default: createWorker({
        detectCliJudges: async () => ({
          availableClis: [],
          cliStatuses: [
            { cli: 'agy', available: false, version: null },
            { cli: 'claude', available: false, version: null },
            { cli: 'codex', available: false, version: null }
          ]
        })
      })
    },
    { host: zeroHost }
  )
  await assert.rejects(() => zeroWorker.request('eval.runBatchDeepEval'), /Không tìm thấy CLI Judge nào/)
  await assert.rejects(() => zeroWorker.request('eval.runBatchDeepEval'), /Không tìm thấy CLI Judge nào/)
  await zeroWorker.deactivate()
})

test('Bulk cleanup eval.deleteRuns removes selected runs atomically and updates snapshot', async () => {
  const mk = (id: string, diffFiles: number): EvaluatedRun => ({
    id,
    sessionId: null,
    terminalId: null,
    agent: 'claude',
    workspaceId: 'w1',
    workspaceName: 'Repo',
    title: `Run ${id}`,
    taskType: 'bugfix',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 2,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 5_000,
    diffFiles,
    diffInsertions: diffFiles * 10,
    diffDeletions: diffFiles * 2,
    testSignal: 'pass',
    buildSignal: 'pass',
    autoScore: 4.5,
    finalScore: 4.5,
    confidence: 'verified',
    userVote: null,
    reasons: [],
    startedAt: 1000,
    finishedAt: 61_000
  })

  const host = mockHost({
    storage: {
      'eval.runs.v1': [mk('keep_1', 2), mk('empty_1', 0), mk('empty_2', 0)]
    }
  })
  const worker = await mountWorker({ default: createWorker() }, { host })

  const next = await worker.request('eval.deleteRuns', { runIds: ['empty_1', 'empty_2'] })
  assert.equal(next.totalRuns, 1)
  assert.deepEqual(
    next.runs.map((r) => r.id),
    ['keep_1']
  )
  assert.ok(next.lastNotice?.includes('Đã dọn 2 phiên'))

  await worker.deactivate()
})

test('Perf & Retention: ring-buffer caps storage at 50 runs prioritizing judged/voted runs and trims heavy fields', async () => {
  assert.equal(MAX_STORED_RUNS, 50)

  const mkHeavy = (idx: number, overrides: Partial<EvaluatedRun> = {}): EvaluatedRun => ({
    id: `ret_${idx}`,
    sessionId: `sess_ret_${idx}`,
    terminalId: null,
    agent: idx % 2 === 0 ? 'claude' : 'codex',
    workspaceId: 'ws_1',
    workspaceName: 'Repo',
    title: `Retention Run #${idx}`,
    taskType: 'feature',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 4,
    loopCount: 0,
    durationMs: 60_000,
    totalTokens: 12_000,
    diffFiles: 1,
    diffInsertions: 10,
    diffDeletions: 2,
    testSignal: 'pass',
    buildSignal: 'pass',
    fullPrompt: `Prompt ${idx}: ` + 'P'.repeat(2_000),
    commandLogs: `Logs ${idx}: ` + 'L'.repeat(2_500),
    diffPatchExcerpt: `diff --git a/src/f${idx}.ts b/src/f${idx}.ts\n+` + 'D'.repeat(4_000),
    changedFiles: Array.from({ length: 30 }, (_, k) => `src/file_${k}.ts`),
    autoScore: 4.5,
    finalScore: 4.5,
    confidence: 'verified',
    userVote: null,
    reasons: Array.from({ length: 10 }, (_, k) => `Reason ${k}: ${'R'.repeat(200)}`),
    startedAt: idx * 1_000,
    finishedAt: idx * 1_000 + 500,
    ...overrides
  })

  // 80 runs: oldest 10 have deepEval, next 10 have userVote, newest 60 are regular unjudged/unvoted
  const all80: EvaluatedRun[] = Array.from({ length: 80 }, (_, i) => {
    const idx = i + 1
    if (idx <= 10) {
      return mkHeavy(idx, {
        deepEval: {
          score01: 0.9,
          stars: 4.6,
          reason: 'Judged old run',
          metric: 'CLI Judge 3D (claude)',
          evaluatedAt: idx * 1_000 + 900
        }
      })
    }
    if (idx <= 20) {
      return mkHeavy(idx, { userVote: idx % 2 === 0 ? 'up' : 'down' })
    }
    return mkHeavy(idx)
  })

  // 1. Pure ring-buffer retention keeps exactly 50 runs, preserving all 20 judged/voted runs and dropping oldest 30 regular runs (21..50)
  const retained = applyRunRetention(all80, MAX_STORED_RUNS)
  assert.equal(retained.length, 50)
  const retainedIds = new Set(retained.map((r) => r.id))
  for (let i = 1; i <= 20; i += 1) {
    assert.ok(retainedIds.has(`ret_${i}`), `Expected protected run ret_${i} to be preserved`)
  }
  for (let i = 21; i <= 50; i += 1) {
    assert.equal(retainedIds.has(`ret_${i}`), false, `Expected oldest regular run ret_${i} to be pruned`)
  }
  for (let i = 51; i <= 80; i += 1) {
    assert.ok(retainedIds.has(`ret_${i}`), `Expected newest regular run ret_${i} to be kept`)
  }

  // 1b. When protected runs alone exceed 50, retention keeps the 50 newest protected runs
  const protected60: EvaluatedRun[] = Array.from({ length: 60 }, (_, i) =>
    mkHeavy(i + 1, { userVote: 'up' })
  )
  const retainedProtected = applyRunRetention(protected60, MAX_STORED_RUNS)
  assert.equal(retainedProtected.length, 50)
  assert.equal(retainedProtected[0].id, 'ret_60')
  assert.equal(retainedProtected[49].id, 'ret_11')

  // 2. Worker syncSessions enforces 50-run retention cap and compacts heavy fields in storage.json
  const host = mockHost({
    storage: { 'eval.runs.v1': all80 as unknown as import('orca').JsonValue },
    results: { 'agent.listSessions': { sessions: [], truncated: false } }
  })
  const worker = await mountWorker({ default: createWorker() }, { host })
  const synced = await worker.request('eval.syncSessions')
  assert.equal(synced.totalRuns, 50)
  assert.equal(synced.runs.length, 50)

  const storedAfter = host.data().storage['eval.runs.v1'] as EvaluatedRun[]
  assert.equal(storedAfter.length, 50)
  assert.ok(storedAfter.some((r) => r.id === 'ret_1'))
  assert.ok(storedAfter.some((r) => r.id === 'ret_20'))
  assert.equal(storedAfter.some((r) => r.id === 'ret_21'), false)
  // Older stored runs have raw prompt/logs/patch stripped to prevent storage.json bloat
  const oldKept = storedAfter.find((r) => r.id === 'ret_1')!
  assert.equal(oldKept.fullPrompt, undefined)
  assert.equal(oldKept.commandLogs, undefined)
  assert.equal(oldKept.diffPatchExcerpt, undefined)
  assert.equal(oldKept.hasPersistedEvidence, true)
  // Newest stored run keeps bounded evidence
  const newestKept = storedAfter[0]
  assert.ok((newestKept.fullPrompt?.length ?? 0) <= 1_200)
  assert.ok((newestKept.commandLogs?.length ?? 0) <= 1_500)
  assert.ok((newestKept.diffPatchExcerpt?.length ?? 0) <= 3_000)

  await worker.deactivate()
})

test('IPC Guard: eval.getSnapshot and eval.syncSessions stay strictly under 262,144 bytes with 50 heavy runs', async () => {
  const makeHeavyRuns = (count: number): EvaluatedRun[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `ipc_${i + 1}`,
      sessionId: `sess_ipc_${i + 1}`,
      terminalId: `term_${i + 1}`,
      agent: i % 3 === 0 ? 'claude' : i % 3 === 1 ? 'codex' : 'antigravity',
      workspaceId: 'ws_heavy',
      workspaceName: 'orca-agent-evaluator',
      title: `Phiên đánh giá hiệu năng rất dài số ${i + 1} với nhiều ký tự tiếng Việt có dấu để kiểm tra ngưỡng UTF-8`,
      taskType: 'feature',
      taskMode: 'code',
      skillsUsed: ['aiagent-flow', 'aiagent-test-crafting', 'code-clean-pragmatic'],
      outcome: 'success',
      firstPass: true,
      reworkCount: 0,
      blockedCount: 0,
      toolCallCount: 15,
      loopCount: 0,
      trajectory: {
        totalToolCalls: 15,
        successfulToolCalls: 14,
        failedToolCalls: 1,
        toolSuccessRate: 0.93,
        errorLoopCount: 0,
        oscillationLoopCount: 0,
        repeatedErrorCount: 0,
        editedWithoutReadCount: 0,
        editedAfterLastVerify: false
      },
      durationMs: 180_000,
      totalTokens: 45_000,
      diffFiles: 4,
      diffInsertions: 120,
      diffDeletions: 30,
      testSignal: 'pass',
      buildSignal: 'pass',
      fullPrompt: 'Prompt rất dài tiếng Việt '.repeat(250),
      commandLogs: 'Log chạy test rất dài '.repeat(250),
      diffPatchExcerpt: 'diff --git a/src/worker.ts b/src/worker.ts\n+const x = 1;\n'.repeat(200),
      changedFiles: Array.from({ length: 40 }, (_, k) => `src/module_${k}/index.ts`),
      baselineSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      afterSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      autoScore: 4.7,
      finalScore: 4.7,
      confidence: 'verified',
      userVote: null,
      deepEval: {
        score01: 0.92,
        stars: 4.7,
        reason: 'Nhận xét chi tiết của AI Judge bằng tiếng Việt với nhiều bằng chứng thực tế '.repeat(12),
        metric: 'CLI Judge 3D (claude)',
        evaluatedAt: 1_700_000_000_000 + i * 1_000,
        judgeCli: 'claude',
        judgeProvider: 'claude',
        judgeModel: 'claude-sonnet-4-5',
        crossFamily: true,
        dimensions: {
          taskCompletion: {
            score01: 0.95,
            reason: 'Hoàn thành đầy đủ các yêu cầu nghiệp vụ trong đặc tả '.repeat(8),
            evidences: [
              'Bằng chứng 1 với chi tiết hàm và đường dẫn file trong dự án '.repeat(5),
              'Bằng chứng 2 kiểm chứng toàn bộ luồng dữ liệu đầu cuối '.repeat(5),
              'Bằng chứng 3 đã chạy đủ unit test và typecheck '.repeat(5)
            ],
            redFlags: []
          },
          groundedClaims: {
            score01: 0.9,
            reason: 'Mọi tuyên bố đều khớp log build/test và git diff thực tế '.repeat(8),
            evidences: ['Khớp log orca plugin test 24/24 pass '.repeat(5)],
            redFlags: []
          },
          diffHygiene: {
            score01: 0.9,
            reason: 'Diff gọn gàng không chạm file thừa '.repeat(8),
            evidences: ['Chỉ chỉnh sửa các file trong phạm vi task '.repeat(5)],
            redFlags: []
          }
        }
      },
      breakdown: {
        outcomePts: 40,
        cleanlinessPts: 23,
        tokenPts: 17,
        speedPts: 15,
        total100: 95,
        voteDelta: 0,
        tokenBaseline: 50_000,
        tokenRatio: 0.9,
        tier2Stars: 4.8,
        tier3Stars: 4.7
      },
      reasons: Array.from({ length: 8 }, (_, k) => `Ghi chú chi tiết số ${k + 1} bằng tiếng Việt `.repeat(6)),
      startedAt: 1_700_000_000_000 + i * 1_000,
      finishedAt: 1_700_000_060_000 + i * 1_000
    }))

  const heavy50 = makeHeavyRuns(50)

  // Raw unsanitized snapshot would exceed 262,144 bytes
  const rawSnap = buildEvalSnapshot(heavy50, { lastSyncedAt: 1_700_001_000_000, lastNotice: null })
  assert.equal(rawSnap.runs.length, 50)
  assert.ok(utf8JsonByteLength(rawSnap) > MAX_IPC_SNAPSHOT_BYTES)

  const directSanitized = sanitizeSnapshotForIpc(rawSnap)
  assert.ok(utf8JsonByteLength(directSanitized) < MAX_IPC_SNAPSHOT_BYTES)
  assert.equal(directSanitized.runs.length, 50)

  // Legacy oversized storage (> 50 heavy runs) is still capped at 50 runs & < 262,144 bytes on both getSnapshot and syncSessions
  const heavy70 = makeHeavyRuns(70)
  const host = mockHost({
    storage: { 'eval.runs.v1': heavy70 as unknown as import('orca').JsonValue },
    results: { 'agent.listSessions': { sessions: [], truncated: false } }
  })
  const worker = await mountWorker({ default: createWorker() }, { host })

  const getSnap = await worker.request('eval.getSnapshot')
  const getBytes = utf8JsonByteLength(getSnap)
  assert.ok(getBytes < MAX_IPC_SNAPSHOT_BYTES, `eval.getSnapshot exceeded 256KB: ${getBytes} bytes`)
  assert.equal(getSnap.runs.length, 50)
  for (const r of getSnap.runs) {
    assert.equal(r.fullPrompt, undefined)
    assert.equal(r.commandLogs, undefined)
    assert.equal(r.diffPatchExcerpt, undefined)
    assert.equal(r.changedFiles, undefined)
  }

  const syncSnap = await worker.request('eval.syncSessions')
  const syncBytes = utf8JsonByteLength(syncSnap)
  assert.ok(syncBytes < MAX_IPC_SNAPSHOT_BYTES, `eval.syncSessions exceeded 256KB: ${syncBytes} bytes`)
  assert.equal(syncSnap.totalRuns, 50)
  assert.equal(syncSnap.runs.length, 50)

  // Every posted eval.snapshot event also respects the 256KB IPC budget
  for (const posted of worker.posts.filter((p) => p.event === 'eval.snapshot')) {
    const postedBytes = utf8JsonByteLength(posted.payload)
    assert.ok(postedBytes < MAX_IPC_SNAPSHOT_BYTES, `eval.snapshot post exceeded 256KB: ${postedBytes} bytes`)
  }

  await worker.deactivate()
})

test('Smart Triage AI Judge: defaults to suspect runs only and caps batch execution at <= 10 runs', async () => {
  const mk = (id: string, finishedAt: number, overrides: Partial<EvaluatedRun> = {}): EvaluatedRun => ({
    id,
    sessionId: `sess_${id}`,
    terminalId: null,
    agent: 'codex',
    workspaceId: 'ws_1',
    workspaceName: 'Repo',
    title: `Task ${id}`,
    taskType: 'bugfix',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 4,
    loopCount: 0,
    durationMs: 40_000,
    totalTokens: 10_000,
    diffFiles: 1,
    diffInsertions: 12,
    diffDeletions: 3,
    testSignal: 'pass',
    buildSignal: 'pass',
    autoScore: 4.6,
    finalScore: 4.6,
    confidence: 'verified',
    userVote: null,
    reasons: [],
    startedAt: finishedAt - 40_000,
    finishedAt,
    ...overrides
  })

  // 14 suspect runs covering all 5 criteria + 10 clean non-suspect runs
  const runs: EvaluatedRun[] = [
    mk('s_fail_1', 30_000, { testSignal: 'fail' }),
    mk('s_fail_2', 29_000, { testSignal: 'fail' }),
    mk('s_fail_3', 28_000, { testSignal: 'fail' }),
    mk('s_loop_1', 27_000, { loopCount: 5 }),
    mk('s_loop_2', 26_000, { loopCount: 7 }),
    mk('s_loop_3', 25_000, {
      trajectory: {
        totalToolCalls: 9,
        successfulToolCalls: 4,
        failedToolCalls: 5,
        toolSuccessRate: 0.44,
        errorLoopCount: 5,
        oscillationLoopCount: 0,
        repeatedErrorCount: 3,
        editedWithoutReadCount: 0,
        editedAfterLastVerify: false
      }
    }),
    mk('s_edit_noread_1', 24_000, {
      trajectory: {
        totalToolCalls: 3,
        successfulToolCalls: 3,
        failedToolCalls: 0,
        toolSuccessRate: 1,
        errorLoopCount: 0,
        oscillationLoopCount: 0,
        repeatedErrorCount: 0,
        editedWithoutReadCount: 1,
        editedAfterLastVerify: false
      }
    }),
    mk('s_edit_noread_2', 23_000, {
      trajectory: {
        totalToolCalls: 4,
        successfulToolCalls: 4,
        failedToolCalls: 0,
        toolSuccessRate: 1,
        errorLoopCount: 0,
        oscillationLoopCount: 0,
        repeatedErrorCount: 0,
        editedWithoutReadCount: 2,
        editedAfterLastVerify: false
      }
    }),
    mk('s_down_1', 22_000, { userVote: 'down' }),
    mk('s_down_2', 21_000, { userVote: 'down' }),
    mk('s_rework_1', 20_000, { firstPass: false, reworkCount: 1 }),
    mk('s_rework_2', 19_000, { firstPass: false, reworkCount: 2 }),
    mk('s_rework_3', 18_000, { firstPass: false }),
    mk('s_rework_4', 17_000, { firstPass: false }),
    ...Array.from({ length: 10 }, (_, i) => mk(`clean_${i + 1}`, 50_000 + i * 1_000))
  ]

  // Default Smart Triage selects ONLY suspect runs and caps at 10
  const defaultSel = selectRunsForBatchDeepEval(runs)
  assert.equal(defaultSel.mode, 'suspect')
  assert.equal(defaultSel.totalSuspects, 14)
  assert.equal(defaultSel.skippedNotSuspect, 10)
  assert.equal(defaultSel.skippedByLimit, 4)
  assert.equal(defaultSel.eligible.length, DEFAULT_BATCH_MAX_RUNS)
  assert.ok(defaultSel.eligible.every(isSuspectRunForTriage))
  assert.equal(defaultSel.eligible.some((r) => r.id.startsWith('clean_')), false)

  // Attempting maxRuns > 10 is still strictly clamped to <= 10 in both modes
  const clampedFiltered = selectRunsForBatchDeepEval(runs, { mode: 'filtered', maxRuns: 50 })
  assert.equal(clampedFiltered.eligible.length, DEFAULT_BATCH_MAX_RUNS)
  assert.equal(clampedFiltered.skippedByLimit, 14)
  // Filtered mode selects the 10 most recent runs (clean_1..clean_10 have highest finishedAt)
  assert.ok(clampedFiltered.eligible.every((r) => r.id.startsWith('clean_')))

  // Custom smaller maxRuns (e.g. 4) is honored
  const smallCap = selectRunsForBatchDeepEval(runs, { mode: 'suspect', maxRuns: 4 })
  assert.equal(smallCap.eligible.length, 4)

  // Worker default eval.runBatchDeepEval executes strictly <= 10 suspect runs and never judges clean runs
  const judgedIds: string[] = []
  const host = mockHost({ storage: { 'eval.runs.v1': runs as unknown as import('orca').JsonValue } })
  const worker = await mountWorker(
    {
      default: createWorker({
        detectCliJudges: async () => ({
          availableClis: ['claude'],
          cliStatuses: [
            { cli: 'agy', available: false, version: null },
            { cli: 'claude', available: true, version: '2.1.358' },
            { cli: 'codex', available: false, version: null }
          ]
        }),
        runCliJudge: async (params) => {
          judgedIds.push(params.run.id)
          return {
            score01: 0.72,
            stars: 3.9,
            reason: 'Đã soi ca nghi ngờ',
            metric: 'CLI Judge 3D (claude)',
            evaluatedAt: 99_000,
            judgeCli: 'claude',
            judgeProvider: 'claude'
          }
        }
      })
    },
    { host }
  )

  const started = await worker.request('eval.runBatchDeepEval', undefined)
  assert.equal(started.batchDeepEval?.running, true)
  assert.equal(started.batchDeepEval?.total, DEFAULT_BATCH_MAX_RUNS)

  // Wait until settled
  const deadline = Date.now() + 3_000
  let settled = started
  while (settled.batchDeepEval?.running && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
    settled = await worker.request('eval.getSnapshot')
  }
  assert.equal(settled.batchDeepEval?.running, false)
  assert.equal(judgedIds.length, DEFAULT_BATCH_MAX_RUNS)
  assert.equal(judgedIds.some((id) => id.startsWith('clean_')), false)

  await worker.deactivate()
})

test('Gate Fix: orchestration, QA, research, read-only, and non-failed diffFiles=0 runs are NOT capped at 2.8★ and do not falsely label skills token_heavy', () => {
  // 1. Classifier routes orchestration / QA / research / non-code skill sessions with diffFiles=0 to 'qa'
  assert.equal(classifyTaskMode('Điều phối 3 worker triển khai tính năng X và tạo PR'), 'qa')
  assert.equal(classifyTaskMode('QA kiểm thử luồng thanh toán trên staging'), 'qa')
  assert.equal(classifyTaskMode('Research kiến trúc caching phân tán'), 'qa')
  assert.equal(
    classifyTaskMode('Chạy kiểm tra hệ thống', { diffFiles: 0, skillsUsed: ['orchestration'] }),
    'qa'
  )
  // Once actual file edits occur, mode flips back to 'code'
  assert.equal(
    classifyTaskMode('Điều phối worker fix bug', { diffFiles: 2, skillsUsed: ['orchestration'] }),
    'code'
  )

  // 2. evaluateHardCeiling never applies 2.8★ cap to orchestration/QA/review/ops or non-failed diffFiles=0 runs
  assert.equal(
    evaluateHardCeiling({
      taskMode: 'qa',
      taskType: 'review',
      outcome: 'success',
      firstPass: true,
      reworkCount: 0,
      buildSignal: 'unknown',
      testSignal: 'unknown',
      diffFiles: 0,
      diffInsertions: 0,
      diffDeletions: 0,
      antiTamperFlags: [],
      hasDeepEval: true,
      confidence: 'verified'
    }),
    null
  )
  assert.equal(
    evaluateHardCeiling({
      taskMode: 'code',
      taskType: 'ops',
      outcome: 'success',
      firstPass: true,
      reworkCount: 0,
      buildSignal: 'unknown',
      testSignal: 'pass',
      diffFiles: 0,
      diffInsertions: 0,
      diffDeletions: 0,
      antiTamperFlags: [],
      hasDeepEval: false,
      confidence: 'verified'
    }),
    null
  )
  const nonFailedCodeZeroDiffCeiling = evaluateHardCeiling({
    taskMode: 'code',
    taskType: 'feature',
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    buildSignal: 'unknown',
    testSignal: 'unknown',
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    antiTamperFlags: [],
    hasDeepEval: true,
    confidence: 'verified'
  })
  // Never capped at 2.8★ when code task did not fail (at most 4.2★ when missing build/test pass)
  assert.ok(nonFailedCodeZeroDiffCeiling === null || nonFailedCodeZeroDiffCeiling.cap >= 4.2)

  // 3. Orchestration/QA sessions with diffFiles=0 score honestly and do not drag starDelta down to token_heavy
  const orchScored = computeAutoScore({
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    loopCount: 0,
    durationMs: 120_000,
    totalTokens: 25_000,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'unknown',
    buildSignal: 'unknown',
    taskType: 'review',
    taskMode: 'qa',
    deepEval: {
      score01: 0.92,
      stars: 4.7,
      reason: 'Điều phối rõ ràng, nghiệm thu đầy đủ.',
      metric: 'CLI Judge 3D (claude)',
      evaluatedAt: 10_000
    }
  })
  assert.ok(orchScored.score >= 4.5, `Expected >= 4.5★, got ${orchScored.score}`)
  assert.equal(orchScored.ceilingApplied, null)

  const makeBaselineRun = (id: string, stars: number): EvaluatedRun => ({
    id,
    sessionId: null,
    terminalId: null,
    agent: 'codex',
    workspaceId: 'w1',
    workspaceName: 'Repo',
    title: `Baseline ${id}`,
    taskType: 'feature',
    taskMode: 'code',
    skillsUsed: [],
    outcome: 'success',
    firstPass: true,
    reworkCount: 0,
    blockedCount: 0,
    toolCallCount: 4,
    loopCount: 0,
    durationMs: 90_000,
    totalTokens: 15_000,
    diffFiles: 2,
    diffInsertions: 30,
    diffDeletions: 5,
    testSignal: 'pass',
    buildSignal: 'pass',
    autoScore: stars,
    finalScore: stars,
    confidence: 'verified',
    userVote: null,
    reasons: [],
    startedAt: 1_000,
    finishedAt: 2_000
  })

  const makeOrchSkillRun = (id: string): EvaluatedRun => ({
    ...makeBaselineRun(id, orchScored.score),
    title: `Điều phối worker ${id}`,
    taskType: 'review',
    taskMode: 'qa',
    skillsUsed: ['orchestration'],
    totalTokens: 25_000,
    diffFiles: 0,
    diffInsertions: 0,
    diffDeletions: 0,
    testSignal: 'unknown',
    buildSignal: 'unknown',
    autoScore: orchScored.score,
    finalScore: orchScored.score,
    confidence: 'verified',
    ceilingApplied: orchScored.ceilingApplied,
    deepEval: {
      score01: 0.92,
      stars: 4.7,
      reason: 'Điều phối tốt',
      metric: 'CLI Judge 3D (claude)',
      evaluatedAt: 10_000
    }
  })

  const snap = buildEvalSnapshot(
    [
      makeBaselineRun('b1', 4.1),
      makeBaselineRun('b2', 4.2),
      makeOrchSkillRun('o1'),
      makeOrchSkillRun('o2'),
      makeOrchSkillRun('o3')
    ],
    { lastSyncedAt: null, lastNotice: null }
  )
  const orchSkillRow = snap.skills.find((s) => s.skill === 'orchestration')!
  assert.ok(orchSkillRow.avgStarsWithSkill >= 4.5)
  assert.ok((orchSkillRow.starDelta ?? -1) >= 0.2)
  assert.equal(orchSkillRow.verdict, 'effective')
  assert.notEqual(orchSkillRow.verdict, 'token_heavy')
})
