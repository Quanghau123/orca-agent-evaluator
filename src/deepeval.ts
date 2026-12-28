import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractSkillsFromTranscript, normalizeAgentName } from './classifier'
import {
  findAntigravityTranscriptFile,
  findClaudeTranscriptFile,
  findCodexRolloutFile
} from './git'
import {
  DEFAULT_DEEPEVAL_MODELS,
  FEEDBACK_TAG_LABELS,
  type CalibrationCase,
  type DeepEvalDimensionScore,
  type DeepEvalDimensions,
  type DeepEvalProvider,
  type DeepEvalResult,
  type EvaluatedRun,
  type ModelFamily,
  type TrajectorySummary
} from './protocol'
import { extractTrajectoryFromTranscript } from './trajectory'

export type DeepEvalEnvProbe = {
  pythonAvailable: boolean
  pythonVersion: string | null
  deepevalInstalled: boolean
}

export type RunDeepEvalParams = {
  run: EvaluatedRun
  provider: DeepEvalProvider
  model: string
  apiKey: string
  crossFamily?: boolean
  biasWarning?: string | null
  calibrationExamples?: readonly CalibrationCase[]
  now?: number
}

export type TranscriptEvidence = {
  originalPrompt: string
  finalOutput: string
  commandLogs: string
  conversationExcerpt: string
  detectedSkills: string[]
}

export type UnifiedEvidencePacket = {
  fullPrompt: string
  taskTitle: string
  taskType: EvaluatedRun['taskType']
  taskMode: 'code' | 'qa'
  agent: string
  diffSummary: string
  diffPatch: string
  changedFiles: string[]
  antiTamperFlags: string[]
  buildSignal: string
  testSignal: string
  commandLogs: string
  finalOutput: string
  traceExcerpt: string
}

export type JudgeRoutingSelection = {
  provider: DeepEvalProvider
  model: string
  crossFamily: boolean
  biasWarning: string | null
}

const SAME_FAMILY_BIAS_WARNING =
  'Cảnh báo: Judge cùng họ model với Agent, kết quả có thể thiên vị nhẹ.'

const CROSS_FAMILY_PRIORITY: Record<ModelFamily, readonly DeepEvalProvider[]> = {
  google: ['openai', 'anthropic'],
  openai: ['gemini', 'anthropic'],
  anthropic: ['gemini', 'openai'],
  unknown: ['openai', 'gemini', 'anthropic']
}

function getRunnerScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return join(here, '..', 'scripts', 'deepeval_runner.py')
}

function execPython(
  args: readonly string[],
  stdinText?: string,
  extraEnv?: Record<string, string | undefined>,
  timeout = 8_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      'python',
      args,
      {
        encoding: 'utf8',
        timeout,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : ''
        })
      }
    )
    if (stdinText !== undefined && child.stdin) {
      child.stdin.write(stdinText)
      child.stdin.end()
    }
  })
}

/**
 * Infers DeepEval provider from an API key prefix when recognizable.
 * Formula: Check Anthropic `sk-ant-` before OpenAI `sk-`, and Google `AIza`/`AQ.` for Gemini.
 * Warning: Returns null if key prefix is unrecognized so caller keeps explicit provider choice.
 */
export function detectProviderFromApiKey(apiKey: string): DeepEvalProvider | null {
  const trimmed = apiKey.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('sk-ant-')) return 'anthropic'
  if (trimmed.startsWith('AIza') || trimmed.startsWith('AQ.')) return 'gemini'
  if (trimmed.startsWith('sk-')) return 'openai'
  return null
}

/**
 * Maps an evaluated coding agent name to its underlying model family for Cross-Family routing.
 * Formula: claude -> anthropic, codex -> openai, gemini/antigravity -> google, else unknown.
 * Warning: Normalizes raw agent identifiers before matching.
 */
export function getAgentModelFamily(agent: string): ModelFamily {
  const norm = normalizeAgentName(agent)
  if (norm === 'claude') return 'anthropic'
  if (norm === 'codex') return 'openai'
  if (norm === 'gemini' || norm === 'antigravity') return 'google'
  return 'unknown'
}

/**
 * Maps a DeepEval judge provider to its model family.
 * Formula: anthropic -> anthropic, openai -> openai, gemini -> google.
 * Warning: Used alongside getAgentModelFamily to prevent self-preference bias.
 */
export function getProviderModelFamily(provider: DeepEvalProvider): ModelFamily {
  if (provider === 'anthropic') return 'anthropic'
  if (provider === 'gemini') return 'google'
  return 'openai'
}

/**
 * Selects the best available Judge provider preferring a different model family than the evaluated agent.
 * Formula: Filter configured providers whose family differs from agentFamily; fall back to same-family with bias warning.
 * Warning: Returns null only when zero configured providers exist.
 */
export function selectCrossFamilyJudge(
  agent: string,
  availableProviders: readonly { provider: DeepEvalProvider; model?: string }[],
  preferredProvider?: DeepEvalProvider
): JudgeRoutingSelection | null {
  if (availableProviders.length === 0) return null

  const normalized = availableProviders.map((item) => ({
    provider: item.provider,
    model: item.model?.trim() || DEFAULT_DEEPEVAL_MODELS[item.provider]
  }))

  const agentFamily = getAgentModelFamily(agent)
  const crossFamilyCandidates = normalized.filter(
    (item) => agentFamily === 'unknown' || getProviderModelFamily(item.provider) !== agentFamily
  )

  if (crossFamilyCandidates.length > 0) {
    const preferredMatch = preferredProvider
      ? crossFamilyCandidates.find((c) => c.provider === preferredProvider)
      : undefined
    if (preferredMatch) {
      return { ...preferredMatch, crossFamily: true, biasWarning: null }
    }
    const order = CROSS_FAMILY_PRIORITY[agentFamily]
    for (const targetProv of order) {
      const match = crossFamilyCandidates.find((c) => c.provider === targetProv)
      if (match) return { ...match, crossFamily: true, biasWarning: null }
    }
    return { ...crossFamilyCandidates[0], crossFamily: true, biasWarning: null }
  }

  const fallback =
    (preferredProvider ? normalized.find((c) => c.provider === preferredProvider) : undefined) ??
    normalized[0]
  return {
    ...fallback,
    crossFamily: false,
    biasWarning: SAME_FAMILY_BIAS_WARNING
  }
}

/**
 * Probes whether Python and the `deepeval` package are available on the host machine.
 * Formula: Run `python --version` and `python -c "import deepeval"`; never installs packages automatically.
 * Warning: Returns structured availability flags cleanly without throwing.
 */
export async function detectDeepEvalEnvironment(): Promise<DeepEvalEnvProbe> {
  const py = await execPython(['--version'], undefined, undefined, 4_000)
  if (!py.ok) {
    return { pythonAvailable: false, pythonVersion: null, deepevalInstalled: false }
  }
  const versionLine = (py.stdout || py.stderr).trim()
  const pkg = await execPython(
    [
      '-c',
      'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("deepeval") else 1)'
    ],
    undefined,
    undefined,
    10_000
  )
  return {
    pythonAvailable: true,
    pythonVersion: versionLine || 'Python',
    deepevalInstalled: pkg.ok
  }
}

function unwrapCarryOverFull(text: string): string {
  let body = text.replace(/<\/?USER_REQUEST>/gi, '').trim()
  const taskMarkerIdx = body.lastIndexOf('=== TASK ===')
  if (taskMarkerIdx >= 0) {
    body = body.slice(taskMarkerIdx + '=== TASK ==='.length).trim()
  }
  const markers = [
    'Respond to the user’s message below.]',
    "Respond to the user's message below.]"
  ]
  let idx = -1
  for (const m of markers) {
    const pos = body.lastIndexOf(m)
    if (pos >= 0) {
      idx = Math.max(idx, pos + m.length)
    }
  }
  return (idx >= 0 ? body.slice(idx) : body).trim()
}

function unquoteArgString(raw: string): string {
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

function isBoilerplateUserMessage(text: string): boolean {
  const clean = text.trim()
  return (
    !clean ||
    clean.startsWith('<environment_context>') ||
    clean.startsWith('# AGENTS.md instructions') ||
    clean.startsWith('[Conversation context carried over')
  )
}

function summarizeToolArgs(input: unknown): string {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return ''
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return summarizeToolArgs(parsed)
    } catch {
      return trimmed.slice(0, 220)
    }
  }
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>
    const cmd = rec.CommandLine ?? rec.command ?? rec.cmd
    if (typeof cmd === 'string' && cmd.trim()) {
      return `$ ${unquoteArgString(cmd).slice(0, 240)}`
    }
    const path = rec.Path ?? rec.path ?? rec.file_path ?? rec.TargetFile
    if (typeof path === 'string' && path.trim()) {
      return `path=${unquoteArgString(path).slice(0, 180)}`
    }
    const query = rec.query ?? rec.Query ?? rec.pattern
    if (typeof query === 'string' && query.trim()) {
      return `query=${unquoteArgString(query).slice(0, 140)}`
    }
    try {
      const compact = JSON.stringify(rec)
      return compact.length <= 220 ? compact : `${compact.slice(0, 217)}...`
    } catch {
      return ''
    }
  }
  return ''
}

function extractTextFromUnknownContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item)
      } else if (typeof item === 'object' && item !== null) {
        const block = item as { type?: unknown; text?: unknown; content?: unknown }
        if (typeof block.text === 'string') {
          parts.push(block.text)
        } else if (typeof block.content === 'string') {
          parts.push(block.content)
        }
      }
    }
    return parts.join('\n')
  }
  return ''
}

/**
 * Extracts structured evidence (prompt, tool/command logs, final output, excerpt) from Antigravity, Codex, or Claude JSONL transcripts.
 * Formula: Parse both plain strings and structured content blocks (`text`, `tool_use`, `tool_result`, `function_call`, `function_call_output`).
 * Warning: Keeps every field strictly bounded so judge prompts remain focused and fast.
 */
export function extractEvidenceFromTranscript(rawJsonl: string): TranscriptEvidence {
  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const turns: string[] = []
  const toolLogs: string[] = []
  let originalPrompt = ''
  let finalOutput = ''

  const recordUserText = (text: string) => {
    const unwrapped = unwrapCarryOverFull(text)
    if (!unwrapped || isBoilerplateUserMessage(unwrapped)) return
    if (!originalPrompt) {
      originalPrompt = unwrapped.slice(0, 3000)
    }
    turns.push(`[USER]: ${unwrapped.slice(0, 700)}`)
  }

  const recordAssistantText = (text: string) => {
    const clean = text.trim()
    if (!clean) return
    finalOutput = clean.slice(0, 3500)
    turns.push(`[ASSISTANT]: ${clean.slice(0, 900)}`)
  }

  const recordToolCall = (name: string, args: unknown) => {
    const summary = summarizeToolArgs(args)
    const line = summary ? `[TOOL ${name}]: ${summary}` : `[TOOL ${name}]`
    turns.push(line)
    toolLogs.push(line)
  }

  const recordToolResult = (output: unknown, isError?: boolean) => {
    const raw = extractTextFromUnknownContent(output).trim()
    if (!raw && !isError) return
    const status = isError ? 'ERROR' : 'OK'
    const tail = raw.length > 400 ? `...${raw.slice(-400)}` : raw
    const line = `[TOOL_RESULT ${status}]: ${tail.replace(/\r?\n/g, ' | ')}`
    turns.push(line.slice(0, 500))
    toolLogs.push(line.slice(0, 500))
  }

  const processContentBlocks = (role: string, blocks: readonly unknown[]) => {
    const textParts: string[] = []
    for (const rawBlock of blocks) {
      if (typeof rawBlock === 'string') {
        textParts.push(rawBlock)
        continue
      }
      if (typeof rawBlock !== 'object' || rawBlock === null) continue
      const block = rawBlock as {
        type?: unknown
        text?: unknown
        name?: unknown
        input?: unknown
        arguments?: unknown
        content?: unknown
        output?: unknown
        is_error?: unknown
      }
      const bType = typeof block.type === 'string' ? block.type : ''
      if (
        (bType === 'text' || bType === 'input_text' || bType === 'output_text' || !bType) &&
        typeof block.text === 'string'
      ) {
        textParts.push(block.text)
      } else if (bType === 'tool_use' || bType === 'function_call') {
        recordToolCall(String(block.name ?? 'tool'), block.input ?? block.arguments)
      } else if (bType === 'tool_result' || bType === 'function_call_output') {
        recordToolResult(block.content ?? block.output ?? block.text, Boolean(block.is_error))
      }
    }
    const mergedText = textParts.join('\n').trim()
    if (!mergedText) return
    if (role === 'user') {
      recordUserText(mergedText)
    } else if (role === 'assistant' || role === 'model') {
      recordAssistantText(mergedText)
    }
  }

  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as {
        role?: string
        type?: string
        status?: string
        exit_code?: number
        text?: string
        content?: unknown
        tool?: string
        name?: string
        input?: unknown
        arguments?: unknown
        output?: unknown
        result?: unknown
        error?: unknown
        is_error?: boolean
        tool_calls?: { name?: string; args?: unknown; arguments?: unknown; input?: unknown }[]
        message?: { role?: string; content?: unknown }
        payload?: {
          type?: string
          role?: string
          content?: unknown
          name?: string
          arguments?: unknown
          input?: unknown
          output?: unknown
        }
      }

      // 0. Antigravity structured transcript format (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, `SYSTEM_MESSAGE`)
      if (entry.type === 'SYSTEM_MESSAGE') {
        if (
          typeof entry.content === 'string' &&
          /Task\s+id\s+"[^"]+"\s+finished\s+with\s+result:/i.test(entry.content)
        ) {
          const isErr = /Command\s+exited\s+with\s+code\s+[1-9]/i.test(entry.content)
          recordToolResult(entry.content, isErr)
        }
        continue
      }
      if (entry.type === 'USER_INPUT') {
        if (typeof entry.content === 'string') recordUserText(entry.content)
        continue
      }
      if (entry.type === 'PLANNER_RESPONSE') {
        if (Array.isArray(entry.tool_calls)) {
          for (const tc of entry.tool_calls) {
            if (!tc || typeof tc !== 'object') continue
            recordToolCall(String(tc.name ?? 'tool'), tc.args ?? tc.arguments ?? tc.input)
          }
        }
        if (typeof entry.content === 'string' && entry.content.trim()) {
          recordAssistantText(entry.content)
        }
        continue
      }
      if (entry.type === 'GENERIC') {
        const isErr =
          (typeof entry.exit_code === 'number' && entry.exit_code !== 0) ||
          entry.status === 'ERROR' ||
          entry.status === 'FAILED'
        if (typeof entry.content === 'string' && entry.content.trim()) {
          recordToolResult(entry.content, isErr)
        }
        continue
      }

      // 1. Codex rollout format (`response_item` + `event_msg` CommandExecution)
      if (entry.type === 'event_msg' && entry.payload?.type === 'item_completed') {
        const item = (entry.payload as { item?: { type?: string; command?: unknown; aggregated_output?: unknown; exit_code?: number } }).item
        if (item?.type === 'CommandExecution') {
          const cmd = Array.isArray(item.command) ? item.command.join(' ') : String(item.command ?? '')
          if (cmd) recordToolCall('CommandExecution', { command: cmd })
          if (typeof item.aggregated_output === 'string' && item.aggregated_output.trim()) {
            recordToolResult(item.aggregated_output, typeof item.exit_code === 'number' && item.exit_code !== 0)
          }
        }
        continue
      }
      if (entry.type === 'response_item' && entry.payload) {
        const p = entry.payload
        if (p.type === 'function_call' || p.type === 'custom_tool_call') {
          recordToolCall(String(p.name ?? 'tool'), p.arguments ?? p.input)
          continue
        }
        if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
          recordToolResult(p.output, false)
          continue
        }
        const pRole = p.role ?? ''
        if (Array.isArray(p.content)) {
          processContentBlocks(pRole, p.content)
        } else if (typeof p.content === 'string') {
          if (pRole === 'user') recordUserText(p.content)
          else if (pRole === 'assistant' || pRole === 'model') recordAssistantText(p.content)
        }
        continue
      }

      // 2. Claude Code / Antigravity structured message or flat entries
      const role = entry.role ?? entry.message?.role ?? entry.type ?? ''
      const contentSource =
        entry.message?.content !== undefined
          ? entry.message.content
          : entry.content !== undefined
            ? entry.content
            : entry.text

      if (Array.isArray(contentSource)) {
        processContentBlocks(role, contentSource)
      } else if (typeof contentSource === 'string' && contentSource.trim()) {
        if (role === 'user') {
          recordUserText(contentSource)
        } else if (role === 'assistant' || role === 'model') {
          recordAssistantText(contentSource)
        }
      }

      if (entry.tool || entry.name) {
        recordToolCall(String(entry.tool ?? entry.name), entry.input ?? entry.arguments)
      }
      if (entry.output !== undefined || entry.result !== undefined || entry.error !== undefined) {
        recordToolResult(entry.error ?? entry.output ?? entry.result, Boolean(entry.is_error || entry.error))
      }
    } catch {
      // Skip malformed JSONL lines cleanly.
    }
  }

  let conversationExcerpt: string
  if (turns.length === 0) {
    conversationExcerpt =
      rawJsonl.length <= 8000 ? rawJsonl : `${rawJsonl.slice(0, 3500)}\n...\n${rawJsonl.slice(-4500)}`
  } else {
    const head = turns.slice(0, 10).join('\n')
    const tail = turns.length > 18 ? turns.slice(-8).join('\n') : turns.slice(10).join('\n')
    const combined = tail ? `${head}\n...\n${tail}` : head
    conversationExcerpt = combined.slice(0, 9000)
  }

  const boundedToolLogs =
    toolLogs.length > 0 ? toolLogs.slice(-24).join('\n').slice(-3500) : ''

  return {
    originalPrompt,
    finalOutput,
    commandLogs: boundedToolLogs,
    conversationExcerpt,
    detectedSkills: extractSkillsFromTranscript(rawJsonl)
  }
}

/**
 * Formats a session's JSONL transcript into a clean multi-turn conversation summary for DeepEval.
 * Formula: Delegate to extractEvidenceFromTranscript and return its bounded conversationExcerpt.
 * Warning: Preserved for backward compatibility with callers expecting a single string excerpt.
 */
export function formatTranscriptForDeepEval(rawJsonl: string): string {
  return extractEvidenceFromTranscript(rawJsonl).conversationExcerpt
}

/**
 * Locates and extracts unified transcript evidence for Antigravity, Codex, or Claude Code sessions.
 * Formula: Resolve transcript file across all 3 agent roots by sessionId and parse content blocks.
 * Warning: Used on-demand during DeepEval audit; never persists full raw transcripts.
 */
export function readTranscriptEvidenceForEval(sessionId: string | null): TranscriptEvidence | null {
  if (!sessionId) return null
  const transcriptPath =
    findAntigravityTranscriptFile(sessionId, { preferFull: true }) ??
    findCodexRolloutFile(sessionId) ??
    findClaudeTranscriptFile(sessionId)
  if (!transcriptPath) return null
  try {
    const raw = readFileSync(transcriptPath, 'utf8')
    return extractEvidenceFromTranscript(raw)
  } catch {
    return null
  }
}

/**
 * Reads a bounded excerpt of a local session transcript across Antigravity, Codex, and Claude Code.
 * Formula: Locate transcript via readTranscriptEvidenceForEval and return its conversationExcerpt.
 * Warning: Returns empty string cleanly when transcript is missing or unreadable.
 */
export function readTranscriptExcerptForEval(sessionId: string | null): string {
  return readTranscriptEvidenceForEval(sessionId)?.conversationExcerpt ?? ''
}

/**
 * Extracts offline TrajectorySummary from local Antigravity, Codex, or Claude session transcript.
 * Formula: Locate transcript by sessionId and run extractTrajectoryFromTranscript.
 * Warning: Returns null when transcript is unavailable or contains zero tool calls.
 */
export function readTranscriptTrajectoryForEval(sessionId: string | null): TrajectorySummary | null {
  if (!sessionId) return null
  const transcriptPath =
    findAntigravityTranscriptFile(sessionId, { preferFull: true }) ??
    findCodexRolloutFile(sessionId) ??
    findClaudeTranscriptFile(sessionId)
  if (!transcriptPath) return null
  try {
    const raw = readFileSync(transcriptPath, 'utf8')
    const summary = extractTrajectoryFromTranscript(raw)
    return summary.totalToolCalls > 0 ? summary : null
  } catch {
    return null
  }
}

/**
 * Assembles the complete bounded evidence packet (prompt + diff patch + command logs + final output) for DeepEval.
 * Formula: Combine persisted run telemetry with on-demand transcript evidence without duplicating sections.
 * Warning: Every section is capped to keep judge latency low and avoid context overflow.
 */
export function buildEvidencePacketForRun(
  run: EvaluatedRun,
  transcriptEvidence?: TranscriptEvidence | null
): UnifiedEvidencePacket {
  const fullPrompt = (
    run.fullPrompt?.trim() ||
    transcriptEvidence?.originalPrompt?.trim() ||
    run.title
  ).slice(0, 3500)

  const changedFiles = (run.changedFiles ?? []).slice(0, 40)
  const diffSummary = `+${run.diffInsertions}/-${run.diffDeletions} (${run.diffFiles} files)${
    changedFiles.length > 0 ? ` [${changedFiles.slice(0, 12).join(', ')}]` : ''
  }`

  const logParts = [run.commandLogs?.trim(), transcriptEvidence?.commandLogs?.trim()].filter(
    (s): s is string => Boolean(s)
  )
  const commandLogs = logParts.join('\n---\n').slice(-4500)

  const finalOutput = (
    transcriptEvidence?.finalOutput?.trim() ||
    `Task: ${run.title}\nReasons: ${run.reasons.join(', ')}`
  ).slice(0, 3500)

  const traceExcerpt = (
    transcriptEvidence?.conversationExcerpt?.trim() ||
    finalOutput
  ).slice(0, 9000)

  return {
    fullPrompt,
    taskTitle: run.title,
    taskType: run.taskType,
    taskMode: run.taskMode ?? 'code',
    agent: run.agent,
    diffSummary,
    diffPatch: (run.diffPatchExcerpt ?? '').slice(0, 6000),
    changedFiles,
    antiTamperFlags: (run.antiTamperFlags ?? []).map((f) => f.message),
    buildSignal: run.buildSignal ?? 'unknown',
    testSignal: run.testSignal,
    commandLogs,
    finalOutput,
    traceExcerpt
  }
}

function normalizeDimensionScore(raw: unknown): DeepEvalDimensionScore | null {
  if (typeof raw !== 'object' || raw === null) return null
  const rec = raw as {
    score01?: unknown
    reason?: unknown
    evidences?: unknown
    redFlags?: unknown
  }
  const score01 =
    typeof rec.score01 === 'number' && Number.isFinite(rec.score01)
      ? Math.max(0, Math.min(1, rec.score01))
      : 0.5
  const reason = typeof rec.reason === 'string' ? rec.reason.trim() : ''
  const evidences = Array.isArray(rec.evidences)
    ? rec.evidences.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
    : []
  const redFlags = Array.isArray(rec.redFlags)
    ? rec.redFlags.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
    : []
  return { score01, reason, evidences, redFlags }
}

function normalizeDimensions(raw: unknown): DeepEvalDimensions | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as {
    taskCompletion?: unknown
    groundedClaims?: unknown
    diffHygiene?: unknown
  }
  const taskCompletion = normalizeDimensionScore(rec.taskCompletion)
  const groundedClaims = normalizeDimensionScore(rec.groundedClaims)
  if (!taskCompletion || !groundedClaims) return undefined
  const diffHygiene =
    rec.diffHygiene === null || rec.diffHygiene === undefined
      ? null
      : normalizeDimensionScore(rec.diffHygiene)
  return { taskCompletion, groundedClaims, diffHygiene }
}

/**
 * Executes 3-dimension DeepEval GEval assessment on one evaluated run via Python sidecar script.
 * Formula: Build unified evidence packet on stdin, pass API key via ephemeral env var, parse 3D metrics.
 * Warning: Redacts API key from any thrown error messages.
 */
export async function executeDeepEvalForRun(params: RunDeepEvalParams): Promise<DeepEvalResult> {
  const scriptPath = getRunnerScriptPath()
  const transcriptEvidence = readTranscriptEvidenceForEval(params.run.sessionId)
  const evidence = buildEvidencePacketForRun(params.run, transcriptEvidence)

  const payload = JSON.stringify({
    ...evidence,
    calibrationExamples: (params.calibrationExamples ?? []).slice(0, 3).map((c) => ({
      taskType: c.taskType,
      taskMode: c.taskMode,
      title: c.title,
      judgeStars: c.judgeStars,
      userVote: c.userVote,
      tags: c.tags.map((t) => FEEDBACK_TAG_LABELS[t]),
      summary: c.summary
    })),
    provider: params.provider,
    model: params.model
  })

  const res = await execPython(
    [scriptPath],
    payload,
    {
      DEEPEVAL_API_KEY: params.apiKey,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      DEEPEVAL_TELEMETRY_OPT_OUT: 'YES'
    },
    120_000
  )

  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const lastLine = lines[lines.length - 1] ?? ''

  let parsed: {
    score01?: number
    stars?: number
    reason?: string
    metric?: string
    dimensions?: unknown
    error?: string
  } = {}
  try {
    parsed = JSON.parse(lastLine)
  } catch {
    const rawErr = (res.stderr || res.stdout || 'DeepEval failed')
      .split(params.apiKey)
      .join('[REDACTED]')
      .trim()
    throw new Error(rawErr.length > 500 ? rawErr.slice(-500) : rawErr)
  }

  if (parsed.error) {
    throw new Error(String(parsed.error).split(params.apiKey).join('[REDACTED]'))
  }

  const dimensions = normalizeDimensions(parsed.dimensions)

  return {
    score01: typeof parsed.score01 === 'number' ? parsed.score01 : 0.5,
    stars: typeof parsed.stars === 'number' ? parsed.stars : 3.0,
    reason: typeof parsed.reason === 'string' ? parsed.reason : 'Đã chấm điểm bằng DeepEval.',
    metric: typeof parsed.metric === 'string' ? parsed.metric : 'DeepEval 3D GEval',
    evaluatedAt: params.now ?? Date.now(),
    ...(dimensions ? { dimensions } : {}),
    judgeProvider: params.provider,
    judgeModel: params.model,
    crossFamily: params.crossFamily ?? true,
    biasWarning: params.biasWarning ?? null
  }
}
