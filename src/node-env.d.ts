declare const process: {
  readonly env: Record<string, string | undefined>
  readonly platform: string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function dirname(p: string): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}

declare module 'node:fs' {
  export interface StatLike {
    readonly size: number
    isDirectory(): boolean
    isFile(): boolean
  }
  export function existsSync(path: string): boolean
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string, encoding: 'utf8'): void
  export function unlinkSync(path: string): void
  export function statSync(path: string): StatLike
}

declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    encoding?: string
    timeout?: number
    maxBuffer?: number
    windowsHide?: boolean
    env?: Record<string, string | undefined>
  }
  export type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void
  export type ChildProcessLike = {
    stdin?: {
      write(chunk: string): boolean
      end(): void
    } | null
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: ExecFileCallback
  ): ChildProcessLike
}
