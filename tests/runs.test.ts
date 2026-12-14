import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Step, Workspace } from '../src/shared/contracts.js';
import { Store } from '../src/main/store.js';
import { Runner, type ExecutionContext } from '../src/main/runs.js';

async function setup(execute: (ctx: ExecutionContext) => Promise<Record<string, { type: 'text'; value: string; label: string }>>) {
  const root = await mkdtemp(path.join(tmpdir(), 'ai-office-run-'));
  const store = new Store(path.join(root, 'test.db'));
  const port = { id: 'item', label: 'Nội dung', type: 'text' as const };
  const step = (id: string, kind: 'input' | 'agent' | 'approval' | 'output') => ({
    id, label: id, description: '', kind, position: { x: 0, y: 0 },
    inputs: kind === 'input' ? [] : [port], outputs: [port], config: kind === 'agent' ? { prompt: 'Check' } : {},
  });
  const workspace: Workspace = { id: 'demo', name: 'Demo', root, template: 'blank', revision: 1, createdAt: '',
    workflow: { schemaVersion: 1, name: 'Demo', steps: [step('start','input'),step('check','agent'),step('review','approval'),step('end','output')],
      wires: [['start','check'],['check','review'],['review','end']].map(([source,target]) => ({ id: source, source, target, sourcePort: 'item', targetPort: 'item' })) } };
  store.saveWorkspace(workspace);
  return { store, runner: new Runner(store, execute, () => {}), root };
}

describe('runtime gates', () => {
  it('recovers an accepted result after a restart before the database commit', async () => {
    const { store, runner, root } = await setup(async () => ({}));
    let calls = 0;
    const restarted = new Runner(store, async () => { calls += 1; return {}; }, () => {});
    try {
      const id = runner.start('demo');
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      runner.close();
      const run = store.run(id)!;
      const result = { type: 'text' as const, value: 'đã lưu kết quả', label: 'Nội dung' };
      run.steps.start.status = 'done';
      run.steps.start.outputs = { item: result };
      run.steps.check.status = 'running';
      run.steps.check.attempt = 1;
      run.status = 'running';
      store.saveRun(run);
      const attempt = path.join(root, '.ai-office', 'runs', id, 'check', 'attempt-1');
      await mkdir(attempt, { recursive: true });
      await writeFile(path.join(attempt, 'accepted.json'), JSON.stringify({ item: result }));
      restarted.recover();
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      expect(store.run(id)?.steps.check.outputs.item).toEqual(result);
      expect(calls).toBe(0);
    } finally { runner.close(); restarted.close(); store.close(); }
  });

  it('holds a remote request of unknown outcome without submitting it again', async () => {
    const { store, runner, root } = await setup(async context => {
      context.reserveRemote?.('claude');
      throw new Error('Connection closed before a reply');
    });
    let calls = 0;
    const restarted = new Runner(store, async () => { calls += 1; return {}; }, () => {});
    try {
      const id = runner.start('demo');
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      await runner.submit(id, 'start', { item: 'đã gửi' });
      await vi.waitFor(() => expect(store.run(id)?.steps.check.status).toBe('reconcile'));
      runner.close();
      restarted.recover();
      expect(store.run(id)?.steps.check.remote?.provider).toBe('claude');
      expect(() => restarted.retry(id, 'check')).toThrow(/đối soát/i);
      expect(() => restarted.restoreRemoteResult(id, 'check', 1)).toThrow(/chưa tìm thấy/i);
      const recovered = { type: 'text', value: 'Đã lấy lại kết quả', label: 'Nội dung' };
      await writeFile(path.join(root, '.ai-office', 'runs', id, 'check', 'attempt-1', 'accepted.json'), JSON.stringify({ item: recovered }));
      restarted.restoreRemoteResult(id, 'check', 1);
      await vi.waitFor(() => expect(store.run(id)?.steps.review.outputs.item).toEqual(recovered));
      expect(calls).toBe(0);
    } finally { runner.close(); restarted.close(); store.close(); }
  });

  it('skips a manual source when the approved mapping has no matching request', async () => {
    const { store, runner } = await setup(async () => ({}));
    try {
      const workspace = store.workspace('demo')!;
      const port = { id: 'item', label: 'Gói Muse', type: 'text' as const, optional: true };
      const base = { label: 'Bước', description: '', position: { x: 0, y: 0 } };
      workspace.workflow.steps = [
        { ...base, id: 'map', kind: 'tool', inputs: [], outputs: [port], config: { toolId: 'fixture-map' } },
        { ...base, id: 'muse', kind: 'manual', inputs: [port], outputs: [port], config: { skipIfMissing: 'item' } },
        { ...base, id: 'finish', kind: 'output', inputs: [port], outputs: [port], config: {} },
      ];
      workspace.workflow.wires = [['map', 'muse'], ['muse', 'finish']].map(([source, target]) =>
        ({ id: `${source}-${target}`, source, target, sourcePort: 'item', targetPort: 'item' }));
      store.saveWorkspace(workspace);
      const id = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(id)?.status).toBe('done'));
      expect(store.run(id)?.steps.muse.status).toBe('skipped');
    } finally { runner.close(); store.close(); }
  });

  it('refreshes a folder approval when a nested asset changes and commits an independent copy', async () => {
    const { store, runner, root } = await setup(async () => ({}));
    try {
      const workspace = store.workspace('demo')!;
      const [start, , review, end] = workspace.workflow.steps;
      const folderPort = { ...start.outputs[0], type: 'folder' as const };
      for (const step of [start, review, end]) {
        step.outputs = [folderPort];
        if (step.kind !== 'input') step.inputs = [folderPort];
      }
      workspace.workflow.steps = [start, review, end];
      workspace.workflow.wires = [{ ...workspace.workflow.wires[0], target: 'review' }, workspace.workflow.wires[2]];
      store.saveWorkspace(workspace);
      const folder = path.join(root, 'media');
      await mkdir(path.join(folder, 'nested'), { recursive: true });
      const image = path.join(folder, 'nested', 'frame.txt');
      await writeFile(image, 'bản một');
      const id = runner.start('demo');
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      await runner.submit(id, 'start', { item: folder });
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      await writeFile(image, 'bản hai');
      await expect(runner.decide(id, 'review', 1, 'approve')).rejects.toThrow(/duyệt/i);
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      await runner.decide(id, 'review', 2, 'approve');
      await vi.waitFor(() => expect(store.run(id)?.status).toBe('done'));
      await writeFile(image, 'bản chưa duyệt');
      const accepted = store.run(id)!.steps.end.outputs.item.value;
      expect(await readFile(path.join(accepted, 'nested', 'frame.txt'), 'utf8')).toBe('bản hai');
    } finally { runner.close(); store.close(); }
  });
  it('propagates artifacts after approval and refuses to use an outdated approval', async () => {
    const {store, runner} = await setup(async context => ({
      item: { type: 'text', value: context.inputs.item.value + ' đã kiểm', label: 'Kết quả' }
    }));
    const id = runner.start('demo');
    await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
    await runner.submit(id, 'start', {item: 'bản đầu'});
    await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
    const older = store.run(id)!.steps.review.attempt;
    await runner.submit(id, 'start', {item: 'bản mới'});
    await vi.waitFor(() => expect(store.run(id)?.steps.review.attempt).toBeGreaterThan(older));
    expect(() => runner.decide(id, 'review', older, 'approve')).toThrow();
    expect(store.run(id)?.steps.end.status).toBe('pending');
    runner.decide(id, 'review', store.run(id)!.steps.review.attempt, 'approve');
    await vi.waitFor(() => expect(store.run(id)?.steps.end.outputs.item.value).toBe('bản mới đã kiểm'));
    expect(store.run(id)?.status).toBe('done');
    runner.close();
    store.close();
  });

  it('commits both input submissions when they overlap without replacing newer step state', async () => {
    const { store, runner } = await setup(async () => ({}));
    const workspace = store.workspace('demo')!;
    const primary = workspace.workflow.steps[0];
    workspace.workflow.steps = [primary, { ...primary, id: 'other' }];
    workspace.workflow.wires = [];
    store.saveWorkspace(workspace);
    try {
      const runId = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(runId)?.steps.other.status).toBe('input'));
      await Promise.all([
        runner.submit(runId, 'start', { item: 'Đầu vào thứ nhất' }),
        runner.submit(runId, 'other', { item: 'Đầu vào thứ hai' }),
      ]);
      const run = store.run(runId)!;
      expect(run.steps.start.outputs.item.value).toBe('Đầu vào thứ nhất');
      expect(run.steps.other.outputs.item.value).toBe('Đầu vào thứ hai');
      expect(run.status).toBe('done');
    } finally { runner.close(); store.close(); }
  });

  it('closes permission requests even when an engine stops without resolving them', async () => {
    let decision: Promise<boolean> | undefined;
    const { store, runner } = await setup(async context => {
      decision = context.permit('Quyền của lượt này', 'Mở tệp');
      return { item: { type: 'text', value: 'Đầu ra', label: 'Kết quả' } };
    });
    try {
      const id = runner.start('demo');
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      await runner.submit(id, 'start', { item: 'Đầu vào' });
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      expect(runner.permissions()).toEqual([]);
      await expect(decision).resolves.toBe(false);
    } finally { runner.close(); store.close(); }
  });

  it('keeps an interrupted agent attempt available for an explicit retry', async () => {
    const { store, runner } = await setup(async () => { throw new Error('Không sẵn sàng'); });
    const id = runner.start('demo');
    await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
    const run = store.run(id)!;
    run.steps.check.status = 'running';
    run.steps.check.attempt = 1;
    run.status = 'running';
    store.saveRun(run);
    runner.close();
    const restarted = new Runner(store, async () => ({}), () => {});
    restarted.recover();
    expect(store.run(id)?.steps.check.status).toBe('interrupted');
    expect(store.run(id)?.steps.review.status).toBe('pending');
    restarted.close();
    store.close();
  });

  it('reserves the workspace for runnable work queued behind another workspace’s GPU job', async () => {
    let freeGpu!: () => void;
    const holdGpu = new Promise<void>(resolve => { freeGpu = resolve; });
    const { store, runner } = await setup(async ctx => {
      if (ctx.step.id === 'hold') await holdGpu;
      if (ctx.step.id === 'failure') throw new Error('A tool failed');
      return {};
    });
    const tool = (id: string, toolId: string): Step => ({
      id, kind: 'tool', label: id, description: '', position: { x: 0, y: 0 }, inputs: [], outputs: [], config: { toolId },
    });
    try {
      const workspace = store.workspace('demo')!;
      store.saveTool({ id: 'gpu', name: 'GPU', kind: 'cli', description: '', resource: 'gpu' });
      store.saveWorkspace({ ...workspace, id: 'gpu-owner', workflow: { ...workspace.workflow, steps: [tool('hold', 'gpu')], wires: [] } });
      const data = workspace.workflow.steps[0].outputs[0];
      workspace.workflow.steps = [{ ...tool('failure', 'cli'), outputs: [data] }, tool('queued', 'gpu'),
        { ...tool('dependent', 'cli'), inputs: [data] }];
      workspace.workflow.wires = [{ id: 'failure-dependency', source: 'failure', sourcePort: data.id,
        target: 'dependent', targetPort: data.id }];
      store.saveWorkspace(workspace);
      const ownerId = runner.start('gpu-owner');
      await vi.waitFor(() => expect(store.run(ownerId)?.steps.hold.status).toBe('running'));
      const runId = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(runId)?.steps.failure.status).toBe('failed'));
      expect(store.run(runId)?.steps.queued.status).toBe('pending');
      expect(() => runner.start(workspace.id)).toThrow(/đã có lần chạy/i);
      freeGpu();
      await vi.waitFor(() => expect(store.run(runId)?.steps.queued.status).toBe('done'));
      expect(store.run(runId)?.status).toBe('failed');
      expect(store.run(runId)?.steps.dependent.status).toBe('pending');
      expect(() => runner.start(workspace.id)).not.toThrow();
    } finally { freeGpu(); runner.close(); store.close(); }
  });

  it('passes same-type approval inputs through their explicit output map', async () => {
    const { store, runner } = await setup(async () => ({}));
    try {
      const workspace = store.workspace('demo')!;
      const [input, , approval] = workspace.workflow.steps;
      const first = { ...input.outputs[0], id: 'first' };
      const second = { ...input.outputs[0], id: 'second' };
      input.outputs = approval.inputs = [first, second];
      approval.outputs = [{ ...first, id: 'selected' }];
      approval.config.outputMap = { selected: 'second' };
      workspace.workflow.steps = [input, approval];
      workspace.workflow.wires = [first, second].map(port => ({
        id: port.id, source: input.id, sourcePort: port.id, target: approval.id, targetPort: port.id,
      }));
      store.saveWorkspace(workspace);
      const id = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      await runner.submit(id, 'start', { first: 'Alpha', second: 'Beta' });
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      await runner.decide(id, 'review', 1, 'approve');
      expect(store.run(id)?.steps.review.outputs.selected.value).toBe('Beta');
    } finally { runner.close(); store.close(); }
  });


  it('opens manual input while two unrelated workers are busy', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const { store, runner } = await setup(async () => { await blocked; return {}; });
    try {
      const original = store.workspace('demo')!;
      const worker = { ...original.workflow.steps[1], inputs: [], outputs: [] };
      store.saveWorkspace({ ...original, id: 'worker', workflow: { ...original.workflow,
        steps: [worker, { ...worker, id: 'another-worker' }], wires: [] } });
      const manual = { ...original.workflow.steps[0], kind: 'manual' as const };
      store.saveWorkspace({ ...original, workflow: { ...original.workflow, steps: [manual], wires: [] } });
      const other = runner.start('worker');
      await vi.waitFor(() => expect(store.run(other)?.steps['another-worker'].status).toBe('running'));
      const id = runner.start('demo');
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      expect(store.run(other)?.steps.check.status).toBe('running');
    } finally { release(); runner.close(); store.close(); }
  });

  it('refuses a manual step when its required input was omitted by its source', async () => {
    const { store, runner } = await setup(async () => ({}));
    try {
      const workspace = store.workspace('demo')!;
      const [input, next] = workspace.workflow.steps;
      input.outputs = input.outputs.map(port => ({ ...port, optional: true }));
      const manual: Step = { ...next, kind: 'manual', config: {} };
      workspace.workflow.steps = [input, manual];
      workspace.workflow.wires = [workspace.workflow.wires[0]];
      store.saveWorkspace(workspace);
      const id = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      await runner.submit(id, 'start', {});
      await vi.waitFor(() => expect(store.run(id)?.steps.check.status).toBe('failed'));
      expect(store.run(id)?.steps.check.message).toMatch(/Thiếu đầu vào/);
    } finally { runner.close(); store.close(); }
  });

  it('opens the editable form when approval sends a defaulted input back for revision', async () => {
    const { store, runner } = await setup(async () => ({}));
    try {
      const workspace = store.workspace('demo')!;
      const [start, , review] = workspace.workflow.steps;
      start.config.values = { item: 'Original' };
      workspace.workflow.steps = [start, review];
      workspace.workflow.wires = [{ ...workspace.workflow.wires[0], target: 'review' }];
      store.saveWorkspace(workspace);
      const id = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      runner.decide(id, 'review', 1, 'revise', 'Please update the original');
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      expect(store.run(id)?.steps.review.status).toBe('pending');
      await runner.submit(id, 'start', { item: 'Updated' });
      await vi.waitFor(() => expect(store.run(id)?.steps.review.outputs.item?.value).toBe('Updated'));
    } finally { runner.close(); store.close(); }
  });

  it('passes the accepted file bytes even when the original changes before the next step reads it', async () => {
    const reading = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const { store, runner, root } = await setup(async context => {
      reading.resolve();
      await proceed.promise;
      const value = await readFile(context.inputs.item.value, 'utf8');
      return { item: { type: 'text', value, label: 'Kết quả' } };
    });
    try {
      const workspace = store.workspace('demo')!;
      const [start, check, review] = workspace.workflow.steps;
      const filePort = { id: 'item', label: 'Tệp đã duyệt', type: 'file' as const };
      start.outputs = [filePort];
      review.inputs = [filePort];
      review.outputs = [filePort];
      check.inputs = [filePort];
      const wire = (source: string, target: string) => ({ id: source, source, target, sourcePort: 'item', targetPort: 'item' });
      workspace.workflow.steps = [start, review, check];
      workspace.workflow.wires = [wire('start', 'review'), wire('review', 'check')];
      store.saveWorkspace(workspace);
      const original = path.join(root, 'candidate.txt');
      await writeFile(original, 'Reviewed bytes');
      const id = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      await runner.submit(id, 'start', { item: original });
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      await runner.decide(id, 'review', 1, 'approve');
      await reading.promise;
      await writeFile(original, 'Edited after approval');
      proceed.resolve();
      await vi.waitFor(() => expect(store.run(id)?.steps.check.status).toBe('done'));
      const run = store.run(id)!;
      expect(run.steps.check.outputs.item.value).toBe('Reviewed bytes');
      expect(path.basename(run.steps.review.outputs.item.value)).toBe('candidate.txt');
      expect(run.steps.review.outputs.item.value).not.toBe(original);
    } finally {
      proceed.resolve();
      runner.close();
      store.close();
    }
  });

  it.each(['changed file', 'older save'])('refreshes the approval before passing a file downstream (%s)', async reason => {
    const { store, runner, root } = await setup(async () => ({}));
    try {
      const workspace = store.workspace('demo')!;
      const [start, , review, end] = workspace.workflow.steps;
      const filePort = { ...start.outputs[0], type: 'file' as const };
      for (const step of [start, review, end]) {
        step.outputs = [filePort];
        if (step.kind !== 'input') step.inputs = [filePort];
      }
      workspace.workflow.steps = [start, review, end];
      workspace.workflow.wires = [{ ...workspace.workflow.wires[0], target: 'review' }, workspace.workflow.wires[2]];
      store.saveWorkspace(workspace);
      const file = path.join(root, 'candidate.txt');
      await writeFile(file, 'Reviewed content');
      const id = runner.start(workspace.id);
      await vi.waitFor(() => expect(store.run(id)?.steps.start.status).toBe('input'));
      await runner.submit(id, 'start', { item: file });
      await vi.waitFor(() => expect(store.run(id)?.steps.review.status).toBe('approval'));
      if (reason === 'older save') {
        const saved = store.run(id)!;
        delete saved.steps.review.approvalFileHashes;
        store.saveRun(saved);
      } else await writeFile(file, 'Unreviewed content');
      await expect(runner.decide(id, 'review', 1, 'approve')).rejects.toThrow(/duyệt/i);
      await vi.waitFor(() => {
        expect(store.run(id)?.steps.review.attempt).toBe(2);
        expect(store.run(id)?.steps.review.status).toBe('approval');
      });
      expect(store.run(id)?.steps.end.status).toBe('pending');
      await runner.decide(id, 'review', 2, 'approve');
      await vi.waitFor(() => expect(store.run(id)?.status).toBe('done'));
    } finally { runner.close(); store.close(); }
  });

});
