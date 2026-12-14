import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Projects } from '../src/main/projects.js';
import { Store } from '../src/main/store.js';
import type { Workflow } from '../src/shared/contracts.js';

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'ai-office-projects-'));
  const brainRoot = path.join(root, 'brain-source');
  await mkdir(path.join(brainRoot, 'workflow'), { recursive: true });
  await writeFile(path.join(brainRoot, 'workflow', 'WORKFLOW.md'), '# Fixture\n');
  const store = new Store(path.join(root, 'test.sqlite'));
  return { projects: new Projects(store, path.join(root, 'projects'), brainRoot, () => {}), store, brainRoot };
}

it('does not report a new disk revision when starting a freshly created Brain project', async () => {
  const { projects, store, brainRoot } = await setup();
  try {
    const id = await projects.create({ name: 'Brain test', root: '', template: 'brain', brainRoot });
    const created = projects.get(id);
    expect(created.revision).toBe(1);
    expect((await projects.sync(id)).revision).toBe(created.revision);
  } finally { store.close(); }
});

it('ignores JSON property order but recognizes an external workflow edit', async () => {
  const { projects, store } = await setup();
  try {
    const id = await projects.create({ name: 'Draft', root: '', template: 'blank' });
    const workflow: Workflow = {
      schemaVersion: 1, name: 'Workflow test', wires: [],
      steps: [{ id: 'source', kind: 'input', label: 'Đầu vào', description: '', position: { x: 0, y: 0 },
        inputs: [], outputs: [{ id: 'item', label: 'Nội dung', type: 'text' }], config: {} }],
    };
    expect(await projects.save(id, workflow, 1)).toEqual([]);
    const saved = projects.get(id);
    const manifestPath = path.join(saved.root, '.ai-office', 'workspace.json');
    const edited = JSON.parse(await readFile(manifestPath, 'utf8'));
    edited.workflow.steps[0].outputs[0] = { type: 'text', label: 'Nội dung', id: 'item' };
    await writeFile(manifestPath, JSON.stringify(edited));
    expect((await projects.sync(id)).revision).toBe(saved.revision);
    edited.workflow.name = 'Bản sửa trên đĩa';
    await writeFile(manifestPath, JSON.stringify(edited));
    expect(await projects.sync(id)).toMatchObject({ revision: saved.revision + 1, workflow: { name: 'Bản sửa trên đĩa' } });
  } finally { store.close(); }
});

it('saves versioned character images in the project and restores the profile after reopening', async () => {
  const { projects, store } = await setup();
  try {
    const id = await projects.create({ name: 'Series', root: '', template: 'blank' });
    const root = projects.get(id).root;
    const selected = path.join(root, 'reference.png');
    await writeFile(selected, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=', 'base64'));
    const draft = { lockCharacters: true, lockStyle: true, style: 'Màu lam', format: 'Ba chương',
      characters: [{ id: 'pilot', name: 'Phi công', description: 'Áo nâu', images: [selected] }] };
    await projects.saveReferences(id, draft, 0);
    const first = (await projects.sync(id)).references!;
    await expect(projects.saveReferences(id, draft, 0)).rejects.toThrow(/phiên bản/i);
    await projects.saveReferences(id, { ...draft, style: 'Màu xám', characters: first.characters }, 1);
    expect(await projects.open(root)).toBe(id);
    expect(projects.get(id).references).toMatchObject({ version: 2, style: 'Màu xám' });
    const pinned = path.join(root, first.characters[0].images[0]);
    await writeFile(selected, 'Nguồn bên ngoài đã thay đổi.');
    expect((await readFile(pinned)).toString('hex', 0, 4)).toBe('89504e47');
  } finally { store.close(); }
});
