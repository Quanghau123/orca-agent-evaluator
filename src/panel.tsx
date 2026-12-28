import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  KeyValue,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  update,
  type KeyValueItem,
  type PanelSetup
} from 'orca'
import {
  ALL_CLI_JUDGES,
  ALL_FEEDBACK_TAGS,
  ALL_TASK_TYPES,
  CLI_JUDGE_LABELS,
  DEFAULT_BATCH_MAX_RUNS,
  FEEDBACK_TAG_LABELS,
  JUDGE_MODE_LABELS,
  TASK_MODE_LABELS,
  TASK_TYPE_LABELS,
  isSuspectRunForTriage,
  selectRunsForBatchDeepEval,
  type BatchDeepEvalFilter,
  type BatchDeepEvalMode,
  type BatchDeepEvalState,
  type BuildSignal,
  type DeepEvalConfigStatus,
  type DeepEvalDimensionScore,
  type DeepEvalProvider,
  type DeepEvalResult,
  type EvalOutcome,
  type EvalSnapshot,
  type EvaluatedRun,
  type FeedbackReasonTag,
  type JudgeAlignmentMetrics,
  type JudgeSelectionMode,
  type TaskMode,
  type TaskType,
  type TestSignal,
  type UserVote
} from './protocol'

const PAGE_SIZE = 10
const KEEP_RECENT_COUNT = 20

type AnalyticsTab = 'agents' | 'skills'
type JudgeStatusFilter = 'all' | 'unjudged' | 'judged'
type CleanupMode = 'empty' | 'old' | 'filtered' | 'all'

const snapshotAtom = atom<EvalSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyAtom = atom<boolean>(false)
const errorAtom = atom<string | null>(null)

const judgeModeAtom = atom<JudgeSelectionMode | null>(null)
const batchTriageModeAtom = atom<BatchDeepEvalMode>('suspect')

const analyticsOpenAtom = atom<boolean>(true)
const analyticsTabAtom = atom<AnalyticsTab>('agents')
const advisorTaskAtom = atom<TaskType>('bugfix')
const selectedAgentAtom = atom<string | null>(null)
const selectedSkillAtom = atom<string | null>(null)

const projectFilterAtom = atom<string>('all')
const agentFilterAtom = atom<string>('all')
const judgeStatusFilterAtom = atom<JudgeStatusFilter>('all')
const taskFilterAtom = atom<string>('all')
const hideEmptyRunsAtom = atom<boolean>(false)
const sessionPageAtom = atom<number>(1)

const cleanupOpenAtom = atom<boolean>(false)
const cleanupModeAtom = atom<CleanupMode>('empty')
const expandedRunIdsAtom = atom<Record<string, boolean>>({})

const PROVIDER_LABELS: Record<DeepEvalProvider, string> = {
  agy: 'Antigravity CLI (agy)',
  claude: 'Claude CLI (claude)',
  codex: 'Codex CLI (codex)',
  openai: 'OpenAI (Legacy)',
  gemini: 'Google Gemini (Legacy)',
  anthropic: 'Anthropic (Legacy)'
}

export function isEmptyDiffRun(run: EvaluatedRun): boolean {
  return run.diffFiles === 0 && run.diffInsertions === 0 && run.diffDeletions === 0
}

function sortRunsNewestFirst(runs: readonly EvaluatedRun[]): EvaluatedRun[] {
  return [...runs].sort((a, b) => b.finishedAt - a.finishedAt)
}

function selectCleanupTargets(
  allRuns: readonly EvaluatedRun[],
  filteredRuns: readonly EvaluatedRun[],
  mode: CleanupMode
): string[] {
  if (mode === 'all') return allRuns.map((r) => r.id)
  if (mode === 'empty') return allRuns.filter(isEmptyDiffRun).map((r) => r.id)
  if (mode === 'old') return sortRunsNewestFirst(allRuns).slice(KEEP_RECENT_COUNT).map((r) => r.id)
  return filteredRuns.map((r) => r.id)
}

function formatJudgeShortLabel(de: DeepEvalResult): string {
  const key = de.judgeCli ?? de.judgeProvider
  if (key && key in PROVIDER_LABELS) return PROVIDER_LABELS[key]
  return de.metric
}

function formatDuration(ms: number): string {
  if (ms <= 0) return '—'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

function formatTokens(tokens: number): string {
  if (tokens <= 0) return '—'
  if (tokens >= 1000) return `${Math.round((tokens / 1000) * 10) / 10}k`
  return String(tokens)
}

function scoreTone(score: number | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (score === null) return 'neutral'
  if (score >= 4.3) return 'success'
  if (score >= 3.5) return 'warning'
  return 'danger'
}

function dimScoreTone(score01: number): 'success' | 'warning' | 'danger' {
  if (score01 >= 0.8) return 'success'
  if (score01 >= 0.55) return 'warning'
  return 'danger'
}

function formatStarCell(avgStars: number | null, count: number): string {
  if (avgStars === null || count === 0) return '—'
  return `${avgStars.toFixed(1)}★ (${count})`
}

function confidenceBadge(run: EvaluatedRun): {
  label: string
  tone: 'success' | 'warning' | 'neutral'
} {
  const level = run.confidence ?? 'unverified'
  if (level === 'verified') {
    return {
      label: run.deepEval ? 'Đã chấm AI Judge' : 'Đã kiểm chứng (Build/Test)',
      tone: 'success'
    }
  }
  if (level === 'partial') {
    return { label: 'Kiểm chứng một phần', tone: 'warning' }
  }
  return { label: 'Chưa kiểm chứng', tone: 'neutral' }
}

function formatOutcomeLabel(outcome: EvalOutcome): string {
  switch (outcome) {
    case 'success':
      return 'Hoàn thành'
    case 'failure':
      return 'Thất bại'
    case 'cancellation':
      return 'Bị hủy giữa chừng'
    case 'interruption':
      return 'Bị dừng giữa chừng'
    case 'unconfirmed':
      return 'Đồng bộ lịch sử'
    default:
      return 'Chưa rõ'
  }
}

function formatTestSignalLabel(signal: TestSignal): string {
  if (signal === 'pass') return 'Test đạt'
  if (signal === 'fail') return 'Test lỗi'
  return 'Chưa có log test'
}

function formatBuildSignalLabel(signal: BuildSignal | undefined): string {
  if (signal === 'pass') return 'Build đạt'
  if (signal === 'fail') return 'Build lỗi'
  return 'Chưa có log build'
}

function formatVoteLabel(vote: UserVote): string {
  if (vote === 'up') return '+0.5★ (Tốt)'
  if (vote === 'down') return '-0.8★ (Chưa ổn)'
  return 'Chưa đánh giá'
}

function renderDimensionCard(title: string, dim: DeepEvalDimensionScore) {
  const pct = Math.round(dim.score01 * 100)
  return (
    <Box border radius="sm" padding="xs" background="card">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" weight="semibold">
            {title}
          </Text>
          <Badge tone={dimScoreTone(dim.score01)}>{pct}%</Badge>
        </Row>
        <Progress label={title} labelHidden value={pct} />
        {dim.reason && <Text size="xs">{dim.reason}</Text>}
        {dim.evidences.length > 0 && (
          <Stack gap="none">
            {dim.evidences.map((ev, idx) => (
              <Text key={`${title}_ev_${idx}`} size="xs" muted>
                ✓ Bằng chứng: {ev}
              </Text>
            ))}
          </Stack>
        )}
        {dim.redFlags.length > 0 && (
          <Stack gap="none">
            {dim.redFlags.map((rf, idx) => (
              <Text key={`${title}_rf_${idx}`} size="xs" tone="danger">
                ⚠ Cảnh báo: {rf}
              </Text>
            ))}
          </Stack>
        )}
      </Stack>
    </Box>
  )
}

function formatTrajectorySummary(run: EvaluatedRun): string | null {
  const tr = run.trajectory
  if (!tr || tr.totalToolCalls === 0) return null
  const parts: string[] = [
    `${tr.successfulToolCalls}/${tr.totalToolCalls} tool OK${tr.toolSuccessRate !== null ? ` (${Math.round(tr.toolSuccessRate * 100)}%)` : ''}`
  ]
  if (tr.errorLoopCount > 0) parts.push(`lặp lỗi ${tr.errorLoopCount}`)
  if (tr.oscillationLoopCount > 0) parts.push(`dao động A-B ${tr.oscillationLoopCount}`)
  if (tr.editedAfterLastVerify) parts.push('sửa sau verify')
  if (tr.editedWithoutReadCount > 0) parts.push(`sửa ${tr.editedWithoutReadCount} file chưa đọc`)
  return parts.join(' · ')
}

function formatTokenBreakdown(run: EvaluatedRun): string {
  const b = run.breakdown
  const tokStr = formatTokens(run.totalTokens)
  if (b?.tokenBaseline && b.tokenRatio !== undefined && b.tokenRatio !== null) {
    return `${b.tokenPts}/20 đ (${tokStr} tok · ${b.tokenRatio}x mốc ${formatTokens(b.tokenBaseline)})`
  }
  const diffSummary = `+${run.diffInsertions}/-${run.diffDeletions} (${run.diffFiles} files)`
  return `${b?.tokenPts ?? 10}/20 đ (${tokStr} tok · ${diffSummary})`
}

function renderScoreDetails(run: EvaluatedRun) {
  const level = run.confidence ?? 'unverified'
  const mode: TaskMode = run.taskMode ?? 'code'
  const diffSummary = `+${run.diffInsertions}/-${run.diffDeletions} (${run.diffFiles} files)`
  const flags = run.antiTamperFlags ?? []
  const trajectoryLine = formatTrajectorySummary(run)
  const feedbackTags = run.userFeedback?.tags ?? []

  const tamperBlock =
    flags.length > 0 ? (
      <Callout tone="danger" title={`Cảnh báo Anti-Tamper (${flags.length})`}>
        <Stack gap="xs">
          {flags.map((f, idx) => (
            <Text key={`tamper_${idx}`} size="xs">
              • {f.message}
            </Text>
          ))}
        </Stack>
      </Callout>
    ) : null

  const ceilingBlock = run.ceilingApplied ? (
    <Callout tone="warning" title={`Khóa trần tất định: tối đa ${run.ceilingApplied.cap.toFixed(1)}★`}>
      <Text size="xs">{run.ceilingApplied.reason}</Text>
    </Callout>
  ) : null

  if (run.deepEval) {
    const judgeKey = run.deepEval.judgeCli ?? run.deepEval.judgeProvider
    const judgeBase = judgeKey ? PROVIDER_LABELS[judgeKey] : run.deepEval.metric
    const modelSuffix =
      run.deepEval.judgeModel && run.deepEval.judgeModel !== `${judgeKey} CLI`
        ? ` (${run.deepEval.judgeModel})`
        : ''
    const familySuffix = judgeKey
      ? run.deepEval.crossFamily === false
        ? run.deepEval.singleCliFallback
          ? ' · Fallback 1 CLI (cùng họ)'
          : ' · Cùng họ model'
        : ' · Khác họ (Cross-Family)'
      : ''
    const judgeInfo = `${judgeBase}${modelSuffix}${familySuffix}`
    const b = run.breakdown
    const deepEvalRedFlags = run.deepEval.dimensions
      ? [
          ...run.deepEval.dimensions.taskCompletion.redFlags,
          ...run.deepEval.dimensions.groundedClaims.redFlags,
          ...(run.deepEval.dimensions.diffHygiene?.redFlags ?? [])
        ]
      : []

    const items: KeyValueItem[] = [
      { label: 'Chế độ tác vụ', value: TASK_MODE_LABELS[mode] },
      {
        label: 'Tầng 3 — AI Judge',
        value: `${run.deepEval.stars.toFixed(1)}★ (${run.deepEval.metric})`
      },
      { label: 'Judge sử dụng', value: judgeInfo },
      ...(b
        ? [
            {
              label: 'Tầng 2 — Quá trình & Hiệu suất',
              value: `${b.tier2Stars !== undefined ? `${b.tier2Stars.toFixed(1)}★` : `${b.total100}/100 đ`} (KQ ${b.outcomePts}/40 · Gọn ${b.cleanlinessPts}/25 · Token ${b.tokenPts}/20 · Tốc độ ${b.speedPts}/15)`
            },
            {
              label: 'Hiệu suất Token',
              value: formatTokenBreakdown(run)
            }
          ]
        : []),
      ...(trajectoryLine ? [{ label: 'Trajectory (Tool)', value: trajectoryLine }] : []),
      {
        label: 'Build / Test',
        value: `${formatBuildSignalLabel(run.buildSignal)} · ${formatTestSignalLabel(run.testSignal)}`
      },
      {
        label: 'Đánh giá của bạn',
        value:
          feedbackTags.length > 0
            ? `${formatVoteLabel(run.userVote)} · ${feedbackTags.map((t) => FEEDBACK_TAG_LABELS[t]).join(', ')}`
            : formatVoteLabel(run.userVote)
      },
      ...(b?.calibrationOffset
        ? [
            {
              label: 'Hiệu chuẩn lịch sử',
              value: `${b.calibrationOffset > 0 ? '+' : ''}${b.calibrationOffset.toFixed(1)}★`
            }
          ]
        : []),
      {
        label: 'Điểm cuối cùng',
        value: run.userVote
          ? `${run.autoScore.toFixed(1)}★ → ${run.finalScore.toFixed(1)}★`
          : `${run.finalScore.toFixed(1)}★`,
        tone: scoreTone(run.finalScore)
      },
      { label: 'Code sửa', value: diffSummary },
      ...(run.skillsUsed.length > 0
        ? [{ label: 'Skills đã dùng', value: run.skillsUsed.join(', ') }]
        : [])
    ]

    return (
      <Stack gap="xs">
        <Callout
          tone={deepEvalRedFlags.length > 0 ? 'warning' : 'accent'}
          title={`Nhận xét AI Judge (${run.deepEval.stars.toFixed(1)}★ · ${formatJudgeShortLabel(run.deepEval)})`}
        >
          <Stack gap="xs">
            {run.deepEval.dimensions && (
              <Row gap="xs" wrap>
                <Badge tone={dimScoreTone(run.deepEval.dimensions.taskCompletion.score01)}>
                  {`Hoàn thành: ${Math.round(run.deepEval.dimensions.taskCompletion.score01 * 100)}%`}
                </Badge>
                <Badge tone={dimScoreTone(run.deepEval.dimensions.groundedClaims.score01)}>
                  {`Trung thực: ${Math.round(run.deepEval.dimensions.groundedClaims.score01 * 100)}%`}
                </Badge>
                {run.deepEval.dimensions.diffHygiene && (
                  <Badge tone={dimScoreTone(run.deepEval.dimensions.diffHygiene.score01)}>
                    {`Diff Hygiene: ${Math.round(run.deepEval.dimensions.diffHygiene.score01 * 100)}%`}
                  </Badge>
                )}
                {run.deepEval.crossFamily === false && (
                  <Badge tone="warning">
                    {run.deepEval.singleCliFallback ? 'Fallback 1 CLI (cùng họ)' : 'Cùng họ model'}
                  </Badge>
                )}
              </Row>
            )}
            <Text size="xs">{run.deepEval.reason}</Text>
            {run.deepEval.biasWarning && (
              <Text size="xs" tone="warning">
                {`⚠ ${run.deepEval.biasWarning}`}
              </Text>
            )}
          </Stack>
        </Callout>
        {tamperBlock}
        {ceilingBlock}
        {run.deepEval.dimensions && (
          <Stack gap="xs">
            <Text size="xs" weight="semibold">
              3 chỉ số AI Judge độc lập
            </Text>
            {renderDimensionCard(
              'Task Completion (Hoàn thành yêu cầu)',
              run.deepEval.dimensions.taskCompletion
            )}
            {renderDimensionCard(
              'Grounded Claims (Trung thực / Bằng chứng)',
              run.deepEval.dimensions.groundedClaims
            )}
            {run.deepEval.dimensions.diffHygiene ? (
              renderDimensionCard(
                'Diff Hygiene (Chất lượng thay đổi)',
                run.deepEval.dimensions.diffHygiene
              )
            ) : (
              <Text size="xs" muted>
                Diff Hygiene: Không áp dụng cho phiên Q&amp;A (chỉ đọc).
              </Text>
            )}
          </Stack>
        )}
        <KeyValue label="Chi tiết lý do chấm điểm" items={items} />
      </Stack>
    )
  }

  if (level === 'unverified') {
    const items: KeyValueItem[] = [
      { label: 'Chế độ tác vụ', value: TASK_MODE_LABELS[mode] },
      {
        label: 'Lý do giữ mức tạm',
        value:
          mode === 'qa'
            ? 'Phiên Q&A chưa chấm AI Judge (giữ 3.0★)'
            : 'Chưa có log build/test, code sửa và chưa chấm AI Judge'
      },
      {
        label: 'Trạng thái / Build / Test',
        value: `${formatOutcomeLabel(run.outcome)} · ${formatBuildSignalLabel(run.buildSignal)} · ${formatTestSignalLabel(run.testSignal)}`
      },
      ...(trajectoryLine ? [{ label: 'Trajectory (Tool)', value: trajectoryLine }] : []),
      { label: 'Code sửa', value: diffSummary },
      ...(run.skillsUsed.length > 0
        ? [{ label: 'Skills đã dùng', value: run.skillsUsed.join(', ') }]
        : []),
      { label: 'Đánh giá của bạn', value: formatVoteLabel(run.userVote) }
    ]
    return (
      <Stack gap="xs">
        {tamperBlock}
        {ceilingBlock}
        <Text size="xs" muted>
          Giữ mức trung tính 3.0★ để không làm lệch bảng xếp hạng. Bấm &quot;Chấm AI Judge&quot;
          hoặc &quot;Tốt / Chưa ổn&quot; ở trên để chấm chính thức.
        </Text>
        <KeyValue label="Chi tiết lý do chấm điểm" items={items} />
      </Stack>
    )
  }

  const b = run.breakdown
  const items: KeyValueItem[] = b
    ? [
        { label: 'Chế độ tác vụ', value: TASK_MODE_LABELS[mode] },
        {
          label: 'Kết quả & Build/Test',
          value: `${b.outcomePts}/40 đ (${formatOutcomeLabel(run.outcome)}, ${formatBuildSignalLabel(run.buildSignal)}, ${formatTestSignalLabel(run.testSignal)})`
        },
        {
          label: 'Gọn gàng & Trajectory',
          value: `${b.cleanlinessPts}/25 đ (${run.firstPass ? 'Đúng lượt đầu' : `Sửa lại ${run.reworkCount} lần`}${run.loopCount > 0 ? `, lặp lỗi ${run.loopCount} lần` : ''})`
        },
        ...(trajectoryLine ? [{ label: 'Chi tiết Tool', value: trajectoryLine }] : []),
        {
          label: 'Hiệu suất Token',
          value: formatTokenBreakdown(run)
        },
        {
          label: 'Tốc độ & Trôi chảy',
          value: `${b.speedPts}/15 đ (${formatDuration(run.durationMs)}${run.blockedCount > 0 ? ` · kẹt ${run.blockedCount} lần` : ''})`
        },
        {
          label: 'Quy đổi tự động',
          value: `${b.total100}/100 đ → ${run.autoScore.toFixed(1)}★${run.ceilingApplied ? ` (trần ${run.ceilingApplied.cap.toFixed(1)}★)` : ''}`
        },
        ...(run.skillsUsed.length > 0
          ? [{ label: 'Skills đã dùng', value: run.skillsUsed.join(', ') }]
          : []),
        {
          label: 'Điểm cuối cùng',
          value: `${run.finalScore.toFixed(1)}★ (${feedbackTags.length > 0 ? `${formatVoteLabel(run.userVote)} · ${feedbackTags.map((t) => FEEDBACK_TAG_LABELS[t]).join(', ')}` : formatVoteLabel(run.userVote)})`,
          tone: scoreTone(run.finalScore)
        }
      ]
    : [
        { label: 'Chế độ tác vụ', value: TASK_MODE_LABELS[mode] },
        {
          label: 'Trạng thái / Test',
          value: `${formatOutcomeLabel(run.outcome)} · ${formatTestSignalLabel(run.testSignal)}`
        },
        { label: 'Code sửa', value: diffSummary },
        ...(run.skillsUsed.length > 0
          ? [{ label: 'Skills đã dùng', value: run.skillsUsed.join(', ') }]
          : []),
        {
          label: 'Điểm cuối cùng',
          value: `${run.finalScore.toFixed(1)}★ (${formatVoteLabel(run.userVote)})`,
          tone: scoreTone(run.finalScore)
        }
      ]

  return (
    <Stack gap="xs">
      {tamperBlock}
      {ceilingBlock}
      <KeyValue label="Chi tiết lý do chấm điểm" items={items} />
      {run.reasons.length > 0 && (
        <Text size="xs" muted>
          Ghi chú: {run.reasons.join(' · ')}
        </Text>
      )}
    </Stack>
  )
}

async function runAction(action: () => Promise<EvalSnapshot>): Promise<void> {
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const next = await action()
    set(snapshotAtom, next)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

export const setup: PanelSetup = (ctx) => {
  const unsub = plugin.on('eval.snapshot', (snap) => {
    set(snapshotAtom, snap)
    set(loadingAtom, false)
  })
  ctx.subscriptions.push(unsub)

  void plugin
    .request('eval.getSnapshot')
    .then((snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
    })
    .catch((err) => {
      set(errorAtom, err instanceof Error ? err.message : String(err))
      set(loadingAtom, false)
    })
}

function renderDeepEvalSettings(
  status: DeepEvalConfigStatus | undefined,
  alignment: JudgeAlignmentMetrics | undefined,
  busy: boolean
) {
  const judgeMode: JudgeSelectionMode = read(judgeModeAtom) ?? status?.judgeMode ?? 'auto'
  const availableClis = status?.availableClis ?? []
  const cliStatuses = status?.cliStatuses ?? []
  const activeOffsets = alignment?.offsetsByTask ? Object.entries(alignment.offsetsByTask) : []

  const title = status?.ready
    ? availableClis.length >= 2
      ? `Cấu hình AI Judge CLI: Sẵn sàng (${availableClis.join(', ')} · ${status.judgeMode === 'auto' ? 'Auto Cross-Family' : `Cố định ${status.judgeMode}`})`
      : `Cấu hình AI Judge CLI: Sẵn sàng (${availableClis[0]} · Fallback 1 CLI)`
    : 'Cấu hình AI Judge CLI: Chưa tìm thấy CLI nào (agy / claude / codex)'

  const modeOptions = [
    { value: 'auto', label: JUDGE_MODE_LABELS.auto },
    ...ALL_CLI_JUDGES.map((cli) => {
      const avail = availableClis.includes(cli)
      return {
        value: cli,
        label: avail ? JUDGE_MODE_LABELS[cli] : `${JUDGE_MODE_LABELS[cli]} (Chưa cài)`
      }
    })
  ]

  return (
    <Box border radius="md" padding="xs" background="muted">
      <Collapsible title={title} defaultOpen={!status?.ready}>
        <Stack gap="sm">
          <Text size="xs" muted>
            Chấm điểm 3 trục trực tiếp bằng CLI AI có sẵn trên máy (agy, claude, codex) ở chế độ chỉ
            đọc không side-effect — không cần API Key ngoài và không cần cài Python.
          </Text>

          {cliStatuses.length > 0 && (
            <Row gap="xs" wrap>
              {cliStatuses.map((cs) => (
                <Badge key={cs.cli} tone={cs.available ? 'success' : 'neutral'}>
                  {cs.available
                    ? `${cs.cli}: Sẵn sàng${cs.version ? ` (${cs.version})` : ''}`
                    : `${cs.cli}: Chưa cài`}
                </Badge>
              ))}
            </Row>
          )}

          {!status?.ready && (
            <Callout tone="danger" title="Chưa tìm thấy CLI Judge nào trên máy">
              <Text size="xs">
                Cần cài đặt và đăng nhập ít nhất 1 trong 3 công cụ dòng lệnh: agy (Antigravity CLI),
                claude (Claude Code CLI) hoặc codex (Codex CLI), sau đó bấm &quot;Kiểm tra lại
                CLI&quot;.
              </Text>
            </Callout>
          )}

          {status?.singleCliFallback && availableClis.length === 1 && (
            <Callout
              tone="warning"
              title={`Chế độ 1 CLI duy nhất (${CLI_JUDGE_LABELS[availableClis[0]]})`}
            >
              <Text size="xs">
                Máy hiện chỉ có 1 CLI khả dụng. Ở chế độ Tự động, plugin vẫn chấm bình thường (tự
                động fallback cùng họ khi chấm phiên cùng họ và gắn cảnh báo nhẹ về thiên vị). Cài
                thêm 1 CLI khác họ nếu muốn Cross-Family đầy đủ.
              </Text>
            </Callout>
          )}

          <KeyValue
            label="Trạng thái CLI Judge & Hiệu chuẩn"
            items={[
              {
                label: 'CLI khả dụng',
                value:
                  availableClis.length > 0
                    ? `${availableClis.join(', ')}${availableClis.length >= 2 ? ' (Cross-Family tự động)' : ' (1 CLI · tự động fallback khi cần)'}`
                    : 'Không có (0/3)'
              },
              {
                label: 'Chế độ chọn Judge',
                value: JUDGE_MODE_LABELS[status?.judgeMode ?? 'auto']
              },
              {
                label: 'Độ khớp Judge–User',
                value:
                  alignment && alignment.sampleCount > 0
                    ? `${alignment.agreementRate ?? 0}% khớp · MAE ${alignment.mae?.toFixed(2) ?? '—'}★ (${alignment.sampleCount} lượt vote · ${alignment.calibrationCaseCount} mẫu hiệu chuẩn)`
                    : `Chưa đủ lượt vote (${alignment?.calibrationCaseCount ?? 0} mẫu hiệu chuẩn)`
              },
              ...(activeOffsets.length > 0
                ? [
                    {
                      label: 'Hiệu chuẩn tự động',
                      value: activeOffsets
                        .map(
                          ([t, off]) =>
                            `${TASK_TYPE_LABELS[t as TaskType]}: ${(off ?? 0) > 0 ? '+' : ''}${(off ?? 0).toFixed(1)}★`
                        )
                        .join(' · ')
                    }
                  ]
                : [])
            ]}
          />

          <Select
            label="Chế độ chọn AI Judge"
            value={judgeMode}
            options={modeOptions}
            disabled={busy}
            onChange={(v) => set(judgeModeAtom, v as JudgeSelectionMode)}
          />

          <Row justify="between" align="center" gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onPress={() => {
                void runAction(() => plugin.request('eval.refreshCliJudges'))
              }}
            >
              Kiểm tra lại CLI
            </Button>
            <Button
              size="xs"
              tone="accent"
              disabled={busy}
              onPress={() => {
                void runAction(async () => {
                  const res = await plugin.request('eval.saveDeepEvalConfig', { judgeMode })
                  set(judgeModeAtom, null)
                  return res
                })
              }}
            >
              Lưu chế độ Judge
            </Button>
          </Row>
        </Stack>
      </Collapsible>
    </Box>
  )
}

function renderBatchProgressBanner(batch: BatchDeepEvalState | undefined, busy: boolean) {
  if (!batch) return null

  if (batch.running) {
    const pct =
      batch.total > 0 ? Math.min(100, Math.round((batch.processed / batch.total) * 100)) : 0
    return (
      <Callout
        tone="accent"
        title={`Đang chấm AI Judge hàng loạt (${batch.processed}/${batch.total})`}
        icon="zap"
      >
        <Stack gap="xs">
          <Progress label="Tiến độ chấm AI Judge" labelHidden value={pct} />
          <Text size="xs">
            {batch.message ??
              `Đang chấm AI Judge ${Math.min(batch.processed + 1, batch.total)}/${batch.total}...`}
          </Text>
          <Row justify="between" align="center" gap="xs" wrap>
            <Row gap="xs" wrap>
              <Badge tone="success">{`Xong: ${batch.succeeded}`}</Badge>
              <Badge tone={batch.failed > 0 ? 'danger' : 'neutral'}>{`Lỗi: ${batch.failed}`}</Badge>
              <Badge tone="neutral">{`Bỏ qua: ${batch.skipped}`}</Badge>
            </Row>
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              icon="stop"
              disabled={busy || batch.cancelRequested}
              onPress={() => {
                void runAction(() => plugin.request('eval.cancelBatchDeepEval'))
              }}
            >
              {batch.cancelRequested ? 'Đang dừng...' : 'Dừng chấm'}
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  }

  if (
    (batch.status === 'completed' || batch.status === 'cancelled') &&
    batch.errors.length > 0
  ) {
    return (
      <Callout
        tone="warning"
        title={
          batch.status === 'cancelled'
            ? `Đã dừng chấm AI Judge hàng loạt (${batch.failed} lỗi)`
            : `Chấm AI Judge hàng loạt hoàn tất (${batch.failed} lỗi)`
        }
      >
        <Stack gap="xs">
          {batch.message && <Text size="xs">{batch.message}</Text>}
          {batch.errors.slice(0, 3).map((item) => (
            <Text key={item.runId} size="xs" tone="danger">
              {`• ${item.title}: ${item.message}`}
            </Text>
          ))}
          {batch.errors.length > 3 && (
            <Text size="xs" muted>
              {`... và ${batch.errors.length - 3} phiên lỗi khác.`}
            </Text>
          )}
        </Stack>
      </Callout>
    )
  }

  return null
}

function renderOverviewSection(snap: EvalSnapshot, busy: boolean) {
  const projectFilter = read(projectFilterAtom)
  const agentFilter = read(agentFilterAtom)
  const taskFilter = read(taskFilterAtom)
  const hideEmptyRuns = read(hideEmptyRunsAtom)
  const batchTriageMode = read(batchTriageModeAtom)

  const deepEvalReady = Boolean(snap.deepEvalStatus?.ready)
  const batchRunning = Boolean(snap.batchDeepEval?.running)

  const baseBatchFilter: BatchDeepEvalFilter = {
    ...(projectFilter !== 'all' ? { workspaceName: projectFilter } : {}),
    ...(agentFilter !== 'all' ? { agent: agentFilter } : {}),
    ...(taskFilter !== 'all' ? { taskType: taskFilter as TaskType } : {})
  }
  const hasScopeFilter =
    projectFilter !== 'all' || agentFilter !== 'all' || taskFilter !== 'all' || hideEmptyRuns

  // Exclude 0-diff runs from batch queue when user opted to hide empty runs.
  const batchPool = hideEmptyRuns ? snap.runs.filter((r) => !isEmptyDiffRun(r)) : snap.runs
  const suspectSelection = selectRunsForBatchDeepEval(batchPool, {
    ...baseBatchFilter,
    mode: 'suspect',
    maxRuns: DEFAULT_BATCH_MAX_RUNS
  })
  const filteredSelection = selectRunsForBatchDeepEval(batchPool, {
    ...baseBatchFilter,
    mode: 'filtered',
    maxRuns: DEFAULT_BATCH_MAX_RUNS
  })
  const activeSelection = batchTriageMode === 'suspect' ? suspectSelection : filteredSelection
  const queuedCount = activeSelection.eligible.length
  const batchButtonDisabled = busy || batchRunning || !deepEvalReady || queuedCount === 0

  const requestFilter: BatchDeepEvalFilter = {
    ...baseBatchFilter,
    mode: batchTriageMode,
    maxRuns: DEFAULT_BATCH_MAX_RUNS,
    ...(hideEmptyRuns ? { runIds: activeSelection.eligible.map((r) => r.id) } : {})
  }

  const batchButtonLabel = batchRunning
    ? `Đang chấm AI Judge (${snap.batchDeepEval?.processed ?? 0}/${snap.batchDeepEval?.total ?? queuedCount})...`
    : batchTriageMode === 'suspect'
      ? `Chấm AI Judge ca nghi ngờ (${queuedCount})`
      : `Chấm AI Judge theo bộ lọc (${queuedCount})`

  const triageSummaryText =
    snap.totalRuns === 0
      ? 'Bấm Đồng bộ lịch sử để nạp các phiên chạy gần đây.'
      : batchTriageMode === 'suspect'
        ? suspectSelection.totalSuspects > 0
          ? `Smart Triage: ${suspectSelection.totalSuspects} ca nghi ngờ${hasScopeFilter ? ' theo bộ lọc' : ''} · sẽ chấm ${queuedCount} phiên (giới hạn tối đa ${DEFAULT_BATCH_MAX_RUNS}/đợt).`
          : filteredSelection.totalCandidates > 0
            ? `Không có ca nghi ngờ nào (còn ${filteredSelection.totalCandidates} phiên thường chưa chấm — có thể chọn "Theo bộ lọc" tối đa ${DEFAULT_BATCH_MAX_RUNS} phiên).`
            : `Tất cả phiên hợp lệ đã có AI Judge${suspectSelection.skippedAlreadyJudged > 0 ? ` (${suspectSelection.skippedAlreadyJudged} phiên)` : ''}.`
        : filteredSelection.totalCandidates > 0
          ? `Sẽ chấm ${queuedCount}/${filteredSelection.totalCandidates} phiên gần nhất chưa có AI Judge${hasScopeFilter ? ' theo bộ lọc' : ''} (giới hạn tối đa ${DEFAULT_BATCH_MAX_RUNS}/đợt).`
          : `Tất cả phiên hợp lệ đã có AI Judge${filteredSelection.skippedAlreadyJudged > 0 ? ` (${filteredSelection.skippedAlreadyJudged} phiên)` : ''}.`

  return (
    <Box border radius="lg" padding="md" background="card">
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading level={3}>Tổng quan &amp; Điều khiển</Heading>
          <Badge tone={deepEvalReady ? 'success' : 'warning'}>
            {deepEvalReady ? 'CLI Judge sẵn sàng' : 'Chưa có CLI Judge'}
          </Badge>
        </Row>

        <Grid columns={3} gap="xs">
          <Box border radius="md" padding="xs" background="muted">
            <Stack gap="none">
              <Text size="xs" muted>
                Đã kiểm chứng
              </Text>
              <Heading level={3}>
                {snap.verifiedRuns}/{snap.totalRuns}
              </Heading>
            </Stack>
          </Box>
          <Box border radius="md" padding="xs" background="muted">
            <Stack gap="none">
              <Text size="xs" muted>
                Đúng lượt đầu
              </Text>
              <Heading level={3}>
                {snap.firstPassRate !== null ? `${snap.firstPassRate}%` : '—'}
              </Heading>
            </Stack>
          </Box>
          <Box border radius="md" padding="xs" background="muted">
            <Stack gap="none">
              <Text size="xs" muted>
                Agent dẫn đầu
              </Text>
              <Heading level={3}>{snap.leadingAgent ?? '—'}</Heading>
            </Stack>
          </Box>
        </Grid>

        {snap.totalRuns > 0 && snap.verifiedRuns === 0 && (
          <Callout tone="warning" title="Dữ liệu hiện tại chưa được kiểm chứng">
            <Text size="xs">
              Các phiên lịch sử chưa có log test hoặc chấm AI Judge nên điểm tạm giữ ở mức 3.0★.
              Bấm &quot;Chấm AI Judge ca nghi ngờ&quot; hoặc đánh giá từng phiên bên dưới để xếp hạng
              chính xác.
            </Text>
          </Callout>
        )}

        <Box border radius="md" padding="sm" background="muted">
          <Stack gap="xs">
            <Select
              label="Chế độ chấm AI Judge"
              value={batchTriageMode}
              disabled={busy || batchRunning}
              options={[
                {
                  value: 'suspect',
                  label: `Chấm ca nghi ngờ (tối đa ${DEFAULT_BATCH_MAX_RUNS} phiên · ${suspectSelection.totalSuspects} ca)`
                },
                {
                  value: 'filtered',
                  label: `Chấm theo bộ lọc (tối đa ${DEFAULT_BATCH_MAX_RUNS} phiên gần nhất · ${filteredSelection.totalCandidates} phiên)`
                }
              ]}
              onChange={(v) => set(batchTriageModeAtom, v as BatchDeepEvalMode)}
            />
            <Row justify="between" align="center" gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="refresh"
                disabled={busy}
                onPress={() => void runAction(() => plugin.request('eval.syncSessions'))}
              >
                Đồng bộ lịch sử
              </Button>
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                icon="zap"
                disabled={batchButtonDisabled}
                tooltip={
                  !deepEvalReady
                    ? 'Cần cài ít nhất 1 CLI (agy, claude hoặc codex) trên máy để chấm'
                    : batchRunning
                      ? 'Đang chấm hàng loạt AI Judge...'
                      : queuedCount === 0
                        ? batchTriageMode === 'suspect'
                          ? 'Không có ca nghi ngờ nào cần chấm AI Judge'
                          : 'Không còn phiên chưa chấm AI Judge nào'
                        : `Chấm tuần tự tối đa ${queuedCount} phiên (${batchTriageMode === 'suspect' ? 'ca nghi ngờ' : 'theo bộ lọc hiện tại'})`
                }
                onPress={() => {
                  void runAction(() => plugin.request('eval.runBatchDeepEval', requestFilter))
                }}
              >
                {batchButtonLabel}
              </Button>
            </Row>
            <Text size="xs" muted>
              {triageSummaryText}
            </Text>
            {snap.lastNotice && (
              <Text size="xs" muted>
                {snap.lastNotice}
              </Text>
            )}
          </Stack>
        </Box>

        {renderBatchProgressBanner(snap.batchDeepEval, busy)}

        {renderDeepEvalSettings(snap.deepEvalStatus, snap.alignment, busy || batchRunning)}
      </Stack>
    </Box>
  )
}

function renderAgentPerformanceSubTab(snap: EvalSnapshot) {
  const selectedTask = read(advisorTaskAtom)
  const selectedAgentName = read(selectedAgentAtom)
  const rec = snap.recommendations[selectedTask]

  const taskOptions = ALL_TASK_TYPES.map((t) => ({
    value: t,
    label: TASK_TYPE_LABELS[t]
  }))

  const matrixRows = snap.matrix.map((row) => ({
    key: row.agent,
    cells: {
      agent: `${row.agent} (${row.overallStars?.toFixed(1) ?? '—'}★)`,
      bugfix: formatStarCell(row.byTask.bugfix.avgStars, row.byTask.bugfix.count),
      feature: formatStarCell(row.byTask.feature.avgStars, row.byTask.feature.count),
      refactor: formatStarCell(row.byTask.refactor.avgStars, row.byTask.refactor.count),
      ui: formatStarCell(row.byTask.ui.avgStars, row.byTask.ui.count)
    }
  }))

  const selectedAgentRow =
    snap.matrix.find((m) => m.agent === selectedAgentName) ?? snap.matrix[0] ?? null

  return (
    <Stack gap="sm">
      <Callout
        tone={rec.recommendedAgent ? 'accent' : 'neutral'}
        title="Gợi ý chọn Agent cho việc sắp làm"
        icon="bot"
      >
        <Stack gap="xs">
          <Row justify="between" align="center" gap="sm" wrap>
            <Text size="xs" muted>
              Loại việc muốn giao:
            </Text>
            <Select
              label="Loại việc"
              labelHidden
              value={selectedTask}
              options={taskOptions}
              onChange={(v) => set(advisorTaskAtom, v as TaskType)}
            />
          </Row>
          {rec.recommendedAgent ? (
            <Row gap="xs" align="center" wrap>
              <Badge tone={scoreTone(rec.avgStars)}>
                {rec.recommendedAgent} · {rec.avgStars?.toFixed(1)}★
              </Badge>
              <Text size="xs">{rec.reason}</Text>
            </Row>
          ) : (
            <Text size="xs" muted>
              {rec.reason}
            </Text>
          )}
        </Stack>
      </Callout>

      <Table
        label="Ma trận Agent theo loại việc"
        maxHeight="sm"
        selectionMode="single"
        selected={selectedAgentRow ? [selectedAgentRow.agent] : []}
        emptyText="Chưa có dữ liệu chạy. Hãy đồng bộ lịch sử hoặc chạy 1 task agent."
        columns={[
          { key: 'agent', label: 'Agent', width: 'sm' },
          { key: 'bugfix', label: 'Bugfix', width: 'xs' },
          { key: 'feature', label: 'Feature', width: 'xs' },
          { key: 'refactor', label: 'Refactor', width: 'xs', hideBelow: 'sm' },
          { key: 'ui', label: 'UI', width: 'xs', hideBelow: 'sm' }
        ]}
        rows={matrixRows}
        onSelectionChange={({ keys }) => set(selectedAgentAtom, keys[0] ?? null)}
        onRowAction={({ key }) => set(selectedAgentAtom, key)}
      />

      {selectedAgentRow && (
        <Box border radius="md" padding="sm" background="muted">
          <Stack gap="xs">
            <Row justify="between" align="center" gap="xs" wrap>
              <Text size="sm" weight="semibold">
                {selectedAgentRow.agent} ({selectedAgentRow.overallStars?.toFixed(1) ?? '—'}★)
              </Text>
              <Badge tone={selectedAgentRow.verifiedRuns > 0 ? 'success' : 'neutral'}>
                {selectedAgentRow.verifiedRuns}/{selectedAgentRow.totalRuns} đã kiểm chứng
              </Badge>
            </Row>
            <Text size="xs">{selectedAgentRow.explanation}</Text>
            <KeyValue
              label="Số liệu thực tế"
              items={[
                { label: 'Đúng ngay lượt đầu', value: `${selectedAgentRow.firstPassRate ?? 0}%` },
                {
                  label: 'Thời gian TB',
                  value: formatDuration(selectedAgentRow.avgDurationMs ?? 0)
                },
                { label: 'Token TB', value: formatTokens(selectedAgentRow.avgTokens ?? 0) },
                {
                  label: 'Test đạt / lỗi',
                  value: `${selectedAgentRow.testPassCount} / ${selectedAgentRow.testFailCount}`
                }
              ]}
            />
          </Stack>
        </Box>
      )}
    </Stack>
  )
}

function renderSkillImpactSubTab(snap: EvalSnapshot) {
  const selectedSkillName = read(selectedSkillAtom)
  const rows = snap.skills.map((sk) => {
    const deltaText =
      sk.starDelta === null
        ? '—'
        : sk.starDelta >= 0
          ? `+${sk.starDelta.toFixed(1)}★`
          : `${sk.starDelta.toFixed(1)}★`
    const tokText =
      sk.tokenDeltaPct === null
        ? formatTokens(sk.avgTokensWithSkill)
        : sk.tokenDeltaPct >= 0
          ? `+${sk.tokenDeltaPct}%`
          : `${sk.tokenDeltaPct}%`
    const verdictText =
      sk.verdict === 'effective'
        ? 'Hiệu quả'
        : sk.verdict === 'token_heavy'
          ? 'Tốn token'
          : 'Trung tính'

    return {
      key: sk.skill,
      cells: {
        skill: sk.skill,
        count: sk.usageCount,
        stars: `${sk.avgStarsWithSkill.toFixed(1)}★`,
        delta: deltaText,
        tokens: tokText,
        verdict: verdictText
      }
    }
  })

  const selectedSkillRow =
    snap.skills.find((s) => s.skill === selectedSkillName) ?? snap.skills[0] ?? null

  return (
    <Stack gap="sm">
      <Table
        label="Thống kê hiệu quả Skill"
        maxHeight="sm"
        selectionMode="single"
        selected={selectedSkillRow ? [selectedSkillRow.skill] : []}
        emptyText="Chưa ghi nhận lượt dùng Skill nào trong các phiên đã chấm."
        columns={[
          { key: 'skill', label: 'Skill', width: 'md' },
          { key: 'count', label: 'Lượt', width: 'xs' },
          { key: 'stars', label: 'Sao', width: 'xs' },
          { key: 'delta', label: '+/- Sao', width: 'xs', hideBelow: 'sm' },
          { key: 'tokens', label: 'Token', width: 'xs', hideBelow: 'sm' },
          { key: 'verdict', label: 'Đánh giá', width: 'sm' }
        ]}
        rows={rows}
        onSelectionChange={({ keys }) => set(selectedSkillAtom, keys[0] ?? null)}
        onRowAction={({ key }) => set(selectedSkillAtom, key)}
      />

      {selectedSkillRow && (
        <Box border radius="md" padding="sm" background="muted">
          <Stack gap="xs">
            <Row justify="between" align="center" wrap>
              <Text size="sm" weight="semibold">
                {selectedSkillRow.skill}
              </Text>
              <Badge
                tone={
                  selectedSkillRow.verdict === 'effective'
                    ? 'success'
                    : selectedSkillRow.verdict === 'token_heavy'
                      ? 'danger'
                      : 'neutral'
                }
              >
                {selectedSkillRow.verdict === 'effective'
                  ? 'Hiệu quả'
                  : selectedSkillRow.verdict === 'token_heavy'
                    ? 'Tốn token'
                    : 'Trung tính'}
              </Badge>
            </Row>
            <Text size="xs">{selectedSkillRow.explanation}</Text>
            <KeyValue
              label="Thông số chi tiết"
              items={[
                {
                  label: 'Phiên đã kiểm chứng',
                  value: `${selectedSkillRow.verifiedCount} / ${selectedSkillRow.usageCount} phiên (cần >= 2 để kết luận)`
                },
                {
                  label: 'Sao (Có Skill / Không Skill)',
                  value: `${selectedSkillRow.avgStarsWithSkill.toFixed(1)}★ (${selectedSkillRow.usageCount} phiên) vs ${selectedSkillRow.baselineStars !== null ? `${selectedSkillRow.baselineStars.toFixed(1)}★ (${selectedSkillRow.baselineCount} phiên)` : 'Chưa có mốc'}`
                },
                {
                  label: 'Đúng lượt đầu (1-Pass)',
                  value:
                    selectedSkillRow.firstPassRateWithSkill !== null
                      ? `${selectedSkillRow.firstPassRateWithSkill}% (không Skill: ${selectedSkillRow.baselineFirstPassRate ?? '—'}%)`
                      : '—'
                },
                {
                  label: 'Test đạt / lỗi',
                  value:
                    selectedSkillRow.testPassCount + selectedSkillRow.testFailCount > 0
                      ? `${selectedSkillRow.testPassCount} đạt · ${selectedSkillRow.testFailCount} lỗi`
                      : 'Chưa ghi nhận log test'
                },
                {
                  label: 'Thời gian TB / Token TB',
                  value: `${formatDuration(selectedSkillRow.avgDurationWithSkill ?? 0)} · ${formatTokens(selectedSkillRow.avgTokensWithSkill)} tok`
                }
              ]}
            />
            {selectedSkillRow.sampleRuns.length > 0 && (
              <Stack gap="none">
                <Text size="xs" weight="medium">
                  Các phiên đã dùng Skill này:
                </Text>
                {selectedSkillRow.sampleRuns.map((sr, i) => (
                  <Text key={`${sr.title}_${i}`} size="xs" muted>
                    • [{sr.agent}] {sr.title} ({sr.stars.toFixed(1)}★)
                  </Text>
                ))}
              </Stack>
            )}
          </Stack>
        </Box>
      )}
    </Stack>
  )
}

function renderAnalyticsSection(snap: EvalSnapshot) {
  const analyticsOpen = read(analyticsOpenAtom)
  const analyticsTab = read(analyticsTabAtom)

  return (
    <Box border radius="lg" padding="md" background="card">
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading level={3}>Hiệu suất Agent &amp; Tác động Skill</Heading>
          <Row gap="xs" align="center">
            <Badge tone="neutral">{`${snap.matrix.length} agent · ${snap.skills.length} skill`}</Badge>
            <Button
              size="xs"
              variant="ghost"
              icon={analyticsOpen ? 'collapse' : 'expand'}
              onPress={() => set(analyticsOpenAtom, !analyticsOpen)}
            >
              {analyticsOpen ? 'Thu gọn' : 'Mở rộng'}
            </Button>
          </Row>
        </Row>

        {!analyticsOpen ? (
          <Text size="xs" muted>
            {`Agent dẫn đầu: ${snap.leadingAgent ?? '—'} · Skill nổi bật: ${snap.topSkill ?? '—'} — bấm "Mở rộng" để xem bảng so sánh.`}
          </Text>
        ) : (
          <Tabs
            label="Phân tích Hiệu suất & Skill"
            value={analyticsTab}
            onChange={(v) => set(analyticsTabAtom, v as AnalyticsTab)}
          >
            <Tab value="agents" label="Hiệu suất Agent" icon="bar-chart-3">
              {renderAgentPerformanceSubTab(snap)}
            </Tab>
            <Tab value="skills" label="Tác động Skill" icon="zap">
              {renderSkillImpactSubTab(snap)}
            </Tab>
          </Tabs>
        )}
      </Stack>
    </Box>
  )
}

function renderRunCard(
  run: EvaluatedRun,
  busy: boolean,
  deepEvalReady: boolean,
  batchRunning: boolean
) {
  const currentTags = run.userFeedback?.tags ?? []
  const toggleVote = (target: 'up' | 'down') => {
    const nextVote: UserVote = run.userVote === target ? null : target
    void runAction(() =>
      plugin.request('eval.voteRun', {
        runId: run.id,
        vote: nextVote,
        ...(nextVote === 'down' && currentTags.length > 0 ? { tags: currentTags } : {})
      })
    )
  }

  const toggleFeedbackTag = (tag: FeedbackReasonTag) => {
    const nextTags = currentTags.includes(tag)
      ? currentTags.filter((t) => t !== tag)
      : [...currentTags, tag]
    void runAction(() =>
      plugin.request('eval.voteRun', {
        runId: run.id,
        vote: 'down',
        tags: nextTags
      })
    )
  }

  const conf = confidenceBadge(run)
  const mode: TaskMode = run.taskMode ?? 'code'
  const emptyDiff = isEmptyDiffRun(run)
  const antiTamperCount = run.antiTamperFlags?.length ?? 0
  const visibleSkills = run.skillsUsed.slice(0, 2)
  const extraSkillCount = Math.max(0, run.skillsUsed.length - visibleSkills.length)
  const isExpanded = Boolean(read(expandedRunIdsAtom)[run.id])

  return (
    <Box key={run.id} border radius="md" padding="sm" background="muted">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Text weight="semibold" truncate>
            {run.title}
          </Text>
          <Badge tone={scoreTone(run.finalScore)}>{run.finalScore.toFixed(1)}★</Badge>
        </Row>

        <Text size="xs" muted>
          {`${run.workspaceName || 'Workspace'} · ${run.agent} · ${TASK_TYPE_LABELS[run.taskType]} · ${formatDuration(run.durationMs)} · ${formatTokens(run.totalTokens)} tok`}
        </Text>

        <Row gap="xs" wrap>
          <Badge tone={conf.tone}>{conf.label}</Badge>
          {!run.deepEval && isSuspectRunForTriage(run) && <Badge tone="warning">Cần soi</Badge>}
          <Badge tone={emptyDiff ? 'neutral' : 'accent'}>
            {emptyDiff ? '0 diff' : `+${run.diffInsertions}/-${run.diffDeletions}`}
          </Badge>
          {run.buildSignal && run.buildSignal !== 'unknown' && (
            <Badge tone={run.buildSignal === 'pass' ? 'success' : 'danger'}>
              {run.buildSignal === 'pass' ? 'Build đạt' : 'Build lỗi'}
            </Badge>
          )}
          {run.testSignal !== 'unknown' && (
            <Badge tone={run.testSignal === 'pass' ? 'success' : 'danger'}>
              {run.testSignal === 'pass' ? 'Test đạt' : 'Test lỗi'}
            </Badge>
          )}
          {antiTamperCount > 0 && (
            <Badge tone="danger">{`Anti-Tamper (${antiTamperCount})`}</Badge>
          )}
          {run.ceilingApplied && run.finalScore <= run.ceilingApplied.cap && (
            <Badge tone="warning">{`Trần ${run.ceilingApplied.cap.toFixed(1)}★`}</Badge>
          )}
          {run.trajectory?.editedAfterLastVerify && <Badge tone="warning">Sửa sau verify</Badge>}
          {run.trajectory && run.trajectory.errorLoopCount > 0 && (
            <Badge tone="danger">{`Lặp lỗi (${run.trajectory.errorLoopCount})`}</Badge>
          )}
          {visibleSkills.map((sk) => (
            <Badge key={sk} tone="accent">
              {`skill: ${sk}`}
            </Badge>
          ))}
          {extraSkillCount > 0 && <Badge tone="neutral">{`+${extraSkillCount} skill`}</Badge>}
        </Row>

        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              tone="accent"
              disabled={busy || batchRunning || !deepEvalReady}
              tooltip={
                !deepEvalReady
                  ? 'Cần cài ít nhất 1 CLI (agy, claude hoặc codex) trên máy để chấm'
                  : batchRunning
                    ? 'Đang chấm hàng loạt AI Judge — vui lòng đợi hoặc bấm Dừng'
                    : 'Chấm sâu 3 trục bằng CLI cục bộ (agy / claude / codex) — tự chọn khác họ nếu có'
              }
              onPress={() => {
                void runAction(() =>
                  plugin.request('eval.runDeepEval', { runId: run.id }, { timeoutMs: 120_000 })
                )
              }}
            >
              Chấm AI Judge
            </Button>
            <Button
              size="xs"
              variant={run.userVote === 'up' ? 'solid' : 'outline'}
              tone={run.userVote === 'up' ? 'success' : 'neutral'}
              disabled={busy}
              onPress={() => toggleVote('up')}
            >
              Tốt
            </Button>
            <Button
              size="xs"
              variant={run.userVote === 'down' ? 'solid' : 'outline'}
              tone={run.userVote === 'down' ? 'danger' : 'neutral'}
              disabled={busy}
              onPress={() => toggleVote('down')}
            >
              Chưa ổn
            </Button>
          </Row>
        </Row>

        {run.userVote === 'down' && (
          <Stack gap="xs">
            <Text size="xs" muted>
              Chọn nhanh lý do (giúp hiệu chuẩn AI Judge):
            </Text>
            <Row gap="xs" wrap>
              {ALL_FEEDBACK_TAGS.map((tag) => {
                const active = currentTags.includes(tag)
                return (
                  <Button
                    key={tag}
                    size="xs"
                    variant={active ? 'solid' : 'outline'}
                    tone={active ? 'danger' : 'neutral'}
                    disabled={busy}
                    onPress={() => toggleFeedbackTag(tag)}
                  >
                    {FEEDBACK_TAG_LABELS[tag]}
                  </Button>
                )
              })}
            </Row>
          </Stack>
        )}

        <Collapsible
          title="Chi tiết chấm điểm, nhận xét AI & Chỉnh sửa"
          open={isExpanded}
          onChange={(open) =>
            update(expandedRunIdsAtom, (prev) => ({ ...prev, [run.id]: open }))
          }
        >
          {isExpanded ? (
            <Stack gap="sm">
              {renderScoreDetails(run)}
              <Separator />
              <Stack gap="xs">
                <Text size="xs" weight="semibold">
                  Chỉnh sửa phiên chạy
                </Text>
                <Row justify="between" align="center" gap="xs" wrap>
                  <Row gap="xs" wrap>
                    <Select
                      label="Đổi loại việc"
                      value={run.taskType}
                      options={ALL_TASK_TYPES.map((t) => ({
                        value: t,
                        label: TASK_TYPE_LABELS[t]
                      }))}
                      disabled={busy}
                      onChange={(val) => {
                        void runAction(() =>
                          plugin.request('eval.overrideTaskType', {
                            runId: run.id,
                            taskType: val as TaskType
                          })
                        )
                      }}
                    />
                    <Select
                      label="Chế độ tác vụ"
                      value={mode}
                      options={[
                        { value: 'code', label: TASK_MODE_LABELS.code },
                        { value: 'qa', label: TASK_MODE_LABELS.qa }
                      ]}
                      disabled={busy}
                      onChange={(val) => {
                        void runAction(() =>
                          plugin.request('eval.overrideTaskMode', {
                            runId: run.id,
                            taskMode: val as TaskMode
                          })
                        )
                      }}
                    />
                  </Row>
                  <Button
                    size="xs"
                    variant="ghost"
                    tone="danger"
                    disabled={busy}
                    onPress={() => {
                      void runAction(() => plugin.request('eval.deleteRun', { runId: run.id }))
                    }}
                  >
                    Xóa phiên
                  </Button>
                </Row>
              </Stack>
            </Stack>
          ) : null}
        </Collapsible>
      </Stack>
    </Box>
  )
}

function renderSessionsSection(snap: EvalSnapshot, busy: boolean) {
  const projectFilter = read(projectFilterAtom)
  const agentFilter = read(agentFilterAtom)
  const judgeStatusFilter = read(judgeStatusFilterAtom)
  const taskFilter = read(taskFilterAtom)
  const hideEmptyRuns = read(hideEmptyRunsAtom)
  const currentPage = read(sessionPageAtom)
  const cleanupOpen = read(cleanupOpenAtom)
  const cleanupMode = read(cleanupModeAtom)

  const deepEvalReady = Boolean(snap.deepEvalStatus?.ready)
  const batchRunning = Boolean(snap.batchDeepEval?.running)

  const uniqueProjects = Array.from(new Set(snap.runs.map((r) => r.workspaceName))).sort()
  if (projectFilter !== 'all' && !uniqueProjects.includes(projectFilter)) {
    uniqueProjects.push(projectFilter)
  }
  const uniqueAgents = Array.from(new Set(snap.runs.map((r) => r.agent))).sort()
  if (agentFilter !== 'all' && !uniqueAgents.includes(agentFilter)) {
    uniqueAgents.push(agentFilter)
  }

  const orderedRuns = sortRunsNewestFirst(snap.runs)
  const matchingWithoutEmptyToggle = orderedRuns.filter((r) => {
    if (projectFilter !== 'all' && r.workspaceName !== projectFilter) return false
    if (agentFilter !== 'all' && r.agent !== agentFilter) return false
    if (judgeStatusFilter === 'judged' && !r.deepEval) return false
    if (judgeStatusFilter === 'unjudged' && r.deepEval) return false
    if (taskFilter !== 'all' && r.taskType !== taskFilter) return false
    return true
  })

  const filtered = hideEmptyRuns
    ? matchingWithoutEmptyToggle.filter((r) => !isEmptyDiffRun(r))
    : matchingWithoutEmptyToggle
  const hiddenEmptyCount = matchingWithoutEmptyToggle.length - filtered.length

  const hasActiveFilter =
    projectFilter !== 'all' ||
    agentFilter !== 'all' ||
    judgeStatusFilter !== 'all' ||
    taskFilter !== 'all' ||
    hideEmptyRuns

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(Math.max(1, currentPage), totalPages)
  const startIdx = (safePage - 1) * PAGE_SIZE
  const pageRuns = filtered.slice(startIdx, startIdx + PAGE_SIZE)
  const endIdx = startIdx + pageRuns.length

  const emptyRunIds = selectCleanupTargets(snap.runs, filtered, 'empty')
  const oldRunIds = selectCleanupTargets(snap.runs, filtered, 'old')
  const filteredRunIds = selectCleanupTargets(snap.runs, filtered, 'filtered')
  const allRunIds = selectCleanupTargets(snap.runs, filtered, 'all')
  const activeCleanupIds = selectCleanupTargets(snap.runs, filtered, cleanupMode)

  const openOrCloseCleanup = () => {
    if (cleanupOpen) {
      set(cleanupOpenAtom, false)
      return
    }
    if (emptyRunIds.length > 0) set(cleanupModeAtom, 'empty')
    else if (oldRunIds.length > 0) set(cleanupModeAtom, 'old')
    else if (hasActiveFilter && filteredRunIds.length > 0) set(cleanupModeAtom, 'filtered')
    else set(cleanupModeAtom, 'all')
    set(cleanupOpenAtom, true)
  }

  const resetFilters = () => {
    set(projectFilterAtom, 'all')
    set(agentFilterAtom, 'all')
    set(judgeStatusFilterAtom, 'all')
    set(taskFilterAtom, 'all')
    set(hideEmptyRunsAtom, false)
    set(sessionPageAtom, 1)
  }

  const executeCleanup = () => {
    if (activeCleanupIds.length === 0) return
    void runAction(async () => {
      const next =
        cleanupMode === 'all'
          ? await plugin.request('eval.clearAll')
          : await plugin.request('eval.deleteRuns', { runIds: activeCleanupIds })
      set(cleanupOpenAtom, false)
      set(sessionPageAtom, 1)
      return next
    })
  }

  return (
    <Box border radius="lg" padding="md" background="card">
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading level={3}>Danh sách Phiên làm việc</Heading>
          <Row gap="xs" align="center">
            <Badge tone="accent">{`${filtered.length}/${snap.runs.length} phiên`}</Badge>
            <Button
              size="xs"
              variant={cleanupOpen ? 'solid' : 'ghost'}
              tone="danger"
              icon="delete"
              disabled={busy || batchRunning || snap.runs.length === 0}
              onPress={openOrCloseCleanup}
            >
              Dọn phiên
            </Button>
          </Row>
        </Row>

        <Box border radius="md" padding="sm" background="muted">
          <Stack gap="xs">
            <Grid columns={2} gap="xs">
              <Select
                label="Lọc theo Dự án"
                labelHidden
                value={projectFilter}
                options={[
                  { value: 'all', label: 'Tất cả Dự án' },
                  ...uniqueProjects.map((p) => ({ value: p, label: p }))
                ]}
                onChange={(v) => {
                  set(projectFilterAtom, v)
                  set(sessionPageAtom, 1)
                }}
              />
              <Select
                label="Lọc theo Agent"
                labelHidden
                value={agentFilter}
                options={[
                  { value: 'all', label: 'Tất cả Agent' },
                  ...uniqueAgents.map((a) => ({ value: a, label: a }))
                ]}
                onChange={(v) => {
                  set(agentFilterAtom, v)
                  set(sessionPageAtom, 1)
                }}
              />
              <Select
                label="Trạng thái AI Judge"
                labelHidden
                value={judgeStatusFilter}
                options={[
                  { value: 'all', label: 'AI Judge: Tất cả' },
                  { value: 'unjudged', label: 'AI Judge: Chưa chấm' },
                  { value: 'judged', label: 'AI Judge: Đã chấm' }
                ]}
                onChange={(v) => {
                  set(judgeStatusFilterAtom, v as JudgeStatusFilter)
                  set(sessionPageAtom, 1)
                }}
              />
              <Select
                label="Lọc theo Loại việc"
                labelHidden
                value={taskFilter}
                options={[
                  { value: 'all', label: 'Tất cả Loại việc' },
                  ...ALL_TASK_TYPES.map((t) => ({ value: t, label: TASK_TYPE_LABELS[t] }))
                ]}
                onChange={(v) => {
                  set(taskFilterAtom, v)
                  set(sessionPageAtom, 1)
                }}
              />
            </Grid>

            <Row justify="between" align="center" gap="xs" wrap>
              <Switch
                label="Ẩn phiên rỗng (0 diff)"
                checked={hideEmptyRuns}
                onChange={(checked) => {
                  set(hideEmptyRunsAtom, checked)
                  set(sessionPageAtom, 1)
                }}
              />
              {hasActiveFilter && (
                <Button size="xs" variant="ghost" onPress={resetFilters}>
                  Đặt lại bộ lọc
                </Button>
              )}
            </Row>
          </Stack>
        </Box>

        {cleanupOpen && (
          <Box border="warning" radius="md" padding="sm" background="muted">
            <Stack gap="xs">
              <Text size="xs" weight="semibold">
                Dọn bớt phiên cũ / phiên rỗng (xác nhận trước khi xóa)
              </Text>
              <Select
                label="Phạm vi dọn phiên"
                value={cleanupMode}
                disabled={busy || batchRunning}
                options={[
                  { value: 'empty', label: `Phiên rỗng 0 diff (${emptyRunIds.length} phiên)` },
                  {
                    value: 'old',
                    label: `Phiên cũ ngoài ${KEEP_RECENT_COUNT} phiên gần nhất (${oldRunIds.length} phiên)`
                  },
                  {
                    value: 'filtered',
                    label: `Các phiên khớp bộ lọc hiện tại (${filteredRunIds.length} phiên)`
                  },
                  { value: 'all', label: `Toàn bộ lịch sử (${allRunIds.length} phiên)` }
                ]}
                onChange={(v) => set(cleanupModeAtom, v as CleanupMode)}
              />
              <Text size="xs" tone={activeCleanupIds.length > 0 ? 'warning' : 'neutral'}>
                {activeCleanupIds.length > 0
                  ? `Sẽ xóa vĩnh viễn ${activeCleanupIds.length} phiên (không thể hoàn tác).`
                  : 'Không có phiên nào thuộc phạm vi đã chọn.'}
              </Text>
              <Row justify="end" align="center" gap="xs">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onPress={() => set(cleanupOpenAtom, false)}
                >
                  Hủy
                </Button>
                <Button
                  size="xs"
                  variant="solid"
                  tone="danger"
                  disabled={busy || batchRunning || activeCleanupIds.length === 0}
                  onPress={executeCleanup}
                >
                  {`Xác nhận xóa (${activeCleanupIds.length})`}
                </Button>
              </Row>
            </Stack>
          </Box>
        )}

        {filtered.length === 0 ? (
          <EmptyState
            title="Chưa có phiên chạy nào khớp bộ lọc"
            description={
              hasActiveFilter
                ? 'Thử tắt bộ lọc hoặc tắt mục Ẩn phiên rỗng (0 diff) để xem thêm phiên.'
                : 'Bấm Đồng bộ lịch sử ở khối Tổng quan để nạp các session gần đây.'
            }
            icon="bar-chart-3"
          />
        ) : (
          <Stack gap="sm">
            <Text size="xs" muted>
              {`Hiển thị ${startIdx + 1}–${endIdx} / ${filtered.length} phiên gần nhất${hiddenEmptyCount > 0 ? ` · đã ẩn ${hiddenEmptyCount} phiên rỗng` : ''}`}
            </Text>

            <Stack gap="sm">
              {pageRuns.map((run) => renderRunCard(run, busy, deepEvalReady, batchRunning))}
            </Stack>

            {totalPages > 1 && (
              <Box border radius="md" padding="xs" background="muted">
                <Row justify="between" align="center" gap="xs">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={safePage <= 1}
                    onPress={() => set(sessionPageAtom, Math.max(1, safePage - 1))}
                  >
                    Trang trước
                  </Button>
                  <Text size="xs" muted>
                    {`Trang ${safePage} / ${totalPages}`}
                  </Text>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={safePage >= totalPages}
                    onPress={() => set(sessionPageAtom, Math.min(totalPages, safePage + 1))}
                  >
                    Trang sau
                  </Button>
                </Row>
              </Box>
            )}
          </Stack>
        )}
      </Stack>
    </Box>
  )
}

export default function AgentEvaluatorPanel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingAtom)
  const busy = read(busyAtom)
  const err = read(errorAtom)

  if (loading && !snap) {
    return (
      <Stack gap="md" align="center">
        <Spinner label="Đang tải dữ liệu đánh giá Agent..." />
      </Stack>
    )
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Agent Evaluator</Heading>
          <Badge tone="accent">{snap?.totalRuns ?? 0} phiên</Badge>
        </Row>
        {snap?.lastSyncedAt ? (
          <Text size="xs" muted>
            Đã đồng bộ
          </Text>
        ) : null}
      </Row>

      {err && (
        <Callout tone="danger" title="Lỗi">
          <Text size="sm">{err}</Text>
        </Callout>
      )}

      {snap && (
        <Stack gap="md">
          {renderOverviewSection(snap, busy)}
          {renderAnalyticsSection(snap)}
          {renderSessionsSection(snap, busy)}
        </Stack>
      )}
    </Stack>
  )
}
