import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { appendFile, lstat, mkdir, mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Artifact, Artifacts, Episode, Permission, Step, StepLog, StepRun, ToolProfile, Values, Workflow, WorkflowRun, Workspace } from '../shared/contracts.js';
import { ancestors, descendants, passThroughInput, validateWorkflow } from './workflow.js';
import { fingerprintFile, inside, toArtifact, writeJson } from './files.js';
import { Store } from './store.js';

export class CapabilityError extends Error {}

export interface ExecutionContext {
  run: WorkflowRun;
  step: Step;
  workspace: Workspace;
  attemptDir: string;
  sessionDir: string;
  inputs: Artifacts;
  signal: AbortSignal;
  toolProfile?: ToolProfile | null;
  sessionId?: string;
  revisionNote?: string;
  setSession(id: string): void;
  reserveRemote?(provider: string): string;
  noteRemoteId?(id: string): void;
  completeRemote?(): void;
  log(kind: StepLog['kind'], text: string): void;
  permit(title: string, detail: string, until?: AbortSignal): Promise<boolean>;
}

interface Job { controller: AbortController; resource?: ToolProfile['resource']; attempt: number }
interface PendingPermission { display: Permission; settle(allow: boolean): void }
interface ApprovalCopies { root?: string; paths: Map<string, string> }

const newState = (): StepRun => ({ status: 'pending', attempt: 0, outputs: {}, logs: [] });
const timestamp = () => new Date().toISOString();
const key = (run: string, step: string) => run + ':' + step;
const own = <T>(entries: Record<string, T> | undefined, id: string): T | undefined =>
  entries && Object.hasOwn(entries, id) ? entries[id] : undefined;
const terminal = (step: StepRun | undefined) => step?.status === 'done' || step?.status === 'skipped';
const localReplay = new Set(['brain-voice', 'brain-map', 'brain-infographic', 'brain-audit', 'brain-draft', 'brain-delivery', 'brain-synthesize', 'brain-auto-sources', 'brain-envato-search']);

async function folderContents(root: string, signal: AbortSignal, relative = ''): Promise<{ name: string; folder: boolean }[]> {
  signal.throwIfAborted();
  const list = await readdir(path.join(root, relative), { withFileTypes: true });
  const entries: { name: string; folder: boolean }[] = [];
  for (const entry of list.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) entries.push({ name, folder: true }, ...await folderContents(root, signal, name));
    else if (entry.isFile()) entries.push({ name, folder: false });
    else throw new Error('Thư mục duyệt chứa tệp liên kết hoặc loại tệp chưa hỗ trợ.');
  }
  return entries;
}

async function fingerprint(artifact: Artifact, signal: AbortSignal): Promise<string> {
  if (artifact.type === 'file') return fingerprintFile(artifact.value, signal);
  const hash = createHash('sha256');
  for (const entry of await folderContents(artifact.value, signal)) {
    const digest = entry.folder ? null : await fingerprintFile(path.join(artifact.value, entry.name), signal, true);
    hash.update(JSON.stringify([entry.name, digest]) + '\n');
  }
  return hash.digest('hex');
}

async function copyApprovalArtifact(artifact: Artifact, destination: string, signal: AbortSignal): Promise<void> {
  const copy = async (source: string, target: string) => {
    if (!(await lstat(source)).isFile()) throw new Error('Tệp duyệt phải là tệp thông thường.');
    await pipeline(createReadStream(source), createWriteStream(target, { flags: 'wx' }), { signal });
  };
  if (artifact.type === 'file') { await copy(artifact.value, destination); return; }
  if (!(await lstat(artifact.value)).isDirectory()) throw new Error('Thư mục duyệt phải là thư mục thông thường.');
  await mkdir(destination);
  for (const entry of await folderContents(artifact.value, signal)) {
    const target = path.join(destination, entry.name);
    if (entry.folder) await mkdir(target);
    else await copy(path.join(artifact.value, entry.name), target);
  }
}

export class Runner {
  private readonly jobs = new Map<string, Job>();
  private readonly pending = new Map<string, PendingPermission>();
  private readonly submissions = new Set<string>();
  private scheduled = false;
  private closing = false;

  constructor(
    private readonly store: Store,
    private readonly execute: (context: ExecutionContext) => Promise<Artifacts>,
    private readonly changed: (run?: WorkflowRun) => void,
  ) {}

  permissions(): Permission[] { return [...this.pending.values()].map(entry => entry.display); }

  private get(runId: string, stepId?: string): WorkflowRun {
    const run = this.store.run(runId);
    if (!run || (stepId !== undefined && !run.workflow.steps.some(step => step.id === stepId))) {
      throw new Error('Không tìm thấy lần chạy hoặc bước đã chọn.');
    }
    return run;
  }

  private isReady(run: WorkflowRun, stepId: string): boolean {
    return !run.workflow.wires.some(wire => wire.target === stepId && !terminal(run.steps[wire.source]));
  }

  private computed(run: WorkflowRun): WorkflowRun['status'] {
    if (run.status === 'cancelled') return 'cancelled';
    const states = Object.values(run.steps).map(entry => entry.status);
    if (Object.values(run.steps).every(terminal)) return 'done';
    if (states.includes('running')) return 'running';
    if (states.includes('interrupted')) return 'interrupted';
    if (states.some(status => status === 'input' || status === 'approval' || status === 'blocked' || status === 'reconcile')) return 'waiting';
    if (run.workflow.steps.some(step => run.steps[step.id]?.status === 'pending' && this.isReady(run, step.id))) return 'running';
    if (states.includes('failed')) return 'failed';
    return states.includes('pending') ? 'running' : 'cancelled';
  }

  private save(run: WorkflowRun): void {
    if (this.closing) return;
    run.status = this.computed(run);
    this.store.saveRun(run);
    this.changed(run);
  }

  start(workspaceId: string, options?: { workflow?: Workflow; episode?: Episode }): string {
    const workspace = this.store.workspace(workspaceId);
    if (!workspace) throw new Error('Không tìm thấy workspace.');
    const workflow = options?.workflow ?? workspace.workflow;
    const issues = validateWorkflow(workflow);
    if (issues.length) throw new Error(issues.slice(0, 4).map(issue => issue.message).join('\n'));
    if (this.store.runs().some(run => run.workspaceId === workspaceId && ['running','waiting','interrupted'].includes(run.status))) {
      throw new Error('Workspace đã có lần chạy cần tiếp tục hoặc dừng.');
    }
    const id = randomUUID();
    this.save({
      id, workspaceId, createdAt: timestamp(), revision: workspace.revision, workflow, status: 'running',
      steps: Object.fromEntries(workflow.steps.map(step => [step.id, newState()])),
      episode: options?.episode, references: workspace.references,
    });
    this.schedule();
    return id;
  }

  recover(): void {
    for (const run of this.store.runs()) {
      let interrupted = false;
      for (const definition of run.workflow.steps) {
        const step = run.steps[definition.id];
        if (step.status !== 'running' && step.status !== 'reconcile') continue;
        const accepted = this.readAccepted(run, definition, step.attempt);
        if (!accepted && step.status === 'reconcile') continue;
        interrupted = true;
        if (accepted) {
          step.status = 'done';
          step.outputs = accepted;
          step.approvalFileHashes = undefined;
          step.message = undefined;
          if (step.remote) step.remote.completed = true;
          step.logs.push({ time: timestamp(), kind: 'info', text: 'Đã khôi phục kết quả lưu trước khi ứng dụng đóng.' });
        } else if (step.remote && !step.remote.completed) {
          step.status = 'reconcile';
          step.message = 'Yêu cầu có thể đã đến nhà cung cấp. Đối chiếu mã tác vụ trước khi gửi lại.';
        } else if (definition.kind === 'approval' && Object.keys(step.outputs).length) {
          step.status = 'approval';
          step.message = 'Đã khôi phục phiếu duyệt.';
        } else if (definition.kind === 'output' || localReplay.has(definition.config.toolId ?? '')) {
          step.status = 'pending';
          step.message = 'Đang khôi phục bước cục bộ.';
        } else {
          step.status = 'interrupted';
          step.message = 'Ứng dụng đã đóng giữa lần chạy. Chọn Thử lại bước để tiếp tục.';
        }
      }
      if (interrupted || this.computed(run) !== run.status) this.save(run);
    }
    this.schedule();
  }

  private readAccepted(run: WorkflowRun, step: Step, attempt: number): Artifacts | undefined {
    try {
      const file = path.join(this.attemptPath(run, step.id, attempt), 'accepted.json');
      if (!existsSync(file) || statSync(file).size > 16 * 1024 * 1024) return;
      const value: Artifacts = JSON.parse(readFileSync(file, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      const valid = step.outputs.every(port => {
        const artifact = own(value, port.id);
        if (!artifact) return !!port.optional;
        if (artifact.type !== port.type || typeof artifact.value !== 'string' || typeof artifact.label !== 'string') return false;
        if (artifact.type === 'file') return statSync(artifact.value).isFile();
        if (artifact.type === 'folder') return statSync(artifact.value).isDirectory();
        return true;
      });
      if (valid) return Object.fromEntries(step.outputs.flatMap(port => own(value, port.id) ? [[port.id, value[port.id]]] : []));
    } catch { return; }
  }

  cancel(runId: string): void {
    const run = this.get(runId);
    if (run.status === 'done' || run.status === 'cancelled') return;
    run.status = 'cancelled';
    for (const [id, step] of Object.entries(run.steps)) {
      this.jobs.get(key(runId, id))?.controller.abort(new Error('Đã dừng lần chạy.'));
      if (!terminal(step)) step.status = 'cancelled';
    }
    this.save(run);
    this.schedule();
  }

  close(): void {
    this.closing = true;
    for (const job of this.jobs.values()) job.controller.abort(new Error('Ứng dụng đang đóng.'));
    for (const permission of this.pending.values()) permission.settle(false);
    this.pending.clear();
  }

  private invalidate(run: WorkflowRun, ids: Iterable<string>): void {
    for (const id of ids) {
      this.jobs.get(key(run.id, id))?.controller.abort(new Error('Đầu vào đã thay đổi.'));
      const item = run.steps[id];
      if (Object.keys(item.outputs).length) {
        item.logs.push({ time: timestamp(), kind: 'info', text: 'Đầu ra lần ' + item.attempt + ' đã lưu trong thư mục lịch sử.' });
      }
      item.status = 'pending';
      item.outputs = {};
      item.approvalFileHashes = undefined;
      item.remote = undefined;
      item.message = undefined;
    }
  }

  private requireEditable(run: WorkflowRun): void {
    if (run.status === 'cancelled') throw new Error('Hãy bắt đầu lần chạy mới.');
    if (this.store.runs().some(other => other.id !== run.id && other.workspaceId === run.workspaceId
        && ['running', 'waiting', 'interrupted'].includes(other.status))) {
      throw new Error('Hãy xử lý lượt chạy đang hoạt động của workspace trước.');
    }
  }

  retry(runId: string, stepId: string, note?: string): void {
    const run = this.get(runId, stepId);
    this.requireEditable(run);
    const affected = descendants(run.workflow, stepId);
    this.requireReconciled(run, affected);
    this.invalidate(run, affected);
    if (note) {
      run.steps[stepId].revisionNote = note;
      run.steps[stepId].logs.push({ time: timestamp(), kind: 'user', text: note });
    }
    this.save(run);
    this.schedule();
  }

  private requireReconciled(run: WorkflowRun, ids: Iterable<string>): void {
    for (const id of ids) {
      const item = run.steps[id];
      if (item.remote && !item.remote.completed) throw new Error('Cần đối soát yêu cầu đã gửi trước khi chạy lại.');
    }
  }

  confirmRemoteNotReceived(runId: string, stepId: string, attempt: number): void {
    const run = this.get(runId, stepId);
    const item = run.steps[stepId];
    if (item.status !== 'reconcile' || item.attempt !== attempt || !item.remote || item.remote.completed) {
      throw new Error('Không tìm thấy yêu cầu đang chờ đối soát ở đúng lượt này.');
    }
    item.remote.completed = true;
    item.status = 'interrupted';
    item.message = 'Đã xác nhận nhà cung cấp chưa nhận yêu cầu. Có thể thử lại bước.';
    item.logs.push({ time: timestamp(), kind: 'user', text: 'Đã xác nhận yêu cầu cũ chưa được nhận.' });
    this.save(run);
  }

  restoreRemoteResult(runId: string, stepId: string, attempt: number): void {
    const run = this.get(runId, stepId);
    const item = run.steps[stepId];
    const step = run.workflow.steps.find(definition => definition.id === stepId)!;
    if (item.status !== 'reconcile' || item.attempt !== attempt || !item.remote) throw new Error('Lượt đối soát này đã thay đổi.');
    const accepted = this.readAccepted(run, step, attempt);
    if (!accepted) throw new Error('Chưa tìm thấy kết quả hoàn tất đã lưu cho yêu cầu này.');
    item.remote.completed = true;
    item.status = 'done';
    item.outputs = accepted;
    item.message = undefined;
    item.logs.push({ time: timestamp(), kind: 'info', text: 'Đã nối lại từ kết quả của yêu cầu trước.' });
    this.save(run);
    this.schedule();
  }

  send(runId: string, stepId: string, text: string): void {
    const run = this.get(runId, stepId);
    if (run.workflow.steps.find(step => step.id === stepId)?.kind !== 'agent'
        || run.steps[stepId].status === 'running' || !text.trim()) {
      throw new Error('Chờ AI kết thúc lượt hiện tại trước khi gửi yêu cầu tiếp theo.');
    }
    this.retry(runId, stepId, text.trim().slice(0, 12000));
  }

  private async userOutputs(step: Step, values: Values): Promise<Artifacts> {
    const outputs: Artifacts = {};
    for (const port of step.outputs) {
      const value = own(values, port.id);
      if (typeof value !== 'string' && value !== undefined) throw new Error('Kiểm tra giá trị của “' + port.label + '”.');
      if (!value?.trim() && port.optional) continue;
      outputs[port.id] = await toArtifact(port, value ?? '');
    }
    return outputs;
  }

  async submit(runId: string, stepId: string, values: Values): Promise<void> {
    const jobKey = key(runId, stepId);
    if (this.submissions.has(jobKey)) throw new Error('Đang lưu đầu vào cho bước này.');
    this.submissions.add(jobKey);
    let stagingFile: string | undefined;
    try {
      const initial = this.get(runId, stepId);
      this.requireEditable(initial);
      const step = initial.workflow.steps.find(entry => entry.id === stepId)!;
      const before = initial.steps[stepId];
      if (!['input', 'manual'].includes(step.kind) || !['input', 'done'].includes(before.status)) {
        throw new Error('Bước này chưa thể nhận đầu vào.');
      }
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Đầu vào không hợp lệ.');
      await this.resolveInputs(initial, step);
      const outputs = await this.userOutputs(step, values);
      const attempt = before.attempt + (before.status === 'done' ? 1 : 0);
      const folder = this.attemptPath(initial, stepId, attempt);
      stagingFile = path.join(folder, 'submission-' + randomUUID() + '.json');
      await writeJson(stagingFile, outputs);
      if (this.closing) throw new Error('Ứng dụng đang đóng.');
      const latest = this.get(runId, stepId);
      this.requireEditable(latest);
      const current = latest.steps[stepId];
      if (current.attempt !== before.attempt || current.status !== before.status) {
        throw new Error('Bước đã thay đổi. Hãy mở lại biểu mẫu.');
      }
      const invalid = descendants(latest.workflow, stepId);
      invalid.delete(stepId);
      this.requireReconciled(latest, invalid);
      this.invalidate(latest, invalid);
      current.attempt = attempt;
      current.status = 'done';
      current.outputs = outputs;
      current.message = undefined;
      current.revisionNote = undefined;
      this.save(latest);
      try { renameSync(stagingFile, path.join(folder, 'accepted.json')); stagingFile = undefined; }
      catch { /* The committed input is recoverable in SQLite even if the audit copy cannot be written. */ }
    } finally {
      this.submissions.delete(jobKey);
      if (stagingFile) void unlink(stagingFile).catch(() => {});
      this.schedule();
    }
  }

  private attemptPath(run: WorkflowRun, stepId: string, attempt: number): string {
    const root = this.store.workspace(run.workspaceId)?.root;
    if (!root) throw new Error('Thư mục workspace không còn khả dụng.');
    return path.join(root, '.ai-office', 'runs', run.id, stepId, 'attempt-' + attempt);
  }

  private async record(run: WorkflowRun, stepId: string, attempt: number, outputs: Artifacts): Promise<void> {
    await writeJson(path.join(this.attemptPath(run, stepId, attempt), 'accepted.json'), outputs);
  }

  private linked(run: WorkflowRun, stepId: string): Artifacts {
    const result: Artifacts = {};
    for (const wire of run.workflow.wires) {
      if (wire.target !== stepId) continue;
      const value = own(run.steps[wire.source]?.outputs, wire.sourcePort);
      if (value) result[wire.targetPort] = value;
    }
    return result;
  }

  private requireInputs(step: Step, inputs: Artifacts): void {
    for (const port of step.inputs) {
      if (!port.optional && !own(inputs, port.id) && !own(step.config.values, port.id)?.trim()) {
        throw new Error('Thiếu đầu vào “' + port.label + '”.');
      }
    }
  }

  private async resolveInputs(run: WorkflowRun, step: Step): Promise<Artifacts> {
    const inputs = this.linked(run, step.id);
    this.requireInputs(step, inputs);
    for (const port of step.inputs) {
      const value = own(step.config.values, port.id);
      if (!own(inputs, port.id) && value?.trim()) inputs[port.id] = await toArtifact(port, value);
    }
    return inputs;
  }

  private pass(step: Step, inputs: Artifacts): Artifacts {
    const outputs: Artifacts = {};
    for (const port of step.outputs) {
      const source = passThroughInput(step, port);
      const artifact = source ? own(inputs, source.id) : undefined;
      if (artifact?.type === port.type) outputs[port.id] = { ...artifact, label: port.label };
      else if (!port.optional) throw new Error('Không tìm thấy đầu vào cho “' + port.label + '”.');
    }
    return outputs;
  }

  private async approvalHashes(inputs: Artifacts, signal: AbortSignal, attemptDir: string): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    for (const [id, artifact] of Object.entries(inputs)) {
      if (artifact.type === 'folder' && inside(artifact.value, attemptDir)) {
        throw new Error('Chọn thư mục dữ liệu riêng vì thư mục này đang chứa cả lịch sử của lượt chạy.');
      }
      if (artifact.type === 'file' || artifact.type === 'folder') hashes[id] = await fingerprint(artifact, signal);
    }
    return hashes;
  }

  private refreshApproval(run: WorkflowRun, stepId: string, job: Job): never {
    job.controller.signal.throwIfAborted();
    const message = 'Cần duyệt lại vì tệp đã thay đổi hoặc phiếu duyệt được tạo bằng phiên bản cũ.';
    const latest = this.get(run.id, stepId);
    const item = latest.steps[stepId];
    if (item.status === 'running' && item.attempt === job.attempt) {
      item.status = 'pending';
      item.outputs = {};
      item.approvalFileHashes = undefined;
      item.logs.push({ time: timestamp(), kind: 'warning', text: message });
      this.save(latest);
    }
    throw new Error(message);
  }

  private async acceptFiles(run: WorkflowRun, stepId: string, job: Job, outputs: Artifacts, copies: ApprovalCopies): Promise<Artifacts> {
    const current = run.steps[stepId];
    const signal = job.controller.signal;
    const paths = new Set(Object.values(outputs).filter(artifact => artifact.type === 'file' || artifact.type === 'folder')
      .map(artifact => artifact.value));
    for (const [id, artifact] of Object.entries(current.outputs)) {
      if (artifact.type !== 'file' && artifact.type !== 'folder') continue;
      const expected = own(current.approvalFileHashes, id);
      if (!expected) this.refreshApproval(run, stepId, job);
      signal.throwIfAborted();
      const source = artifact.value;
      if (paths.has(source) && !copies.paths.has(source)) {
        if (!copies.root) {
          const attempt = this.attemptPath(run, stepId, job.attempt);
          await mkdir(attempt, { recursive: true });
          copies.root = await mkdtemp(path.join(attempt, 'accepted-files-'));
        }
        const directory = path.join(copies.root, String(copies.paths.size + 1));
        await mkdir(directory);
        const destination = path.join(directory, path.basename(source));
        copies.paths.set(source, destination);
        try {
          await copyApprovalArtifact(artifact, destination, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') this.refreshApproval(run, stepId, job);
          throw error;
        }
      }
      const actual = await fingerprint({ ...artifact, value: copies.paths.get(source) ?? source }, signal).catch(() => undefined);
      if (actual !== expected) this.refreshApproval(run, stepId, job);
    }
    const draftReport = own(current.outputs, 'draftQa');
    if (run.episode && stepId === 'review-draft' && draftReport?.type === 'file') {
      const report = JSON.parse(readFileSync(copies.paths.get(draftReport.value) ?? draftReport.value, 'utf8')) as { linkedMedia?: Record<string, string> };
      if (!report.linkedMedia || Array.isArray(report.linkedMedia)) throw new Error('Ráp lại draft để lập kiểm kê tệp audio và video liên kết.');
      for (const [file, expected] of Object.entries(report.linkedMedia)) {
        signal.throwIfAborted();
        if (!path.isAbsolute(file) || await fingerprintFile(file, signal).catch(() => '') !== expected) {
          throw new CapabilityError('Tệp audio hoặc video liên kết đã đổi. Ráp lại bản xem trước CapCut để duyệt.');
        }
      }
    }
    if (!copies.paths.size) return outputs;
    return Object.fromEntries(Object.entries(outputs).map(([id, artifact]) => {
      const copy = (artifact.type === 'file' || artifact.type === 'folder') && copies.paths.get(artifact.value);
      return [id, copy ? { ...artifact, value: copy } : artifact];
    }));
  }

  private async discardApprovalCopies(copies: ApprovalCopies): Promise<void> {
    if (copies.root) await rm(copies.root, { recursive: true, force: true }).catch(() => {});
  }

  decide(runId: string, stepId: string, attempt: number, decision: 'approve' | 'revise', note?: string): void | Promise<void> {
    const run = this.get(runId, stepId);
    const current = run.steps[stepId];
    if (current.status !== 'approval' || current.attempt !== attempt) {
      throw new Error('Phiếu duyệt đã hết hiệu lực. Hãy xem phiên bản mới nhất.');
    }
    const step = run.workflow.steps.find(entry => entry.id === stepId)!;
    if (decision === 'revise') {
      const upstream = run.workflow.wires.find(wire => wire.target === stepId)?.source;
      const target = step.config.reviseStepId ?? upstream;
      if (!target || !ancestors(run.workflow, stepId).has(target)) throw new Error('Cần nối một bước trước điểm duyệt.');
      this.retry(runId, target, note?.trim() || 'Xem lại kết quả trước bước duyệt.');
      return;
    }
    const outputs = this.pass(step, current.outputs);
    const copies: ApprovalCopies = { paths: new Map() };
    let acceptedFile: string | undefined;
    let committed = false;
    const job: Job = { controller: new AbortController(), attempt };
    const jobKey = key(runId, stepId);
    this.jobs.set(jobKey, job);
    current.status = 'running';
    this.save(run);
    return this.acceptFiles(run, stepId, job, outputs, copies).then(async accepted => {
      job.controller.signal.throwIfAborted();
      const manifest = path.join(this.attemptPath(run, stepId, attempt), 'accepted.json');
      await writeJson(manifest, accepted);
      acceptedFile = manifest;
      return accepted;
    }).then(accepted => {
      if (this.closing || job.controller.signal.aborted) return;
      const latest = this.get(runId, stepId);
      const item = latest.steps[stepId];
      if (!job.controller.signal.aborted && item.status === 'running' && item.attempt === attempt) {
        item.status = 'done';
        item.outputs = accepted;
        item.approvalFileHashes = undefined;
        item.logs.push({ time: timestamp(), kind: 'user', text: note?.trim() || 'Đã duyệt' });
        this.save(latest);
        committed = true;
      }
    }).catch(error => {
      this.fail(job, runId, stepId, error);
      if (!this.closing && !job.controller.signal.aborted) throw error;
    }).finally(async () => {
      if (!committed && !(this.closing && acceptedFile)) {
        if (acceptedFile) await unlink(acceptedFile).catch(() => {});
        await this.discardApprovalCopies(copies);
      }
      this.jobs.delete(jobKey);
      this.schedule();
    });
  }

  respond(id: string, allow: boolean): void {
    const request = this.pending.get(id);
    if (!request) throw new Error('Yêu cầu duyệt quyền đã kết thúc.');
    request.settle(allow);
  }

  private permit(runId: string, stepId: string, signal: AbortSignal, title: string, detail: string): Promise<boolean> {
    if (signal.aborted || this.closing) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = randomUUID();
      const abort = () => settle(false);
      const settle = (allow: boolean) => {
        if (!this.pending.delete(id)) return;
        signal.removeEventListener('abort', abort);
        resolve(allow);
        if (!this.closing) this.changed();
      };
      this.pending.set(id, { display: { id, runId, stepId, title, detail }, settle });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) settle(false); else this.changed();
    });
  }

  private schedule(): void {
    if (this.scheduled || this.closing) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.closing) this.pump();
    });
  }

  private pump(): void {
    for (const run of this.store.runs().reverse()) {
      if (run.status === 'cancelled' || run.status === 'done') continue;
      const workspace = this.store.workspace(run.workspaceId);
      if (!workspace) continue;
      for (const step of run.workflow.steps) {
        const item = run.steps[step.id];
        const jobKey = key(run.id, step.id);
        if (item.status !== 'pending' || this.jobs.has(jobKey) || this.submissions.has(jobKey)) continue;
        if (!this.isReady(run, step.id)) continue;
        const condition = step.config.skipIfMissing;
        if (condition && !own(this.linked(run, step.id), condition) && !own(step.config.values, condition)?.trim()) {
          item.status = 'skipped';
          item.message = 'Lượt này không cần bước này.';
          this.save(run);
          this.schedule();
          continue;
        }
        const hasDefaults = step.kind === 'input' && step.outputs.some(port => own(step.config.values, port.id)?.trim())
          && step.outputs.every(port => port.optional || own(step.config.values, port.id)?.trim());
        if (step.kind === 'manual' || (step.kind === 'input' && (!hasDefaults || item.revisionNote))) {
          item.attempt += 1;
          try {
            this.requireInputs(step, this.linked(run, step.id));
            item.status = 'input';
            item.message = item.revisionNote || step.description || 'Nhập dữ liệu để tiếp tục.';
          } catch (error) {
            this.setFailure(item, error);
          }
          this.save(run);
          continue;
        }
        if (this.jobs.size >= 2) continue;
        const toolProfile = step.kind === 'tool' ? this.store.tool(step.config.toolId ?? '') ?? null : undefined;
        const resource = toolProfile?.resource;
        if (resource && [...this.jobs.values()].some(job => job.resource)) continue;
        item.attempt += 1;
        item.message = undefined;
        item.status = 'running';
        const job: Job = { attempt: item.attempt, controller: new AbortController(), resource };
        this.jobs.set(jobKey, job);
        this.save(run);
        void this.invoke(job, workspace, run, step, toolProfile).finally(() => {
          this.jobs.delete(jobKey);
          this.schedule();
        });
      }
    }
  }

  private fail(job: Job, runId: string, stepId: string, error: unknown): void {
    if (job.controller.signal.aborted || this.closing) return;
    const run = this.get(runId, stepId);
    const item = run.steps[stepId];
    if (item.attempt !== job.attempt || item.status !== 'running') return;
    this.setFailure(item, error);
    this.save(run);
  }

  private setFailure(item: StepRun, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    const uncertain = !!item.remote && !item.remote.completed;
    item.status = uncertain ? 'reconcile' : error instanceof CapabilityError ? 'blocked' : 'failed';
    item.message = uncertain ? 'Cần đối soát việc gửi yêu cầu trước khi thử lại. ' + detail : detail;
    item.logs.push({ time: timestamp(), kind: 'warning', text: item.message });
  }

  private async invoke(job: Job, workspace: Workspace, run: WorkflowRun, step: Step, toolProfile?: ToolProfile | null): Promise<void> {
    const signal = job.controller.signal;
    const sessionDir = path.join(workspace.root, '.ai-office', 'runs', run.id, step.id);
    const attemptDir = path.join(sessionDir, 'attempt-' + job.attempt);
    const update = (change: (state: StepRun) => void) => {
      if (signal.aborted || this.closing) return;
      const latest = this.get(run.id, step.id);
      const item = latest.steps[step.id];
      if (item.attempt !== job.attempt || item.status !== 'running') return;
      change(item);
      this.save(latest);
    };
    let logTimer: NodeJS.Timeout | undefined;
    let logBatch: StepLog[] = [];
    const flush = () => {
      clearTimeout(logTimer);
      logTimer = undefined;
      const batch = logBatch;
      logBatch = [];
      if (!batch.length) return;
      void appendFile(path.join(attemptDir, 'events.ndjson'), batch.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8').catch(() => {});
      update(item => {
        for (const line of batch) {
          const last = item.logs.at(-1);
          if (line.kind === 'agent' && last?.kind === 'agent' && last.text.length < 8000) last.text += line.text;
          else item.logs.push(line);
        }
        item.logs = item.logs.slice(-80);
      });
    };
    const log = (kind: StepLog['kind'], text: string) => {
      logBatch.push({ time: timestamp(), kind, text: text.slice(0, 16000) });
      if (logBatch.length >= 60) flush();
      else logTimer ??= setTimeout(flush, 150);
    };
    try {
      await mkdir(attemptDir, { recursive: true });
      signal.throwIfAborted();
      const inputs = await this.resolveInputs(run, step);
      signal.throwIfAborted();
      if (step.kind === 'approval') {
        this.pass(step, inputs);
        const approvalFileHashes = await this.approvalHashes(inputs, signal, attemptDir);
        update(item => {
          item.status = 'approval';
          item.outputs = inputs;
          item.approvalFileHashes = approvalFileHashes;
          item.message = step.description || 'Xem kết quả của bước trước.';
        });
        return;
      }
      const context: ExecutionContext = {
        run, workspace, step, sessionDir, attemptDir, inputs, signal, toolProfile,
        sessionId: run.steps[step.id].sessionId, revisionNote: run.steps[step.id].revisionNote,
        setSession: id => update(item => { item.sessionId = id; }),
        reserveRemote: provider => {
          signal.throwIfAborted();
          if (this.closing) throw new Error('Ứng dụng đang đóng.');
          const requestId = randomUUID();
          update(item => {
            if (item.remote && !item.remote.completed) throw new Error('Yêu cầu trước đang chờ phản hồi.');
            item.remote = { requestId, provider, at: timestamp() };
          });
          return requestId;
        },
        noteRemoteId: id => update(item => { if (item.remote) item.remote.remoteId = id.slice(0, 250); }),
        completeRemote: () => update(item => { if (item.remote) item.remote.completed = true; }),
        log, permit: (title, detail, until) => this.permit(run.id, step.id, until ? AbortSignal.any([signal, until]) : signal, title, detail),
      };
      let output: Artifacts;
      if (step.kind === 'input' || step.kind === 'manual') output = await this.userOutputs(step, step.config.values ?? {});
      else if (step.kind === 'output') output = this.pass(step, inputs);
      else output = await this.execute(context);
      flush();
      for (const port of step.outputs) {
        const artifact = own(output, port.id);
        if ((!artifact && !port.optional) || (artifact && artifact.type !== port.type)) {
          throw new Error('Công cụ chưa trả “' + port.label + '” đúng kiểu ' + port.type + '.');
        }
        if (artifact) await toArtifact(port, artifact.value);
      }
      signal.throwIfAborted();
      await this.record(run, step.id, job.attempt, output);
      update(item => {
        item.status = 'done'; item.outputs = output; item.revisionNote = undefined;
        if (item.remote) item.remote.completed = true;
      });
    } catch (error) {
      flush();
      this.fail(job, run.id, step.id, error);
    } finally {
      clearTimeout(logTimer);
      for (const permission of this.pending.values()) {
        if (permission.display.runId === run.id && permission.display.stepId === step.id) permission.settle(false);
      }
    }
  }
}
