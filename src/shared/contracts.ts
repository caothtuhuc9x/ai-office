export type ThemeMode = 'system' | 'light' | 'dark';
export type Template = 'blank' | 'brain';
export type Engine = 'codex' | 'opencode';
export type AiKind = Engine | 'claude' | 'antigravity' | 'voicestudio' | 'muse' | 'compatible';
export type NodeKind = 'input' | 'agent' | 'tool' | 'manual' | 'approval' | 'output';
export type ValueKind = 'text' | 'json' | 'file' | 'folder';

export interface Port { id: string; label: string; type: ValueKind; optional?: boolean }
export interface Step {
  id: string;
  kind: NodeKind;
  label: string;
  description: string;
  position: { x: number; y: number };
  inputs: Port[];
  outputs: Port[];
  config: {
    engine?: string; model?: string; prompt?: string; toolId?: string;
    url?: string; values?: Record<string, string>; reviseStepId?: string; outputMap?: Record<string, string>;
    skipIfMissing?: string; requiredPreviews?: string[];
    review?: { engine: string; criteria: string };
  };
}
export interface Wire { id: string; source: string; sourcePort: string; target: string; targetPort: string }
export interface Workflow { schemaVersion: 1; name: string; steps: Step[]; wires: Wire[] }
export interface GraphIssue { message: string; stepId?: string; wireId?: string }
export interface Workspace {
  id: string; name: string; root: string; template: Template; brainRoot?: string;
  revision: number; workflow: Workflow; createdAt: string;
  references?: ProjectReferences;
  episodeDefaults?: EpisodeDefaults;
}
export interface NewWorkspace { name: string; root: string; template: Template; brainRoot?: string }
export interface CharacterReference { id: string; name: string; description: string; images: string[] }
export interface ProjectReferences {
  version: number; lockCharacters: boolean; lockStyle: boolean;
  characters: CharacterReference[]; style: string; format: string;
}
export type ReferenceDraft = Omit<ProjectReferences, 'version'>;
export interface EpisodeDefaults {
  voice: 'voicestudio' | 'muse'; sources: 'automatic' | 'envato'; installCapCut: boolean;
  language: string; voiceId?: string; stockFolder?: string; music?: string;
}
export interface EpisodeInput extends EpisodeDefaults {
  mode: 'topic' | 'legacy'; title: string; topic: string; museThread?: string;
}
export interface Episode extends EpisodeInput { id: string }
export interface RunCheck { id: string; name: string; status: 'ready' | 'action' | 'warning'; detail: string; connectionId?: string }
export interface Artifact { type: ValueKind; value: string; label: string }
export type Values = Record<string, string>;
export type Artifacts = Record<string, Artifact>;
export type StepStatus = 'pending' | 'running' | 'input' | 'approval' | 'blocked' | 'reconcile' | 'skipped' | 'done' | 'failed' | 'interrupted' | 'cancelled';
export type RunStatus = 'running' | 'waiting' | 'done' | 'failed' | 'interrupted' | 'cancelled';
export interface StepLog { time: string; kind: 'info' | 'warning' | 'agent' | 'user'; text: string }
export interface RemoteReceipt { requestId: string; provider: string; at: string; remoteId?: string; completed?: boolean }
export interface StepRun {
  status: StepStatus; attempt: number; message?: string; outputs: Artifacts;
  logs: StepLog[]; sessionId?: string; revisionNote?: string; approvalFileHashes?: Record<string, string>;
  remote?: RemoteReceipt;
}
export interface WorkflowRun {
  id: string; workspaceId: string; revision: number; workflow: Workflow;
  status: RunStatus; createdAt: string; steps: Record<string, StepRun>;
  episode?: Episode; references?: ProjectReferences;
}
export interface EngineProfile {
  executable: string; status: 'unconfigured' | 'checking' | 'signing-in' | 'ready' | 'action' | 'error';
  detail: string; models: { id: string; label: string }[];
}
export interface AiTestResult {
  status: 'running' | 'passed' | 'failed' | 'manual'; detail: string; at?: string; model?: string; durationMs?: number;
}
export interface AiConnection {
  id: string; kind: AiKind; name: string; target: string;
  status: EngineProfile['status'] | 'manual'; detail: string; models: EngineProfile['models'];
  defaultModel?: string; test?: AiTestResult;
}
export interface AiConnectionInput {
  id?: string; kind: AiKind; name?: string; target?: string; defaultModel?: string; apiKey?: string;
}
export interface Permission {
  id: string; runId: string; stepId: string; title: string; detail: string;
}
export interface ToolProfile {
  id: string; name: string; kind: 'builtin' | 'cli' | 'mcp';
  description: string; executable?: string; args?: string[];
  outputs?: Record<string, string>; resource?: 'gpu' | 'capcut' | 'heavy';
  mcpUrl?: string; mcpTool?: string; mcpArguments?: Record<string, unknown>;
  status?: 'unchecked' | 'ready' | 'action' | 'error'; detail?: string;
}
export interface AppState {
  workspaces: Workspace[];
  runs: WorkflowRun[];
  tools: ToolProfile[];
  engines: Record<Engine, EngineProfile>;
  connections: AiConnection[];
  permissions: Permission[];
  theme: ThemeMode;
  effectiveTheme: 'light' | 'dark';
  defaultBrainRoot: string;
}
export interface Preview {
  kind: 'text' | 'image' | 'video' | 'audio' | 'file' | 'folder';
  title: string; text?: string; url?: string;
}
export interface DesktopApi {
  snapshot(): Promise<AppState>;
  subscribe(cb: (state: AppState) => void): () => void;
  subscribeRuns(cb: (runs: WorkflowRun[]) => void): () => void;
  pickPath(kind: 'file' | 'folder' | 'exe'): Promise<string | null>;
  createWorkspace(input: NewWorkspace): Promise<string>;
  openWorkspace(): Promise<string | null>;
  saveWorkflow(workspaceId: string, workflow: Workflow, expectedRevision?: number): Promise<GraphIssue[]>;
  importWorkflow(workspaceId: string): Promise<boolean>;
  exportWorkflow(workspaceId: string): Promise<boolean>;
  setTheme(mode: ThemeMode): Promise<void>;
  startRun(workspaceId: string, expectedRevision?: number, episode?: EpisodeInput): Promise<string>;
  checkEpisode(workspaceId: string, episode: EpisodeInput): Promise<RunCheck[]>;
  saveReferences(workspaceId: string, draft: ReferenceDraft, expectedVersion: number): Promise<void>;
  cancelRun(runId: string): Promise<void>;
  retryStep(runId: string, stepId: string): Promise<void>;
  confirmRemoteNotReceived(runId: string, stepId: string, attempt: number): Promise<void>;
  restoreRemoteResult(runId: string, stepId: string, attempt: number): Promise<void>;
  submitInput(runId: string, stepId: string, values: Values): Promise<void>;
  decide(runId: string, stepId: string, attempt: number, decision: 'approve' | 'revise', note?: string): Promise<void>;
  sendAgentMessage(runId: string, stepId: string, text: string): Promise<void>;
  respondPermission(permissionId: string, allow: boolean): Promise<void>;
  configureEngine(engine: Engine, executable: string): Promise<void>;
  checkEngine(engine: Engine): Promise<void>;
  loginEngine(engine: Engine): Promise<void>;
  cancelCodexLogin(): Promise<void>;
  saveConnection(input: AiConnectionInput): Promise<AiConnection>;
  removeConnection(id: string): Promise<void>;
  checkConnection(id: string): Promise<AiConnection>;
  testConnection(id: string): Promise<AiTestResult>;
  loginConnection(id: string): Promise<void>;
  setupConnection(id: string): Promise<void>;
  saveTool(profile: ToolProfile): Promise<void>;
  checkTool(id: string): Promise<void>;
  previewArtifact(runId: string, stepId: string, portId: string): Promise<Preview>;
  openEnvatoLink(runId: string, target: string): Promise<void>;
  openArtifact(runId: string, stepId: string, portId: string): Promise<void>;
  openWorkspaceFolder(workspaceId: string): Promise<void>;
  openManual(runId: string, stepId: string): Promise<void>;
}

export const kindLabels: Record<NodeKind, string> = {
  input: 'Đầu vào', agent: 'AI', tool: 'Công cụ', manual: 'Thao tác tay', approval: 'Duyệt', output: 'Đầu ra',
};
export const statusLabels: Record<StepStatus, string> = {
  pending: 'Chưa chạy', running: 'Đang chạy', input: 'Cần tệp hoặc nội dung',
  approval: 'Cần duyệt', blocked: 'Đang chờ công cụ', reconcile: 'Chờ đối soát', skipped: 'Bỏ qua', done: 'Hoàn tất', failed: 'Lỗi',
  interrupted: 'Gián đoạn', cancelled: 'Đã dừng',
};
export const blankWorkflow = (): Workflow => ({ schemaVersion: 1, name: 'Workflow mới', steps: [], wires: [] });

export function newStep(kind: NodeKind, position: Step['position']): Step {
  return {
    id: globalThis.crypto.randomUUID(), kind, label: kindLabels[kind], description: '', position,
    inputs: kind === 'input' || kind === 'manual' ? [] : [{ id: 'in', label: 'Đầu vào', type: 'text' }],
    outputs: [{ id: 'out', label: 'Đầu ra', type: 'text' }],
    config: kind === 'agent' ? { engine: 'codex', prompt: '' } : {},
  };
}
