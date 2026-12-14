import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, ArrowUpRight, ChevronRight, CircleHelp, CirclePlay, ClipboardCheck, Cpu, FolderOpen, GitBranch, History, Inbox, LayoutDashboard, Monitor, Moon, Plus, RotateCcw, Settings2, Sparkles, Square, Sun, Users, Wrench, X } from 'lucide-react';
import '@xyflow/react/dist/style.css';
import './theme.css';
import type { AppState, EpisodeInput, GraphIssue, NewWorkspace, Step, Template, ThemeMode, Workflow, WorkflowRun, Workspace } from '../shared/contracts';
import { ReviewView, reviewItems, RunView } from './runs';
import { SettingsView, ToolsView } from './settings';
import { AiOfficeView, EpisodeForm, ReferenceView } from './office';
import { Button, Empty, errorText, KindTile, Notice, orderedSteps, shortTime, Status } from './ui';
import type { Action } from './ui';

type Route = 'overview' | 'graph' | 'runs' | 'references' | 'review' | 'ai' | 'tools' | 'settings';
type Draft = { workflow: Workflow; baseRevision: number };
type Flash = { message: string; error: boolean };
const WorkflowGraph = lazy(() => import('./graph').then(({ WorkflowGraph }) => ({ default: WorkflowGraph })));

const workspaceNav = [
  { id: 'overview', label: 'Tổng quan', icon: LayoutDashboard },
  { id: 'graph', label: 'Sơ đồ', icon: GitBranch },
  { id: 'runs', label: 'Lượt chạy', icon: History },
  { id: 'references', label: 'Nhân vật & Phong cách', icon: Users },
] as const;
const officeNav = [
  { id: 'review', label: 'Chung', icon: Inbox },
  { id: 'ai', label: 'Quản lý AI', icon: Cpu },
  { id: 'tools', label: 'Công cụ', icon: Wrench },
  { id: 'settings', label: 'Cài đặt', icon: Settings2 },
] as const;
const sectionTitles = { review: 'Chung', ai: 'Quản lý AI', tools: 'Công cụ', settings: 'Cài đặt' };
const workspaceRoute = (route: Route) => route === 'overview' || route === 'graph' || route === 'runs' || route === 'references';
const workspaceIcon = (workspace: Workspace) => workspace.template === 'brain' ? 'KB' : workspace.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();

function Brand({ onHome }: { onHome?: () => void }) {
  const wordmark = <><span className="brand-glyph" aria-hidden="true"><i /><i /><i /><i /></span><span><strong>AI Office</strong><small>Không gian làm việc</small></span></>;
  return onHome ? <button className="brand home-link" type="button" onClick={onHome} aria-label="Trang chủ AI Office">{wordmark}</button>
    : <div className="brand">{wordmark}</div>;
}

function Sidebar({ state, workspace, route, reviewCount, onWorkspace, onNavigate, onCreate, onOpen, onHome }: {
  state: AppState; workspace?: Workspace; route: Route; reviewCount: number; onWorkspace: (id: string) => void; onNavigate: (route: Route) => void; onCreate: () => void; onOpen: () => void; onHome: () => void;
}) {
  const names = new Map<string, number>();
  for (const item of state.workspaces) names.set(item.name, (names.get(item.name) ?? 0) + 1);
  return <aside className="app-rail">
    <Brand onHome={onHome} />
    <nav className="office-nav" aria-label="Điều hướng ứng dụng">
      {officeNav.map(({ id, label, icon: Icon }) => <button className={`rail-link ${route === id ? 'active' : ''}`} key={id} type="button" aria-current={route === id ? 'page' : undefined} onClick={() => onNavigate(id)}><Icon size={17} /><span>{label}</span>{id === 'review' && reviewCount > 0 && <span className="rail-count">{reviewCount}</span>}</button>)}
    </nav>
    <div className="workspace-rail">
      <div className="rail-heading"><h2>Dự án</h2><div><Button variant="ghost" className="icon-button" title="Mở dự án từ thư mục" aria-label="Mở dự án từ thư mục" onClick={onOpen}><FolderOpen size={16} /></Button><Button variant="ghost" className="icon-button" title="Tạo dự án" aria-label="Tạo dự án" onClick={onCreate}><Plus size={17} /></Button></div></div>
      <nav className="workspace-list" aria-label="Dự án">
        {state.workspaces.map(item => {
          const active = item.id === workspace?.id && workspaceRoute(route);
          const duplicate = (names.get(item.name) ?? 0) > 1;
          const label = duplicate ? `${item.name} · ${item.root}` : item.name;
          return <button key={item.id} className={`rail-link workspace-link ${active ? 'active' : ''}`} type="button" aria-current={active ? 'page' : undefined}
            title={label} aria-label={label} onClick={() => onWorkspace(item.id)}>
            <span aria-hidden="true" className={`workspace-monogram ${item.template === 'brain' ? 'brain-monogram' : ''}`}>{workspaceIcon(item)}</span>
            <span className="workspace-link-copy"><span>{item.name}</span>{duplicate && <small dir="rtl"><bdi dir="ltr">{item.root.split(/[\\/]+/).filter(Boolean).slice(-2).join('\\')}</bdi></small>}</span>
          </button>;
        })}
        {!state.workspaces.length && <p className="rail-empty">Chưa có dự án</p>}
      </nav>
    </div>
    <div className="rail-footer"><div><span className="local-dot" />Lưu trên máy này</div><Button variant="ghost" className="icon-button" title="Cài đặt ứng dụng" aria-label="Cài đặt ứng dụng" onClick={() => onNavigate('settings')}><CircleHelp size={17} /></Button></div>
  </aside>;
}

function FlowDecoration() {
  return <div className="flow-decoration" aria-hidden="true"><div className="decoration-node deco-first"><span /><i /><i /></div><div className="deco-line line-first" /><div className="decoration-node deco-center"><span /><i /><i /></div><div className="deco-line line-last" /><div className="decoration-node deco-last"><span /><i /><i /></div></div>;
}

function Welcome({ onCreate, onOpen }: { onCreate: () => void; onOpen: () => void }) {
  return <div className="page-pane welcome-page">
    <section className="welcome-card">
      <div className="welcome-copy"><span className="welcome-icon"><GitBranch size={25} /></span><h1>Chào mừng đến AI Office</h1><p>Tổ chức các bước của dự án, chạy workflow và xem lại kết quả ngay trên máy của bạn.</p><div className="button-row wrap"><Button variant="primary" onClick={onCreate}><Plus size={18} />Tạo dự án</Button><Button onClick={onOpen}><FolderOpen size={17} />Mở dự án có sẵn</Button></div></div>
      <FlowDecoration />
    </section>
    <section className="welcome-options">
      <article><KindTile kind="input" /><div><h2>Dự án trống</h2><p>Tự đặt các bước, chọn engine và nối các cổng dữ liệu.</p></div></article>
      <article><KindTile kind="agent" /><div><h2>Mẫu Khoa’sBrain</h2><p>Bắt đầu với quy trình có sẵn và thư mục Khoa’sBrain của bạn.</p></div></article>
    </section>
  </div>;
}

function Overview({ workspace, state, run, onGraph, onStart, onRun, onApproval, act, busy, starting }: {
  workspace: Workspace; state: AppState; run?: WorkflowRun; onGraph: () => void; onStart: () => void;
  onRun: (stepId?: string) => void; onApproval: (stepId: string) => void; act: Action; busy: (key: string) => boolean; starting: boolean;
}) {
  const workflow = run?.episode ? run.workflow : workspace.workflow;
  const steps = orderedSteps(workflow);
  const matchingRun = run?.revision === workspace.revision ? run : undefined;
  const pending = run?.status !== 'cancelled' ? run?.workflow.steps.find(step => ['input', 'approval', 'blocked', 'reconcile', 'failed', 'interrupted'].includes(run.steps[step.id]?.status)) : undefined;
  const progress = pending ? run?.steps[pending.id] : undefined;
  const active = run?.status === 'running' || run?.status === 'waiting' || run?.status === 'interrupted';
  const completed = steps.filter(step => ['done', 'skipped'].includes(matchingRun?.steps[step.id]?.status ?? '')).length;
  const retryKey = `retry-${run?.id}-${pending?.id}`;
  const isRetry = !!progress && ['blocked', 'failed', 'interrupted'].includes(progress.status);
  const isApproval = progress?.status === 'approval';
  const isInput = progress?.status === 'input';
  const needsFiles = pending?.outputs.some(port => port.type === 'file' || port.type === 'folder');
  const headline = pending?.label ?? (!steps.length ? 'Thêm bước đầu tiên' : active ? 'Theo dõi lượt chạy' : 'Chạy workflow');
  const description = pending
    ? progress?.message || pending.description || 'Mở chi tiết bước để tiếp tục.'
    : !steps.length ? 'Mở sơ đồ để thêm đầu vào, bước AI hoặc công cụ cho dự án.'
    : active ? 'Xem nhật ký và kết quả khi các bước hoàn thành.' : 'AI Office chạy các bước theo dây nối và dừng ở những chỗ cần bạn.';
  const mainAction = isRetry ? 'Chạy lại bước' : isApproval ? 'Duyệt kết quả' :
    isInput ? pending?.kind === 'manual' ? 'Mở bước thao tác tay' : needsFiles ? 'Nhập tệp' : 'Nhập nội dung' :
    active ? 'Xem lượt chạy' : !steps.length ? 'Mở sơ đồ' : 'Bắt đầu chạy';
  const ActionIcon = isRetry ? RotateCcw : isApproval ? ClipboardCheck : isInput ? FolderOpen : active || steps.length ? CirclePlay : GitBranch;
  function heroAction() {
    if (isRetry && run && pending) {
      void act(retryKey, () => window.office.retryStep(run.id, pending.id), 'Đã yêu cầu chạy lại bước.').then(ok => { if (ok) onRun(pending.id); });
    } else if (isApproval && pending) onApproval(pending.id);
    else if (pending || active) onRun(pending?.id);
    else if (!steps.length) onGraph();
    else onStart();
  }
  function owner(step: Step) {
    if (step.kind === 'agent') return state.connections.find(item => item.id === (step.config.engine ?? 'codex'))?.name ?? 'AI chưa kết nối';
    if (step.kind === 'tool') return state.tools.find(tool => tool.id === step.config.toolId)?.name ?? 'Công cụ chưa chọn';
    return step.kind === 'output' ? 'AI Office' : 'Bạn';
  }
  function outcome(step: Step) {
    const current = matchingRun?.steps[step.id];
    const artifacts = Object.values(current?.outputs ?? {});
    if (current?.message) return current.message;
    if (artifacts.length) {
      const first = artifacts[0];
      const summary = first.type === 'file' || first.type === 'folder' ? first.value.split(/[\\/]/).filter(Boolean).at(-1) : first.value;
      return `${first.label}${summary ? ` · ${summary}` : ''}${artifacts.length > 1 ? ` · +${artifacts.length - 1}` : ''}`;
    }
    return step.description;
  }
  return <div className="page-pane overview-page">
    <div className="overview-banner">
      <div className="overview-banner-content"><span className="hero-context"><Sparkles size={15} />Việc tiếp theo</span><h2>{headline}</h2><p>{description}</p><Button variant="primary" disabled={starting || busy(retryKey)} onClick={heroAction}><ActionIcon size={16} />{mainAction}<ArrowRight size={15} /></Button></div>
      <FlowDecoration />
    </div>
    <div className="overview-grid">
      <section className="overview-panel">
        <div className="section-heading overview-heading"><div><h2>Các bước workflow</h2><p>{steps.length ? `${steps.length} bước · Thứ tự theo liên kết` : 'Các bước đã lưu sẽ xuất hiện ở đây.'}</p></div><Button variant="ghost" onClick={onGraph}><GitBranch size={16} /><span>Chỉnh sơ đồ</span></Button></div>
        {steps.length ? <div className="overview-steps">
          {steps.map((step, index) => <button className="overview-step" type="button" key={step.id} onClick={matchingRun ? () => onRun(step.id) : onGraph}>
            <span className="step-order">{index + 1}</span><KindTile kind={step.kind} size={15} /><div><strong>{step.label}</strong><small title={outcome(step)}>{owner(step)}{outcome(step) && ` · ${outcome(step)}`}</small></div>
            <Status status={matchingRun?.steps[step.id]?.status ?? 'pending'} /><ChevronRight className="row-arrow" size={16} />
          </button>)}
        </div> : <Empty title="Chưa có bước" icon={<GitBranch size={23} />}>Bạn có thể bắt đầu bằng bước đầu vào để nhận nội dung hoặc tệp.</Empty>}
      </section>
      <aside className="overview-panel summary-panel">
        <div className="section-heading overview-heading"><div><h2>Lượt chạy gần nhất</h2><p>{run ? shortTime(run.createdAt) : 'Chưa bắt đầu'}</p></div><History size={19} /></div>
        {run ? <div className="run-summary">
          <Status status={run.status} run />
          {matchingRun && <div><div className="progress-label"><strong>Tiến độ</strong><span>{completed}/{steps.length} bước</span></div><progress max={Math.max(steps.length, 1)} value={completed} /></div>}
          <Button variant="ghost" onClick={() => onRun()}>Xem chi tiết <ArrowUpRight size={15} /></Button>
        </div> : <p className="summary-empty">Xem tình trạng, nhật ký và kết quả sau khi chạy workflow lần đầu.</p>}
      </aside>
    </div>
  </div>;
}

function QuickTheme({ state, act, busy }: { state: AppState; act: Action; busy: boolean }) {
  const Icon = state.theme === 'system' ? Monitor : state.theme === 'dark' ? Moon : Sun;
  return <div className="quick-theme" title="Đổi giao diện">
    <Icon size={17} aria-hidden="true" />
    <select aria-label="Chế độ giao diện" value={state.theme} disabled={busy} onChange={event => {
      const mode = event.target.value as ThemeMode;
      void act('theme', () => window.office.setTheme(mode));
    }}><option value="system">Theo hệ thống</option><option value="light">Sáng</option><option value="dark">Tối</option></select>
  </div>;
}

function Modal({ children, title, subtitle, onClose }: { children: ReactNode; title: string; subtitle?: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    return () => modal.close();
  }, []);
  return <dialog ref={dialog} className="modal" aria-labelledby="modal-title" onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="modal-head"><div><h2 id="modal-title">{title}</h2>{subtitle && <p>{subtitle}</p>}</div><Button variant="ghost" className="icon-button" onClick={onClose} aria-label="Đóng"><X size={19} /></Button></div>
    {children}
  </dialog>;
}

function NewProject({ defaultBrainRoot, act, busy, onSubmit, onClose }: {
  defaultBrainRoot: string; act: Action; busy: boolean; onSubmit: (project: NewWorkspace) => Promise<boolean>; onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [template, setTemplate] = useState<Template>('blank');
  const [brainRoot, setBrainRoot] = useState(defaultBrainRoot);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setError('');
    try {
      if (await onSubmit({ name: name.trim(), root: root.trim(), template, brainRoot: template === 'brain' ? brainRoot.trim() : undefined })) onClose();
    } catch (cause) { setError(errorText(cause)); }
  }
  return <Modal title="Tạo dự án" subtitle="Chọn cách bắt đầu và thư mục lưu dự án." onClose={onClose}>
    <form className="form-stack new-project-form" onSubmit={event => void submit(event)}>
      {error && <Notice text={error} />}
      <label>Tên dự án<input autoFocus required value={name} onChange={event => setName(event.target.value)} placeholder="Ví dụ: Dự án video" /></label>
      <label>Thư mục dự án<span className="path-field"><input value={root} onChange={event => setRoot(event.target.value)} placeholder="Dùng vị trí mặc định nếu để trống" /><Button onClick={() => void act('new-root', async () => { const path = await window.office.pickPath('folder'); if (path) setRoot(path); })}><FolderOpen size={16} />Chọn</Button></span></label>
      <fieldset className="template-fieldset">
        <legend>Mẫu workflow</legend>
        <div className="template-choices">
          <label className={`template-card ${template === 'blank' ? 'active' : ''}`}><input type="radio" name="project-template" checked={template === 'blank'} onChange={() => setTemplate('blank')} /><KindTile kind="input" size={16} /><span><strong>Dự án trống</strong><small>Tự xây dựng các bước</small></span></label>
          <label className={`template-card ${template === 'brain' ? 'active' : ''}`}><input type="radio" name="project-template" checked={template === 'brain'} onChange={() => setTemplate('brain')} /><KindTile kind="agent" size={16} /><span><strong>Khoa’sBrain</strong><small>Dùng quy trình có sẵn</small></span></label>
        </div>
      </fieldset>
      {template === 'brain' && <label>Thư mục Khoa’sBrain<span className="path-field"><input required value={brainRoot} onChange={event => setBrainRoot(event.target.value)} /><Button onClick={() => void act('brain-root', async () => { const path = await window.office.pickPath('folder'); if (path) setBrainRoot(path); })}><FolderOpen size={16} />Chọn</Button></span></label>}
      <div className="modal-actions"><Button onClick={onClose}>Hủy</Button><Button variant="primary" type="submit" disabled={busy || !name.trim() || (template === 'brain' && !brainRoot.trim())}><Plus size={16} />{busy ? 'Đang tạo…' : 'Tạo dự án'}</Button></div>
    </form>
  </Modal>;
}

function App() {
  const [state, setState] = useState<AppState>();
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>('');
  const [route, setRoute] = useState<Route>('overview');
  const [runSelection, setRunSelection] = useState({ run: '', step: '' });
  const [reviewSelection, setReviewSelection] = useState('');
  const [episodeStart, setEpisodeStart] = useState<{ workspaceId: string; revision: number }>();
  const [newProject, setNewProject] = useState(false);
  const [discardWorkspace, setDiscardWorkspace] = useState('');
  const [replaceWorkflow, setReplaceWorkflow] = useState<{ workspaceId: string; revision: number }>();
  const [flash, setFlash] = useState<Flash>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [issues, setIssues] = useState<Record<string, GraphIssue[]>>({});
  const inFlight = useRef(new Set<string>());
  const [, redraw] = useState(0);
  const busy = (key: string) => inFlight.current.has(key);
  const act = useCallback<Action>(async (key, operation, success) => {
    if (inFlight.current.has(key)) return false;
    inFlight.current.add(key);
    redraw(value => value + 1);
    setFlash(undefined);
    try {
      await operation();
      if (success) setFlash({ message: success, error: false });
      return true;
    } catch (cause) {
      setFlash({ message: errorText(cause), error: true });
      return false;
    } finally {
      inFlight.current.delete(key);
      redraw(value => value + 1);
    }
  }, []);
  useEffect(() => {
    if (!window.office) { setFlash({ message: 'AI Office cần được mở từ ứng dụng Windows.', error: true }); return; }
    let active = true;
    let receivedUpdate = false;
    const queued = new Map<string, WorkflowRun>();
    function applyRuns(next: AppState, updated: WorkflowRun[]): AppState {
      const current = new Map(updated.map(run => [run.id, run]));
      return { ...next, runs: [...updated.filter(run => !next.runs.some(old => old.id === run.id)),
        ...next.runs.map(run => current.get(run.id) ?? run)] };
    }
    const unsubscribe = window.office.subscribe(next => { if (active) { receivedUpdate = true; queued.clear(); setState(next); } });
    const stopRuns = window.office.subscribeRuns(updated => {
      if (!active) return;
      if (!receivedUpdate) for (const run of updated) queued.set(run.id, run);
      setState(current => current ? applyRuns(current, updated) : current);
    });
    window.office.snapshot().then(next => {
      if (active && !receivedUpdate) { receivedUpdate = true; setState(applyRuns(next, [...queued.values()])); queued.clear(); }
    })
      .catch(cause => { if (active) setFlash({ message: errorText(cause), error: true }); });
    return () => { active = false; unsubscribe(); stopRuns(); };
  }, []);
  useEffect(() => {
    if (state) document.documentElement.dataset.theme = state.effectiveTheme;
  }, [state?.effectiveTheme]);
  const hasDrafts = Object.keys(drafts).length > 0;
  useEffect(() => {
    if (!hasDrafts) return;
    function keepDrafts(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', keepDrafts);
    return () => window.removeEventListener('beforeunload', keepDrafts);
  }, [hasDrafts]);
  const workspace = selectedWorkspace === null ? undefined : state?.workspaces.find(item => item.id === selectedWorkspace) ?? state?.workspaces[0];
  const workspaceId = workspace?.id ?? '';
  const savedRevision = workspace?.revision;
  const draft = drafts[workspaceId];
  const draftFlow = draft?.workflow ?? workspace?.workflow;
  const runs = state?.runs.filter(run => run.workspaceId === workspaceId).sort((first, second) => second.createdAt.localeCompare(first.createdAt)) ?? [];
  const latestRun = runs[0];
  const activeRun = runs.find(run => run.status === 'running' || run.status === 'waiting' || run.status === 'interrupted');
  const starting = busy(`start-${workspaceId}`);
  const reviewCount = state ? reviewItems(state).length : 0;

  function openProject(id: string) {
    setSelectedWorkspace(id);
    setRoute('overview');
    setRunSelection({ run: '', step: '' });
  }
  function openRun(id: string, runId = '', stepId = '') {
    setSelectedWorkspace(id);
    setRunSelection({ run: runId, step: stepId });
    setRoute('runs');
  }
  function openApproval(runId: string, stepId: string) {
    setReviewSelection(`${runId}-${stepId}`);
    setRoute('review');
  }
  function openExisting() {
    void act('open-workspace', async () => {
      const id = await window.office.openWorkspace();
      if (id) {
        const fresh = await window.office.snapshot();
        setState(fresh);
        openProject(id);
      }
    });
  }
  async function createProject(project: NewWorkspace) {
    const key = 'create-workspace';
    if (inFlight.current.has(key)) return false;
    inFlight.current.add(key);
    redraw(value => value + 1);
    try {
      const id = await window.office.createWorkspace(project);
      setState(await window.office.snapshot());
      openProject(id);
      return true;
    } finally {
      inFlight.current.delete(key);
      redraw(value => value + 1);
    }
  }
  function updateGraph(workflow: Workflow) {
    if (!workspace) return;
    setDrafts(previous => ({ ...previous, [workspace.id]: { workflow, baseRevision: previous[workspace.id]?.baseRevision ?? workspace.revision } }));
    setIssues(previous => previous[workspace.id]?.length ? { ...previous, [workspace.id]: [] } : previous);
  }
  function discardGraph(id: string) {
    setDrafts(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== id)));
    setIssues(previous => ({ ...previous, [id]: [] }));
    setDiscardWorkspace('');
  }
  const saveGraph = useCallback(async (overwriteRevision?: number) => {
    if (!workspaceId || !draft || savedRevision === undefined) return true;
    if (overwriteRevision === undefined && draft.baseRevision !== savedRevision) {
      setReplaceWorkflow({ workspaceId, revision: savedRevision });
      return false;
    }
    const revision = overwriteRevision ?? draft.baseRevision;
    let saved = false;
    const ok = await act(`save-${workspaceId}`, async () => {
      const problems = await window.office.saveWorkflow(workspaceId, draft.workflow, revision);
      setIssues(previous => ({ ...previous, [workspaceId]: problems }));
      if (problems.length) { setRoute('graph'); return; }
      setState(await window.office.snapshot());
      setDrafts(previous => {
        const current = previous[workspaceId];
        if (!current) return previous;
        if (current !== draft) return { ...previous, [workspaceId]: { ...current, baseRevision: revision + 1 } };
        return Object.fromEntries(Object.entries(previous).filter(([key]) => key !== workspaceId));
      });
      setFlash({ message: 'Đã lưu workflow.', error: false });
      saved = true;
    });
    return ok && saved;
  }, [act, draft, savedRevision, workspaceId]);
  useEffect(() => {
    if (route !== 'graph') return;
    function keypress(event: KeyboardEvent) {
      if (event.ctrlKey && event.key.toLowerCase() === 's' && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        void saveGraph();
      }
    }
    window.addEventListener('keydown', keypress);
    return () => window.removeEventListener('keydown', keypress);
  }, [route, saveGraph]);
  async function start() {
    if (!workspaceId || !draftFlow?.steps.length || savedRevision === undefined) return;
    const revision = draft ? draft.baseRevision + 1 : savedRevision;
    if (draft && !await saveGraph()) return;
    if (workspace?.template === 'brain') {
      setEpisodeStart({ workspaceId, revision });
      return;
    }
    await act(`start-${workspaceId}`, async () => {
      const id = await window.office.startRun(workspaceId, revision);
      openRun(workspaceId, id);
    });
  }
  function startEpisode(inputs: EpisodeInput) {
    if (!episodeStart) return;
    const { workspaceId: id, revision } = episodeStart;
    void act(`start-${id}`, async () => {
      const runId = await window.office.startRun(id, revision, inputs);
      setEpisodeStart(undefined);
      openRun(id, runId);
    });
  }
  function importGraph() {
    void act(`import-${workspaceId}`, async () => {
      if (await window.office.importWorkflow(workspaceId)) {
        setState(await window.office.snapshot());
        setIssues(previous => ({ ...previous, [workspaceId]: [] }));
        setFlash({ message: 'Đã nhập workflow.', error: false });
      }
    });
  }
  function exportGraph() {
    void act(`export-${workspaceId}`, async () => {
      if (await window.office.exportWorkflow(workspaceId)) setFlash({ message: 'Đã xuất workflow.', error: false });
    });
  }
  if (!state) return <div className="loading-app"><Brand />{flash ? <Notice text={flash.message} /> : <p>Đang mở AI Office…</p>}</div>;
  const insideWorkspace = !!workspace && workspaceRoute(route);
  return <div className="app-frame">
    <Sidebar state={state} workspace={workspace} route={route} reviewCount={reviewCount} onWorkspace={openProject} onNavigate={setRoute} onCreate={() => setNewProject(true)} onOpen={openExisting} onHome={() => { setSelectedWorkspace(null); setRoute('overview'); }} />
    <main className="app-main">
      <header className="top-bar">
        <div className="top-title">
          {insideWorkspace ? <><span aria-hidden="true" className={`workspace-monogram ${workspace.template === 'brain' ? 'brain-monogram' : ''}`}>{workspaceIcon(workspace)}</span><div><h1>{workspace.name}</h1><p title={workspace.root}>{workspace.root}</p></div></> : <h1>{sectionTitles[route as keyof typeof sectionTitles] ?? 'Dự án'}</h1>}
        </div>
        <div className="button-row top-actions">
          <QuickTheme state={state} act={act} busy={busy('theme')} />
          {insideWorkspace && <><Button variant="ghost" className="icon-button" title="Mở thư mục dự án" aria-label="Mở thư mục dự án" onClick={() => void act(`folder-${workspaceId}`, () => window.office.openWorkspaceFolder(workspaceId))}><FolderOpen size={18} /></Button>
          {activeRun ? <Button variant="danger" disabled={busy(`stop-${activeRun.id}`)} onClick={() => void act(`stop-${activeRun.id}`, () => window.office.cancelRun(activeRun.id), 'Đã dừng lượt chạy.')}><Square size={14} />Dừng lượt chạy</Button> :
            <Button variant="primary" disabled={starting || !draftFlow?.steps.length} title={draftFlow?.steps.length ? undefined : 'Thêm bước vào sơ đồ để chạy'} onClick={() => void start()}><CirclePlay size={17} />{starting ? 'Đang bắt đầu…' : 'Chạy workflow'}</Button>}</>}
        </div>
      </header>
      {insideWorkspace && <nav className="workspace-tabs" aria-label="Điều hướng dự án">{workspaceNav.map(({ id, label, icon: Icon }) => <button key={id} type="button" className={`workspace-tab ${route === id ? 'active' : ''}`} aria-current={route === id ? 'page' : undefined} onClick={() => setRoute(id)}><Icon size={16} />{label}</button>)}</nav>}
      <div className="route-content">
        {route === 'review' ? <ReviewView state={state} act={act} busy={busy} onOpenRun={openRun} selected={reviewSelection} onSelect={setReviewSelection} /> :
        route === 'ai' ? <AiOfficeView state={state} act={act} busy={busy} /> :
        route === 'settings' ? <SettingsView state={state} act={act} busy={busy} /> :
        route === 'tools' ? <ToolsView state={state} act={act} busy={busy} /> :
        !workspace ? <Welcome onCreate={() => setNewProject(true)} onOpen={openExisting} /> :
        route === 'references' ? <ReferenceView key={`${workspace.id}-${workspace.references?.version ?? 0}`} workspace={workspace} act={act} busy={busy} /> :
        route === 'graph' && draftFlow ? <Suspense fallback={<div className="page-pane" role="status">Đang mở sơ đồ…</div>}><WorkflowGraph key={workspaceId} state={state} workflow={draftFlow} onChange={updateGraph}
          run={latestRun?.revision === workspace.revision ? latestRun : undefined} dirty={!!draft} issues={issues[workspaceId] ?? []}
          changedOnDisk={!!draft && draft.baseRevision !== workspace.revision && !busy(`save-${workspaceId}`)}
          busy={['save', 'import', 'export'].some(action => busy(`${action}-${workspaceId}`))}
          onSave={() => void saveGraph()} onDiscard={() => setDiscardWorkspace(workspaceId)} onImport={importGraph} onExport={exportGraph} act={act} /></Suspense> :
        route === 'runs' ? <RunView workspace={workspace} runs={runs} selectedRun={runSelection.run} selectedStep={runSelection.step}
          onRun={run => setRunSelection({ run, step: '' })} onStep={step => setRunSelection(previous => ({ ...previous, step }))} onStart={() => void start()} onGraph={() => setRoute('graph')} act={act} busy={busy} /> :
        <Overview workspace={workspace} state={state} run={activeRun ?? latestRun} act={act} busy={busy} starting={starting} onGraph={() => setRoute('graph')} onStart={() => void start()}
          onRun={step => openRun(workspaceId, (activeRun ?? latestRun)?.id, step)} onApproval={step => openApproval((activeRun ?? latestRun)!.id, step)} />}
      </div>
      {flash && <div className={`toast ${flash.error ? 'error-toast' : ''}`} role="status"><span>{flash.message}</span><Button variant="ghost" className="icon-button" title="Đóng thông báo" aria-label="Đóng thông báo" onClick={() => setFlash(undefined)}><X size={16} /></Button></div>}
    </main>
    {newProject && <NewProject defaultBrainRoot={state.defaultBrainRoot} act={act} busy={busy('create-workspace')} onClose={() => setNewProject(false)} onSubmit={createProject} />}
    {episodeStart && workspace?.id === episodeStart.workspaceId && <Modal title="Bắt đầu video" onClose={() => setEpisodeStart(undefined)}>
      <EpisodeForm workspace={workspace} connections={state.connections} act={act} loading={starting} onSubmit={startEpisode}
        error={flash?.error ? flash.message : undefined} onClose={() => setEpisodeStart(undefined)}
        onSettings={() => { setEpisodeStart(undefined); setRoute('ai'); }} />
    </Modal>}
    {discardWorkspace && <Modal title="Bỏ chỉnh sửa workflow?" subtitle="Thay đổi chưa lưu sẽ bị xóa và workflow được tải lại từ bản đã lưu." onClose={() => setDiscardWorkspace('')}><div className="modal-actions"><Button onClick={() => setDiscardWorkspace('')}>Giữ chỉnh sửa</Button><Button variant="danger" onClick={() => discardGraph(discardWorkspace)}>Bỏ chỉnh sửa</Button></div></Modal>}
    {replaceWorkflow?.workspaceId === workspaceId && <Modal title="Ghi đè workflow?" subtitle="Bản nháp sẽ thay thế phiên bản workflow mới hơn trong thư mục dự án." onClose={() => setReplaceWorkflow(undefined)}>
      <div className="modal-actions"><Button onClick={() => setReplaceWorkflow(undefined)}>Giữ chỉnh sửa</Button><Button variant="danger" onClick={() => {
        setReplaceWorkflow(undefined);
        void saveGraph(replaceWorkflow.revision);
      }}>Ghi đè và lưu</Button></div>
    </Modal>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
