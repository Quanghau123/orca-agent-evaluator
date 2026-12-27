import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DeepEvalProvider, DeepEvalResult, EvaluatedRun } from './protocol'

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
  now?: number
}

const VALID_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/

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

/**
 * Formats a session's JSONL transcript into a clean multi-turn conversation summary for DeepEval.
 * Formula: Parse JSONL lines into readable [USER]/[TOOL]/[ASSISTANT] turns, preserving early & recent turns.
 * Warning: Keeps output bounded (~9,000 chars) without feeding raw JSON noise to the judge model.
 */
export function formatTranscriptForDeepEval(rawJsonl: string): string {
  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const turns: string[] = []

  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as {
        role?: string
        type?: string
        text?: string
        content?: string
        tool?: string
        name?: string
        message?: { role?: string; content?: unknown }
      }
      const role = entry.role ?? entry.message?.role ?? entry.type ?? ''
      const rawContent =
        typeof entry.text === 'string'
          ? entry.text
          : typeof entry.content === 'string'
            ? entry.content
            : typeof entry.message?.content === 'string'
              ? entry.message.content
              : ''

      if (role === 'user' && rawContent.trim()) {
        turns.push(`[USER]: ${rawContent.trim().slice(0, 600)}`)
      } else if ((role === 'assistant' || role === 'model') && rawContent.trim()) {
        turns.push(`[ASSISTANT]: ${rawContent.trim().slice(0, 900)}`)
      } else if (entry.tool || entry.name) {
        turns.push(`[TOOL]: ${entry.tool ?? entry.name}`)
      }
    } catch {
      // Skip malformed line.
    }
  }

  if (turns.length === 0) {
    return rawJsonl.length <= 8000 ? rawJsonl : `${rawJsonl.slice(0, 3500)}\n...\n${rawJsonl.slice(-4500)}`
  }

  // Keep first turns (original goal + response) and last turns (final verification).
  const head = turns.slice(0, 8).join('\n')
  const tail = turns.length > 14 ? turns.slice(-6).join('\n') : turns.slice(8).join('\n')
  const combined = tail ? `${head}\n...\n${tail}` : head
  return combined.slice(0, 9500)
}

/**
 * Reads a bounded excerpt (head + tail) of a local session transcript for DeepEval assessment.
 * Formula: Locate transcript.jsonl by sessionId and format readable turns up to ~9,500 chars.
 * Warning: Used on-demand only when the user clicks DeepEval Audit; never persisted in storage.
 */
export function readTranscriptExcerptForEval(sessionId: string | null): string {
  if (!sessionId || !VALID_SESSION_ID_PATTERN.test(sessionId)) return ''

  const roots: string[] = []
  const appData = process.env.APPDATA
  if (appData) roots.push(join(appData, 'orca', 'agy-sessions'))
  const home = homedir()
  if (home) {
    roots.push(join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'))
    roots.push(join(home, '.config', 'orca', 'agy-sessions'))
  }

  for (const base of roots) {
    if (!existsSync(base)) continue
    try {
      for (const profile of readdirSync(base)) {
        const transcriptPath = join(
          base,
          profile,
          'brain',
          sessionId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
        if (!existsSync(transcriptPath)) continue
        const raw = readFileSync(transcriptPath, 'utf8')
        return formatTranscriptForDeepEval(raw)
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return ''
}

/**
 * Executes DeepEval GEval assessment on one evaluated run via Python sidecar script.
 * Formula: Pass run summary + transcript excerpt on stdin and API key via ephemeral env var.
 * Warning: Redacts API key from any thrown error messages.
 */
export async function executeDeepEvalForRun(params: RunDeepEvalParams): Promise<DeepEvalResult> {
  const scriptPath = getRunnerScriptPath()
  const excerpt =
    readTranscriptExcerptForEval(params.run.sessionId) ||
    `Task: ${params.run.title}\nReasons: ${params.run.reasons.join(', ')}`

  const payload = JSON.stringify({
    taskTitle: params.run.title,
    taskType: params.run.taskType,
    agent: params.run.agent,
    diffSummary: `+${params.run.diffInsertions}/-${params.run.diffDeletions} (${params.run.diffFiles} files)`,
    testSignal: params.run.testSignal,
    traceExcerpt: excerpt,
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
    90_000
  )

  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const lastLine = lines[lines.length - 1] ?? ''

  let parsed: { score01?: number; stars?: number; reason?: string; metric?: string; error?: string } =
    {}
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

  return {
    score01: typeof parsed.score01 === 'number' ? parsed.score01 : 0.5,
    stars: typeof parsed.stars === 'number' ? parsed.stars : 3.0,
    reason: typeof parsed.reason === 'string' ? parsed.reason : 'Đã chấm điểm bằng DeepEval.',
    metric: typeof parsed.metric === 'string' ? parsed.metric : 'DeepEval GEval',
    evaluatedAt: params.now ?? Date.now()
  }
}
