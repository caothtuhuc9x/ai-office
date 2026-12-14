import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiHub, type AiPlatform } from '../src/main/ai.js';
import { EngineHub } from '../src/main/engines.js';
import type { ExecutionContext } from '../src/main/runs.js';
import { Store } from '../src/main/store.js';
import type { Step, WorkflowRun, Workspace } from '../src/shared/contracts.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'ai-office-ai-test-'));
  const store = new Store(path.join(root, 'state.sqlite'));
  const platform: AiPlatform = {
    openWeb: vi.fn(async () => {}), openTerminal: vi.fn(async () => {}),
    seal: value => Buffer.from(value).toString('base64'),
    unseal: value => Buffer.from(value, 'base64').toString(),
  };
  const engines = new EngineHub(store, root, () => {}, platform.openWeb);
  const hub = new AiHub(store, engines, root, () => {}, platform);
  cleanup.push(async () => { hub.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, hub, platform };
}

async function serve(handle: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server: Server = createServer((request, response) => { void handle(request, response); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('No test server listening');
  return `http://127.0.0.1:${address.port}`;
}

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

async function posted(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function context(root: string, engine: string, model?: string): ExecutionContext {
  const step: Step = {
    id: 'draft', kind: 'agent', label: 'Draft', description: '', position: { x: 0, y: 0 },
    inputs: [], outputs: [{ id: 'draft', label: 'Draft', type: 'json' }], config: { engine, model, prompt: 'Write a draft.' },
  };
  const workflow = { schemaVersion: 1 as const, name: 'Test workflow', steps: [step], wires: [] };
  const workspace: Workspace = { id: 'w', name: 'Fixture', root, template: 'blank', revision: 1, workflow, createdAt: '' };
  const run: WorkflowRun = { id: 'r', workspaceId: workspace.id, revision: 1, workflow, status: 'running', createdAt: '', steps: {} };
  return {
    step, run, workspace, attemptDir: path.join(root, 'attempt-1'), sessionDir: root, inputs: {},
    signal: new AbortController().signal, setSession: vi.fn(), log: vi.fn(), permit: async () => false,
    reserveRemote: vi.fn(() => 'operation-fixture'), noteRemoteId: vi.fn(), completeRemote: vi.fn(),
  };
}

describe('AI connections', () => {
  it('tests an OpenAI-compatible model by requesting a real completion without exposing credentials', async () => {
    const { hub } = await fixture();
    const observed: Array<{ model: string; auth?: string; idempotency?: string }> = [];
    const endpoint = await serve(async (request, response) => {
      if (request.url === '/v1/models') {
        json(response, { data: [{ id: 'fixture-default' }, { id: 'fixture-override' }] });
        return;
      }
      if (request.url !== '/v1/chat/completions') return json(response, {}, 404);
      const { model } = await posted(request);
      observed.push({ model, auth: request.headers.authorization, idempotency: request.headers['idempotency-key'] as string | undefined });
      json(response, { id: 'fixture-probe', model, choices: [{ message: { content: 'OK' } }] });
    });
    const target = endpoint + '/v1';
    const a = await hub.save({ kind: 'compatible', name: 'First', target, defaultModel: 'fixture-default', apiKey: 'fixture-private' });
    const b = await hub.save({ kind: 'compatible', name: 'Second', target });
    expect(a.id).not.toBe(b.id);
    expect((await hub.check(a.id)).models.map(model => model.id)).toEqual(['fixture-default', 'fixture-override']);
    expect(await hub.test(a.id)).toMatchObject({ status: 'passed', model: 'fixture-default' });
    expect(await hub.test(a.id, 'fixture-override')).toMatchObject({ status: 'passed', model: 'fixture-override' });
    expect(observed).toEqual([
      { model: 'fixture-default', auth: 'Bearer fixture-private' },
      { model: 'fixture-override', auth: 'Bearer fixture-private' },
    ]);
    expect(JSON.stringify(hub.list())).not.toMatch(/fixture-private|Zml4dHVyZS1wcml2YXRl/);
  });

  it('validates provider outputs and journals authoritative completion under the step-level model', async () => {
    const { hub, root } = await fixture();
    const endpoint = await serve(async (request, response) => {
      const payload = await posted(request);
      json(response, { id: 'fixture-turn', model: payload.model, choices: [{ message: { content: JSON.stringify({ outputs: { draft: { model: payload.model } } }) } }] });
    });
    const profile = await hub.save({ kind: 'compatible', target: endpoint, defaultModel: 'fallback' });
    const ctx = context(root, profile.id, 'chosen');
    const artifacts = await hub.execute(ctx);
    expect(JSON.parse(artifacts.draft.value)).toEqual({ model: 'chosen' });
    expect(ctx.reserveRemote).toHaveBeenCalledOnce();
    expect(ctx.noteRemoteId).toHaveBeenCalledWith('fixture-turn');
    expect(ctx.completeRemote).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(path.join(ctx.attemptDir, 'result.json'), 'utf8'))).toEqual({ outputs: { draft: { model: 'chosen' } } });
  });

  it('finishes an authoritative unauthorized response without leaking its echoed access token', async () => {
    const { hub, root } = await fixture();
    const endpoint = await serve((_request, response) => json(response, { error: { message: 'Secret fixture-private' } }, 401));
    const profile = await hub.save({ kind: 'compatible', target: endpoint, defaultModel: 'fixture-model', apiKey: 'fixture-private' });
    const ctx = context(root, profile.id);
    await expect(hub.execute(ctx)).rejects.toThrow(/HTTP 401/);
    expect(ctx.completeRemote).toHaveBeenCalledOnce();
    expect(await hub.test(profile.id)).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(hub.list())).not.toContain('fixture-private');
  });

  it('keeps an unknown remote result pending after the transport disconnects', async () => {
    const { hub, root } = await fixture();
    const endpoint = await serve(request => request.socket.destroy());
    const profile = await hub.save({ kind: 'compatible', target: endpoint, defaultModel: 'fixture-model' });
    const ctx = context(root, profile.id);
    await expect(hub.execute(ctx)).rejects.toThrow();
    expect(ctx.reserveRemote).toHaveBeenCalledOnce();
    expect(ctx.completeRemote).not.toHaveBeenCalled();
  });

  it('keeps Muse manual after explicitly opening its official browser entry', async () => {
    const { hub, platform } = await fixture();
    await hub.setup('muse');
    expect(platform.openWeb).toHaveBeenCalledWith('https://muse.ai/');
    expect((await hub.check('muse')).status).toBe('manual');
    expect((await hub.test('muse')).status).toBe('manual');
  });

  it('probes a configured VoiceStudio voice and requires a valid nonempty WAV response', async () => {
    const { hub } = await fixture();
    const wav = Buffer.alloc(48);
    wav.write('RIFF', 0); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40); wav.writeInt16LE(20, 44);
    let voice = '';
    let validAudio = true;
    const endpoint = await serve(async (request, response) => {
      if (request.url === '/health') return json(response, { status: 'ok' });
      if (request.url === '/voices') return json(response, { voices: [{ id: 'fixture-voice', name: 'Fixture Voice' }] });
      if (request.url === '/v1/audio/speech') {
        voice = (await posted(request)).voice;
        response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(validAudio ? wav : Buffer.from('not audio'));
        return;
      }
      json(response, {}, 404);
    });
    await hub.save({ kind: 'voicestudio', target: endpoint });
    expect((await hub.check('voicestudio')).models).toEqual([{ id: 'fixture-voice', label: 'Fixture Voice' }]);
    expect((await hub.test('voicestudio')).status).toBe('manual');
    await hub.save({ kind: 'voicestudio', target: endpoint, defaultModel: 'fixture-voice' });
    expect((await hub.test('voicestudio')).status).toBe('passed');
    expect(voice).toBe('fixture-voice');
    validAudio = false;
    expect((await hub.test('voicestudio')).status).toBe('failed');
  });
});
