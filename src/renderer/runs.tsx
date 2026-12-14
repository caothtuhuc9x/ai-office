import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import { ArrowUpRight, Check, ChevronRight, CirclePlay, ClipboardCheck, File, FileText, FolderOpen, History, Inbox, RotateCcw, Send, ShieldCheck, Square } from 'lucide-react';
import type { AppState, Artifact, Permission, Preview, Step, Values, WorkflowRun, Workspace } from '../shared/contracts';
import { Button, Empty, errorText, KindTile, Notice, orderedSteps, portTypes, shortTime, Status } from './ui';
import type { Action } from './ui';

type ArtifactRef = { stepId: string; portId: string; artifact: Artifact };
type RunContext = { run: WorkflowRun; step: Step; act: Action; busy: (key: string) => boolean };

function linkedArtifacts(run: WorkflowRun, step: Step): ArtifactRef[] {
  return run.workflow.wires.filter(wire => wire.target === step.id).flatMap(wire => {
    const artifact = run.steps[wire.source]?.outputs[wire.sourcePort];
    return artifact ? [{ stepId: wire.source, portId: wire.sourcePort, artifact }] : [];
  }).filter((item, index, all) => all.findIndex(other => other.stepId === item.stepId && other.portId === item.portId) === index);
}

function Artifacts({ run, items, act, heading = 'Kết quả và tệp', preferred, onReady }: {
  run: WorkflowRun; items: ArtifactRef[]; act: Action; heading?: string; preferred?: string[];
  onReady?: (portId: string, value: boolean) => void;
}) {
  const idOf = (item: ArtifactRef) => JSON.stringify([item.stepId, item.portId]);
  const [selected, setSelected] = useState('');
  const [content, setContent] = useState<{ key: string; preview?: Preview; error?: string }>();
  const item = items.find(candidate => idOf(candidate) === selected) ?? items.find(candidate => preferred?.includes(candidate.portId)) ?? items[0];
  const stepId = item?.stepId;
  const portId = item?.portId;
  const value = item?.artifact.value;
  const attempt = stepId ? run.steps[stepId]?.attempt : undefined;
  const current = JSON.stringify([run.id, stepId, portId, value, attempt]);
  useEffect(() => {
    if (!stepId || !portId) return;
    let active = true;
    window.office.previewArtifact(run.id, stepId, portId)
      .then(preview => {
        if (!active) return;
        setContent({ key: current, preview });
        if (preview.kind === 'text') onReady?.(portId, true);
      })
      .catch(error => { if (active) { onReady?.(portId, false); setContent({ key: current, error: errorText(error) }); } });
    return () => { active = false; };
  }, [run.id, stepId, portId, current]);
  if (!item) return null;
  const preview = content?.key === current ? content.preview : undefined;
  const error = content?.key === current ? content.error : undefined;
  const envato = item.portId === 'envatoCandidates' && item.stepId === 'envato-search';
  function showMediaError() {
    if (portId) onReady?.(portId, false);
    setContent(previous => previous?.key === current && !previous.error
      ? { key: current, error: 'Không thể xem trước tệp này. Bạn có thể mở tệp trên máy.' }
      : previous);
  }
  return <section className="detail-section">
    <div className="section-heading compact"><div><h3>{heading}</h3></div>
      {(item.artifact.type === 'file' || item.artifact.type === 'folder') && <Button onClick={() => void act('open-artifact', () => window.office.openArtifact(run.id, item.stepId, item.portId))}><ArrowUpRight size={15} />Mở trên máy</Button>}
    </div>
    {items.length > 1 && <label className="artifact-select">Chọn kết quả<select value={idOf(item)} onChange={event => setSelected(event.target.value)}>{items.map(candidate => <option key={idOf(candidate)} value={idOf(candidate)}>{candidate.artifact.label} ({portTypes[candidate.artifact.type]})</option>)}</select></label>}
    <div className="artifact-preview" aria-label={preview?.title ?? item.artifact.label}>
      {error ? <Notice text={error} /> : !preview ? <p className="subtle">Đang mở bản xem trước…</p> :
        preview.kind === 'image' && preview.url ? <img src={preview.url} alt={preview.title} onError={showMediaError} onLoad={() => onReady?.(item.portId, true)} /> :
        preview.kind === 'video' && preview.url ? <video key={preview.url} controls preload={preferred?.includes(item.portId) ? 'auto' : 'metadata'} src={preview.url} aria-label={preview.title} onError={showMediaError} onLoadedData={() => onReady?.(item.portId, true)} /> :
        preview.kind === 'audio' && preview.url ? <audio key={preview.url} controls preload={preferred?.includes(item.portId) ? 'auto' : 'metadata'} src={preview.url} aria-label={preview.title} onError={showMediaError} onLoadedData={() => onReady?.(item.portId, true)} /> :
        preview.kind === 'text' ? (/\.(md|markdown)$/i.test(preview.title) && preview.text
          ? <div className="markdown-preview"><Markdown skipHtml unwrapDisallowed disallowedElements={envato ? ['img'] : ['img', 'a']}
            components={envato ? { a: ({ href, children }) => href ? <button className="text-link" type="button"
              onClick={() => void act('open-envato-item', () => window.office.openEnvatoLink(run.id, href))}>{children}</button> : <span>{children}</span> } : undefined}>{preview.text}</Markdown></div>
          : <pre>{preview.text}</pre>) :
        <div className="artifact-placeholder">{preview.kind === 'folder' ? <FolderOpen size={20} /> : <File size={20} />}<span>{preview.title}</span></div>}
    </div>
  </section>;
}

function InputForm({ run, step, act, busy, onClose }: RunContext & { onClose?: () => void }) {
  const progress = run.steps[step.id];
  const editing = progress.status === 'done';
  const [values, setValues] = useState<Values>(() => ({
    ...step.config.values,
    ...Object.fromEntries(Object.entries(progress.outputs).map(([id, artifact]) => [id, artifact.value])),
  }));
  const key = `input-${run.id}-${step.id}`;
  function setValue(id: string, value: string) { setValues(prev => ({ ...prev, [id]: value })); }
  const ready = step.outputs.every(port => port.optional || values[port.id]?.trim());
  return <form className="form-stack action-card" onSubmit={async event => {
    event.preventDefault();
    if (ready && await act(key, () => window.office.submitInput(run.id, step.id, values), 'Đã gửi dữ liệu đầu vào.')) onClose?.();
  }}>
    <h3>{editing ? 'Cập nhật đầu vào' : step.kind === 'manual' ? 'Hoàn thành thao tác tay' : 'Cung cấp đầu vào'}</h3>
    {!editing && step.kind === 'manual' && step.config.url && <Button onClick={() => void act(`manual-${run.id}-${step.id}`, () => window.office.openManual(run.id, step.id))}><ArrowUpRight size={16} />Mở ứng dụng hoặc liên kết</Button>}
    {step.outputs.map(port => <label key={port.id}>{port.label} <span className="field-hint">{portTypes[port.type]}{port.optional && ' · Tùy chọn'}</span>
      {port.type === 'file' || port.type === 'folder'
        ? <span className="path-field"><input value={values[port.id] ?? ''} placeholder={port.type === 'file' ? 'Đường dẫn tới tệp' : 'Đường dẫn thư mục'} onChange={event => setValue(port.id, event.target.value)} />
          <Button aria-label={`Chọn ${port.label}`} onClick={() => void act(`input-pick-${port.id}`, async () => { const value = await window.office.pickPath(port.type === 'folder' ? 'folder' : 'file'); if (value) setValue(port.id, value); })}><FolderOpen size={16} />Chọn</Button></span>
        : <textarea rows={port.type === 'json' ? 4 : 3} value={values[port.id] ?? ''} onChange={event => setValue(port.id, event.target.value)} />}
    </label>)}
    <div className="button-row wrap">
      <Button type="submit" variant="primary" disabled={!ready || busy(key)}><Check size={16} />{editing ? 'Lưu và chạy lại bước phụ thuộc' : step.kind === 'manual' ? 'Xác nhận hoàn thành' : 'Gửi và tiếp tục'}</Button>
      {editing && <Button onClick={onClose}>Hủy chỉnh sửa</Button>}
    </div>
  </form>;
}

function ApprovalForm({ run, step, act, busy, previewReady }: RunContext & { previewReady: boolean }) {
  const [note, setNote] = useState('');
  const attempt = run.steps[step.id].attempt;
  const key = `approval-${run.id}-${step.id}-${attempt}`;
  const reviseTarget = step.config.reviseStepId ?? run.workflow.wires.find(wire => wire.target === step.id)?.source;
  const reviseStep = run.workflow.steps.find(candidate => candidate.id === reviseTarget);
  return <section className="form-stack action-card">
    <div className="section-heading compact"><div><h3>Quyết định của bạn</h3><p>Lần chạy bước {attempt}</p></div><ClipboardCheck size={20} /></div>
    {!previewReady && <p className="subtle" role="status">Mở và đợi bản xem bắt buộc tải xong để duyệt.</p>}
    {reviseStep && <label>Góp ý gửi lại cho {reviseStep.label}<textarea rows={3} value={note} onChange={event => setNote(event.target.value)} placeholder="Mô tả phần cần sửa" /></label>}
    <div className="button-row wrap">
      <Button variant="primary" disabled={busy(key) || !previewReady} onClick={() => void act(key, () => window.office.decide(run.id, step.id, attempt, 'approve'), 'Đã duyệt kết quả.')}><Check size={16} />Duyệt và tiếp tục</Button>
      {reviseStep && <Button disabled={busy(key) || !note.trim()} onClick={() => void act(key, () => window.office.decide(run.id, step.id, attempt, 'revise', note.trim()), 'Đã gửi yêu cầu chỉnh sửa.')}><RotateCcw size={15} />Yêu cầu chỉnh sửa</Button>}
    </div>
  </section>;
}

function Conversation({ run, step, act, busy }: RunContext) {
  const [text, setText] = useState('');
  const progress = run.steps[step.id];
  const key = `message-${run.id}-${step.id}`;
  return <section className="detail-section">
    <div className="section-heading compact"><div><h3>Hội thoại với AI</h3><p>{progress.sessionId ? 'Phiên hội thoại của bước này' : 'Hội thoại xuất hiện khi engine tạo phiên làm việc.'}</p></div></div>
    {progress.logs.length > 0 && <div className="activity-feed" aria-label="Hội thoại và nhật ký của bước">
      {progress.logs.map((log, index) => <div className={`log-entry log-${log.kind}`} key={`${log.time}-${index}`}><div><strong>{log.kind === 'agent' ? step.label : log.kind === 'user' ? 'Bạn' : log.kind === 'warning' ? 'Cảnh báo' : 'Hệ thống'}</strong><time dateTime={log.time}>{shortTime(log.time)}</time></div><p>{log.text}</p></div>)}
    </div>}
    {progress.sessionId && run.status !== 'cancelled' && <form className="form-stack message-form" onSubmit={async event => {
      event.preventDefault();
      const saved = text.trim();
      if (saved && await act(key, () => window.office.sendAgentMessage(run.id, step.id, saved))) setText(current => current.trim() === saved ? '' : current);
    }}><label>Nhắn tiếp<textarea rows={3} value={text} onChange={event => setText(event.target.value)} placeholder="Hỏi thêm hoặc bổ sung chỉ dẫn cho AI" /></label><Button type="submit" disabled={!text.trim() || busy(key) || progress.status === 'running'}><Send size={15} />Gửi tin nhắn</Button></form>}
  </section>;
}

export function RunInspector({ run, step, act, busy }: RunContext) {
  const [editing, setEditing] = useState(false);
  const [reviewed, setReviewed] = useState<{ attempt: number; ports: Record<string, boolean> }>();
  const [confirmed, setConfirmed] = useState(false);
  const progress = run.steps[step.id];
  if (!progress) return <Empty title="Chưa có trạng thái cho bước này" icon={<History size={22} />} />;
  const retryKey = `retry-${run.id}-${step.id}`;
  const retryable = run.status !== 'cancelled' && ['blocked', 'failed', 'interrupted'].includes(progress.status);
  const context = { run, step, act, busy };
  const editable = run.status !== 'cancelled' && progress.status === 'done' && ['input', 'manual'].includes(step.kind);
  const outputs = Object.entries(progress.outputs).map(([portId, artifact]) => ({ stepId: step.id, portId, artifact }));
  const inputs = linkedArtifacts(run, step);
  const required = step.config.requiredPreviews ?? [];
  const previewReady = required.every(id => reviewed?.attempt === progress.attempt && reviewed.ports[id]);
  const setReady = (id: string, ready: boolean) => {
    if (!required.includes(id)) return;
    setReviewed(previous => {
      const ports = previous?.attempt === progress.attempt ? previous.ports : undefined;
      if ((ports?.[id] ?? false) === ready) return previous;
      return { attempt: progress.attempt, ports: { ...ports, [id]: ready } };
    });
  };
  return <div className="run-inspector-content">
    <div className="section-heading detail-heading">
      <div className="detail-step-title"><KindTile kind={step.kind} /><div><h2>{step.label}</h2>{step.description && <p>{step.description}</p>}</div></div>
      <div className="detail-status"><Status status={progress.status} />{progress.attempt > 0 && <span className="subtle">Lần {progress.attempt}</span>}</div>
    </div>
    {progress.message && progress.message !== step.description && <Notice text={progress.message} />}
    {retryable && <Button disabled={busy(retryKey)} onClick={() => void act(retryKey, () => window.office.retryStep(run.id, step.id), 'Đã yêu cầu chạy lại bước.')}><RotateCcw size={15} />Thử lại bước</Button>}
    {progress.status === 'reconcile' && progress.remote && <section className="action-card form-stack">
      <h3>Đối soát yêu cầu</h3><p>{progress.remote.provider} · {progress.remote.remoteId ?? progress.remote.requestId}</p>
      <Button disabled={busy(retryKey)} onClick={() => void act(retryKey, () => window.office.restoreRemoteResult(run.id, step.id, progress.attempt), 'Đã nối lại từ kết quả cũ.')}>Kiểm tra kết quả đã lưu</Button>
      <label className="inline-checkbox"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />Tôi đã kiểm tra yêu cầu này chưa được nhận</label>
      <Button disabled={!confirmed || busy(retryKey)} onClick={() => void act(retryKey, () => window.office.confirmRemoteNotReceived(run.id, step.id, progress.attempt), 'Đã đối soát yêu cầu.')}>Xác nhận đối soát</Button>
    </section>}
    {editable && !editing && <Button onClick={() => setEditing(true)}>Sửa đầu vào</Button>}
    {(progress.status === 'input' || (editable && editing)) && <InputForm key={`input-${progress.attempt}`} {...context} onClose={() => setEditing(false)} />}
    <Artifacts key={`artifacts-${progress.attempt}`} run={run} items={outputs.length || step.kind !== 'approval' ? outputs : inputs} act={act} preferred={required} onReady={setReady} />
    {inputs.length > 0 && !['approval', 'output'].includes(step.kind) && <Artifacts run={run} items={inputs} act={act} heading="Đầu vào của bước"
      preferred={step.id === 'envato' ? ['envatoCandidates'] : undefined} />}
    {progress.status === 'approval' && <ApprovalForm key={`approval-${progress.attempt}`} {...context} previewReady={previewReady} />}
    {step.kind === 'agent' ? <Conversation key={step.id} {...context} /> : progress.logs.length > 0 &&
      <section className="detail-section"><h3>Nhật ký</h3><div className="activity-feed" aria-label="Nhật ký của bước">{progress.logs.map((log, index) => <div className={`log-entry log-${log.kind}`} key={`${log.time}-${index}`}><div><time dateTime={log.time}>{shortTime(log.time)}</time></div><p>{log.text}</p></div>)}</div></section>}
  </div>;
}

export function RunView({ workspace, runs, selectedRun, selectedStep, onRun, onStep, onStart, onGraph, act, busy }: {
  workspace: Workspace; runs: WorkflowRun[]; selectedRun: string; selectedStep: string; onRun: (id: string) => void;
  onStep: (id: string) => void; onStart: () => void; onGraph: () => void; act: Action; busy: (key: string) => boolean;
}) {
  const run = runs.find(item => item.id === selectedRun) ?? runs[0];
  if (!run) return <div className="page-pane run-empty"><Empty icon={<History size={25} />} title="Chưa có lượt chạy" action={workspace.workflow.steps.length
    ? <Button variant="primary" onClick={onStart}><CirclePlay size={16} />Chạy workflow</Button>
    : <Button variant="primary" onClick={onGraph}>Mở sơ đồ workflow<ChevronRight size={16} /></Button>}>Ở đây bạn có thể xem nhật ký, kết quả và trao đổi với AI theo từng bước.</Empty></div>;
  const steps = orderedSteps(run.workflow);
  const step = steps.find(item => item.id === selectedStep) ?? steps.find(item => ['input', 'approval', 'blocked', 'reconcile', 'failed', 'interrupted', 'running'].includes(run.steps[item.id]?.status)) ?? steps[0];
  const stopKey = `stop-${run.id}`;
  return <div className="run-view">
    <aside className="run-sidebar">
      <label>Lượt chạy<select value={run.id} onChange={event => onRun(event.target.value)}>{runs.map(item => <option key={item.id} value={item.id}>{item.episode?.title ? `${item.episode.title} · ` : ''}{shortTime(item.createdAt)}</option>)}</select></label>
      <div className="run-meta"><Status status={run.status} run /><span className="subtle">Bản {run.revision}</span></div>
      {(run.status === 'running' || run.status === 'waiting' || run.status === 'interrupted') && <Button disabled={busy(stopKey)} variant="danger" onClick={() => void act(stopKey, () => window.office.cancelRun(run.id), 'Đã dừng lượt chạy.')}><Square size={14} />Dừng lượt chạy</Button>}
      <div className="run-step-list">
        <h3>Các bước</h3>
        {steps.map(item => <button className={`run-step ${step?.id === item.id ? 'active' : ''}`} type="button" key={item.id} aria-pressed={step?.id === item.id} onClick={() => onStep(item.id)}>
          <KindTile kind={item.kind} size={14} /><div><strong>{item.label}</strong>{run.steps[item.id] && <Status status={run.steps[item.id].status} />}</div><ChevronRight size={15} />
        </button>)}
      </div>
    </aside>
    <div className="run-detail">
      {step ? <RunInspector key={`${run.id}-${step.id}`} run={run} step={step} act={act} busy={busy} /> : <Empty icon={<FileText size={22} />} title="Lượt chạy chưa có bước" />}
    </div>
  </div>;
}

type Review = { key: string; run: WorkflowRun; step: Step; permission?: Permission };
export function reviewItems(state: AppState): Review[] {
  const reviews = state.runs.flatMap(run => run.workflow.steps.flatMap(step => {
    const status = run.steps[step.id]?.status;
    return ['approval', 'input', 'blocked', 'reconcile', 'interrupted', 'failed'].includes(status) ? [{ key: `${run.id}-${step.id}`, run, step }] : [];
  }));
  const permissions = state.permissions.flatMap(permission => {
    const run = state.runs.find(candidate => candidate.id === permission.runId);
    const step = run?.workflow.steps.find(candidate => candidate.id === permission.stepId);
    return run && step ? [{ key: permission.id, run, step, permission }] : [];
  });
  return [...reviews.filter(item => item.run.steps[item.step.id].status === 'approval'), ...permissions,
    ...reviews.filter(item => item.run.steps[item.step.id].status !== 'approval')];
}

export function ReviewView({ state, act, busy, onOpenRun, selected, onSelect }: {
  state: AppState; act: Action; busy: (key: string) => boolean; onOpenRun: (workspaceId: string, runId: string, stepId: string) => void;
  selected: string; onSelect: (id: string) => void;
}) {
  const reviews = reviewItems(state);
  const item = reviews.find(review => review.key === selected) ?? reviews[0];
  if (!item) return <div className="page-pane review-empty"><Empty title="Bạn đã xử lý hết yêu cầu" icon={<Inbox size={26} />}>Các bước cần dữ liệu, lượt duyệt và yêu cầu quyền từ engine sẽ xuất hiện ở đây.</Empty></div>;
  const permission = item.permission;
  const actionKey = `permission-${permission?.id}`;
  return <div className="review-view">
    <aside className="review-list">
      <h2>Đang chờ bạn <span className="count-pill">{reviews.length}</span></h2>
      {reviews.map(review => {
        const workspace = state.workspaces.find(candidate => candidate.id === review.run.workspaceId);
        const status = review.run.steps[review.step.id].status;
        const action = review.permission ? 'Quyền engine' : ({ approval: 'Duyệt kết quả', input: 'Cung cấp đầu vào', blocked: 'Công cụ đang chờ', reconcile: 'Chờ đối soát', failed: 'Xử lý lỗi', interrupted: 'Tiếp tục lượt chạy' } as Partial<Record<typeof status, string>>)[status];
        return <button type="button" key={review.key} className={`review-entry ${item.key === review.key ? 'active' : ''}`} aria-pressed={item.key === review.key} onClick={() => onSelect(review.key)}>
          <span className={`kind-tile ${review.permission ? 'kind-approval' : 'kind-input'}`}>{review.permission ? <ShieldCheck size={17} /> : review.run.steps[review.step.id].status === 'approval' ? <ClipboardCheck size={17} /> : <FileText size={17} />}</span>
          <span><strong>{review.permission?.title ?? review.step.label}</strong><small>{review.run.episode?.title ?? workspace?.name ?? 'Dự án'} · {action}</small></span><ChevronRight size={15} />
        </button>;
      })}
    </aside>
    <div className="review-detail">
      <div className="review-detail-toolbar"><Button variant="ghost" onClick={() => onOpenRun(item.run.workspaceId, item.run.id, item.step.id)}>Mở lượt chạy <ArrowUpRight size={15} /></Button></div>
      {permission
        ? <div className="run-inspector-content"><div className="detail-step-title"><span className="kind-tile kind-approval"><ShieldCheck size={19} /></span><div><h2>{permission.title}</h2><p>{item.step.label}</p></div></div><div className="action-card form-stack"><h3>Nội dung yêu cầu</h3><p className="permission-detail">{permission.detail}</p><div className="button-row wrap">
          <Button variant="primary" disabled={busy(actionKey)} onClick={() => void act(actionKey, () => window.office.respondPermission(permission.id, true), 'Đã cấp quyền cho yêu cầu này.')}><Check size={15} />Cho phép</Button>
          <Button disabled={busy(actionKey)} onClick={() => void act(actionKey, () => window.office.respondPermission(permission.id, false), 'Đã từ chối yêu cầu quyền.')}>Từ chối</Button>
        </div></div></div>
        : <RunInspector key={item.key} run={item.run} step={item.step} act={act} busy={busy} />}
    </div>
  </div>;
}
