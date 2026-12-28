import { assert, mockHost, mount, test } from 'orca/testing'
import type { EvalSnapshot } from './protocol'
import * as panelModule from './panel'

const SAMPLE_SNAPSHOT: EvalSnapshot = {
  totalRuns: 2,
  verifiedRuns: 1,
  firstPassRate: 100,
  leadingAgent: 'claude',
  topSkill: 'aiagent-test-crafting',
  activeAgentsCount: 2,
  deepEvalStatus: {
    judgeMode: 'auto',
    availableClis: ['agy', 'claude', 'codex'],
    cliStatuses: [
      { cli: 'agy', available: true, version: '1.6.4' },
      { cli: 'claude', available: true, version: '2.1.358' },
      { cli: 'codex', available: true, version: '0.180.0' }
    ],
    ready: true,
    singleCliFallback: false
  },
  lastSyncedAt: 1700000000000,
  lastNotice: null,
  runs: [
    {
      id: 'r1',
      sessionId: 's1',
      terminalId: 't1',
      agent: 'claude',
      workspaceId: 'w1',
      workspaceName: 'Repo',
      title: 'Fix lock race',
      taskType: 'bugfix',
      taskMode: 'code',
      skillsUsed: ['aiagent-test-crafting'],
      outcome: 'success',
      firstPass: true,
      reworkCount: 0,
      blockedCount: 0,
      toolCallCount: 4,
      loopCount: 0,
      durationMs: 120_000,
      totalTokens: 10_000,
      diffFiles: 1,
      diffInsertions: 20,
      diffDeletions: 5,
      testSignal: 'pass',
      buildSignal: 'pass',
      autoScore: 4.8,
      finalScore: 4.8,
      confidence: 'verified',
      userVote: null,
      breakdown: {
        outcomePts: 40,
        cleanlinessPts: 23,
        tokenPts: 15,
        speedPts: 15,
        total100: 93,
        voteDelta: 0
      },
      reasons: ['Agent hoàn thành phiên chạy', 'Test chạy đạt 100%'],
      startedAt: 1000,
      finishedAt: 121_000
    }
  ],
  matrix: [
    {
      agent: 'claude',
      totalRuns: 1,
      verifiedRuns: 1,
      overallStars: 4.8,
      firstPassRate: 100,
      avgDurationMs: 120_000,
      avgTokens: 10_000,
      testPassCount: 1,
      testFailCount: 0,
      reworkTotal: 0,
      explanation: 'claude đạt 4.8★ dựa trên 1 phiên có bằng chứng.',
      byTask: {
        bugfix: { count: 1, avgStars: 4.8, firstPassRate: 100, avgDurationMs: 120_000, avgTokens: 10_000 },
        feature: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        refactor: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        ui: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        review: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null },
        ops: { count: 0, avgStars: null, firstPassRate: null, avgDurationMs: null, avgTokens: null }
      }
    }
  ],
  skills: [
    {
      skill: 'aiagent-test-crafting',
      usageCount: 1,
      verifiedCount: 1,
      firstPassRateWithSkill: 100,
      baselineFirstPassRate: 80,
      testPassCount: 1,
      testFailCount: 0,
      avgDurationWithSkill: 120_000,
      avgStarsWithSkill: 4.8,
      baselineStars: 4.0,
      baselineCount: 1,
      starDelta: 0.8,
      avgTokensWithSkill: 10_000,
      baselineTokens: 9_000,
      tokenDeltaPct: 10,
      verdict: 'effective',
      explanation: 'Khi bật Skill này, kết quả cao hơn trung bình +0.8★ so với lúc không dùng Skill.',
      sampleRuns: [{ title: 'Fix lock race', agent: 'claude', stars: 4.8 }]
    }
  ],
  recommendations: {
    bugfix: {
      taskType: 'bugfix',
      recommendedAgent: 'claude',
      avgStars: 4.8,
      sampleCount: 1,
      firstPassRate: 100,
      avgDurationMs: 120_000,
      reason: '100% 1-pass · TB 2 phút (1 lượt)'
    },
    feature: { taskType: 'feature', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    refactor: { taskType: 'refactor', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    ui: { taskType: 'ui', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    review: { taskType: 'review', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' },
    ops: { taskType: 'ops', recommendedAgent: null, avgStars: null, sampleCount: 0, firstPassRate: null, avgDurationMs: null, reason: 'Chưa có dữ liệu' }
  }
}

test('panel renders 3 tabs, displays recommendations, and sends vote & taskMode override requests', async () => {
  let voted: { runId: string; vote: string | null } | null = null
  let modeChanged: { runId: string; taskMode: string } | null = null
  const host = mockHost({
    requests: {
      'eval.getSnapshot': SAMPLE_SNAPSHOT,
      'eval.voteRun': ({ runId, vote }) => {
        voted = { runId, vote }
        return SAMPLE_SNAPSHOT
      },
      'eval.overrideTaskMode': ({ runId, taskMode }) => {
        modeChanged = { runId, taskMode }
        return SAMPLE_SNAPSHOT
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])
  assert.ok(panel.find({ text: /4\.8★/ }))
  assert.ok(panel.find({ text: /claude đạt 4\.8★ dựa trên 1 phiên/ }))

  // Switch to Sessions tab, verify badges, override selects, and vote.
  await panel.select({ type: 'Tabs' }, 'sessions')
  assert.ok(panel.find({ text: 'Fix lock race' }))
  assert.ok(panel.find({ text: 'skill: aiagent-test-crafting' }))
  assert.ok(panel.find({ text: 'Build đạt' }))
  await panel.toggle({ type: 'Collapsible', label: 'Xem lý do chấm điểm & Chỉnh sửa' })
  assert.ok(panel.find({ text: /40\/40 đ/ }))
  assert.ok(panel.find({ text: /93\/100 đ/ }))
  assert.equal(panel.find({ type: 'Input', label: /Gắn \/ sửa Skills/i }), null)
  assert.ok(panel.find({ type: 'Select', label: 'Đổi loại việc' }))
  assert.ok(panel.find({ type: 'Select', label: 'Chế độ tác vụ' }))
  await panel.select({ type: 'Select', label: 'Chế độ tác vụ' }, 'qa')
  assert.deepEqual(modeChanged, { runId: 'r1', taskMode: 'qa' })
  assert.ok(panel.find({ type: 'Button', text: 'Xóa phiên' }))
  await panel.press({ type: 'Button', text: 'Tốt' })
  assert.deepEqual(voted, { runId: 'r1', vote: 'up' })

  // Switch to Skills tab and verify skill row & explanation card render.
  await panel.select({ type: 'Tabs' }, 'skills')
  assert.deepEqual(panel.rowsOf({ type: 'Table' }), ['aiagent-test-crafting'])
  assert.ok(panel.find({ text: /Khi bật Skill này/ }))

  await panel.unmount()
})

test('panel renders 3D DeepEval dimensions, redFlags, Anti-Tamper, Hard Ceiling, same-family warning, and legacy DeepEval data', async () => {
  const { taskMode: _omitMode, buildSignal: _omitBuild, ...legacyBase } = SAMPLE_SNAPSHOT.runs[0]
  const richSnapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    runs: [
      {
        ...SAMPLE_SNAPSHOT.runs[0],
        id: 'r_3d',
        title: 'Audit 3D DeepEval run',
        finalScore: 2.0,
        autoScore: 2.0,
        antiTamperFlags: [
          {
            code: 'test_skipped',
            severity: 'high',
            file: 'src/auth.test.ts',
            message: 'Phát hiện bỏ qua/tắt test trong src/auth.test.ts'
          }
        ],
        ceilingApplied: {
          cap: 2.0,
          reason: 'Khóa trần 2.0★: Phát hiện bỏ qua/tắt test trong src/auth.test.ts'
        },
        deepEval: {
          score01: 0.62,
          stars: 3.5,
          reason: 'Hoàn thành một phần nhưng tuyên bố test pass chưa có log.',
          metric: 'CLI Judge 3D (claude)',
          evaluatedAt: 1700000000000,
          judgeCli: 'claude',
          judgeProvider: 'claude',
          judgeModel: 'claude CLI',
          crossFamily: false,
          singleCliFallback: true,
          biasWarning:
            'Cảnh báo nhẹ: Máy chỉ có duy nhất CLI claude (cùng họ model với claude) — đã tự động fallback để chấm tiếp, kết quả có thể thiên vị nhẹ.',
          dimensions: {
            taskCompletion: {
              score01: 0.85,
              reason: 'Hoàn thành logic chính',
              evidences: ['Đã sửa hàm verifyToken'],
              redFlags: []
            },
            groundedClaims: {
              score01: 0.25,
              reason: 'Khai báo test pass nhưng không có log chạy test',
              evidences: [],
              redFlags: ['Tuyên bố test pass nhưng không có log chạy test']
            },
            diffHygiene: {
              score01: 0.4,
              reason: 'Bỏ qua 1 unit test bằng test.skip',
              evidences: ['src/auth.test.ts thêm test.skip'],
              redFlags: ['Có test.skip trong diff']
            }
          }
        }
      },
      {
        ...legacyBase,
        id: 'r_legacy',
        title: 'Legacy DeepEval run',
        deepEval: {
          score01: 0.8,
          stars: 4.2,
          reason: 'Dữ liệu DeepEval cũ vẫn hiển thị bình thường.',
          metric: 'DeepEval GEval',
          judgeProvider: 'openai',
          judgeModel: 'gpt-4o-mini',
          evaluatedAt: 1699999000000
        }
      }
    ]
  }

  const host = mockHost({
    requests: {
      'eval.getSnapshot': richSnapshot
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])

  await panel.select({ type: 'Tabs' }, 'sessions')
  assert.ok(panel.find({ text: 'Anti-Tamper (1)' }))
  assert.ok(panel.find({ text: 'Trần 2.0★' }))
  assert.ok(panel.find({ text: /Hoàn thành: 85%/ }))
  assert.ok(panel.find({ text: /Trung thực: 25%/ }))
  assert.ok(panel.find({ text: /Diff Hygiene: 40%/ }))
  assert.ok(panel.find({ text: /Tuyên bố test pass nhưng không có log chạy test/ }))
  assert.ok(panel.find({ text: /Fallback 1 CLI \(cùng họ\)/ }))
  assert.ok(panel.find({ text: /Dữ liệu DeepEval cũ vẫn hiển thị bình thường/ }))

  await panel.unmount()
})

test('panel renders P2 trajectory/tier2 breakdown and P3 feedback reason tags + Judge alignment', async () => {
  let lastVotePayload: { runId: string; vote: string | null; tags?: string[] } | null = null
  const p23Snapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    alignment: {
      sampleCount: 12,
      agreementRate: 83,
      mae: 0.45,
      calibrationCaseCount: 3,
      offsetsByTask: { bugfix: -0.2 }
    },
    runs: [
      {
        ...SAMPLE_SNAPSHOT.runs[0],
        id: 'r_p23',
        title: 'Debug trajectory & calibration',
        userVote: 'down',
        userFeedback: {
          vote: 'down',
          tags: ['ungrounded_claim'],
          votedAt: 1700000000000
        },
        trajectory: {
          totalToolCalls: 5,
          successfulToolCalls: 3,
          failedToolCalls: 2,
          toolSuccessRate: 0.6,
          errorLoopCount: 2,
          oscillationLoopCount: 1,
          repeatedErrorCount: 1,
          editedWithoutReadCount: 1,
          editedAfterLastVerify: true
        },
        breakdown: {
          outcomePts: 32,
          cleanlinessPts: 14,
          tokenPts: 17,
          speedPts: 15,
          total100: 78,
          voteDelta: -0.8,
          tokenBaseline: 40_000,
          tokenRatio: 0.75,
          tier2Stars: 4.1,
          tier3Stars: 4.5
        },
        deepEval: {
          score01: 0.88,
          stars: 4.5,
          reason: 'Chấm 3 trục đầy đủ',
          metric: 'CLI Judge 3D (codex)',
          evaluatedAt: 1700000000000,
          judgeCli: 'codex',
          judgeProvider: 'codex',
          judgeModel: 'codex CLI',
          crossFamily: true
        }
      }
    ]
  }

  const host = mockHost({
    requests: {
      'eval.getSnapshot': p23Snapshot,
      'eval.voteRun': (input) => {
        lastVotePayload = input
        return p23Snapshot
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])

  await panel.select({ type: 'Tabs' }, 'sessions')
  assert.ok(panel.find({ text: 'Sửa sau verify' }))
  assert.ok(panel.find({ text: 'Lặp lỗi (2)' }))

  // Clicking a quick reason tag sends eval.voteRun with toggled tags
  await panel.press({ type: 'Button', text: 'Làm hỏng test' })
  assert.deepEqual(lastVotePayload, {
    runId: 'r_p23',
    vote: 'down',
    tags: ['ungrounded_claim', 'broke_tests']
  })

  // Open details to verify real Tier-2 + Tier-3 breakdown & Trajectory metrics
  await panel.toggle({ type: 'Collapsible', label: 'Xem lý do chấm điểm & Chỉnh sửa' })
  assert.ok(panel.find({ text: /4\.1★.*KQ 32\/40/ }))
  assert.ok(panel.find({ text: /3\/5 tool OK/ }))
  assert.ok(panel.find({ text: /0\.75x mốc 40k/ }))

  // Open AI Judge CLI settings to verify Judge-User Alignment display & zero API-key UI
  await panel.toggle({ type: 'Collapsible', label: /AI Judge CLI: Sẵn sàng/ })
  assert.ok(panel.find({ text: /83% khớp.*MAE 0\.45★/ }))
  assert.equal(panel.find({ type: 'Input', label: /API Key/i }), null)
  assert.equal(panel.find({ text: /pip install deepeval/i }), null)

  await panel.unmount()
})

test('panel displays CLI Judge probe badges, single-CLI fallback notice, 0-CLI error, and saves Judge mode', async () => {
  let savedMode: string | null = null
  let refreshed = false

  const singleCliSnapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    deepEvalStatus: {
      judgeMode: 'auto',
      availableClis: ['claude'],
      cliStatuses: [
        { cli: 'agy', available: false, version: null },
        { cli: 'claude', available: true, version: '2.1.358' },
        { cli: 'codex', available: false, version: null }
      ],
      ready: true,
      singleCliFallback: true
    }
  }

  const host = mockHost({
    requests: {
      'eval.getSnapshot': singleCliSnapshot,
      'eval.saveDeepEvalConfig': ({ judgeMode }) => {
        savedMode = judgeMode
        return singleCliSnapshot
      },
      'eval.refreshCliJudges': () => {
        refreshed = true
        return singleCliSnapshot
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])

  await panel.select({ type: 'Tabs' }, 'sessions')
  await panel.toggle({ type: 'Collapsible', label: /AI Judge CLI: Sẵn sàng \(claude · Fallback 1 CLI\)/ })
  assert.ok(panel.find({ text: /claude: Sẵn sàng \(2\.1\.358\)/ }))
  assert.ok(panel.find({ text: /agy: Chưa cài/ }))
  assert.ok(panel.find({ text: /Chế độ 1 CLI duy nhất/ }))

  await panel.select({ type: 'Select', label: 'Chế độ chọn AI Judge' }, 'claude')
  await panel.press({ type: 'Button', text: 'Lưu chế độ Judge' })
  assert.equal(savedMode, 'claude')

  await panel.press({ type: 'Button', text: 'Kiểm tra lại CLI' })
  assert.equal(refreshed, true)
  await panel.unmount()

  // Zero-CLI state shows danger Callout and disables "Chấm AI Judge" button
  const zeroCliSnapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    deepEvalStatus: {
      judgeMode: 'auto',
      availableClis: [],
      cliStatuses: [
        { cli: 'agy', available: false, version: null },
        { cli: 'claude', available: false, version: null },
        { cli: 'codex', available: false, version: null }
      ],
      ready: false,
      singleCliFallback: false
    }
  }
  const zeroPanel = await mount(panelModule, {
    host: mockHost({ requests: { 'eval.getSnapshot': zeroCliSnapshot } })
  })
  await zeroPanel.settled()
  await zeroPanel.select({ type: 'Tabs' }, 'sessions')
  assert.ok(zeroPanel.find({ text: /Chưa tìm thấy CLI Judge nào trên máy/ }))
  const disabledBatchBtn = zeroPanel.find({ type: 'Button', text: /Chấm tất cả AI Judge \(1\)/ })
  assert.ok(disabledBatchBtn)
  assert.equal(disabledBatchBtn?.disabled, true)
  await zeroPanel.unmount()
})

test('panel Batch AI Judge button tracks unevaluated count by filter, shows realtime progress, supports cancel, and renders partial error summary', async () => {
  let batchRequestFilter: unknown = null
  let cancelCalled = false

  const baseRun = SAMPLE_SNAPSHOT.runs[0]
  const batchSnapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    totalRuns: 3,
    runs: [
      {
        ...baseRun,
        id: 'r_pending_1',
        workspaceName: 'RepoA',
        agent: 'claude',
        title: 'Pending Claude bugfix',
        taskType: 'bugfix'
      },
      {
        ...baseRun,
        id: 'r_pending_2',
        workspaceName: 'RepoB',
        agent: 'codex',
        title: 'Pending Codex feature',
        taskType: 'feature'
      },
      {
        ...baseRun,
        id: 'r_already_judged',
        workspaceName: 'RepoA',
        agent: 'claude',
        title: 'Already judged run',
        taskType: 'bugfix',
        deepEval: {
          score01: 0.9,
          stars: 4.6,
          reason: 'Đã chấm',
          metric: 'CLI Judge 3D (codex)',
          evaluatedAt: 1700000000000,
          judgeCli: 'codex',
          judgeProvider: 'codex',
          crossFamily: true
        }
      }
    ]
  }

  const runningSnapshot: EvalSnapshot = {
    ...batchSnapshot,
    lastNotice: 'Đang chấm AI Judge 1/1: "Pending Claude bugfix"...',
    batchDeepEval: {
      running: true,
      cancelRequested: false,
      status: 'running',
      total: 1,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 1,
      currentRunId: 'r_pending_1',
      currentTitle: 'Pending Claude bugfix',
      message: 'Đang chấm AI Judge 1/1: "Pending Claude bugfix"...',
      errors: [],
      startedAt: 1700000000000,
      finishedAt: null
    }
  }

  const host = mockHost({
    requests: {
      'eval.getSnapshot': batchSnapshot,
      'eval.runBatchDeepEval': (input) => {
        batchRequestFilter = input ?? {}
        return runningSnapshot
      },
      'eval.cancelBatchDeepEval': () => {
        cancelCalled = true
        return {
          ...runningSnapshot,
          batchDeepEval: {
            ...runningSnapshot.batchDeepEval!,
            cancelRequested: true,
            message: 'Đang dừng chấm AI Judge sau phiên hiện tại (1/1)...'
          }
        }
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])

  await panel.select({ type: 'Tabs' }, 'sessions')

  // Shows 2 unevaluated runs (excluding 1 already-judged run) and is enabled
  const allPendingBtn = panel.find({ type: 'Button', text: 'Chấm tất cả AI Judge (2)' })
  assert.ok(allPendingBtn)
  assert.equal(allPendingBtn?.disabled, false)

  // Filtering by Project = RepoA updates count to 1 and passes filter on click
  await panel.select({ type: 'Select', label: 'Lọc theo Project' }, 'RepoA')
  const filteredBtn = panel.find({ type: 'Button', text: 'Chấm tất cả AI Judge (1)' })
  assert.ok(filteredBtn)
  assert.equal(filteredBtn?.disabled, false)

  await panel.press(filteredBtn!)
  assert.deepEqual(batchRequestFilter, { workspaceName: 'RepoA' })

  // While running: progress callout appears, batch button & single-run button are disabled, cancel button works
  assert.ok(panel.find({ text: /Đang chấm AI Judge hàng loạt \(0\/1\)/ }))
  assert.ok(panel.find({ text: /Đang chấm AI Judge 1\/1/ }))
  const runningBatchBtn = panel.find({ type: 'Button', text: /Đang chấm AI Judge \(0\/1\)/ })
  assert.ok(runningBatchBtn)
  assert.equal(runningBatchBtn?.disabled, true)
  const singleJudgeBtns = panel.findAll({ type: 'Button', text: 'Chấm AI Judge' })
  assert.ok(singleJudgeBtns.length > 0 && singleJudgeBtns.every((b) => b.disabled))

  await panel.press({ type: 'Button', text: 'Dừng chấm' })
  assert.equal(cancelCalled, true)
  const stoppingBtn = panel.find({ type: 'Button', text: 'Đang dừng...' })
  assert.ok(stoppingBtn)
  assert.equal(stoppingBtn?.disabled, true)

  // Realtime completion snapshot with partial failure shows error summary & disables button when 0 pending
  await panel.post('eval.snapshot', {
    ...batchSnapshot,
    runs: batchSnapshot.runs.map((r) => ({
      ...r,
      deepEval: r.deepEval ?? {
        score01: 0.85,
        stars: 4.4,
        reason: 'OK',
        metric: 'CLI Judge 3D (claude)',
        evaluatedAt: 1700000100000
      }
    })),
    lastNotice: 'Hoàn tất chấm AI Judge hàng loạt: đã chấm 1/2, bỏ qua 1, lỗi 1.',
    batchDeepEval: {
      running: false,
      cancelRequested: false,
      status: 'completed',
      total: 2,
      processed: 2,
      succeeded: 1,
      failed: 1,
      skipped: 1,
      currentRunId: null,
      currentTitle: null,
      message: 'Hoàn tất chấm AI Judge hàng loạt: đã chấm 1/2, bỏ qua 1, lỗi 1.',
      errors: [
        {
          runId: 'r_pending_2',
          title: 'Pending Codex feature',
          message: 'Codex CLI timeout'
        }
      ],
      startedAt: 1700000000000,
      finishedAt: 1700000100000
    }
  })

  assert.ok(panel.find({ text: /Chấm AI Judge hàng loạt hoàn tất \(1 lỗi\)/ }))
  assert.ok(panel.find({ text: /Pending Codex feature: Codex CLI timeout/ }))
  const zeroPendingBtn = panel.find({ type: 'Button', text: 'Chấm tất cả AI Judge (0)' })
  assert.ok(zeroPendingBtn)
  assert.equal(zeroPendingBtn?.disabled, true)

  await panel.unmount()
})
