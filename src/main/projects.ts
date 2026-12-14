import { copyFile, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { blankWorkflow, type EpisodeDefaults, type GraphIssue, type NewWorkspace, type ProjectReferences, type ReferenceDraft, type Workflow, type Workspace } from '../shared/contracts.js';
import { inside, writeJson } from './files.js';
import { parseWorkflow, validId, validateWorkflow } from './workflow.js';
import { brainWorkflow, prepareBrainWorkspace } from './brain-template.js';
import type { Store } from './store.js';

const metadataPath = '.ai-office/workspace.json';
const referencePath = path.join('.ai-office', 'references');
const referenceExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const maxJsonSize = 5 * 1024 * 1024;

function directoryName(name: string): string {
  const cleaned = name.replace(/[\x00-\x1f<>:"/\\|?*]/g, '-').replace(/[ .]+$/g, '').slice(0, 82).replace(/[ .]+$/g, '');
  if (!cleaned || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(cleaned)) return 'Dự án - ' + (cleaned || 'mới');
  return cleaned;
}

async function readJson(file: string, knownSize?: () => number): Promise<unknown> {
  const size = (await stat(file)).size;
  if (size > maxJsonSize && size > (knownSize?.() ?? 0)) throw new Error('Tệp JSON vượt quá 5 MB.');
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

function workspaceManifest({ id, name, template, brainRoot, workflow, revision, createdAt, references, episodeDefaults }: Workspace) {
  return { schemaVersion: 1, id, name, template, brainRoot, workflow, revision, createdAt, references, episodeDefaults };
}

function referenceDraft(value: unknown): ReferenceDraft {
  const draft = value as ReferenceDraft | undefined;
  if (!draft || typeof draft.lockCharacters !== 'boolean' || typeof draft.lockStyle !== 'boolean'
      || typeof draft.style !== 'string' || typeof draft.format !== 'string' || !Array.isArray(draft.characters)
      || draft.characters.length > 24 || draft.characters.some(row => !row || !validId(row.id)
        || typeof row.name !== 'string' || !row.name.trim() || typeof row.description !== 'string'
        || !Array.isArray(row.images) || row.images.length > 6 || row.images.some(image => typeof image !== 'string' || !image.trim()))) {
    throw new Error('Kiểm tra lại hồ sơ nhân vật và phong cách.');
  }
  if (new Set(draft.characters.map(row => row.id.toLowerCase())).size !== draft.characters.length) {
    throw new Error('Mỗi nhân vật cần một mã riêng.');
  }
  return { lockCharacters: draft.lockCharacters, lockStyle: draft.lockStyle,
    style: draft.style.trim().slice(0, 6000), format: draft.format.trim().slice(0, 6000),
    characters: draft.characters.map(row => ({ id: row.id, name: row.name.trim().slice(0, 120),
      description: row.description.trim().slice(0, 4000), images: [...new Set(row.images)] })) };
}

function diskReferences(value: ProjectReferences | undefined): ProjectReferences | undefined {
  if (value === undefined) return;
  if (!value || !Number.isSafeInteger(value.version) || value.version < 1) throw new Error('Phiên bản hồ sơ không hợp lệ.');
  const draft = referenceDraft(value);
  for (const image of draft.characters.flatMap(row => row.images)) {
    const relative = path.normalize(image);
    if (path.isAbsolute(relative) || !relative.startsWith(referencePath + path.sep)) throw new Error('Ảnh hồ sơ phải nằm trong dự án.');
  }
  return { ...draft, version: value.version };
}

function diskDefaults(value: EpisodeDefaults | undefined): EpisodeDefaults | undefined {
  if (!value || !['voicestudio', 'muse'].includes(value.voice) || !['automatic', 'envato'].includes(value.sources)
      || typeof value.language !== 'string' || typeof value.installCapCut !== 'boolean') return;
  return { voice: value.voice, sources: value.sources, language: value.language, installCapCut: value.installCapCut,
    voiceId: typeof value.voiceId === 'string' ? value.voiceId : undefined,
    stockFolder: typeof value.stockFolder === 'string' ? value.stockFolder : undefined,
    music: typeof value.music === 'string' ? value.music : undefined };
}

function jsonSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, null, 2), 'utf8') + 1;
}

async function findRoot(folder: string): Promise<string> {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new Error('Chọn đường dẫn tuyệt đối tới thư mục dự án.');
  const actual = await realpath(folder).catch(() => '');
  if (!actual || !(await stat(actual)).isDirectory()) throw new Error('Không mở được thư mục ' + folder);
  return actual;
}

function validateDraft(workflow: Workflow): GraphIssue[] {
  return validateWorkflow(workflow, { allowEmpty: true });
}

function requireValidDraft(workflow: Workflow): void {
  const issues = validateDraft(workflow);
  if (issues.length) throw new Error(issues.slice(0, 5).map(issue => issue.message).join('\n'));
}

export class Projects {
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: Store, private readonly projectRoot: string, readonly defaultBrain: string, private readonly changed: () => void) {}

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writes.then(operation);
    this.writes = next.catch(() => {});
    return next;
  }

  get(id: string): Workspace {
    const result = this.store.workspace(id);
    if (!result) throw new Error('Không tìm thấy workspace.');
    return result;
  }

  sync(id: string): Promise<Workspace> {
    return this.write(() => this.refresh(this.get(id)));
  }

  private byRoot(root: string): Workspace | undefined {
    return this.store.workspaces().find(entry => path.relative(entry.root, root) === '');
  }

  private async defaultRoot(name: string): Promise<string> {
    await mkdir(this.projectRoot, { recursive: true });
    const base = directoryName(name);
    for (let number = 1; number <= 10000; number++) {
      const folder = path.join(this.projectRoot, number === 1 ? base : base + ' (' + number + ')');
      try {
        await mkdir(folder);
        return await findRoot(folder);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    throw new Error('Có quá nhiều thư mục trùng tên. Chọn thư mục khác.');
  }

  private async persist(workspace: Workspace): Promise<void> {
    const manifest = workspaceManifest(workspace);
    if (jsonSize(manifest) > maxJsonSize) throw new Error('Tệp thông tin dự án vượt quá 5 MB. Rút gọn workflow để lưu.');
    const settingsDir = path.join(workspace.root, '.ai-office');
    await mkdir(settingsDir, { recursive: true });
    if (!inside(workspace.root, await realpath(settingsDir))) throw new Error('Thư mục .ai-office nằm ngoài workspace.');
    await writeJson(path.join(workspace.root, metadataPath), manifest);
    this.store.saveWorkspace(workspace);
    this.changed();
  }

  private async readWorkspace(root: string, knownSize?: () => number): Promise<Workspace | undefined> {
    const file = path.join(root, metadataPath);
    const resolved = await realpath(file).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!resolved) return;
    if (!inside(root, resolved)) throw new Error('Tệp workspace nằm ngoài thư mục dự án.');
    const manifest = await readJson(resolved, knownSize) as Partial<Workspace> & { schemaVersion?: number };
    if (!manifest || manifest.schemaVersion !== 1 || typeof manifest.name !== 'string'
        || !manifest.name.trim() || !['blank', 'brain'].includes(manifest.template ?? '')) {
      throw new Error('Tệp thông tin workspace không hợp lệ.');
    }
    return {
      id: validId(manifest.id) ? manifest.id : '', root,
      name: manifest.name.trim().slice(0, 120), template: manifest.template!,
      brainRoot: typeof manifest.brainRoot === 'string' && path.isAbsolute(manifest.brainRoot) ? manifest.brainRoot : undefined,
      workflow: parseWorkflow(manifest.workflow),
      revision: Number.isSafeInteger(manifest.revision) && manifest.revision! >= 1 ? manifest.revision! : 1,
      createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : new Date().toISOString(),
      references: diskReferences(manifest.references), episodeDefaults: diskDefaults(manifest.episodeDefaults),
    };
  }

  private async refresh(workspace: Workspace): Promise<Workspace> {
    // Older versions saved manifests larger than the import limit.
    const disk = await this.readWorkspace(workspace.root, () => jsonSize(workspaceManifest(workspace)));
    if (!disk) throw new Error('Không còn tệp thông tin của dự án. Khôi phục .ai-office/workspace.json để tiếp tục.');
    if (disk.id !== workspace.id) throw new Error('Tệp thông tin thư mục này thuộc dự án khác.');
    // The parser adds optional undefined fields and can reorder properties when reading the manifest.
    const diskWorkflow = JSON.parse(JSON.stringify(disk.workflow));
    const workflowChanged = disk.revision > workspace.revision || !isDeepStrictEqual(diskWorkflow, workspace.workflow);
    if (!workflowChanged && disk.name === workspace.name && disk.template === workspace.template && disk.brainRoot === workspace.brainRoot
        && JSON.stringify(disk.references) === JSON.stringify(workspace.references)
        && JSON.stringify(disk.episodeDefaults) === JSON.stringify(workspace.episodeDefaults)) return workspace;

    requireValidDraft(disk.workflow);
    const revision = workflowChanged ? Math.max(workspace.revision + 1, disk.revision) : workspace.revision;
    const updated = { ...disk, revision, createdAt: workspace.createdAt };
    this.store.saveWorkspace(updated);
    this.changed();
    return updated;
  }

  create(input: NewWorkspace): Promise<string> {
    return this.write(async () => {
      if (typeof input?.name !== 'string' || typeof input.root !== 'string' || !['blank', 'brain'].includes(input.template)) {
        throw new Error('Thông tin workspace không hợp lệ.');
      }
      const name = input.name.trim();
      if (!name || name.length > 120) throw new Error('Nhập tên workspace dài từ 1 tới 120 ký tự.');
      const requested = input.root.trim();
      let brainRoot: string | undefined;
      if (input.template === 'brain') {
        brainRoot = await findRoot(input.brainRoot?.trim() || this.defaultBrain);
        if (!(await stat(path.join(brainRoot, 'workflow', 'WORKFLOW.md')).catch(() => null))?.isFile()) {
          throw new Error('Chọn thư mục Khoa’sBrain có workflow/WORKFLOW.md.');
        }
      }
      let root: string;
      if (requested) {
        if (!path.isAbsolute(requested)) throw new Error('Chọn đường dẫn tuyệt đối tới thư mục dự án.');
        await mkdir(requested, { recursive: true });
        root = await findRoot(requested);
      } else root = await this.defaultRoot(name);
      if (brainRoot && inside(brainRoot, root)) throw new Error('Chọn thư mục dự án riêng, bên ngoài bộ Khoa’sBrain.');
      if (this.byRoot(root) || await stat(path.join(root, metadataPath)).catch(() => null)) {
        throw new Error('Thư mục đã có workspace. Chọn Mở dự án để tiếp tục.');
      }
      const workspace: Workspace = {
        id: randomUUID(), name, root, template: input.template, brainRoot,
        workflow: brainRoot ? brainWorkflow(brainRoot) : blankWorkflow(),
        revision: 1, createdAt: new Date().toISOString(),
      };
      if (brainRoot) await prepareBrainWorkspace(workspace);
      await this.persist(workspace);
      return workspace.id;
    });
  }

  open(folder: string): Promise<string> {
    return this.write(async () => {
      const root = await findRoot(folder);
      const existing = this.byRoot(root);
      if (existing) return (await this.refresh(existing)).id;
      const disk = await this.readWorkspace(root);
      if (disk) requireValidDraft(disk.workflow);
      const workspace: Workspace = disk ? { ...disk, id: disk.id && !this.store.workspace(disk.id) ? disk.id : randomUUID() }
        : { id: randomUUID(), name: path.basename(root) || 'Dự án', root, template: 'blank',
          workflow: blankWorkflow(), revision: 1, createdAt: new Date().toISOString() };
      await this.persist(workspace);
      return workspace.id;
    });
  }

  save(id: string, draft: Workflow, expectedRevision?: number): Promise<GraphIssue[]> {
    return this.write(async () => {
      const previous = this.get(id);
      const workspace = await this.refresh(previous);
      if (workspace.revision !== previous.revision || (expectedRevision !== undefined && workspace.revision !== expectedRevision)) {
        throw new Error('Workflow có bản mới. Xem lại dự án trước khi lưu hoặc nhập workflow.');
      }
      const workflow = parseWorkflow(draft);
      const issues = validateDraft(workflow);
      if (issues.length) return issues;
      await this.persist({ ...workspace, workflow, revision: workspace.revision + 1 });
      return [];
    });
  }

  async import(id: string, file: string, expectedRevision?: number): Promise<void> {
    const issues = await this.save(id, await readJson(file) as Workflow, expectedRevision);
    if (issues.length) throw new Error(issues.slice(0, 5).map(issue => issue.message).join('\n'));
  }

  saveEpisodeDefaults(id: string, defaults: EpisodeDefaults, expectedRevision: number): Promise<void> {
    return this.write(async () => {
      const workspace = await this.refresh(this.get(id));
      if (workspace.revision !== expectedRevision) throw new Error('Workflow có bản mới trên đĩa. Mở lại trước khi chạy.');
      const episodeDefaults = diskDefaults(defaults);
      if (!episodeDefaults) throw new Error('Lựa chọn của video không hợp lệ.');
      if (JSON.stringify(episodeDefaults) !== JSON.stringify(workspace.episodeDefaults)) await this.persist({ ...workspace, episodeDefaults });
    });
  }

  saveReferences(id: string, input: ReferenceDraft, expectedVersion: number): Promise<void> {
    return this.write(async () => {
      const workspace = await this.refresh(this.get(id));
      const version = workspace.references?.version ?? 0;
      if (version !== expectedVersion) throw new Error('Hồ sơ đã có phiên bản mới. Mở lại trước khi lưu.');
      const draft = referenceDraft(input);
      const known = new Set(workspace.references?.characters.flatMap(row => row.images) ?? []);
      const destination = path.join(workspace.root, referencePath, `v${version + 1}-${randomUUID().slice(0, 8)}`);
      await mkdir(destination, { recursive: true });
      if (!inside(workspace.root, await realpath(destination))) throw new Error('Thư mục hồ sơ nằm ngoài dự án.');
      for (const row of draft.characters) {
        const copies: string[] = [];
        for (const image of row.images) {
          const extension = path.extname(image).toLowerCase();
          if (!referenceExtensions.has(extension) || (!path.isAbsolute(image) && !known.has(image))) {
            throw new Error('Chọn ảnh PNG, JPG hoặc WebP cho “' + row.name + '”.');
          }
          const source = await realpath(path.resolve(workspace.root, image));
          if (!path.isAbsolute(image) && !inside(workspace.root, source)) throw new Error('Ảnh hồ sơ nằm ngoài dự án.');
          const metadata = await stat(source);
          if (!metadata.isFile() || !metadata.size || metadata.size > 20 * 1024 * 1024) throw new Error('Ảnh tham chiếu cần nhỏ hơn 20 MB.');
          const target = path.join(destination, randomUUID() + extension);
          await copyFile(source, target);
          copies.push(path.relative(workspace.root, target));
        }
        row.images = copies;
      }
      await this.persist({ ...workspace, references: { ...draft, version: version + 1 } });
    });
  }
}
