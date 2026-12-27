import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  classifyTaskMode,
  classifyTaskType,
  detectTestSignalFromLines,
  detectVerificationSignals,
  extractCommandLogsFromLines,
  extractSkillsFromText,
  isLikelyReworkPrompt
} from './classifier'
import {
  buildEvidencePacketForRun,
  detectProviderFromApiKey,
  extractEvidenceFromTranscript,
  selectCrossFamilyJudge
} from './deepeval'
import { detectAntiTamperSignals } from './gates'
import {
  buildBoundedPatchExcerpt,
  computeDiffDeltaFromStats,
  parseGitNameStatus,
  parseGitNumStat,
  parseGitPorcelain,
  parseGitShortStat
} from './git'
import type { DeepEvalResult, EvaluatedRun } from './protocol'
import { applyUserVote, computeAutoScore } from './scoring'
import { createWorker } from './worker'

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

  // Live code run with diff=0 caps at 2.8★ even with DeepEval 4.8★
  const zeroDiffCode = computeAutoScore({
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
  assert.equal(zeroDiffCode.score, 2.8)

  // Same run in QA mode is NOT capped for diff=0 or missing test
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
    taskMode: 'qa',
    deepEval: {
      score01: 0.95,
      stars: 4.8,
      reason: 'Giải thích chính xác từng dòng code.',
      metric: 'DeepEval 3D GEval',
      evaluatedAt: 1000
    }
  })
  assert.equal(qaDeepEval.score, 4.8)
  assert.equal(qaDeepEval.ceilingApplied, null)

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

  // Provider key prefix detection (Anthropic sk-ant- before OpenAI sk-)
  assert.equal(detectProviderFromApiKey('sk-ant-api03-abc'), 'anthropic')
  assert.equal(detectProviderFromApiKey('sk-proj-abc'), 'openai')
  assert.equal(detectProviderFromApiKey('AIzaSyTest123'), 'gemini')
  assert.equal(detectProviderFromApiKey('AQ.Test123'), 'gemini')

  // Cross-Family Judge routing
  const multi = [
    { provider: 'openai' as const, model: 'gpt-4o-mini' },
    { provider: 'gemini' as const, model: 'gemini-3.5-flash-lite' }
  ]
  const forCodex = selectCrossFamilyJudge('codex', multi, 'openai')
  assert.equal(forCodex?.provider, 'gemini')
  assert.equal(forCodex?.crossFamily, true)
  assert.equal(forCodex?.biasWarning, null)

  const forAntigravity = selectCrossFamilyJudge('antigravity', multi, 'gemini')
  assert.equal(forAntigravity?.provider, 'openai')
  assert.equal(forAntigravity?.crossFamily, true)

  const forClaude = selectCrossFamilyJudge(
    'claude',
    [
      { provider: 'anthropic', model: 'claude-3-5-haiku-latest' },
      { provider: 'openai', model: 'gpt-4o-mini' }
    ],
    'anthropic'
  )
  assert.equal(forClaude?.provider, 'openai')
  assert.equal(forClaude?.crossFamily, true)

  // Same-family fallback emits biasWarning
  const sameFamily = selectCrossFamilyJudge(
    'codex',
    [{ provider: 'openai', model: 'gpt-4o-mini' }],
    'openai'
  )
  assert.equal(sameFamily?.provider, 'openai')
  assert.equal(sameFamily?.crossFamily, false)
  assert.ok(sameFamily?.biasWarning && sameFamily.biasWarning.includes('cùng họ'))
})

test('worker tracks hooks, fixes firstPass on failure, enforces hard ceilings, overrides taskMode, and routes Cross-Family DeepEval', async () => {
  let clock = 1_000_000
  let diffState = { files: 0, insertions: 0, deletions: 0 }
  const deepEvalCalls: { agent: string; provider: string; crossFamily?: boolean }[] = []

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
        detectDeepEval: async () => ({
          pythonAvailable: true,
          pythonVersion: 'Python 3.14.4',
          deepevalInstalled: true
        }),
        runDeepEval: async (params): Promise<DeepEvalResult> => {
          deepEvalCalls.push({
            agent: params.run.agent,
            provider: params.provider,
            crossFamily: params.crossFamily
          })
          return {
            score01: 0.9,
            stars: 4.6,
            reason: 'Hoàn thành chính xác và có kiểm tra code.',
            metric: 'DeepEval 3D GEval',
            evaluatedAt: clock,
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
  assert.ok(snap.runs[0].fullPrompt?.includes('Fix auth bug'))
  assert.ok(snap.runs[0].commandLogs?.includes('Found 0 errors.'))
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

  // 8. Save BOTH OpenAI and Gemini keys -> secrets stay encrypted, never in storage, and codex routes to Gemini (Cross-Family)!
  snap = await worker.request('eval.saveDeepEvalConfig', {
    provider: 'openai',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-secret-key-123'
  })
  snap = await worker.request('eval.saveDeepEvalConfig', {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AIzaSyTestGeminiKey456'
  })
  assert.equal(snap.deepEvalStatus?.ready, true)
  assert.deepEqual(snap.deepEvalStatus?.configuredProviders?.sort(), ['gemini', 'openai'])
  assert.equal(JSON.stringify(host.data().storage).includes('sk-test-secret-key-123'), false)
  assert.equal(JSON.stringify(host.data().storage).includes('AIzaSyTestGeminiKey456'), false)
  assert.equal(host.data().secrets['deepeval:apiKey:openai'], 'sk-test-secret-key-123')
  assert.equal(host.data().secrets['deepeval:apiKey:gemini'], 'AIzaSyTestGeminiKey456')

  // Run DeepEval on codexRun -> routed to gemini (crossFamily: true), capped at 4.2★ because code run has no build/test pass!
  snap = await worker.request('eval.runDeepEval', { runId: codexRun.id })
  const auditedCodex = snap.runs.find((r) => r.id === codexRun.id)!
  assert.equal(auditedCodex.confidence, 'verified')
  assert.equal(auditedCodex.deepEval?.judgeProvider, 'gemini')
  assert.equal(auditedCodex.deepEval?.crossFamily, true)
  assert.equal(auditedCodex.deepEval?.stars, 4.6)
  assert.equal(auditedCodex.finalScore, 4.2)
  assert.equal(deepEvalCalls[0]?.provider, 'gemini')
  assert.equal(deepEvalCalls[0]?.crossFamily, true)

  // 9. Override taskMode from 'code' -> 'qa' lifts the code build/test ceiling to full DeepEval 4.6★!
  snap = await worker.request('eval.overrideTaskMode', { runId: codexRun.id, taskMode: 'qa' })
  const qaCodex = snap.runs.find((r) => r.id === codexRun.id)!
  assert.equal(qaCodex.taskMode, 'qa')
  assert.equal(qaCodex.finalScore, 4.6)

  await worker.deactivate()
})
