import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Artifacts, Engine, EngineProfile } from '../shared/contracts.js';
import { guardedOutput, requireSuccess, writeJson } from './files.js';
import { Rpc, type Message } from './rpc.js';
import { CapabilityError, type ExecutionContext } from './runs.js';
import type { Store } from './store.js';

const clientInfo = { name: 'ai-office', title: 'AI Office', version: '0.1.0' };
const deadline = 45 * 60 * 1000;
const names: Record<Engine, string> = { codex: 'Codex', opencode: 'OpenCode' };
const oldLoginDetails = new Set([
  'Đang chờ bạn đăng nhập trong trình duyệt.',
  'Hoàn tất đăng nhập trong cửa sổ OpenCode rồi bấm Kiểm tra.',
]);

interface CodexLogin {
  controller: AbortController;
  rpc?: Rpc;
  id?: string;
  timer?: NodeJS.Timeout;
  ending?: boolean;
}

interface OpenCodeLogin { launcher?: ChildProcess }

export function findExecutable(name: string): string {
  const filename = process.platform === 'win32' ? name + '.exe' : name;
  for (const entry of (process.env.Path ?? process.env.PATH ?? '').split(path.delimiter)) {
    if (!entry) continue;
    const file = path.join(entry.replace(/^"|"$/g, ''), filename);
    if (existsSync(file)) return file;
  }
  const local = process.env.LOCALAPPDATA;
  if (name === 'opencode' && process.env.APPDATA) {
    const portable = path.join(process.env.APPDATA, 'AI Office', 'tools', filename);
    if (existsSync(portable)) return portable;
  }
  if (local && name === 'codex') {
    const root = path.join(local, 'OpenAI', 'Codex', 'bin');
    if (existsSync(root)) {
      const versions = readdirSync(root).map(version => path.join(root, version, filename)).filter(file => existsSync(file));
      return versions.sort((a,b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? '';
    }
  }
  return '';
}

function modelsFrom(options: unknown): EngineProfile['models'] {
  if (!Array.isArray(options)) return [];
  const model = options.find(option => option?.id === 'model');
  const result: EngineProfile['models'] = [];
  const collect = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item?.value === 'string') result.push({ id: item.value, label: item.name || item.value });
      if (Array.isArray(item?.options)) collect(item.options);
    }
  };
  collect(model?.options);
  return result;
}

export class EngineHub {
  private readonly active = new Set<Rpc>();
  private readonly home: string;
  private readonly checks = new Map<Engine, AbortController>();
  private codexLogin?: CodexLogin;
  private openCodeLogin?: OpenCodeLogin;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly dir: string,
    private readonly changed: () => void,
    private readonly external: (url: string) => Promise<void>,
  ) {
    this.home = path.join(dir, 'codex-profile');
  }

  profile(engine: Engine): EngineProfile {
    const configured = this.store.engine(engine);
    const portable = path.join(this.dir, 'tools', 'opencode.exe');
    const discovered = () => engine === 'opencode' && existsSync(portable) ? portable : findExecutable(engine);
    const executable = configured?.executable ?? discovered();
    if (this.loginPending(engine)) {
      const detail = engine === 'codex'
        ? 'Hoàn tất đăng nhập ChatGPT trong trình duyệt.'
        : 'Chọn nhà cung cấp trong cửa sổ OpenCode. Đóng cửa sổ đó để hủy.';
      return { executable, status: 'signing-in', detail, models: [] };
    }
    if (this.checks.has(engine)) return { executable, status: 'checking', detail: 'Đang kiểm tra CLI…', models: [] };
    if (configured && !['checking', 'signing-in'].includes(configured.status) && !oldLoginDetails.has(configured.detail)) return configured;
    return { executable, status: executable ? 'action' : 'unconfigured', detail: executable ? 'Kiểm tra kết nối.' : 'Chọn tệp CLI đã cài.', models: [] };
  }

  private loginPending(engine: Engine): boolean {
    return Boolean(engine === 'codex' ? this.codexLogin : this.openCodeLogin);
  }

  private change(engine: Engine, value: Partial<EngineProfile>): void {
    if (this.closed) return;
    this.store.saveEngine(engine, { ...this.profile(engine), ...value });
    this.changed();
  }

  async configure(engine: Engine, executable: string): Promise<void> {
    if (this.loginPending(engine)) throw new Error('Kết thúc lượt đăng nhập trước khi đổi chương trình.');
    if (!path.isAbsolute(executable) || !existsSync(executable) || !statSync(executable).isFile() || !executable.toLowerCase().endsWith('.exe')) {
      throw new Error('Chọn tệp .exe của ' + names[engine] + '.');
    }
    this.change(engine, { executable, status: 'action', models: [], detail: 'Đã chọn chương trình. Kiểm tra kết nối.' });
    await this.check(engine);
  }

  private env(engine: Engine): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    if (engine === 'codex') {
      for (const name of Object.keys(env)) {
        if (/^(CODEX_|OPENAI_|CHATGPT_|CODE_MODE_)/i.test(name)) delete env[name];
      }
      env.CODEX_HOME = this.home;
    } else {
      for (const folder of ['DATA', 'CONFIG', 'STATE', 'CACHE']) {
        env['XDG_' + folder + '_HOME'] = path.join(this.dir, 'opencode-profile', folder.toLowerCase());
      }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        permission: { bash: 'ask', edit: 'ask', external_directory: 'ask', webfetch: 'ask', websearch: 'ask' },
      });
    }
    return env;
  }

  private async connect(engine: Engine, cwd: string, signal?: AbortSignal): Promise<Rpc> {
    signal?.throwIfAborted();
    const executable = this.profile(engine).executable;
    if (!executable || !existsSync(executable)) throw new CapabilityError('Chọn chương trình ' + names[engine] + ' trong Cài đặt.');
    await mkdir(engine === 'codex' ? this.home : cwd, { recursive: true });
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Đã đóng kết nối AI.');
    const rpc = new Rpc(executable, engine === 'codex' ? ['-c','model_provider="openai"','app-server','--listen','stdio://'] : ['acp', '--pure'],
      cwd, this.env(engine), engine === 'opencode');
    this.active.add(rpc);
    rpc.onClose = () => { this.active.delete(rpc); };
    const abort = () => rpc.close();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const setup = await rpc.call('initialize', engine === 'codex' ? { clientInfo } : { protocolVersion: 1, clientInfo, clientCapabilities: {} }, 20000);
      if (engine === 'codex') rpc.notify('initialized');
      else {
        if (setup?.protocolVersion !== 1) throw new Error('Phiên bản ACP không được hỗ trợ.');
        rpc.agentCapabilities = setup.agentCapabilities ?? {};
      }
      signal?.throwIfAborted();
      return rpc;
    } catch (error) {
      rpc.close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  private async openCodeCredentials(cwd: string, signal?: AbortSignal): Promise<boolean> {
    const result = await requireSuccess(this.profile('opencode').executable, ['auth', 'list'], cwd, signal, undefined, 10_000, this.env('opencode'));
    return /\b[1-9]\d* credentials?\b/i.test(result.stdout + '\n' + result.stderr);
  }

  async check(engine: Engine): Promise<void> {
    if (this.closed || this.loginPending(engine)) return;
    if (!this.profile(engine).executable) {
      this.change(engine, { status: 'unconfigured', detail: 'Chọn tệp CLI đã cài.', models: [] });
      return;
    }
    this.checks.get(engine)?.abort();
    const operation = new AbortController();
    const { signal } = operation;
    this.checks.set(engine, operation);
    this.changed();
    const probe = path.join(this.dir, 'probe-' + engine);
    let rpc: Rpc | undefined;
    let result: Partial<EngineProfile>;
    const cancel = () => rpc?.close();
    try {
      await mkdir(probe, { recursive: true });
      rpc = await this.connect(engine, probe, signal);
      signal.addEventListener('abort', cancel, { once: true });
      signal.throwIfAborted();
      if (engine === 'codex') {
        const account = await rpc.call('account/read', { refreshToken: false });
        if (account?.account?.type === 'chatgpt') {
          const listing = await rpc.call('model/list', { limit: 100 }).catch(() => null);
          const models = (listing?.data ?? []).filter((row: Message) => typeof row.model === 'string')
            .map((row: Message) => ({ id: row.model, label: row.displayName || row.model }));
          result = { status: 'ready', detail: 'Đã kết nối hồ sơ ChatGPT.', models };
        } else {
          result = { status: 'action', detail: 'CLI phản hồi. Đăng nhập ChatGPT cho hồ sơ AI Office.', models: [] };
        }
      } else {
        const authorized = await this.openCodeCredentials(probe, signal);
        const session = authorized ? await rpc.call('session/new', { cwd: probe, mcpServers: [] }, 30000) : undefined;
        result = { status: authorized ? 'ready' : 'action', models: modelsFrom(session?.configOptions),
          detail: authorized ? 'ACP đã kết nối hồ sơ OpenCode. Model online được kiểm lúc chạy.' : 'ACP phản hồi. Đăng nhập nhà cung cấp cho hồ sơ AI Office.' };
      }
    } catch (error) {
      result = { status: 'error', detail: error instanceof Error ? error.message : String(error), models: [] };
    } finally {
      signal.removeEventListener('abort', cancel);
      rpc?.close();
    }
    if (this.checks.get(engine) === operation) {
      this.checks.delete(engine);
      this.change(engine, result);
    }
  }

  async signIn(engine: Engine): Promise<void> {
    if (this.closed || this.loginPending(engine)) return;
    if (this.checks.has(engine)) throw new Error('Chờ kiểm tra kết nối hoàn tất rồi thử đăng nhập.');
    if (engine === 'opencode') {
      await this.signInOpenCode();
      return;
    }
    await this.signInCodex();
  }

  private async signInOpenCode(): Promise<void> {
    const engine = 'opencode';
    const file = this.profile(engine).executable;
    if (!file || !existsSync(file)) throw new Error('Chọn tệp OpenCode trước khi đăng nhập.');
    const attempt: OpenCodeLogin = {};
    this.openCodeLogin = attempt;
    this.changed();
    const cwd = path.join(this.dir, 'opencode-login');
    // The launcher stays hidden. Start-Process gives the provider CLI its own interactive console.
    const windowStyle = process.env.AI_OFFICE_TEST_HIDDEN === '1' ? 'Hidden' : 'Normal';
    const command = "$ErrorActionPreference = 'Stop'; " +
      "$program = Start-Process -FilePath $env:AI_OFFICE_OPENCODE_EXE -ArgumentList @('auth','login') -WindowStyle " + windowStyle + ' -PassThru; ' +
      '$program.WaitForExit(); exit $program.ExitCode';
    try {
      await mkdir(cwd, { recursive: true });
      if (this.closed) return;
      const launcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        cwd, windowsHide: true, stdio: 'ignore', env: { ...this.env(engine), AI_OFFICE_OPENCODE_EXE: file },
      });
      attempt.launcher = launcher;
      launcher.once('close', code => {
        if (this.openCodeLogin !== attempt) return;
        this.openCodeLogin = undefined;
        if (!this.closed) void this.check(engine).then(() => {
          if (!this.closed && code !== 0 && this.profile(engine).status === 'action') {
            this.change(engine, { status: 'action', detail: 'Lượt đăng nhập OpenCode đã kết thúc. Chọn Đăng nhập để thử lại.' });
          }
        });
      });
      await once(launcher, 'spawn');
      launcher.unref();
    } catch (error) {
      if (this.openCodeLogin === attempt) {
        this.openCodeLogin = undefined;
        this.change(engine, { status: 'error', detail: 'Không mở được cửa sổ đăng nhập OpenCode.', models: [] });
      }
      if (!this.closed) throw error;
    }
  }

  private async signInCodex(): Promise<void> {
    const engine = 'codex';
    const attempt: CodexLogin = { controller: new AbortController() };
    const { signal } = attempt.controller;
    this.codexLogin = attempt;
    this.changed();
    const cwd = path.join(this.dir, 'codex-login');
    try {
      await mkdir(cwd, { recursive: true });
      const rpc = await this.connect(engine, cwd, signal);
      if (signal.aborted) { rpc.close(); signal.throwIfAborted(); }
      attempt.rpc = rpc;
      rpc.onClose = () => {
        this.active.delete(rpc);
        if (!attempt.ending && this.releaseCodexLogin(attempt)) {
          this.change(engine, { status: 'action', detail: 'Kết nối đăng nhập Codex đã đóng. Chọn Đăng nhập để thử lại.', models: [] });
        }
      };
      rpc.listeners.add((method, params) => {
        if (method !== 'account/login/completed' || !attempt.id || params.loginId !== attempt.id || attempt.ending) return;
        if (!this.releaseCodexLogin(attempt)) return;
        if (params.success === true) void this.check(engine);
        else this.change(engine, { status: 'action', detail: 'Đăng nhập Codex chưa hoàn tất. Chọn Đăng nhập để thử lại.', models: [] });
      });
      const reply = await rpc.call('account/login/start', { type: 'chatgpt' });
      signal.throwIfAborted();
      if (reply?.type !== 'chatgpt' || typeof reply.loginId !== 'string' || !reply.loginId || typeof reply.authUrl !== 'string') {
        throw new Error('Codex không bắt đầu được phiên đăng nhập ChatGPT.');
      }
      attempt.id = reply.loginId;
      const url = URL.parse(reply.authUrl);
      if (!url || url.protocol !== 'https:' || url.username || url.password
          || !['auth.openai.com','auth0.openai.com','chatgpt.com'].includes(url.hostname)) {
        throw new Error('Địa chỉ xác thực Codex không hợp lệ.');
      }
      attempt.timer = setTimeout(() => void this.endCodexLogin(attempt, 'Phiên đăng nhập Codex đã hết thời gian. Chọn Đăng nhập để thử lại.'), 15 * 60_000);
      await this.external(url.href);
    } catch (error) {
      if (attempt.ending || this.closed) return;
      if (this.releaseCodexLogin(attempt)) {
        this.change(engine, { status: 'error', detail: error instanceof Error ? error.message : String(error), models: [] });
      }
      throw error;
    }
  }

  private releaseCodexLogin(attempt: CodexLogin): boolean {
    if (this.codexLogin !== attempt) return false;
    this.codexLogin = undefined;
    clearTimeout(attempt.timer);
    attempt.controller.abort();
    attempt.rpc?.close();
    return true;
  }

  private async endCodexLogin(attempt: CodexLogin, detail: string): Promise<void> {
    if (this.codexLogin !== attempt || attempt.ending) return;
    attempt.ending = true;
    if (attempt.rpc && attempt.id) {
      await attempt.rpc.call('account/login/cancel', { loginId: attempt.id }, 2000).catch(() => {});
    }
    if (this.releaseCodexLogin(attempt)) this.change('codex', { status: 'action', detail, models: [] });
  }

  async cancelCodexLogin(): Promise<void> {
    if (this.codexLogin) await this.endCodexLogin(this.codexLogin, 'Đã hủy phiên đăng nhập Codex. Chọn Đăng nhập để thử lại.');
  }

  close(): void {
    this.closed = true;
    if (this.codexLogin) this.releaseCodexLogin(this.codexLogin);
    const launcher = this.openCodeLogin?.launcher;
    this.openCodeLogin = undefined;
    launcher?.kill();
    for (const operation of this.checks.values()) operation.abort();
    this.checks.clear();
    for (const rpc of this.active) rpc.close();
  }

  private async openCodeSessionExists(rpc: Rpc, cwd: string, sessionId: string): Promise<boolean | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < 8; page++) {
      const result = await rpc.call('session/list', { cwd, ...(cursor ? { cursor } : {}) }, 5000);
      if (!Array.isArray(result?.sessions)) return;
      if (result.sessions.some((entry: Message) => entry?.sessionId === sessionId)) return true;
      const next = result.nextCursor;
      if (next === undefined || next === null) return false;
      if (typeof next !== 'string' || !next || next === cursor) return;
      cursor = next;
    }
  }

  private async resumeOpenCodeSession(rpc: Rpc, cwd: string, sessionId: string): Promise<string> {
    const capabilities = rpc.agentCapabilities?.sessionCapabilities;
    try {
      await rpc.call(capabilities?.resume ? 'session/resume' : 'session/load', { cwd, mcpServers: [], sessionId }, 30000);
      return sessionId;
    } catch (error) {
      // OpenCode v1 reports deleted sessions with the same code as other service errors.
      const serviceError = error as { code?: number; data?: { service?: string } } | null;
      if (capabilities?.list && serviceError?.code === -32603 && serviceError.data?.service === 'session') {
        const exists = await this.openCodeSessionExists(rpc, cwd, sessionId).catch(() => undefined);
        if (exists === false) throw new Error('Session not found', { cause: error });
      }
      throw error;
    }
  }

  private async restoreSession(ctx: ExecutionContext, start: () => Promise<string>, resume: (id: string) => Promise<string>): Promise<string> {
    if (ctx.sessionId) {
      try {
        return await resume(ctx.sessionId);
      } catch (error) {
        ctx.signal.throwIfAborted();
        const message = error instanceof Error ? error.message : String(error);
        if (!/^(?:no rollout found for thread id|(?:thread|session)\b.*\bnot found|no such (?:thread|session)\b)/i.test(message.trim())) throw error;
        ctx.log('warning', 'Không tìm thấy phiên cũ. Bắt đầu phiên mới cho bước này.');
      }
    }
    ctx.signal.throwIfAborted();
    const id = await start();
    if (typeof id !== 'string' || !id) throw new Error('Engine chưa cung cấp mã phiên.');
    return id;
  }

  async execute(ctx: ExecutionContext): Promise<Artifacts> {
    const engine = ctx.step.config.engine ?? 'codex';
    if (engine !== 'codex' && engine !== 'opencode') throw new CapabilityError('Engine đã chọn cần bộ kết nối riêng.');
    const profile = this.profile(engine);
    if (!profile.executable) throw new CapabilityError('Mở Cài đặt và chọn chương trình ' + names[engine] + '.');
    await writeJson(path.join(ctx.attemptDir, 'inputs.json'), ctx.inputs);
    const resultFile = path.join(ctx.attemptDir, 'result.json');
    const inputs = Object.entries(ctx.inputs).map(([key, artifact]) => ({
      id: key, type: artifact.type, value: artifact.value.length > 30000 && (artifact.type === 'text' || artifact.type === 'json')
        ? artifact.value.slice(0, 30000) + '… (bản đầy đủ trong inputs.json)' : artifact.value,
    }));
    const prompt = [
      ctx.step.config.prompt, ctx.revisionNote ? 'Yêu cầu mới của người dùng: ' + ctx.revisionNote : '',
      'Workspace: ' + ctx.workspace.name + '. Chỉ tạo/chỉnh đầu ra trong thư mục lượt này: ' + ctx.attemptDir,
      'Đầu vào đã được chọn: ' + JSON.stringify(inputs),
      'Đọc inputs.json tại ' + ctx.attemptDir + ' nếu cần dữ liệu đầy đủ.',
      'Hoàn thành bằng cách ghi ' + resultFile + ' theo mẫu {"outputs":{"id_cong":"văn bản hoặc đường dẫn tương đối"}}.',
      'Cổng cần trả: ' + JSON.stringify(ctx.step.outputs),
    ].filter(Boolean).join('\n\n');
    const signal = ctx.signal;
    if (engine === 'opencode' && !await this.openCodeCredentials(ctx.sessionDir, signal)) {
      throw new CapabilityError('Đăng nhập nhà cung cấp online từ Cài đặt trước khi chạy OpenCode.');
    }
    const rpc = await this.connect(engine, ctx.sessionDir, signal);
    let session = '';
    let turn = '';
    const abort = () => {
      if (engine === 'codex' && session && turn) void rpc.call('turn/interrupt', { threadId: session, turnId: turn }, 1000).catch(() => {});
      else if (engine === 'opencode' && session) rpc.notify('session/cancel', { sessionId: session });
      setTimeout(() => rpc.close(), 800).unref();
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { rpc.close(); signal.throwIfAborted(); }
    const approvalCalls = new Map<number | string, AbortController>();
    rpc.onRequest = async (method, params, id) => {
      const controller = new AbortController();
      approvalCalls.set(id, controller);
      try { return await this.permission(ctx, engine, method, params, controller.signal); }
      finally { approvalCalls.delete(id); }
    };
    rpc.listeners.add((method, params) => {
      if (method === 'serverRequest/resolved') approvalCalls.get(params.requestId)?.abort();
    });
    let text = '';
    const add = (chunk: unknown) => {
      if (typeof chunk !== 'string' || !chunk) return;
      text = (text + chunk).slice(-512000);
      ctx.log('agent', chunk);
    };
    try {
      if (engine === 'codex') {
        const account = await rpc.call('account/read', {refreshToken:false});
        if (account?.account?.type !== 'chatgpt') throw new CapabilityError('Đăng nhập ChatGPT từ Cài đặt để chạy Codex.');
        const options = { cwd: ctx.sessionDir, sandbox: 'workspace-write', approvalPolicy: ctx.run.episode ? 'never' : 'on-request',
          ...(ctx.step.config.model ? { model: ctx.step.config.model } : {}) };
        session = await this.restoreSession(ctx,
          async () => (await rpc.call('thread/start', options, 30000)).thread?.id,
          async threadId => (await rpc.call('thread/resume', { ...options, threadId }, 30000)).thread?.id ?? threadId);
        ctx.setSession(session);
        const final = Promise.withResolvers<Message>();
        const queued: [string, Message][] = [];
        const handle = (method: string, params: Message) => {
          const turnId = method === 'turn/completed' ? params.turn?.id : params.turnId;
          if (turnId !== turn) return;
          if (method === 'item/agentMessage/delta') add(params.delta);
          if (method === 'item/started' && params.item?.type === 'commandExecution') ctx.log('info', String(params.item.command || 'Đang dùng công cụ'));
          if (method === 'item/completed' && params.item?.type === 'agentMessage' && !text) add(params.item.text);
          if (method === 'turn/completed') final.resolve(params.turn);
        };
        rpc.onClose = error => { this.active.delete(rpc); final.reject(error); };
        rpc.listeners.add((method, params) => {
          if (params.threadId !== session || !['item/agentMessage/delta','item/started','item/completed','turn/completed'].includes(method)) return;
          if (turn) handle(method, params);
          else if (queued.length < 4096) queued.push([method, params]);
          else rpc.close();
        });
        // Completion and deltas may arrive in the same frame batch as the start response.
        void final.promise.catch(() => {});
        signal.throwIfAborted();
        ctx.reserveRemote?.(engine);
        const images = Object.values(ctx.inputs).filter(item => item.type === 'file' && /\.(png|jpe?g|webp)$/i.test(item.value)).slice(0, 8);
        const started = await rpc.call('turn/start', { threadId: session, input: [{ type: 'text', text: prompt, text_elements: [] },
          ...images.map(item => ({ type: 'localImage', path: item.value }))],
          ...(ctx.step.config.model ? { model: ctx.step.config.model } : {}) }, 30000)
          .catch(error => { this.finishRejectedRequest(ctx, error); throw error; });
        if (typeof started?.turn?.id !== 'string' || !started.turn.id) throw new Error('Codex chưa xác nhận mã lượt chạy.');
        turn = started.turn.id;
        ctx.noteRemoteId?.(turn);
        for (const [method, params] of queued) handle(method, params);
        queued.length = 0;
        const finished = await this.withDeadline(final.promise);
        ctx.completeRemote?.();
        if (finished.status !== 'completed') throw new Error(String(finished.error?.message || 'Lượt Codex ' + finished.status));
      } else {
        session = await this.restoreSession(ctx,
          async () => (await rpc.call('session/new', { cwd: ctx.sessionDir, mcpServers: [] }, 30000)).sessionId,
          sessionId => this.resumeOpenCodeSession(rpc, ctx.sessionDir, sessionId));
        ctx.setSession(session);
        if (ctx.step.config.model) await rpc.call('session/set_config_option', {sessionId:session,configId:'model',value:ctx.step.config.model});
        rpc.listeners.add((method, params) => {
          if (method !== 'session/update' || params.sessionId !== session) return;
          const event = params.update;
          if (event?.sessionUpdate === 'agent_message_chunk' && event.content?.type === 'text') add(event.content.text);
          if (event?.sessionUpdate === 'tool_call') ctx.log('info', String(event.title || 'Đang dùng công cụ'));
        });
        signal.throwIfAborted();
        ctx.reserveRemote?.(engine);
        ctx.noteRemoteId?.(session);
        const final = await rpc.call('session/prompt', { sessionId:session, prompt:[{type:'text',text:prompt}] }, deadline)
          .catch(error => { this.finishRejectedRequest(ctx, error); throw error; });
        if (typeof final?.stopReason === 'string') ctx.completeRemote?.();
        if (final?.stopReason !== 'end_turn') throw new Error('Lượt OpenCode kết thúc với trạng thái ' + final?.stopReason);
      }
      signal.throwIfAborted();
      let submitted: Record<string, unknown> = {};
      if (existsSync(resultFile)) {
        if ((await stat(resultFile)).size > 2_000_000) throw new Error('result.json vượt quá 2 MB. Hãy trả đường dẫn tới tệp đầu ra.');
        const manifest = JSON.parse(await readFile(resultFile, 'utf8'));
        if (!manifest?.outputs || Array.isArray(manifest.outputs) || typeof manifest.outputs !== 'object') {
          throw new Error('result.json cần đối tượng outputs theo mã cổng.');
        }
        submitted = manifest.outputs;
      }
      else if (ctx.step.outputs.length === 1 && ['text','json'].includes(ctx.step.outputs[0].type) && text.trim()) {
        submitted[ctx.step.outputs[0].id] = text.trim();
      }
      const outputs: Artifacts = {};
      for (const port of ctx.step.outputs) {
        const raw = Object.hasOwn(submitted, port.id) ? submitted[port.id] : undefined;
        if ((raw === undefined || raw === '') && port.optional) continue;
        const value = port.type === 'json' && raw !== undefined && typeof raw !== 'string' ? JSON.stringify(raw) : raw;
        if (typeof value !== 'string') throw new Error('Engine chưa trả “' + port.label + '” đúng kiểu ' + port.type + '.');
        outputs[port.id] = await guardedOutput(port, value, ctx.attemptDir);
      }
      return outputs;
    } catch (error) {
      const info = error instanceof Error ? error.message : String(error);
      if (/auth_required|authentication|unauthori[sz]ed|api.?key/i.test(info) && !signal.aborted) {
        this.change(engine, {status:'action',detail:'Kiểm tra tài khoản của nhà cung cấp.'});
        throw new CapabilityError(info);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      for (const prompt of approvalCalls.values()) prompt.abort();
      rpc.close();
    }
  }

  private finishRejectedRequest(ctx: ExecutionContext, error: unknown): void {
    if (ctx.signal.aborted || !(error instanceof Error) || !('code' in error) || typeof error.code !== 'number') return;
    if ([-32600, -32601, -32602].includes(error.code)
        || /auth_required|authentication|unauthori[sz]ed|invalid (?:api.?key|model)|unknown model|model.{0,40}not found/i.test(error.message)) {
      ctx.completeRemote?.();
    }
  }

  private async withDeadline<T>(promise: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([promise, new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Lượt AI đã vượt thời gian chờ.')), deadline);
      })]);
    } finally { clearTimeout(timer); }
  }

  private async permission(ctx: ExecutionContext, engine: Engine, method: string, params: Message, until: AbortSignal): Promise<object> {
    if (engine === 'opencode' && method === 'session/request_permission') {
      const allow = await ctx.permit('OpenCode yêu cầu quyền', String(params.toolCall?.title ?? 'Thao tác công cụ'), until);
      const option = (params.options ?? []).find((item: Message) => item.kind === (allow ? 'allow_once' : 'reject_once'));
      return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
    }
    if (engine === 'codex' && method === 'item/permissions/requestApproval') {
      const allow = await ctx.permit('Codex yêu cầu quyền bổ sung', JSON.stringify(params.permissions ?? {}).slice(0, 6000), until);
      return { permissions: allow ? params.permissions ?? {} : {}, scope: 'turn' };
    }
    if (engine === 'codex' && ['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) {
      const allow = await ctx.permit('Codex yêu cầu quyền', String(params.command ?? params.grantRoot ?? params.reason ?? 'Thay đổi tệp'), until);
      const choices = params.availableDecisions ?? ['accept','decline','cancel'];
      const decision = allow && choices.includes('accept') ? 'accept' : choices.includes('decline') ? 'decline' : 'cancel';
      return { decision };
    }
    throw new Error('AI Office chưa hỗ trợ yêu cầu ' + method + '.');
  }
}
