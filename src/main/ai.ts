import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { AiConnection, AiConnectionInput, AiKind, AiTestResult, Artifacts, Engine, Step, WorkflowRun, Workspace } from '../shared/contracts.js';
import { EngineHub, findExecutable } from './engines.js';
import { guardedOutput, runProcess, stopChild, writeJson } from './files.js';
import { CapabilityError, type ExecutionContext } from './runs.js';
import type { Store } from './store.js';

export interface AiPlatform {
  openWeb(url: string): Promise<void>;
  openTerminal(executable: string, args: string[], cwd: string): Promise<void>;
  seal(value: string): string;
  unseal(value: string): string;
}

type CliKind = 'claude' | 'antigravity';
type Models = AiConnection['models'];
type Report = Pick<AiConnection, 'status' | 'detail' | 'models'>;
type Stored = Pick<AiConnection, 'id' | 'kind' | 'name' | 'target' | 'defaultModel'> & { sealed?: string; report?: Report; test?: AiTestResult };
type Reply = { text: string; model?: string };
type Journal = Pick<ExecutionContext, 'reserveRemote' | 'noteRemoteId' | 'completeRemote'>;
type RecordValue = Record<string, unknown>;
const builtIns = ['codex', 'opencode', 'claude', 'antigravity', 'voicestudio', 'muse'] as const;
const names: Record<AiKind, string> = { codex: 'Codex', opencode: 'OpenCode', claude: 'Claude Code', antigravity: 'Google Antigravity',
  voicestudio: 'VoiceStudio', muse: 'Muse', compatible: 'OpenAI-compatible' };
const setupPages = { codex: 'https://developers.openai.com/codex/cli/', opencode: 'https://opencode.ai/docs/',
  claude: 'https://code.claude.com/docs/en/setup', antigravity: 'https://antigravity.google/docs/install?tab=cli', muse: 'https://muse.ai/',
  voicestudio: 'https://github.com/debpalash/VoiceStudio/releases' };
const voiceStudioDefault = 'http://127.0.0.1:3900/';
const claudeModels = ['sonnet', 'opus', 'haiku'].map(id => ({ id, label: 'Claude ' + id[0].toUpperCase() + id.slice(1) }));
const textFiles = new Set(['.txt', '.md', '.json', '.srt', '.vtt', '.tsv', '.csv', '.yaml', '.yml', '.xml', '.html']);
const settingsKey = 'ai-connections-v1';
const maxReply = 2_000_000;
const deadline = 10 * 60_000;
const probePrompt = 'Reply with exactly OK. Do not use any tools.';
const signInPattern = /auth(?:entication|_required)|unauthori[sz]ed|sign.?in|log.?in|expired credential|invalid api.?key/i;
const modelError = /(?:invalid|unknown|unrecognized|not found|unsupported).{0,30}model|model.{0,60}(?:invalid|not found|not recognized|unsupported|does not exist)/i;
const manualMuse = 'Mở trang Muse, đăng nhập và dùng đúng thread của bài. AI Office nhận clip đã tải theo ID.';
const emptyReport = (detail: string, status: AiConnection['status'] = 'action'): Report => ({ status, detail, models: [] });

function object(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function parsed(text: string): unknown {
  try { return JSON.parse(text.replace(/^\uFEFF/, '').trim()); } catch { return undefined; }
}
function isEngine(kind: string): kind is Engine { return kind === 'codex' || kind === 'opencode'; }
function isCli(kind: string): kind is CliKind { return kind === 'claude' || kind === 'antigravity'; }
function cleanLabel(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || undefined : undefined;
}
function isNative(file: string): boolean {
  if (!path.isAbsolute(file) || (process.platform === 'win32' && !file.toLowerCase().endsWith('.exe'))) return false;
  try { return statSync(file).isFile(); } catch { return false; }
}
function discovered(kind: CliKind): string {
  const local = process.env.LOCALAPPDATA;
  const home = process.env.USERPROFILE;
  const brainRoot = process.env.AI_OFFICE_BRAIN_DIR;
  const candidates = kind === 'claude' ? [home && path.join(home, '.local', 'bin', 'claude.exe'),
    local && path.join(local, 'Claude', 'claude.exe'), local && path.join(local, 'Claude', 'bin', 'claude.exe'),
    findExecutable('claude'), brainRoot && path.isAbsolute(brainRoot) && path.join(brainRoot, '.setup', 'claude-code', 'claude.exe')]
    : [local && path.join(local, 'agy', 'bin', 'agy.exe'), findExecutable('agy')];
  return candidates.find((file): file is string => Boolean(file && isNative(file))) ?? '';
}
function checkedUrl(target: string, localOnly: boolean): URL {
  const url = URL.parse(target);
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || url.username || url.password || url.search || url.hash || (localOnly && !local)
      || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new Error(localOnly ? 'Nhập URL máy chủ VoiceStudio localhost.' : 'Nhập URL HTTPS của API hoặc HTTP trên localhost. Khóa nằm trong ô riêng.');
  }
  return url;
}
function apiUrl(target: string, endpoint: string): string {
  const url = new URL(target);
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + endpoint;
  return url.href;
}
function compatibleBase(target: string): string {
  const url = new URL(target);
  url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, '').replace(/\/models\/?$/, '').replace(/\/+$/, '') || '/v1';
  return url.href;
}
function modelList(data: unknown): Models {
  const map = new Map<string, string>();
  if (!Array.isArray(data)) return [];
  for (const item of data.slice(0, 500)) {
    const row = object(item);
    const id = cleanLabel(typeof item === 'string' ? item : row?.id ?? row?.voice_id ?? row?.model, 512);
    if (id) map.set(id, cleanLabel(row?.label ?? row?.name ?? row?.display_name, 120) ?? id);
  }
  return [...map].map(([id, label]) => ({ id, label }));
}
function agyModels(stdout: string): Models {
  const json = parsed(stdout);
  if (json !== undefined) return modelList(object(json)?.models ?? json);
  const ids = stdout.replace(/\x1b\[[0-9;]*m/g, '').match(/\b(?:gemini|claude|gpt|openai|anthropic|oss)[\w./:-]*-[\w./:-]+\b/gi);
  return modelList(ids ?? []);
}
async function limitedBody(response: Response, byteLimit: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > byteLimit) {
    await response.body?.cancel();
    throw new Error('Phản hồi AI vượt giới hạn kích thước.');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        size += result.value.byteLength;
        if (size > byteLimit) { await reader.cancel(); throw new Error('Phản hồi AI vượt giới hạn kích thước.'); }
        chunks.push(result.value);
      }
    } finally { reader.releaseLock(); }
  }
  return Buffer.concat(chunks, size);
}
function cliEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT)$/i.test(name)) delete env[name];
  return env;
}
async function printProcess(file: string, args: string[], input: string, cwd: string, signal: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  signal.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env: cliEnvironment(), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let oversized = false;
    const abort = () => stopChild(child);
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (oversized) return;
      if (stdout.length + chunk.length > maxReply) { oversized = true; abort(); return; }
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8_000); });
    child.stdin.on('error', () => {});
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', code => {
      cleanup();
      if (signal.aborted) reject(signal.reason);
      else if (oversized) reject(new Error('Phản hồi AI vượt giới hạn kích thước.'));
      else resolve({ code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(input);
  });
}
function cliFailure(detail: string, kind: CliKind): Error {
  if (signInPattern.test(detail)) return new CapabilityError('Đăng nhập ' + names[kind] + ' rồi kiểm tra lại.');
  if (modelError.test(detail)) return new CapabilityError('Model đã chọn không khả dụng trên ' + names[kind] + '.');
  if (/unknown option|flag provided but not defined/i.test(detail)) return new CapabilityError('Cập nhật CLI ' + names[kind] + ' để dùng chế độ tự động.');
  return new Error(names[kind] + ' chưa trả được kết quả hợp lệ.');
}
function isWav(wav: Buffer): boolean {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return false;
  const limit = wav.readUInt32LE(4) + 8;
  if (limit > wav.length || limit < 44) return false;
  let validFormat = false;
  let hasSamples = false;
  for (let offset = 12; offset + 8 <= limit;) {
    const tag = wav.toString('ascii', offset, offset + 4);
    const length = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + length > limit) return false;
    if (tag === 'fmt ' && length >= 16) validFormat = [1, 3, 65534].includes(wav.readUInt16LE(start))
      && wav.readUInt16LE(start + 2) > 0 && wav.readUInt32LE(start + 4) > 0 && wav.readUInt16LE(start + 12) > 0;
    if (tag === 'data' && length > 0) hasSamples = true;
    offset = start + length + (length % 2);
  }
  return validFormat && hasSamples;
}

export class AiHub {
  private closed = false;
  private readonly closing = new AbortController();
  private readonly checks = new Map<string, AbortController>();
  private readonly tests = new Map<string, AbortController>();

  constructor(private readonly store: Pick<Store, 'setting' | 'saveSetting'>, private readonly engines: EngineHub,
    private readonly dataDir: string, private readonly changed: () => void, private readonly platform: AiPlatform) {}

  private entries(): Stored[] { return this.store.setting<Stored[]>(settingsKey) ?? []; }

  private entry(id: string): Stored {
    const saved = this.entries().find(row => row.id === id);
    if (saved) return saved;
    const kind = builtIns.find(kind => kind === id);
    if (!kind) throw new Error('Không tìm thấy kết nối AI đã chọn.');
    return { id, kind, name: names[kind], target: '' };
  }

  private put(value: Stored): void {
    if (this.closed) return;
    const entries = this.entries();
    const index = entries.findIndex(row => row.id === value.id);
    if (index === -1) entries.push(value);
    else entries[index] = value;
    this.store.saveSetting(settingsKey, entries);
    this.changed();
  }

  private connection(entry: Stored): AiConnection {
    const { id, kind, name, defaultModel } = entry;
    const stable = { id, kind, name, defaultModel,
      test: this.tests.has(id) ? { status: 'running' as const, detail: 'Đang gửi yêu cầu thử…' } : entry.test };
    if (isEngine(kind)) {
      const { executable: target, status, detail, models } = this.engines.profile(kind);
      return { ...stable, target, status, detail, models };
    }
    const target = entry.target || (isCli(kind) ? discovered(kind) : kind === 'muse' ? setupPages.muse : kind === 'voicestudio' ? voiceStudioDefault : '');
    const report = this.checks.has(id) ? emptyReport('Đang kiểm tra kết nối…', 'checking')
      : kind === 'muse' ? emptyReport(manualMuse, 'manual')
      : entry.report ?? (target ? emptyReport('Kiểm tra kết nối trước khi chạy.')
        : emptyReport(isCli(kind) ? 'Chọn tệp CLI đã cài.' : 'Nhập URL dịch vụ trước khi kiểm tra.', 'unconfigured'));
    return { ...stable, target, ...report };
  }

  list(): AiConnection[] {
    const saved = this.entries();
    return [...builtIns.map(id => this.entry(id)), ...saved.filter(row => row.kind === 'compatible')].map(row => this.connection(row));
  }

  async save(input: AiConnectionInput): Promise<AiConnection> {
    if (this.closed) throw new Error('Đã đóng kết nối AI.');
    if (!builtIns.some(kind => kind === input.kind) && input.kind !== 'compatible') throw new Error('Loại kết nối AI không hợp lệ.');
    const id = input.kind === 'compatible' ? input.id || 'compatible-' + randomUUID() : input.kind;
    if (input.kind !== 'compatible' && input.id && input.id !== id) throw new Error('Mã kết nối AI không hợp lệ.');
    const old: Stored = input.kind === 'compatible' && !input.id ? { id, kind: input.kind, name: names.compatible, target: '' } : this.entry(id);
    if (old.kind !== input.kind) throw new Error('Loại kết nối AI không khớp.');
    const current = this.connection(old);
    const requested = typeof input.target === 'string' ? input.target.trim() : undefined;
    let target = requested ?? old.target;
    if (target.length > 2_000 || /[\u0000-\u001f\u007f]/.test(target)) throw new Error('Địa chỉ kết nối AI không hợp lệ.');
    if ((input.kind === 'compatible' || input.kind === 'voicestudio') && target) target = checkedUrl(target, input.kind === 'voicestudio').href;
    if (input.kind === 'muse') target = '';
    if (isCli(input.kind) && target && !isNative(target)) throw new Error('Chọn tệp CLI .exe đã cài.');
    const name = cleanLabel(input.name, 120) ?? old.name;
    const defaultModel = input.defaultModel === undefined ? old.defaultModel : cleanLabel(input.defaultModel, 512);
    const targetChanged = isEngine(input.kind) ? Boolean(requested && requested !== current.target) : target !== old.target;
    const hasKey = (input.kind === 'compatible' || input.kind === 'voicestudio') && input.apiKey !== undefined;
    const key = hasKey ? input.apiKey?.trim() : undefined;
    if (key && (key.length > 8192 || /[^\x21-\x7e]/.test(key))) throw new Error('Khóa API có ký tự không hợp lệ.');
    const sealed = hasKey ? (key ? this.platform.seal(key) : undefined) : targetChanged ? undefined : old.sealed;
    const reset = targetChanged || hasKey;
    if (reset) { this.checks.get(id)?.abort(); this.checks.delete(id); }
    if (reset || defaultModel !== old.defaultModel) { this.tests.get(id)?.abort(); this.tests.delete(id); }
    if (isEngine(input.kind) && targetChanged && requested) await this.engines.configure(input.kind, requested);
    const value = { ...old, name, target, defaultModel, sealed, report: reset ? undefined : old.report,
      test: reset || defaultModel !== old.defaultModel ? undefined : old.test };
    this.put(value);
    return this.connection(value);
  }

  remove(id: string): void {
    if (this.entry(id).kind !== 'compatible') throw new Error('Chỉ có thể xóa kết nối OpenAI-compatible đã thêm.');
    this.checks.get(id)?.abort(); this.checks.delete(id);
    this.tests.get(id)?.abort(); this.tests.delete(id);
    this.store.saveSetting(settingsKey, this.entries().filter(row => row.id !== id));
    this.changed();
  }

  async setup(id: string): Promise<void> {
    const connection = this.connection(this.entry(id));
    if (connection.kind === 'voicestudio') {
      if (!this.entry(id).target) await this.platform.openWeb(setupPages.voicestudio);
      else await this.check(id);
      return;
    }
    if (connection.kind === 'compatible') { await this.check(id); return; }
    if (connection.kind === 'muse' || !connection.target) { await this.platform.openWeb(setupPages[connection.kind]); return; }
    await this.login(id);
  }

  async login(id: string): Promise<void> {
    const entry = this.entry(id);
    if (isEngine(entry.kind)) { await this.engines.signIn(entry.kind); return; }
    if (entry.kind === 'muse') { await this.platform.openWeb(setupPages.muse); return; }
    if (!isCli(entry.kind)) { await this.check(id); return; }
    const { target } = this.connection(entry);
    if (!isNative(target)) throw new CapabilityError('Chọn tệp CLI ' + entry.name + ' đã cài.');
    const cwd = path.join(this.dataDir, 'ai-login', entry.id);
    await mkdir(cwd, { recursive: true });
    await this.platform.openTerminal(target, entry.kind === 'claude' ? ['auth', 'login'] : [], cwd);
    this.put({ ...this.entry(id), report: emptyReport('Hoàn tất đăng nhập trong cửa sổ CLI rồi bấm Kiểm tra.') });
  }

  async check(id: string): Promise<AiConnection> {
    const entry = this.entry(id);
    if (isEngine(entry.kind)) { await this.engines.check(entry.kind); return this.connection(this.entry(id)); }
    if (entry.kind === 'muse') return this.connection(entry);
    this.checks.get(id)?.abort();
    const operation = new AbortController();
    this.checks.set(id, operation);
    this.changed();
    let report: Report;
    try { report = await this.inspect(entry, operation.signal); }
    catch (error) { report = emptyReport(this.detail(error), error instanceof CapabilityError ? 'action' : 'error'); }
    if (this.checks.get(id) === operation) {
      this.checks.delete(id);
      if (!operation.signal.aborted && !this.closed) this.put({ ...this.entry(id), report });
    }
    return this.connection(operation.signal.aborted || this.closed ? entry : this.entry(id));
  }

  private async inspect(entry: Stored, signal: AbortSignal): Promise<Report> {
    const { kind, target } = this.connection(entry);
    if (!target) return emptyReport(isCli(kind) ? 'Chọn tệp CLI đã cài.' : 'Nhập URL dịch vụ trước khi kiểm tra.', 'unconfigured');
    if (isCli(kind)) {
      if (!isNative(target)) return emptyReport('Không tìm thấy tệp CLI đã chọn.', 'unconfigured');
      const cwd = path.join(this.dataDir, 'ai-probe', entry.id);
      await mkdir(cwd, { recursive: true });
      if (kind === 'claude') {
        const status = await runProcess(target, ['auth', 'status'], cwd, signal, undefined, 12_000, cliEnvironment());
        const loggedIn = object(parsed(status.stdout))?.loggedIn;
        if (status.code === 0 && loggedIn !== false) return { status: 'ready', detail: 'Claude Code báo đã đăng nhập. Bấm Thử để kiểm tra model.', models: claudeModels };
        if (status.code === 1 || loggedIn === false) return emptyReport('Đăng nhập Claude Code trong cửa sổ CLI.');
        throw cliFailure(status.stderr + status.stdout, kind);
      }
      const listing = await runProcess(target, ['models'], cwd, signal, undefined, 15_000, cliEnvironment());
      if (listing.code !== 0 || signInPattern.test(listing.stderr)) throw cliFailure(listing.stderr + listing.stdout, kind);
      return { status: 'action', detail: 'CLI Antigravity đã phản hồi. Bấm Thử để xác nhận đăng nhập và model.', models: agyModels(listing.stdout) };
    }
    if (kind === 'compatible') {
      const response = await this.request(entry, apiUrl(compatibleBase(target), 'models'), signal);
      this.requireHttp(response);
      const models = modelList(object(parsed((await limitedBody(response, maxReply)).toString('utf8')))?.data);
      if (!models.length) return emptyReport('API trả lời nhưng chưa có danh sách model. Nhập mã model rồi bấm Thử.');
      return { status: 'action', models: this.cleanModels(entry, models), detail: 'API trả về danh sách model. Bấm Thử để xác nhận yêu cầu tạo nội dung.' };
    }
    const health = await this.request(entry, apiUrl(target, 'health'), signal);
    this.requireHttp(health);
    const status = (await limitedBody(health, 64_000)).toString('utf8').trim();
    if (!status || /^\s*</.test(status) || /^(?:fail|error|unhealthy|down)$/i.test(String(object(parsed(status))?.status ?? status))) {
      throw new Error('VoiceStudio chưa báo sẵn sàng tại /health.');
    }
    let models: Models = [];
    for (const endpoint of ['v1/audio/voices', 'profiles', 'voices', 'v1/models', 'models']) {
      const response = await this.request(entry, apiUrl(target, endpoint), signal);
      if (!response.ok) { await response.body?.cancel(); continue; }
      const value = parsed((await limitedBody(response, maxReply)).toString('utf8'));
      const data = object(value);
      models = modelList(data?.voices ?? data?.models ?? data?.data ?? value);
      if (models.length) break;
    }
    return { status: 'action', models: this.cleanModels(entry, models), detail: 'VoiceStudio đang phản hồi. Chọn giọng và bấm Thử WAV.' };
  }

  private secret(entry: Stored): string | undefined {
    if (!entry.sealed) return;
    try { return this.platform.unseal(entry.sealed); }
    catch { throw new CapabilityError('Không mở được khóa API đã lưu. Lưu lại khóa cho kết nối này.'); }
  }

  private detail(error: unknown): string {
    if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) return 'Yêu cầu AI đã bị hủy hoặc vượt thời gian chờ.';
    return (error instanceof Error ? error.message : 'Kết nối AI chưa hoàn tất.').slice(0, 600);
  }

  private cleanModels(entry: Stored, models: Models): Models {
    const secret = this.secret(entry);
    return secret ? models.filter(model => !model.id.includes(secret)).map(model => ({ ...model, label: model.label.split(secret).join('[đã ẩn]') })) : models;
  }

  private async request(entry: Stored, url: string, signal: AbortSignal, body?: object, wait = 9_000): Promise<Response> {
    const active = AbortSignal.any([signal, this.closing.signal, AbortSignal.timeout(wait)]);
    const secret = this.secret(entry);
    const headers: Record<string, string> = { Accept: 'application/json, audio/wav' };
    if (secret) headers.Authorization = 'Bearer ' + secret;
    if (body) headers['Content-Type'] = 'application/json';
    try { return await fetch(url, { signal: active, method: body ? 'POST' : 'GET', headers, redirect: 'error',
      body: body ? JSON.stringify(body) : undefined }); }
    catch {
      if (active.aborted) active.throwIfAborted();
      throw new Error('Không kết nối được máy chủ AI. Kiểm tra URL và trạng thái dịch vụ.');
    }
  }

  private requireHttp(response: Response, journal?: Journal): void {
    if (response.ok) return;
    if (response.status >= 400 && response.status < 500 && response.status !== 408) journal?.completeRemote?.();
    void response.body?.cancel().catch(() => {});
    if ([401, 403].includes(response.status)) throw new CapabilityError('API từ chối xác thực (HTTP ' + response.status + '). Kiểm tra khóa hoặc quyền.');
    throw new Error('Máy chủ AI trả HTTP ' + response.status + '.');
  }

  async test(id: string, model?: string): Promise<AiTestResult> {
    const entry = this.entry(id);
    const connection = this.connection(entry);
    const selected = cleanLabel(model, 512) ?? entry.defaultModel;
    const started = Date.now();
    this.tests.get(id)?.abort();
    const operation = new AbortController();
    const signal = AbortSignal.any([operation.signal, this.closing.signal, AbortSignal.timeout(65_000)]);
    this.tests.set(id, operation);
    this.changed();
    let result: AiTestResult;
    try {
      if (entry.kind === 'muse') result = { status: 'manual', detail: manualMuse };
      else if (entry.kind === 'voicestudio') {
        if (!connection.target || !selected) result = { status: 'manual', detail: 'Lưu URL VoiceStudio và chọn mã giọng để thử một đoạn WAV.' };
        else {
          await this.speech(entry, connection, selected, 'Xin chào. Đây là kiểm tra kết nối.', signal, 4_000_000);
          result = { status: 'passed', model: selected, detail: 'Giọng đã chọn trả tệp WAV có mẫu âm thanh.' };
        }
      } else {
        const cwd = path.join(this.dataDir, 'ai-probe', id, randomUUID());
        await mkdir(cwd, { recursive: true });
        let reply: Reply;
        if (isEngine(entry.kind)) {
          const ctx = this.probeContext(entry.kind, cwd, selected, signal);
          const outputs = await this.engines.execute(ctx);
          reply = { text: outputs.probe?.value ?? '', model: selected };
        } else reply = await this.ask(entry, connection, selected, probePrompt, cwd, signal, undefined, true);
        if (!/^OK[.!]?$/i.test(reply.text.trim())) throw new Error('Model đã phản hồi nhưng câu trả lời thử khác mẫu OK.');
        result = { status: 'passed', model: selected ?? reply.model, detail: 'Model đã trả lời yêu cầu thử.' };
      }
    } catch (error) {
      result = { status: 'failed', model: selected, detail: this.detail(error) };
    }
    result = { ...result, at: new Date().toISOString(), durationMs: Date.now() - started };
    if (this.tests.get(id) === operation) {
      this.tests.delete(id);
      if (!this.closed && !operation.signal.aborted) {
        const latest = this.entry(id);
        const report = result.status === 'passed' && !isEngine(latest.kind)
          ? { status: 'ready' as const, detail: result.detail, models: latest.report?.models ?? [] } : latest.report;
        this.put({ ...latest, report, test: result });
      }
    }
    return result;
  }

  private probeContext(engine: Engine, root: string, model: string | undefined, signal: AbortSignal): ExecutionContext {
    const step: Step = { id: 'probe', kind: 'agent', label: 'Kiểm tra kết nối', description: '', position: { x: 0, y: 0 }, inputs: [],
      outputs: [{ id: 'probe', label: 'Trả lời OK', type: 'text' }], config: { engine, model,
        prompt: probePrompt + ' Return OK directly or as the value of the probe output.' } };
    const workflow = { schemaVersion: 1 as const, name: step.label, steps: [step], wires: [] };
    const workspace: Workspace = { id: 'probe', name: step.label, root, template: 'blank', revision: 1, workflow, createdAt: '' };
    const run: WorkflowRun = { id: 'probe', workspaceId: workspace.id, revision: 1, workflow, status: 'running', createdAt: '', steps: {} };
    return { step, run, workspace, attemptDir: root, sessionDir: root, signal, inputs: {}, setSession() {}, log() {}, permit: async () => false };
  }

  private async ask(entry: Stored, connection: AiConnection, model: string | undefined, prompt: string, cwd: string, signal: AbortSignal,
    journal?: Journal, probing = false): Promise<Reply> {
    const { kind, target } = connection;
    if (!target) throw new CapabilityError('Thiết lập kết nối ' + entry.name + ' trong mục Kết nối.');
    if (kind === 'compatible') {
      model ??= connection.models[0]?.id;
      if (!model) throw new CapabilityError('Chọn mã model cho kết nối ' + entry.name + '.');
      const secret = this.secret(entry);
      if (secret && model.includes(secret)) throw new CapabilityError('Mã model không hợp lệ.');
      signal.throwIfAborted();
      journal?.reserveRemote?.(connection.id);
      const response = await this.request(entry, apiUrl(compatibleBase(target), 'chat/completions'), signal, {
        model, messages: [{ role: 'user', content: prompt }], stream: false,
      }, probing ? 45_000 : deadline);
      this.requireHttp(response, journal);
      const reply = object(parsed((await limitedBody(response, maxReply)).toString('utf8')));
      const redact = (value: string) => secret ? value.split(secret).join('[đã ẩn]') : value;
      if (typeof reply?.id === 'string' && reply.id && (!secret || !reply.id.includes(secret))) journal?.noteRemoteId?.(reply.id.slice(0, 250));
      if (reply?.error || Array.isArray(reply?.choices)) journal?.completeRemote?.();
      const choice = Array.isArray(reply?.choices) ? object(reply.choices[0]) : undefined;
      const text = object(choice?.message)?.content;
      if (typeof text !== 'string' || !text.trim() || choice?.finish_reason === 'length') throw new Error('API không trả được nội dung đầy đủ.');
      return { text: redact(text), model: typeof reply?.model === 'string' ? redact(reply.model).slice(0, 512) : model };
    }
    if (!isCli(kind) || !isNative(target)) throw new CapabilityError('Chọn tệp CLI ' + entry.name + ' đã cài.');
    const agySettings = JSON.stringify({ permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)',
      'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'] } });
    const args = kind === 'claude'
      ? ['--print', '--output-format', 'json', '--restricted', '--no-chrome', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--disable-slash-commands', '--no-session-persistence', '--tools', '']
      : ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'plan', '--sandbox', '--disable-slash-commands', '--settings', agySettings];
    if (model) args.push('--model', model);
    const active = AbortSignal.any([signal, this.closing.signal, AbortSignal.timeout(probing ? 56_000 : deadline)]);
    active.throwIfAborted();
    journal?.reserveRemote?.(connection.id);
    if (kind === 'claude') args.push('--', 'Follow the complete request provided on standard input.');
    const input = kind === 'claude' ? prompt : JSON.stringify({ event: 'user', message: { content: prompt } });
    const result = await printProcess(target, args, input + '\n', cwd, active);
    const data = parsed(result.stdout);
    const agyResult = result.stdout.split(/\r?\n/).map(line => object(parsed(line))).findLast(row => row?.event === 'result');
    const payload = object(kind === 'antigravity' ? agyResult?.result ?? data : Array.isArray(data) ? data.findLast(row => object(row)?.type === 'result') : data);
    const errorText = String(payload?.error ?? (payload?.is_error ? payload.result : '') ?? '') + '\n' + result.stderr;
    const remote = kind === 'claude' ? payload?.session_id : payload?.conversation_id;
    if (typeof remote === 'string' && /^[a-z0-9_-]{1,160}$/i.test(remote)) journal?.noteRemoteId?.(remote);
    const terminal = kind === 'claude' ? payload?.type === 'result'
      : ['SUCCESS', 'ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID', 'WAITING'].includes(String(payload?.status));
    if (terminal || signInPattern.test(errorText) || modelError.test(errorText) || /unknown option|flag provided but not defined/i.test(errorText)) {
      journal?.completeRemote?.();
    }
    const text = kind === 'claude' ? payload?.result : payload?.response;
    if (result.code !== 0 || (kind === 'claude' ? payload?.is_error === true : payload?.status !== 'SUCCESS') || typeof text !== 'string' || !text.trim()) {
      throw cliFailure(errorText, kind);
    }
    const usage = object(payload?.modelUsage);
    return { text, model: typeof payload?.model === 'string' ? payload.model : usage ? Object.keys(usage)[0] : model };
  }

  private async speech(entry: Stored, connection: AiConnection, voice: string, input: string, signal: AbortSignal, byteLimit: number,
    journal?: Journal): Promise<Buffer> {
    if (!connection.target) throw new CapabilityError('Nhập URL VoiceStudio trong mục Kết nối.');
    const basePath = new URL(connection.target).pathname.replace(/\/+$/, '');
    const endpoint = basePath.endsWith('/v1') ? 'audio/speech' : 'v1/audio/speech';
    signal.throwIfAborted();
    this.secret(entry);
    journal?.reserveRemote?.(connection.id);
    const response = await this.request(entry, apiUrl(connection.target, endpoint), signal,
      { input, voice, model: 'tts-1', response_format: 'wav' }, journal ? deadline : 45_000);
    this.requireHttp(response, journal);
    const wav = await limitedBody(response, byteLimit);
    journal?.completeRemote?.();
    if (!isWav(wav)) throw new Error('VoiceStudio chưa trả dữ liệu WAV hợp lệ.');
    return wav;
  }

  async execute(ctx: ExecutionContext): Promise<Artifacts> {
    const id = ctx.step.config.engine ?? 'codex';
    let entry: Stored;
    try { entry = this.entry(id); }
    catch { throw new CapabilityError('Thiết lập kết nối AI đã chọn trong mục Kết nối.'); }
    const model = cleanLabel(ctx.step.config.model, 512) ?? entry.defaultModel;
    if (isEngine(entry.kind)) return this.engines.execute({ ...ctx, step: { ...ctx.step, config: { ...ctx.step.config, engine: entry.kind, model } } });
    if (entry.kind === 'muse') throw new CapabilityError(manualMuse);
    const connection = this.connection(entry);
    await mkdir(ctx.attemptDir, { recursive: true });
    await writeJson(path.join(ctx.attemptDir, 'inputs.json'), ctx.inputs);
    if (entry.kind === 'voicestudio') {
      const port = ctx.step.outputs.find(item => item.type === 'file');
      const artifact = ctx.inputs.text;
      const text = artifact?.type === 'text' ? artifact.value : ctx.step.config.prompt;
      if (!model || !text?.trim() || !port || ctx.step.outputs.some(item => item.id !== port.id && !item.optional)) {
        throw new CapabilityError('VoiceStudio cần mã giọng, nội dung lời và một cổng tệp WAV.');
      }
      if (Array.from(text).length > 4096) throw new Error('VoiceStudio nhận tối đa 4096 ký tự cho một lượt tạo.');
      const wav = await this.speech(entry, connection, model, text, ctx.signal, 64_000_000, ctx);
      const relative = 'voice.wav';
      await writeFile(path.join(ctx.attemptDir, relative), wav, { flag: 'wx' });
      await writeJson(path.join(ctx.attemptDir, 'result.json'), { outputs: { [port.id]: relative } });
      return { [port.id]: await guardedOutput(port, relative, ctx.attemptDir) };
    }
    const data: RecordValue = Object.create(null);
    let remaining = 220_000;
    for (const [id, artifact] of Object.entries(ctx.inputs)) {
      let content = artifact.value;
      let truncated = false;
      if (artifact.type === 'file' && textFiles.has(path.extname(content).toLowerCase()) && remaining > 0) {
        const handle = await open(content, 'r');
        try {
          const info = await handle.stat();
          if (!info.isFile()) throw new Error('Không đọc được tệp đầu vào đã chọn.');
          const buffer = Buffer.alloc(Math.min(remaining, 100_000));
          const { bytesRead } = await handle.read(buffer);
          content = buffer.toString('utf8', 0, bytesRead);
          truncated = info.size > bytesRead;
        } finally { await handle.close(); }
      } else if (!['json', 'text'].includes(artifact.type)) {
        data[id] = { type: artifact.type, label: artifact.label, note: 'Nội dung nhị phân hoặc thư mục không gửi qua adapter này.' };
        continue;
      }
      const excerpt = content.slice(0, remaining);
      remaining -= excerpt.length;
      data[id] = { type: artifact.type, label: artifact.label, content: excerpt, ...(truncated || excerpt.length < content.length ? { truncated: true } : {}) };
    }
    const prompt = [ctx.step.config.prompt, ctx.revisionNote && 'Yêu cầu mới: ' + ctx.revisionNote,
      'Dữ liệu đầu vào đã chọn: ' + JSON.stringify(data),
      'Trả duy nhất JSON theo mẫu {"outputs":{"ma_cong":"nội dung"}}. Cổng JSON có thể trả trực tiếp đối tượng hoặc mảng. Cổng tệp văn bản trả đối tượng {"filename":"ten.md","content":"nội dung"}; ứng dụng ghi tệp trong lượt chạy. Bỏ cổng tùy chọn nếu thiếu dữ liệu. Cổng cần trả: ' + JSON.stringify(ctx.step.outputs),
    ].filter(Boolean).join('\n\n');
    if (prompt.length > 300_000) throw new Error('Nội dung gửi model vượt giới hạn của một lượt chạy.');
    const reply = await this.ask(entry, connection, model, prompt, ctx.attemptDir, ctx.signal, ctx);
    ctx.signal.throwIfAborted();
    const body = reply.text.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]+)\r?\n```$/i, '$1');
    const manifest = object(parsed(body));
    let values = object(manifest?.outputs);
    const single = ctx.step.outputs[0];
    if (!values && ctx.step.outputs.length === 1 && ['text', 'json'].includes(single.type)) values = { [single.id]: body };
    if (!values) throw new Error('Model cần trả đối tượng JSON outputs theo mã cổng.');
    const outputs = Object.create(null) as Artifacts;
    const stored: RecordValue = Object.create(null);
    for (const [index, port] of ctx.step.outputs.entries()) {
      const raw = Object.hasOwn(values, port.id) ? values[port.id] : undefined;
      if ((raw === undefined || raw === null || raw === '') && port.optional) continue;
      let value = raw;
      if (port.type === 'file') {
        const descriptor = object(raw);
        const extension = typeof descriptor?.filename === 'string' ? path.extname(descriptor.filename).toLowerCase() : '';
        if (descriptor && textFiles.has(extension) && typeof descriptor.content === 'string' && descriptor.content.length > 0) {
          const file = 'output-' + (index + 1) + extension;
          await writeFile(path.join(ctx.attemptDir, file), descriptor.content, { encoding: 'utf8', flag: 'wx' });
          value = file;
        } else throw new Error('Model chưa trả nội dung tệp văn bản hợp lệ cho “' + port.label + '”.');
      }
      if (port.type === 'folder') throw new CapabilityError('Kết nối này không thể tạo thư mục cho “' + port.label + '”.');
      if (port.type === 'json' && value !== undefined && typeof value !== 'string') value = JSON.stringify(value);
      if (typeof value !== 'string') throw new Error('Model chưa trả “' + port.label + '” đúng kiểu ' + port.type + '.');
      outputs[port.id] = await guardedOutput(port, value, ctx.attemptDir);
      stored[port.id] = port.type === 'file' ? value : raw;
    }
    if (!Object.keys(outputs).length && ctx.step.outputs.length) throw new Error('Model chưa trả đầu ra hợp lệ nào.');
    await writeJson(path.join(ctx.attemptDir, 'result.json'), { outputs: stored });
    return outputs;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closing.abort();
    for (const op of [...this.checks.values(), ...this.tests.values()]) op.abort();
    this.checks.clear(); this.tests.clear();
    this.engines.close();
  }
}
