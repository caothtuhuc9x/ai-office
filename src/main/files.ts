import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Artifact, Port } from '../shared/contracts.js';

const textLimit = 512_000;

export function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await rename(temp, file);
}

export async function toArtifact(port: Port, value: string, cwd?: string): Promise<Artifact> {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('Thiếu “' + port.label + '”.');
  if (port.type === 'file' || port.type === 'folder') {
    const resolved = path.isAbsolute(value) ? path.normalize(value) : cwd ? path.resolve(cwd, value) : '';
    if (!resolved) throw new Error('Chọn đường dẫn tuyệt đối cho “' + port.label + '”.');
    const metadata = await stat(resolved).catch(() => null);
    if (!metadata || (port.type === 'file' ? !metadata.isFile() || metadata.size === 0 : !metadata.isDirectory())) {
      throw new Error('Không đọc được “' + port.label + '” tại ' + resolved);
    }
    return { type: port.type, value: await realpath(resolved), label: port.label };
  }
  if (value.length > textLimit) throw new Error('Văn bản quá lớn. Dùng cổng tệp cho “' + port.label + '”.');
  if (port.type === 'json') {
    try { JSON.parse(value); } catch { throw new Error('“' + port.label + '” cần JSON hợp lệ.'); }
  }
  return { type: port.type, value, label: port.label };
}

export async function fingerprintFile(file: string, signal: AbortSignal, allowEmpty = false): Promise<string> {
  signal.throwIfAborted();
  const before = await stat(file, { bigint: true });
  if (!before.isFile() || (!allowEmpty && before.size === 0n)) throw new Error('Không đọc được tệp cần duyệt: ' + file);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  const after = await stat(file, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error('Tệp đã thay đổi trong khi kiểm tra: ' + file);
  }
  return hash.digest('hex');
}

export async function guardedOutput(port: Port, value: string, attemptDir: string): Promise<Artifact> {
  const result = await toArtifact(port, value, attemptDir);
  if ((result.type === 'file' || result.type === 'folder')
      && (!inside(await realpath(attemptDir), result.value) || (await lstat(path.resolve(attemptDir, value))).isSymbolicLink())) {
    throw new Error('Đầu ra phải nằm trong thư mục lần chạy.');
  }
  return result;
}

export function stopChild(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill());
  } else {
    child.kill('SIGTERM');
  }
}

export interface ProcessResult {
  code: number; stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean;
}
export async function runProcess(
  executable: string, args: string[], cwd: string,
  signal?: AbortSignal, onLine?: (text: string, warning: boolean) => void, timeoutMs = 15 * 60_000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProcessResult> {
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    const abort = () => stopChild(child);
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdoutTruncated ||= stdout.length + chunk.length > textLimit;
      stdout = (stdout + chunk).slice(-textLimit);
      if (chunk.trim()) onLine?.(chunk, false);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderrTruncated ||= stderr.length + chunk.length > textLimit;
      stderr = (stderr + chunk).slice(-textLimit);
      if (chunk.trim()) onLine?.(chunk, true);
    });
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', code => {
      cleanup();
      if (signal?.aborted) reject(signal.reason);
      else if (timedOut) reject(new Error('Công cụ đã vượt thời gian chờ.'));
      else resolve({ code: code ?? -1, stdout, stderr, stdoutTruncated, stderrTruncated });
    });
  });
}

export async function requireSuccess(...args: Parameters<typeof runProcess>): Promise<ProcessResult> {
  const result = await runProcess(...args);
  if (result.code !== 0) {
    const tail = (result.stderr.trim() || result.stdout.trim()).slice(-1800);
    throw new Error(path.basename(args[0]) + ' thoát mã ' + result.code + (tail ? '\n' + tail : ''));
  }
  return result;
}
