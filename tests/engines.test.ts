import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineHub } from '../src/main/engines.js';
import type { ExecutionContext } from '../src/main/runs.js';
import { Store } from '../src/main/store.js';
import type { Engine, EngineProfile, Step, WorkflowRun, Workspace } from '../src/shared/contracts.js';

type Frame = Record<string, any>;
const wire = vi.hoisted(() => ({
  respond: async (_server: any, _method: string, _params: Frame): Promise<Frame> => ({}),
  spawn: vi.fn(),
}));
vi.mock('node:child_process', async original => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: wire.spawn,
}));
vi.mock('../src/main/rpc.js', () => ({
  Rpc: class FakeAppServer {
    listeners = new Set<(method: string, params: Frame) => void>();
    onClose?: (error: Error) => void;
    constructor(readonly executable: string) {}
    emit(method: string, params: Frame) {
      for (const receive of this.listeners) receive(method, params);
    }
    async call(method: string, params: Frame = {}) { return wire.respond(this, method, params); }
    notify() {}
    close() { this.onClose?.(new Error('Fixture closed')); }
  },
}));
vi.mock('../src/main/files.js', async original => ({
  ...(await original<typeof import('../src/main/files.js')>()),
  requireSuccess: vi.fn(async () => ({ code: 0, stdout: '1 credential', stderr: '' })),
}));

const executable = process.execPath;
const profile = (patch: Partial<EngineProfile> = {}): EngineProfile => ({
  executable, status: 'ready', detail: 'Test connection', models: [], ...patch,
});
const active: { hub: EngineHub; store: Store }[] = [];
afterEach(() => {
  for (const { hub, store } of active.splice(0)) { hub.close(); store.close(); }
  wire.spawn.mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function fixture(engine: Engine = 'codex', external: (url: string) => Promise<void> = async () => {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'ai-office-engine-test-'));
  const store = new Store(path.join(root, 'state.sqlite'));
  const hub = new EngineHub(store, root, () => {}, external);
  active.push({ hub, store });
  store.saveEngine(engine, profile());
  const step: Step = {
    id: 'draft', kind: 'agent', label: 'Viết nháp', description: '', position: { x: 0, y: 0 },
    inputs: [], outputs: [{ id: 'result', label: 'Kết quả', type: 'text' }], config: { engine, prompt: 'Viết nháp.' },
  };
  const workflow = { schemaVersion: 1 as const, name: 'Luồng engine', steps: [step], wires: [] };
  const workspace: Workspace = { id: 'w', name: 'Fixture', root, template: 'blank', revision: 1, workflow, createdAt: '' };
  const run: WorkflowRun = { id: 'r', workspaceId: workspace.id, revision: 1, workflow, status: 'running', createdAt: '', steps: {} };
  const ctx: ExecutionContext = {
    step, run, workspace, attemptDir: path.join(root, 'attempt-1'), sessionDir: root,
    inputs: {}, signal: new AbortController().signal, setSession: vi.fn(), log: vi.fn(), permit: async () => false,
  };
  return { root, hub, store, ctx };
}

describe('AI engine sign-in', () => {
  const callbackPage = 'https://auth.openai.com/authorize';
  const loginReply = { type: 'chatgpt', loginId: 'fixture-login', authUrl: callbackPage };

  it('opens the official page and marks Codex ready only after the matching success is checked', async () => {
    const external = vi.fn(async () => {});
    const { hub, store } = await fixture('codex', external);
    const observed = Promise.withResolvers<any>();
    store.saveEngine('codex', profile({ status: 'action', detail: 'Đăng nhập ChatGPT.' }));
    wire.respond = async (server, method) => {
      if (method === 'account/login/start') { observed.resolve(server); return loginReply; }
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') return { data: [{ model: 'fixture-model', displayName: 'Fixture model' }] };
      return {};
    };
    await hub.signIn('codex');
    const server = await observed.promise;
    expect(external).toHaveBeenCalledExactlyOnceWith(callbackPage);
    expect(hub.profile('codex').status).toBe('signing-in');
    expect(store.engine('codex')?.status).toBe('action');
    server.emit('account/login/completed', { loginId: 'different', success: true });
    expect(hub.profile('codex').status).toBe('signing-in');
    server.emit('account/login/completed', { loginId: loginReply.loginId, success: true });
    await vi.waitFor(() => expect(hub.profile('codex')).toMatchObject({ status: 'ready', models: [{ id: 'fixture-model' }] }));
  });

  it('sends the native cancellation request and can start another Codex sign-in', async () => {
    const external = vi.fn(async () => {});
    const { hub } = await fixture('codex', external);
    const cancel = vi.fn();
    wire.respond = async (server, method, args) => {
      if (method === 'account/login/start') return loginReply;
      if (method === 'account/login/cancel') {
        cancel(args);
        server.emit('account/login/completed', { loginId: loginReply.loginId, success: false, error: 'Login cancelled' });
        return { status: 'canceled' };
      }
      return {};
    };
    await hub.signIn('codex');
    await hub.cancelCodexLogin();
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ loginId: loginReply.loginId });
    expect(hub.profile('codex')).toMatchObject({ status: 'action', detail: expect.stringMatching(/đã hủy/i) });
    await hub.signIn('codex');
    expect(external).toHaveBeenCalledTimes(2);
  });

  it('turns an expired Codex attempt into a retryable state', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { hub } = await fixture();
    wire.respond = async (_server, method) => method === 'account/login/start' ? loginReply : {};
    await hub.signIn('codex');
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(hub.profile('codex')).toMatchObject({ status: 'action', detail: expect.stringMatching(/hết thời gian/i) });
  });

  it('clears stale login UI across a restart and rejects off-site login pages', async () => {
    const external = vi.fn(async () => {});
    const { hub, store } = await fixture('codex', external);
    store.saveEngine('codex', profile({ status: 'action', detail: 'Đang chờ bạn đăng nhập trong trình duyệt.' }));
    expect(hub.profile('codex').detail).not.toMatch(/đang chờ/i);
    wire.respond = async (_server, method) => method === 'account/login/start'
      ? { ...loginReply, authUrl: 'https://example.invalid/login' }
      : {};
    await expect(hub.signIn('codex')).rejects.toThrow(/địa chỉ xác thực/i);
    expect(external).not.toHaveBeenCalled();
    expect(hub.profile('codex').status).not.toBe('signing-in');
  });

  it.each([
    { style: 'Normal', hidden: '0' },
    { style: 'Hidden', hidden: '1' },
  ])('uses the $style OpenCode console mode and checks credentials automatically on exit', async ({ style, hidden }) => {
    vi.stubEnv('AI_OFFICE_TEST_HIDDEN', hidden);
    const { hub } = await fixture('opencode');
    const child = Object.assign(new EventEmitter(), { unref: vi.fn(), kill: vi.fn() });
    wire.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });
    wire.respond = async (_server, method) => {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} };
      if (method === 'session/new') return { configOptions: [{ id: 'model', options: [{value:'fixture/model',name:'Fixture'}] }] };
      return {};
    };
    await hub.signIn('opencode');
    expect(hub.profile('opencode').status).toBe('signing-in');
    const [, args, options] = wire.spawn.mock.calls[0];
    expect(args.join(' ')).toContain('Start-Process');
    expect(args.join(' ')).toContain('-WindowStyle ' + style);
    expect(options.windowsHide).toBe(true);
    expect(options.env.AI_OFFICE_OPENCODE_EXE).toBe(executable);
    child.emit('close', 0);
    await vi.waitFor(() => expect(hub.profile('opencode')).toMatchObject({ status: 'ready', models: [{ id: 'fixture/model' }] }));
  });
});

describe('AI engine recovery', () => {
  it.each([false, true])('checks the local session list before recovering an OpenCode service error (session exists: %s)', async exists => {
    const { hub, ctx } = await fixture('opencode');
    ctx.sessionId = 'lost-session';
    const methods: string[] = [];
    wire.respond = async (rpc, method, params) => {
      methods.push(method);
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, list: {} } } };
      if (method === 'session/resume') throw Object.assign(new Error('Internal error: OpenCode service failure'), { code: -32603, data: { service: 'session' } });
      if (method === 'session/list') {
        return params.cursor
          ? { sessions: exists ? [{ sessionId: ctx.sessionId }] : [] }
          : { sessions: [{ sessionId: 'a-recent-session' }], nextCursor: 'older-sessions' };
      }
      if (method === 'session/new') return { sessionId: 'fresh-session' };
      if (method === 'session/prompt') {
        rpc.emit('session/update', { sessionId: 'fresh-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Lượt mới' } } });
        return { stopReason: 'end_turn' };
      }
      return {};
    };
    if (exists) {
      await expect(hub.execute(ctx)).rejects.toThrow('OpenCode service failure');
      expect(methods).not.toContain('session/new');
    } else {
      await expect(hub.execute(ctx)).resolves.toMatchObject({ result: { value: 'Lượt mới' } });
      expect(ctx.setSession).toHaveBeenLastCalledWith('fresh-session');
    }
    expect(methods.filter(method => method === 'session/list')).toHaveLength(2);
  });

  it('shows a usable action after the app exits during an engine check', async () => {
    const { hub, store } = await fixture();
    store.saveEngine('codex', profile({ status: 'checking', detail: 'Đang kiểm tra CLI…' }));
    expect(hub.profile('codex')).toMatchObject({ status: 'action', executable });
  });

  it('does not apply an older executable check to a newer engine configuration', async () => {
    const { root, hub, store } = await fixture();
    const oldExecutable = path.join(root, 'old.exe');
    const newExecutable = path.join(root, 'new.exe');
    await Promise.all([writeFile(oldExecutable, ''), writeFile(newExecutable, '')]);
    store.saveEngine('codex', profile({ executable: oldExecutable }));
    const arrived = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    wire.respond = async (rpc, method) => {
      if (method === 'account/read' && rpc.executable === oldExecutable) {
        arrived.resolve();
        await resume.promise;
        return { account: null };
      }
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') return { data: [{ model: 'model-new', displayName: 'New' }] };
      return {};
    };
    const oldCheck = hub.check('codex');
    await arrived.promise;
    try {
      await hub.configure('codex', newExecutable);
    } finally {
      resume.resolve();
      await oldCheck;
    }
    expect(hub.profile('codex')).toMatchObject({ executable: newExecutable, status: 'ready', models: [{ id: 'model-new' }] });
  });

  it('starts a replacement Codex session when a saved thread never received a first turn', async () => {
    const { hub, ctx } = await fixture();
    ctx.sessionId = 'orphan';
    wire.respond = async (rpc, method) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'thread/resume') throw new Error('no rollout found for thread id orphan');
      if (method === 'thread/start') return { thread: { id: 'new-thread' } };
      if (method === 'turn/start') {
        rpc.emit('item/agentMessage/delta', { threadId: 'new-thread', turnId: 'current', delta: 'Kết quả mới' });
        rpc.emit('turn/completed', { threadId: 'new-thread', turn: { id: 'current', status: 'completed' } });
        return { turn: { id: 'current' } };
      }
      return {};
    };
    await expect(hub.execute(ctx)).resolves.toMatchObject({ result: { value: 'Kết quả mới' } });
    expect(ctx.setSession).toHaveBeenLastCalledWith('new-thread');
  });

  it('ignores a terminal event and text from a different Codex turn', async () => {
    const { hub, ctx } = await fixture();
    const afterStart = Promise.withResolvers<void>();
    let server: any;
    wire.respond = async (rpc, method) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'thread/start') return { thread: { id: 'thread' } };
      if (method === 'turn/start') {
        server = rpc;
        afterStart.resolve();
        return { turn: { id: 'active-turn' } };
      }
      return {};
    };
    const execution = hub.execute(ctx);
    await afterStart.promise;
    const delta = (turnId: string, delta: string) => server.emit('item/agentMessage/delta', { threadId: 'thread', turnId, delta });
    const done = (id: string, status: string) => server.emit('turn/completed', { threadId: 'thread', turn: { id, status } });
    delta('old-turn', 'Kết quả cũ. ');
    done('old-turn', 'failed');
    delta('active-turn', 'Kết quả cần dùng');
    done('active-turn', 'completed');
    await expect(execution).resolves.toMatchObject({ result: { value: 'Kết quả cần dùng' } });
  });

  it('accepts a JSON object from OpenCode for a typed JSON output when resuming a session', async () => {
    const { hub, ctx } = await fixture('opencode');
    ctx.step.outputs[0].type = 'json';
    const methods: string[] = [];
    ctx.sessionId = 'saved-session';
    wire.respond = async (_rpc, method) => {
      methods.push(method);
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } };
      if (method === 'session/prompt') {
        await writeFile(path.join(ctx.attemptDir, 'result.json'), JSON.stringify({ outputs: { result: { score: 95 } } }));
        return { stopReason: 'end_turn' };
      }
      return {};
    };
    const outputs = await hub.execute(ctx);
    expect(methods).toContain('session/resume');
    expect(methods).not.toContain('session/new');
    expect(JSON.parse(outputs.result.value)).toEqual({ score: 95 });
  });
});
