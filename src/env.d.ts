// Minimal ambient types so the worker's Node imports type-check without @types/node
// (Orca transpiles and runs the worker in a real Node runtime at load time).
declare module 'node:fs' {
  export function accessSync(path: string, mode?: number): void
  export const constants: { X_OK: number }
}

declare module 'node:child_process' {
  export function spawn(
    command: string,
    args: string[],
    options: { stdio: Array<'pipe' | 'ignore' | 'inherit'> }
  ): {
    stdout: { on(event: 'data', cb: (chunk: { toString(): string }) => void): void }
    on(event: 'error', cb: (e: Error) => void): void
    on(event: 'close', cb: (code: number | null) => void): void
    kill(signal?: string): void
  }
}
