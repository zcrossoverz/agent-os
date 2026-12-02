import { spawn } from 'node:child_process';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a command without a shell. Rejects when it cannot start; resolves with its exit code otherwise. */
export function run(cmd: string, args: string[], opts: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; onStderr?: (s: string) => void } = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : null;
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString();
      stderr = (stderr + s).slice(-200_000);
      opts.onStderr?.(s);
    });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  });
}

export async function mustRun(cmd: string, args: string[], opts: Parameters<typeof run>[2] = {}): Promise<ExecResult> {
  let r: ExecResult;
  try {
    r = await run(cmd, args, opts);
  } catch (e: any) {
    if (e?.code === 'ENOENT') throw new Error(`${cmd} not found. Install it or put it on PATH (agentos-studio doctor shows what is missing).`);
    throw e;
  }
  if (r.code !== 0) throw new Error(`${cmd} exited with ${r.code}: ${r.stderr.trim().split('\n').slice(-8).join('\n')}`);
  return r;
}

export const FFMPEG = () => process.env.AGENTOS_STUDIO_FFMPEG || 'ffmpeg';
export const FFPROBE = () => process.env.AGENTOS_STUDIO_FFPROBE || 'ffprobe';
export const PYTHON = () => process.env.AGENTOS_STUDIO_PYTHON || process.env.KOKORO_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
