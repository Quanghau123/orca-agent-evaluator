import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  classifyTaskType,
  detectTestSignalFromLines,
  extractSkillsFromText,
  isLikelyReworkPrompt
} from './classifier'
import { parseGitShortStat } from './git'
import { computeAutoScore } from './scoring'
import { createWorker } from './worker'

test('classifier categorizes task types, extracts skills, detects rework & test signals', () => {
  assert.equal(classifyTaskType('Fix crash in auth middleware'), 'bugfix')
  assert.equal(classifyTaskType('Tạo màn hình bảng giá và nút xuất CSV'), 'ui')
  assert.equal(classifyTaskType('Refactor duplicate helpers in worker.ts'), 'refactor')
  assert.equal(classifyTaskType('Viết unit test và review PR'), 'review')
  assert.equal(classifyTaskType('Deploy docker nginx lên VPS'), 'ops')
  assert.equal(classifyTaskType('Add export CSV feature'), 'feature')

  assert.deepEqual(
    extractSkillsFromText(
      '/aiagent-test-crafting check C:\\skills\\code-unit-test\\SKILL.md and flow-onboard'
    ),
    ['code-unit-test', 'aiagent-test-crafting', 'flow-onboard']
  )
  assert.equal(isLikelyReworkPrompt('vẫn lỗi rồi, sửa lại giúp tôi'), true)
  assert.equal(isLikelyReworkPrompt('tiếp tục làm tính năng mới nhé'), false)

  assert.equal(detectTestSignalFromLines(['ℹ pass 12', 'ℹ fail 0']), 'pass')
  assert.equal(detectTestSignalFromLines(['ℹ pass 10', 'ℹ fail 2']), 'fail')
  assert.deepEqual(parseGitShortStat(' 3 files changed, 45 insertions(+), 12 deletions(-)'), {
    files: 3,
    insertions: 45,
    deletions: 12
  })
})

test('computeAutoScore prevents inflation on unverified runs and prioritizes DeepEval/tests', () => {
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
    diffInsertions: 40,
    diffDeletions: 15,
    testSignal: 'pass'
  })
  assert.equal(clean.confidence, 'verified')
  assert.ok(clean.score >= 4.7)

  const messy = computeAutoScore({
    outcome: 'failure',
    firstPass: false,
    reworkCount: 2,
    blockedCount: 3,
    loopCount: 2,
    durationMs: 1_200_000,
    totalTokens: 150_000,
    diffInsertions: 10,
    diffDeletions: 5,
    testSignal: 'fail'
  })
  assert.ok(messy.score <= 2.2)
})

test('worker tracks prompt/tool hooks, status events, rework penalty, voting, and session sync', async () => {
  let clock = 1_000_000
  let diffState = { files: 0, insertions: 0, deletions: 0 }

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
        lines: ['Running unit tests...', 'ℹ pass 14', 'ℹ fail 0'],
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
        runDeepEval: async () => ({
          score01: 0.9,
          stars: 4.6,
          reason: 'Hoàn thành chính xác và có kiểm tra code.',
          metric: 'DeepEval GEval',
          evaluatedAt: clock
        })
      })
    },
    { host }
  )

  // 1. Prompt hook passes through without blocking and records task + skill.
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

  // 3. Agent finishes 2 minutes later with git diff.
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
  assert.equal(snap.runs[0].testSignal, 'pass')
  assert.equal(snap.runs[0].totalTokens, 12_000)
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

  // 6. Sync historical sessions imports codex run as unverified (3.0★) without inflating leaderboard.
  snap = await worker.request('eval.syncSessions')
  assert.equal(snap.totalRuns, 2)
  assert.equal(snap.matrix.length, 2)
  const codexRun = snap.runs.find((r) => r.sessionId === 'sess_hist_2')!
  assert.equal(codexRun.confidence, 'unverified')
  assert.equal(codexRun.finalScore, 3.0)
  assert.equal(snap.skills.length, 2)

  // 7. Saving DeepEval API key stores it in secrets (never storage) and runDeepEval verifies codexRun.
  snap = await worker.request('eval.saveDeepEvalConfig', {
    provider: 'openai',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-secret-key-123'
  })
  assert.equal(snap.deepEvalStatus?.ready, true)
  assert.equal(JSON.stringify(host.data().storage).includes('sk-test-secret-key-123'), false)
  assert.equal(host.data().secrets['deepeval:apiKey:openai'], 'sk-test-secret-key-123')

  snap = await worker.request('eval.runDeepEval', { runId: codexRun.id })
  const auditedCodex = snap.runs.find((r) => r.id === codexRun.id)!
  assert.equal(auditedCodex.confidence, 'verified')
  assert.equal(auditedCodex.deepEval?.stars, 4.6)
  assert.ok(auditedCodex.finalScore > 3.5)

  await worker.deactivate()
})
