import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as immediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { Runner } from '../src/main/runs.js';
import { Store } from '../src/main/store.js';
import { ToolHub } from '../src/main/tools.js';

it.each(['explicit', 'default', 'manifest'])('handles oversized CLI diagnostics with %s output selection', async mode => {
  const root = await mkdtemp(path.join(tmpdir(), 'ai-office-tool-'));
  const store = new Store(path.join(root, 'test.sqlite'));
  const hub = new ToolHub(store, root, () => {});
  const runner = new Runner(store, ctx => hub.execute(ctx), () => {});
  try {
    const script = 'process.stdout.write("BEGIN" + "x".repeat(600000) + "END");'
      + (mode === 'manifest' ? 'require("node:fs").writeFileSync("result.json", JSON.stringify({outputs:{item:"Complete report"}}));' : '');
    hub.save({ id: 'cli', name: 'CLI', description: '', kind: 'cli', executable: process.execPath, args: ['-e', script],
      outputs: mode === 'explicit' ? { item: '{stdout}' } : undefined });
    store.saveWorkspace({ id: 'demo', name: 'Demo', root, template: 'blank', revision: 1, createdAt: '',
      workflow: { schemaVersion: 1, name: 'Process output', wires: [], steps: [{
        id: 'tool', kind: 'tool', label: 'Tool', description: '', position: { x: 0, y: 0 }, config: { toolId: 'cli' },
        inputs: [], outputs: [{ id: 'item', type: 'text', label: 'Report' }],
      }] } });
    const id = runner.start('demo');
    await vi.waitFor(() => expect(store.run(id)?.status).toBe(mode === 'manifest' ? 'done' : 'failed'), { timeout: 4_000 });
    const result = store.run(id)!.steps.tool;
    if (mode === 'manifest') expect(result.outputs.item.value).toBe('Complete report');
    else expect(result.message).toMatch(/quá lớn/i);
  } finally { runner.close(); store.close(); }
});

it('runs the same tool definition that reserved the worker resource', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ai-office-tool-resource-'));
  const store = new Store(path.join(root, 'test.sqlite'));
  const hub = new ToolHub(store, root, () => {});
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const runner = new Runner(store, async ctx => {
    if (ctx.step.id === 'hold') { await hold; return {}; }
    return hub.execute(ctx);
  }, () => {});
  try {
    const initial = { id: 'cli', name: 'Tool', description: '', kind: 'cli', executable: process.execPath,
      args: ['-e', 'console.log("Initial definition");'] };
    hub.save(initial);
    hub.save({ ...initial, id: 'gpu', resource: 'gpu' });
    const step = { id: 'tool', kind: 'tool' as const, label: 'Tool', description: '', position: { x: 0, y: 0 },
      config: { toolId: 'cli' }, inputs: [], outputs: [{ id: 'item', type: 'text' as const, label: 'Report' }] };
    const workspace = { id: 'tool-project', name: 'Tool', root, template: 'blank' as const, revision: 1, createdAt: '',
      workflow: { schemaVersion: 1 as const, name: 'Process output', wires: [], steps: [step] } };
    store.saveWorkspace(workspace);
    store.saveWorkspace({ ...workspace, id: 'gpu-project', workflow: { ...workspace.workflow, steps: [
      { ...step, id: 'hold', config: { toolId: 'gpu' }, outputs: [] },
    ] } });
    const owner = runner.start('gpu-project');
    await vi.waitFor(() => expect(store.run(owner)?.steps.hold.status).toBe('running'));
    const id = runner.start(workspace.id);
    await immediate();
    expect(store.run(id)?.steps.tool.status).toBe('running');
    hub.save({ ...initial, resource: 'gpu', args: ['-e', 'console.log("Updated GPU definition");'] });
    await vi.waitFor(() => expect(store.run(id)?.status).toBe('done'), { timeout: 4_000 });
    expect(store.run(id)?.steps.tool.outputs.item.value).toBe('Initial definition');
    expect(store.run(owner)?.steps.hold.status).toBe('running');
    runner.retry(id, 'tool');
    await immediate();
    expect(store.run(id)?.steps.tool.status).toBe('pending');
    release();
    await vi.waitFor(() => expect(store.run(id)?.steps.tool.outputs.item?.value).toBe('Updated GPU definition'), { timeout: 4_000 });
  } finally { release(); runner.close(); store.close(); }
});
