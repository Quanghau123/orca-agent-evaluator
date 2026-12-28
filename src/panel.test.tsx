import { assert, mockHost, mount, test } from 'orca/testing'
import { MAX_STORED_RUNS, type EvalSnapshot, type EvaluatedRun } from './protocol'
import * as panelModule from './panel'

const BASE_RUN: EvaluatedRun = {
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
  runs: [BASE_RUN],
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

test('panel renders 3 distinct sections, collapsible analytics sub-tabs, and sends vote & taskMode override requests', async () => {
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
  assert.deepEqual(panel.warnings, [])

  // All 3 distinct blocks render simultaneously with clear headings
  assert.ok(panel.find({ type: 'Heading', text: 'Tổng quan & Điều khiển' }))
  assert.ok(panel.find({ type: 'Heading', text: 'Hiệu suất Agent & Tác động Skill' }))
  assert.ok(panel.find({ type: 'Heading', text: 'Danh sách Phiên làm việc' }))

  // Block 2: Agent performance sub-tab & Skill impact sub-tab + collapse/expand toggle
  assert.ok(panel.find({ text: /4\.8★/ }))
  assert.ok(panel.find({ text: /claude đạt 4\.8★ dựa trên 1 phiên/ }))
  await panel.select({ type: 'Tabs', label: 'Phân tích Hiệu suất & Skill' }, 'skills')
  assert.deepEqual(panel.rowsOf({ type: 'Table', label: 'Thống kê hiệu quả Skill' }), [
    'aiagent-test-crafting'
  ])
  assert.ok(panel.find({ text: /Khi bật Skill này/ }))

  // Collapse Block 2 to save vertical space, then re-expand
  await panel.press({ type: 'Button', text: 'Thu gọn' })
  assert.equal(panel.find({ type: 'Tabs', label: 'Phân tích Hiệu suất & Skill' }), null)
  assert.ok(panel.find({ text: /Agent dẫn đầu: claude · Skill nổi bật: aiagent-test-crafting/ }))
  await panel.press({ type: 'Button', text: 'Mở rộng' })
  assert.ok(panel.find({ type: 'Tabs', label: 'Phân tích Hiệu suất & Skill' }))

  // Block 3: Session card summary, expandable details, override selects, and vote
  assert.ok(panel.find({ text: 'Fix lock race' }))
  assert.ok(panel.find({ text: /Repo · claude · Bugfix/ }))
  assert.ok(panel.find({ text: 'skill: aiagent-test-crafting' }))
  assert.ok(panel.find({ text: 'Build đạt' }))
  // Detailed breakdown is hidden until expanded
  assert.equal(panel.find({ text: /40\/40 đ/ }), null)
  await panel.toggle({
    type: 'Collapsible',
    label: 'Chi tiết chấm điểm, nhận xét AI & Chỉnh sửa'
  })
  assert.ok(panel.find({ text: /40\/40 đ/ }))
  assert.ok(panel.find({ text: /93\/100 đ/ }))
  assert.ok(panel.find({ type: 'Select', label: 'Đổi loại việc' }))
  assert.ok(panel.find({ type: 'Select', label: 'Chế độ tác vụ' }))
  await panel.select({ type: 'Select', label: 'Chế độ tác vụ' }, 'qa')
  assert.deepEqual(modeChanged, { runId: 'r1', taskMode: 'qa' })
  assert.ok(panel.find({ type: 'Button', text: 'Xóa phiên' }))
  await panel.press({ type: 'Button', text: 'Tốt' })
  assert.deepEqual(voted, { runId: 'r1', vote: 'up' })

  await panel.unmount()
})

test('panel paginates 10 most recent runs per page and supports Prev/Next navigation', async () => {
  const manyRuns: EvaluatedRun[] = Array.from({ length: 25 }, (_, i) => ({
    ...BASE_RUN,
    id: `run_${i + 1}`,
    title: `Session #${String(i + 1).padStart(2, '0')}`,
    workspaceName: i % 2 === 0 ? 'RepoAlpha' : 'RepoBeta',
    finishedAt: 1_700_000_000_000 + (i + 1) * 60_000
  }))

  const host = mockHost({
    requests: {
      'eval.getSnapshot': {
        ...SAMPLE_SNAPSHOT,
        totalRuns: manyRuns.length,
        runs: manyRuns
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])

  // Page 1 shows only the 10 most recent runs (#25 down to #16)
  assert.ok(panel.find({ text: /Hiển thị 1–10 \/ 25 phiên gần nhất/ }))
  assert.ok(panel.find({ text: 'Trang 1 / 3' }))
  assert.ok(panel.find({ text: 'Session #25' }))
  assert.ok(panel.find({ text: 'Session #16' }))
  assert.equal(panel.find({ text: 'Session #15' }), null)
  assert.equal(panel.find({ type: 'Button', text: 'Trang trước' })?.disabled, true)
  assert.equal(panel.find({ type: 'Button', text: 'Trang sau' })?.disabled, false)

  // Page 2 shows #15 down to #06
  await panel.press({ type: 'Button', text: 'Trang sau' })
  assert.ok(panel.find({ text: /Hiển thị 11–20 \/ 25 phiên gần nhất/ }))
  assert.ok(panel.find({ text: 'Trang 2 / 3' }))
  assert.ok(panel.find({ text: 'Session #15' }))
  assert.ok(panel.find({ text: 'Session #06' }))
  assert.equal(panel.find({ text: 'Session #25' }), null)

  // Page 3 shows remaining 5 runs (#05 down to #01)
  await panel.press({ type: 'Button', text: 'Trang sau' })
  assert.ok(panel.find({ text: /Hiển thị 21–25 \/ 25 phiên gần nhất/ }))
  assert.ok(panel.find({ text: 'Trang 3 / 3' }))
  assert.ok(panel.find({ text: 'Session #05' }))
  assert.ok(panel.find({ text: 'Session #01' }))
  assert.equal(panel.find({ type: 'Button', text: 'Trang sau' })?.disabled, true)

  // Changing any filter resets pagination back to Page 1
  await panel.select({ type: 'Select', label: 'Lọc theo Dự án' }, 'RepoAlpha')
  assert.ok(panel.find({ text: 'Trang 1 / 2' }))
  assert.ok(panel.find({ text: 'Session #25' }))

  await panel.unmount()
})

test('panel filters by Project, Agent, AI Judge status, Hide Empty (0 diff), and performs safe 2-step cleanup', async () => {
  let deletedIds: string[] | null = null
  let clearedAll = false

  const runs: EvaluatedRun[] = [
    {
      ...BASE_RUN,
      id: 'r_judged_code',
      workspaceName: 'RepoA',
      agent: 'claude',
      title: 'Judged code run',
      diffFiles: 2,
      diffInsertions: 30,
      diffDeletions: 5,
      finishedAt: 300_000,
      deepEval: {
        score01: 0.9,
        stars: 4.7,
        reason: 'Tốt',
        metric: 'CLI Judge 3D (codex)',
        evaluatedAt: 300_000,
        judgeCli: 'codex',
        judgeProvider: 'codex',
        crossFamily: true
      }
    },
    {
      ...BASE_RUN,
      id: 'r_unjudged_empty',
      workspaceName: 'RepoA',
      agent: 'codex',
      title: 'Empty 0-diff run',
      diffFiles: 0,
      diffInsertions: 0,
      diffDeletions: 0,
      finishedAt: 200_000
    },
    {
      ...BASE_RUN,
      id: 'r_unjudged_code',
      workspaceName: 'RepoB',
      agent: 'codex',
      title: 'Unjudged RepoB run',
      diffFiles: 1,
      diffInsertions: 12,
      diffDeletions: 2,
      finishedAt: 100_000
    }
  ]

  const snap: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    totalRuns: runs.length,
    runs
  }

  const host = mockHost({
    requests: {
      'eval.getSnapshot': snap,
      'eval.deleteRuns': ({ runIds }) => {
        deletedIds = runIds
        const remaining = runs.filter((r) => !runIds.includes(r.id))
        return { ...snap, totalRuns: remaining.length, runs: remaining }
      },
      'eval.clearAll': () => {
        clearedAll = true
        return { ...snap, totalRuns: 0, runs: [] }
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])

  // Filter by AI Judge status: Judged only
  await panel.select({ type: 'Select', label: 'Trạng thái AI Judge' }, 'judged')
  assert.ok(panel.find({ text: 'Judged code run' }))
  assert.equal(panel.find({ text: 'Empty 0-diff run' }), null)
  assert.equal(panel.find({ text: 'Unjudged RepoB run' }), null)

  // Filter by AI Judge status: Unjudged only
  await panel.select({ type: 'Select', label: 'Trạng thái AI Judge' }, 'unjudged')
  assert.equal(panel.find({ text: 'Judged code run' }), null)
  assert.ok(panel.find({ text: 'Empty 0-diff run' }))
  assert.ok(panel.find({ text: 'Unjudged RepoB run' }))

  // Toggle "Ẩn phiên rỗng (0 diff)" hides the 0-diff run
  await panel.toggle({ type: 'Switch', label: 'Ẩn phiên rỗng (0 diff)' })
  assert.equal(panel.find({ text: 'Empty 0-diff run' }), null)
  assert.ok(panel.find({ text: 'Unjudged RepoB run' }))
  assert.ok(panel.find({ text: /đã ẩn 1 phiên rỗng/ }))

  // Reset filters restores all 3 runs
  await panel.press({ type: 'Button', text: 'Đặt lại bộ lọc' })
  assert.ok(panel.find({ text: 'Judged code run' }))
  assert.ok(panel.find({ text: 'Empty 0-diff run' }))
  assert.ok(panel.find({ text: 'Unjudged RepoB run' }))

  // Safe 2-step cleanup: clicking "Dọn phiên" opens confirmation without deleting immediately
  await panel.press({ type: 'Button', text: 'Dọn phiên' })
  assert.equal(deletedIds, null)
  assert.ok(panel.find({ text: /Dọn bớt phiên cũ \/ phiên rỗng/ }))
  assert.ok(panel.find({ type: 'Button', text: 'Xác nhận xóa (1)' }))

  // Cancel closes confirmation without deleting
  await panel.press({ type: 'Button', text: 'Hủy' })
  assert.equal(deletedIds, null)
  assert.equal(panel.find({ text: /Dọn bớt phiên cũ \/ phiên rỗng/ }), null)

  // Confirm deleting empty (0 diff) runs sends eval.deleteRuns with exact ID
  await panel.press({ type: 'Button', text: 'Dọn phiên' })
  await panel.press({ type: 'Button', text: 'Xác nhận xóa (1)' })
  assert.deepEqual(deletedIds, ['r_unjudged_empty'])
  assert.equal(panel.find({ text: 'Empty 0-diff run' }), null)

  // Selecting "all" cleanup mode and confirming calls eval.clearAll
  await panel.press({ type: 'Button', text: 'Dọn phiên' })
  await panel.select({ type: 'Select', label: 'Phạm vi dọn phiên' }, 'all')
  await panel.press({ type: 'Button', text: 'Xác nhận xóa (2)' })
  assert.equal(clearedAll, true)

  await panel.unmount()
})

test('panel keeps 3D DeepEval details collapsed by default and renders dimensions, redFlags, Anti-Tamper, Hard Ceiling, and legacy data when expanded', async () => {
  const { taskMode: _omitMode, buildSignal: _omitBuild, ...legacyBase } = BASE_RUN
  const richSnapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    runs: [
      {
        ...BASE_RUN,
        id: 'r_3d',
        title: 'Audit 3D DeepEval run',
        finalScore: 2.0,
        autoScore: 2.0,
        finishedAt: 200_000,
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
        finishedAt: 100_000,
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

  // Compact card badges remain visible, while verbose reasons/dimensions stay collapsed
  assert.ok(panel.find({ text: 'Anti-Tamper (1)' }))
  assert.ok(panel.find({ text: 'Trần 2.0★' }))
  assert.equal(panel.find({ text: /Hoàn thành: 85%/ }), null)
  assert.equal(panel.find({ text: /Dữ liệu DeepEval cũ vẫn hiển thị bình thường/ }), null)

  // Expanding each run reveals its 3D DeepEval dimensions / legacy notes cleanly
  const detailCollapsibles = panel.findAll({
    type: 'Collapsible',
    label: 'Chi tiết chấm điểm, nhận xét AI & Chỉnh sửa'
  })
  assert.equal(detailCollapsibles.length, 2)
  await panel.toggle(detailCollapsibles[0])
  assert.ok(panel.find({ text: /Hoàn thành: 85%/ }))
  assert.ok(panel.find({ text: /Trung thực: 25%/ }))
  assert.ok(panel.find({ text: /Diff Hygiene: 40%/ }))
  assert.ok(panel.find({ text: /Tuyên bố test pass nhưng không có log chạy test/ }))
  assert.ok(panel.find({ text: /Fallback 1 CLI \(cùng họ\)/ }))

  await panel.toggle(detailCollapsibles[1])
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
        ...BASE_RUN,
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
  await panel.toggle({
    type: 'Collapsible',
    label: 'Chi tiết chấm điểm, nhận xét AI & Chỉnh sửa'
  })
  assert.ok(panel.find({ text: /4\.1★.*KQ 32\/40/ }))
  assert.ok(panel.find({ text: /3\/5 tool OK/ }))
  assert.ok(panel.find({ text: /0\.75x mốc 40k/ }))

  // Open AI Judge CLI settings in Block 1 to verify Judge-User Alignment display & zero API-key UI
  await panel.toggle({ type: 'Collapsible', label: /Cấu hình AI Judge CLI: Sẵn sàng/ })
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

  await panel.toggle({
    type: 'Collapsible',
    label: /Cấu hình AI Judge CLI: Sẵn sàng \(claude · Fallback 1 CLI\)/
  })
  assert.ok(panel.find({ text: /claude: Sẵn sàng \(2\.1\.358\)/ }))
  assert.ok(panel.find({ text: /agy: Chưa cài/ }))
  assert.ok(panel.find({ text: /Chế độ 1 CLI duy nhất/ }))

  await panel.select({ type: 'Select', label: 'Chế độ chọn AI Judge' }, 'claude')
  await panel.press({ type: 'Button', text: 'Lưu chế độ Judge' })
  assert.equal(savedMode, 'claude')

  await panel.press({ type: 'Button', text: 'Kiểm tra lại CLI' })
  assert.equal(refreshed, true)
  await panel.unmount()

  // Zero-CLI state auto-opens config Callout and disables "Chấm tất cả AI Judge" button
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
  assert.ok(zeroPanel.find({ text: /Chưa tìm thấy CLI Judge nào trên máy/ }))
  const disabledBatchBtn = zeroPanel.find({ type: 'Button', text: /Chấm AI Judge ca nghi ngờ \(0\)/ })
  assert.ok(disabledBatchBtn)
  assert.equal(disabledBatchBtn?.disabled, true)
  await zeroPanel.unmount()
})

test('panel Smart Triage AI Judge defaults to suspect runs (<= 10), supports filtered mode (<= 10), realtime progress, cancel, and error summary', async () => {
  let batchRequestFilter: unknown = null
  let cancelCalled = false

  const batchSnapshot: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    totalRuns: 4,
    runs: [
      {
        ...BASE_RUN,
        id: 'r_suspect_1',
        workspaceName: 'RepoA',
        agent: 'claude',
        title: 'Suspect Claude bugfix (test fail)',
        taskType: 'bugfix',
        testSignal: 'fail',
        firstPass: false,
        finishedAt: 400_000
      },
      {
        ...BASE_RUN,
        id: 'r_suspect_2',
        workspaceName: 'RepoB',
        agent: 'codex',
        title: 'Suspect Codex feature (high loop)',
        taskType: 'feature',
        loopCount: 6,
        finishedAt: 300_000
      },
      {
        ...BASE_RUN,
        id: 'r_clean_pending',
        workspaceName: 'RepoA',
        agent: 'claude',
        title: 'Clean pending Claude run',
        taskType: 'bugfix',
        testSignal: 'pass',
        loopCount: 0,
        firstPass: true,
        userVote: null,
        finishedAt: 200_000
      },
      {
        ...BASE_RUN,
        id: 'r_already_judged',
        workspaceName: 'RepoA',
        agent: 'claude',
        title: 'Already judged run',
        taskType: 'bugfix',
        testSignal: 'fail',
        finishedAt: 100_000,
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
    lastNotice: 'Đang chấm AI Judge (ca nghi ngờ) 1/1: "Suspect Claude bugfix (test fail)"...',
    batchDeepEval: {
      running: true,
      cancelRequested: false,
      status: 'running',
      total: 1,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 1,
      currentRunId: 'r_suspect_1',
      currentTitle: 'Suspect Claude bugfix (test fail)',
      message: 'Đang chấm AI Judge (ca nghi ngờ) 1/1: "Suspect Claude bugfix (test fail)"...',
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

  // Default Smart Triage counts ONLY the 2 unevaluated suspect runs (excludes clean_pending & already_judged)
  const suspectBtn = panel.find({ type: 'Button', text: 'Chấm AI Judge ca nghi ngờ (2)' })
  assert.ok(suspectBtn)
  assert.equal(suspectBtn?.disabled, false)
  assert.ok(panel.find({ text: 'Cần soi' }))

  // Switching to "Theo bộ lọc" includes all 3 unevaluated runs in scope
  await panel.select({ type: 'Select', label: 'Chế độ chấm AI Judge' }, 'filtered')
  const filteredModeBtn = panel.find({ type: 'Button', text: 'Chấm AI Judge theo bộ lọc (3)' })
  assert.ok(filteredModeBtn)

  // Switch back to suspect mode and filter by Project = RepoA -> narrows suspect count to 1
  await panel.select({ type: 'Select', label: 'Chế độ chấm AI Judge' }, 'suspect')
  await panel.select({ type: 'Select', label: 'Lọc theo Dự án' }, 'RepoA')
  const filteredSuspectBtn = panel.find({ type: 'Button', text: 'Chấm AI Judge ca nghi ngờ (1)' })
  assert.ok(filteredSuspectBtn)
  assert.equal(filteredSuspectBtn?.disabled, false)

  await panel.press(filteredSuspectBtn!)
  assert.deepEqual(batchRequestFilter, {
    workspaceName: 'RepoA',
    mode: 'suspect',
    maxRuns: 10
  })

  // While running: progress callout appears, batch button & single-run button are disabled, cancel button works
  assert.ok(panel.find({ text: /Đang chấm AI Judge hàng loạt \(0\/1\)/ }))
  assert.ok(panel.find({ text: /Đang chấm AI Judge \(ca nghi ngờ\) 1\/1/ }))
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

  // Realtime completion snapshot with partial failure shows error summary & disables button when 0 suspect pending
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
          runId: 'r_suspect_2',
          title: 'Suspect Codex feature (high loop)',
          message: 'Codex CLI timeout'
        }
      ],
      startedAt: 1700000000000,
      finishedAt: 1700000100000
    }
  })

  assert.ok(panel.find({ text: /Chấm AI Judge hàng loạt hoàn tất \(1 lỗi\)/ }))
  assert.ok(panel.find({ text: /Suspect Codex feature \(high loop\): Codex CLI timeout/ }))
  const zeroPendingBtn = panel.find({ type: 'Button', text: 'Chấm AI Judge ca nghi ngờ (0)' })
  assert.ok(zeroPendingBtn)
  assert.equal(zeroPendingBtn?.disabled, true)

  await panel.unmount()
})

test('panel caps Smart Triage and filtered batch AI Judge button count strictly at 10 when > 10 runs exist', async () => {
  let receivedFilter: unknown = null
  const fifteenSuspects: EvaluatedRun[] = Array.from({ length: 15 }, (_, i) => ({
    ...BASE_RUN,
    id: `sus_${i + 1}`,
    title: `Suspect run #${i + 1}`,
    testSignal: 'fail',
    firstPass: false,
    finishedAt: 1_700_000_000_000 + (i + 1) * 10_000
  }))
  const fiveClean: EvaluatedRun[] = Array.from({ length: 5 }, (_, i) => ({
    ...BASE_RUN,
    id: `cln_${i + 1}`,
    title: `Clean run #${i + 1}`,
    testSignal: 'pass',
    firstPass: true,
    loopCount: 0,
    userVote: null,
    finishedAt: 1_700_000_200_000 + (i + 1) * 10_000
  }))
  const snap: EvalSnapshot = {
    ...SAMPLE_SNAPSHOT,
    totalRuns: 20,
    runs: [...fifteenSuspects, ...fiveClean]
  }
  const host = mockHost({
    requests: {
      'eval.getSnapshot': snap,
      'eval.runBatchDeepEval': (input) => {
        receivedFilter = input
        return snap
      }
    }
  })
  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])

  // 15 suspects exist -> button strictly caps at 10 and summary clearly states 15 suspects / max 10
  const capSuspectBtn = panel.find({ type: 'Button', text: 'Chấm AI Judge ca nghi ngờ (10)' })
  assert.ok(capSuspectBtn)
  assert.ok(panel.find({ text: /Smart Triage: 15 ca nghi ngờ.*sẽ chấm 10 phiên/ }))

  // Switch to filtered mode: 20 unevaluated runs exist -> still strictly caps at 10
  await panel.select({ type: 'Select', label: 'Chế độ chấm AI Judge' }, 'filtered')
  const capFilteredBtn = panel.find({ type: 'Button', text: 'Chấm AI Judge theo bộ lọc (10)' })
  assert.ok(capFilteredBtn)
  assert.ok(panel.find({ text: /Sẽ chấm 10\/20 phiên gần nhất/ }))

  await panel.press(capFilteredBtn!)
  assert.deepEqual(receivedFilter, { mode: 'filtered', maxRuns: 10 })

  await panel.unmount()
})

test('panel renders full 50-run retention snapshot across 5 pages of 10 runs without errors', async () => {
  assert.equal(MAX_STORED_RUNS, 50)
  const fiftyRuns: EvaluatedRun[] = Array.from({ length: MAX_STORED_RUNS }, (_, i) => ({
    ...BASE_RUN,
    id: `cap_${i + 1}`,
    title: `Retained Session #${String(i + 1).padStart(2, '0')}`,
    finishedAt: 1_700_000_000_000 + (i + 1) * 60_000
  }))

  const host = mockHost({
    requests: {
      'eval.getSnapshot': {
        ...SAMPLE_SNAPSHOT,
        totalRuns: fiftyRuns.length,
        runs: fiftyRuns
      }
    }
  })

  const panel = await mount(panelModule, { host })
  await panel.settled()
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.ok(panel.find({ text: '50/50 phiên' }))
  assert.ok(panel.find({ text: /Hiển thị 1–10 \/ 50 phiên gần nhất/ }))
  assert.ok(panel.find({ text: 'Trang 1 / 5' }))
  assert.ok(panel.find({ text: 'Retained Session #50' }))
  assert.ok(panel.find({ text: 'Retained Session #41' }))
  assert.equal(panel.find({ text: 'Retained Session #40' }), null)

  await panel.unmount()
})
