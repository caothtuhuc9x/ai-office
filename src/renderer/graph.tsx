import { useEffect, useMemo, useState } from 'react';
import type { DragEvent, FormEvent } from 'react';
import { Background, BackgroundVariant, Handle, MarkerType, Panel, Position, ReactFlow, ReactFlowProvider, useReactFlow, useUpdateNodeInternals } from '@xyflow/react';
import type { Connection, Edge, Node, NodeProps } from '@xyflow/react';
import { ArrowRight, Download, FolderOpen, GitBranch, Link2, Maximize2, Minus, Plus, Save, Trash2, Upload, X } from 'lucide-react';
import { kindLabels, newStep } from '../shared/contracts';
import type { AppState, GraphIssue, NodeKind, Port, Step, ValueKind, Wire, Workflow, WorkflowRun } from '../shared/contracts';
import { Button, Empty, KindTile, kindDescriptions, kinds, Notice, portTypes, Status } from './ui';
import type { Action } from './ui';

type Selection = { kind: 'step' | 'wire'; id: string } | null;
type FlowNode = Node<{ step: Step; status?: WorkflowRun['steps'][string]['status'] }, 'workflowStep'>;
type GraphProps = {
  workflow: Workflow; onChange: (workflow: Workflow) => void; state: AppState; run?: WorkflowRun;
  dirty: boolean; busy: boolean; changedOnDisk: boolean; issues: GraphIssue[];
  onSave: () => void; onImport: () => void; onExport: () => void; onDiscard: () => void; act: Action;
};

function WorkflowNode({ data, selected }: NodeProps<FlowNode>) {
  const { step, status } = data;
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => { updateNodeInternals(step.id); }, [step.id, step.inputs, step.outputs, updateNodeInternals]);
  return <article className={`flow-node ${selected ? 'is-selected' : ''}`}>
    <div className="flow-node-heading">
      <KindTile kind={step.kind} size={15} />
      <div><strong title={step.label}>{step.label || kindLabels[step.kind]}</strong><small>{kindLabels[step.kind]}</small></div>
    </div>
    {(step.inputs.length > 0 || step.outputs.length > 0) && <div className="flow-node-ports">
      <div>
        {step.inputs.map(port => <div className="flow-port in" key={port.id} title={`${port.label} · ${portTypes[port.type]}`}>
          <Handle type="target" id={port.id} position={Position.Left} className={`handle-${port.type}`} />
          <span>{port.label}</span>
        </div>)}
      </div>
      <div>
        {step.outputs.map(port => <div className="flow-port out" key={port.id} title={`${port.label} · ${portTypes[port.type]}`}>
          <Handle type="source" id={port.id} position={Position.Right} className={`handle-${port.type}`} />
          <span>{port.label}</span>
        </div>)}
      </div>
    </div>}
    {status && <div className="flow-node-status"><Status status={status} /></div>}
  </article>;
}

const nodeTypes = { workflowStep: WorkflowNode };
const edgeOptions = { markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 }, interactionWidth: 16 };

function connectionError(workflow: Workflow, connection: Connection | Edge): string | undefined {
  const { source, target, sourceHandle, targetHandle } = connection;
  if (source === target) return 'Một bước không thể nối với chính nó.';
  const output = workflow.steps.find(step => step.id === source)?.outputs.find(port => port.id === sourceHandle);
  const input = workflow.steps.find(step => step.id === target)?.inputs.find(port => port.id === targetHandle);
  if (!output || !input) return 'Chọn một cổng ra và một cổng vào.';
  if (output.type !== input.type) return `Cổng ${portTypes[output.type]} không khớp với cổng ${portTypes[input.type]}.`;
  if (workflow.wires.some(wire => wire.target === target && wire.targetPort === targetHandle)) return 'Cổng vào đã có dây nối.';
  const descendants = [target];
  const visited = new Set<string>();
  while (descendants.length) {
    const stepId = descendants.pop()!;
    if (stepId === source) return 'Dây nối này sẽ tạo vòng lặp.';
    if (visited.has(stepId)) continue;
    visited.add(stepId);
    for (const wire of workflow.wires) if (wire.source === stepId) descendants.push(wire.target);
  }
}

function ConnectForm({ workflow, onConnect }: { workflow: Workflow; onConnect: (connection: Connection) => void }) {
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const outputs = workflow.steps.flatMap(step => step.outputs.map(port => ({ step, port })));
  const inputs = workflow.steps.flatMap(step => step.inputs.map(port => ({ step, port })));
  const option = ({ step, port }: (typeof outputs)[number]) => <option key={`${step.id}:${port.id}`} value={JSON.stringify([step.id, port.id])}>{step.label} / {port.label} ({portTypes[port.type]})</option>;
  const from = outputs.find(({ step, port }) => JSON.stringify([step.id, port.id]) === source);
  const to = inputs.find(({ step, port }) => JSON.stringify([step.id, port.id]) === target);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (from && to) onConnect({ source: from.step.id, sourceHandle: from.port.id, target: to.step.id, targetHandle: to.port.id });
  }
  return <details className="connect-form">
    <summary><Link2 size={15} />Nối bằng biểu mẫu</summary>
    <form className="form-stack" onSubmit={submit}>
      <label>Cổng ra<select aria-label="Cổng ra" value={source} onChange={event => setSource(event.target.value)}><option value="">Chọn cổng ra</option>{outputs.map(option)}</select></label>
      <label>Cổng vào<select aria-label="Cổng vào" value={target} onChange={event => setTarget(event.target.value)}><option value="">Chọn cổng vào</option>{inputs.map(option)}</select></label>
      <Button type="submit" disabled={!from || !to}><Link2 size={15} />Tạo dây nối</Button>
    </form>
  </details>;
}

function PortsEditor({ title, ports, onEdit }: { title: string; ports: Port[]; onEdit: (ports: Port[]) => void }) {
  function patch(id: string, update: Partial<Port>) {
    onEdit(ports.map(port => port.id === id ? { ...port, ...update } : port));
  }
  return <section className="inspector-section">
    <div className="small-section-head"><h4>{title}</h4><Button variant="ghost" className="icon-button" title={`Thêm ${title.toLowerCase()}`} aria-label={`Thêm ${title.toLowerCase()}`} onClick={() => onEdit([...ports, { id: crypto.randomUUID(), type: 'text', label: title }])}><Plus size={15} /></Button></div>
    {ports.length === 0 && <p className="subtle">Chưa có cổng.</p>}
    {ports.map(port => <div className="port-editor" key={port.id}>
      <div className="port-editor-row">
        <input aria-label="Tên cổng" value={port.label} onChange={event => patch(port.id, { label: event.target.value })} />
        <Button variant="ghost" className="icon-button" title="Xóa cổng" aria-label={`Xóa cổng ${port.label}`} onClick={() => onEdit(ports.filter(other => other.id !== port.id))}><X size={15} /></Button>
      </div>
      <div className="port-editor-row">
        <select aria-label={`Kiểu dữ liệu của ${port.label}`} value={port.type} onChange={event => patch(port.id, { type: event.target.value as ValueKind })}>{Object.entries(portTypes).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
        <label className="inline-check"><input type="checkbox" checked={!!port.optional} onChange={event => patch(port.id, { optional: event.target.checked })} />Tùy chọn</label>
      </div>
      <code className="port-id" title={port.id}>Mã cổng {port.id}</code>
    </div>)}
  </section>;
}

function StepEditor({ step, workflow, state, updateStep, removeStep, act }: {
  step: Step; workflow: Workflow; state: AppState; updateStep: (step: Step) => void; removeStep: () => void; act: Action;
}) {
  const { config } = step;
  const update = (change: Partial<Step>) => updateStep({ ...step, ...change });
  const configure = (change: Partial<Step['config']>) => update({ config: { ...config, ...change } });
  const engine = config.engine ?? 'codex';
  const connection = state.connections.find(item => item.id === engine);
  function setPorts(kind: 'inputs' | 'outputs', ports: Port[]) {
    const inputs = kind === 'inputs' ? ports : step.inputs;
    const outputs = kind === 'outputs' ? ports : step.outputs;
    const values = Object.fromEntries(Object.entries(config.values ?? {}).filter(([id]) => [...inputs, ...outputs].some(port => port.id === id)));
    const outputMap = Object.fromEntries(Object.entries(config.outputMap ?? {}).filter(([outputId, inputId]) => {
      const output = outputs.find(port => port.id === outputId);
      return output && inputs.some(port => port.id === inputId && port.type === output.type);
    }));
    update({ inputs, outputs, config: { ...config, values: Object.keys(values).length ? values : undefined,
      outputMap: Object.keys(outputMap).length ? outputMap : undefined } });
  }
  function setValue(id: string, value: string) {
    const values = { ...config.values };
    if (value.trim()) values[id] = value;
    else delete values[id];
    configure({ values: Object.keys(values).length ? values : undefined });
  }
  function setOutputSource(outputId: string, inputId: string) {
    const outputMap = { ...config.outputMap };
    if (inputId) outputMap[outputId] = inputId;
    else delete outputMap[outputId];
    configure({ outputMap: Object.keys(outputMap).length ? outputMap : undefined });
  }
  const defaultPorts = step.kind === 'input' || step.kind === 'manual' ? step.outputs : step.inputs;
  return <div className="form-stack step-editor">
    <div className="inspector-heading"><KindTile kind={step.kind} /><div><h3>Thuộc tính bước</h3><p>{kindLabels[step.kind]}</p></div></div>
    <label>Tên bước<input value={step.label} onChange={event => update({ label: event.target.value })} /></label>
    <label>Mô tả<textarea rows={2} value={step.description} onChange={event => update({ description: event.target.value })} /></label>
    {step.kind === 'agent' && <>
      <label>AI engine<select value={engine} onChange={event => configure({ engine: event.target.value, model: '' })}>
        {!connection && <option value={engine}>{engine} · Cần kết nối</option>}
        {state.connections.filter(item => item.kind !== 'muse').map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Model<input list={`models-${step.id}`} placeholder={connection?.defaultModel || 'Mặc định'} value={config.model ?? ''} onChange={event => configure({ model: event.target.value })} /><datalist id={`models-${step.id}`}>{connection?.models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}</datalist></label>
      <label>Chỉ dẫn cho AI<textarea rows={5} value={config.prompt ?? ''} onChange={event => configure({ prompt: event.target.value })} /></label>
    </>}
    {step.kind === 'tool' && <label>Công cụ đã đăng ký<select value={config.toolId ?? ''} onChange={event => configure({ toolId: event.target.value })}><option value="">Chọn công cụ</option>{state.tools.map(tool => <option key={tool.id} value={tool.id}>{tool.name}</option>)}</select></label>}
    {step.kind === 'manual' && <div className="form-stack">
      <label>Đường dẫn ứng dụng hoặc liên kết<input value={config.url ?? ''} onChange={event => configure({ url: event.target.value })} /></label>
      <Button onClick={() => void act('manual-path', async () => { const url = await window.office.pickPath('exe'); if (url) configure({ url }); })}><FolderOpen size={15} />Chọn ứng dụng</Button>
    </div>}
    {step.kind === 'approval' && <label>Bước nhận yêu cầu chỉnh sửa<select value={config.reviseStepId ?? ''} onChange={event => configure({ reviseStepId: event.target.value || undefined })}><option value="">Không chỉ định</option>{workflow.steps.filter(other => other.id !== step.id).map(other => <option key={other.id} value={other.id}>{other.label}</option>)}</select></label>}
    <PortsEditor title="Cổng vào" ports={step.inputs} onEdit={ports => setPorts('inputs', ports)} />
    <PortsEditor title="Cổng ra" ports={step.outputs} onEdit={ports => setPorts('outputs', ports)} />
    {['approval', 'output'].includes(step.kind) && step.outputs.length > 0 && <section className="inspector-section form-stack">
      <h4>Nguồn dữ liệu cho cổng ra</h4>
      {step.outputs.map(port => <label key={port.id}>Nguồn của {port.label}
        <select value={config.outputMap?.[port.id] ?? ''} onChange={event => setOutputSource(port.id, event.target.value)}>
          <option value="">Tự động</option>
          {step.inputs.filter(input => input.type === port.type).map(input => <option key={input.id} value={input.id}>{input.label}</option>)}
        </select>
      </label>)}
    </section>}
    {defaultPorts.length > 0 && <section className="inspector-section form-stack">
      <h4>Giá trị mặc định</h4>
      {defaultPorts.map(port => <label key={port.id}>{port.label}
        {port.type === 'file' || port.type === 'folder' ? <span className="path-field">
          <input value={config.values?.[port.id] ?? ''} placeholder={portTypes[port.type]} onChange={event => setValue(port.id, event.target.value)} />
          <Button className="icon-button" title={`Chọn ${port.label}`} aria-label={`Chọn ${port.label}`} onClick={() => void act(`default-port-${port.id}`, async () => { const value = await window.office.pickPath(port.type === 'folder' ? 'folder' : 'file'); if (value) setValue(port.id, value); })}><FolderOpen size={15} /></Button>
        </span> : <textarea rows={2} value={config.values?.[port.id] ?? ''} placeholder={portTypes[port.type]} onChange={event => setValue(port.id, event.target.value)} />}
      </label>)}
    </section>}
    <Button variant="danger" onClick={removeStep}><Trash2 size={15} />Xóa bước</Button>
  </div>;
}

function WireEditor({ wire, workflow, remove }: { wire: Wire; workflow: Workflow; remove: () => void }) {
  const source = workflow.steps.find(step => step.id === wire.source);
  const target = workflow.steps.find(step => step.id === wire.target);
  const output = source?.outputs.find(port => port.id === wire.sourcePort);
  const input = target?.inputs.find(port => port.id === wire.targetPort);
  return <div className="form-stack">
    <div className="inspector-heading"><span className="kind-tile kind-agent"><Link2 size={17} /></span><div><h3>Thuộc tính dây nối</h3><p>{output && portTypes[output.type]}</p></div></div>
    <div className="wire-end"><small>Cổng ra</small><strong>{source?.label}</strong><span>{output?.label}</span></div>
    <div className="wire-end"><small>Cổng vào</small><strong>{target?.label}</strong><span>{input?.label}</span></div>
    <Button variant="danger" onClick={remove}><Trash2 size={15} />Xóa dây nối</Button>
  </div>;
}

function GraphEditor(props: GraphProps) {
  const { workflow, onChange, state, issues, run, dirty, changedOnDisk, busy, onSave, onImport, onExport, onDiscard, act } = props;
  const [selected, setSelected] = useState<Selection>(null);
  const [feedback, setFeedback] = useState('');
  const flow = useReactFlow<FlowNode, Edge>();
  const nodes = useMemo<FlowNode[]>(() => workflow.steps.map(step => ({
    id: step.id, type: 'workflowStep', position: step.position, data: { step, status: run?.steps[step.id]?.status },
    selected: selected?.kind === 'step' && selected.id === step.id,
    ariaLabel: `${step.label}, ${kindLabels[step.kind]}`,
  })), [workflow.steps, selected, run]);
  const edges = useMemo<Edge[]>(() => workflow.wires.map(wire => ({
    id: wire.id, source: wire.source, target: wire.target, sourceHandle: wire.sourcePort, targetHandle: wire.targetPort,
    selected: selected?.kind === 'wire' && selected.id === wire.id,
    className: issues.some(issue => issue.wireId === wire.id) ? 'invalid-wire' : undefined,
    ariaLabel: 'Dây nối workflow',
  })), [workflow.wires, issues, selected]);
  const step = selected?.kind === 'step' ? workflow.steps.find(candidate => candidate.id === selected.id) : undefined;
  const wire = selected?.kind === 'wire' ? workflow.wires.find(candidate => candidate.id === selected.id) : undefined;
  function add(kind: NodeKind, position?: Step['position']) {
    const offset = workflow.steps.length;
    const item = newStep(kind, position ?? { x: 28 + (offset % 2) * 250, y: 35 + Math.floor(offset / 2) * 140 });
    onChange({ ...workflow, steps: [...workflow.steps, item] });
    setSelected({ kind: 'step', id: item.id });
  }
  function remove(selection: Selection) {
    if (!selection) return;
    if (selection.kind === 'wire') onChange({ ...workflow, wires: workflow.wires.filter(item => item.id !== selection.id) });
    else onChange({ ...workflow, steps: workflow.steps.filter(item => item.id !== selection.id), wires: workflow.wires.filter(item => item.source !== selection.id && item.target !== selection.id) });
    setSelected(null);
  }
  function patchStep(item: Step) {
    onChange({
      ...workflow,
      steps: workflow.steps.map(candidate => candidate.id === item.id ? item : candidate),
      wires: workflow.wires.filter(wire => (wire.source !== item.id || item.outputs.some(port => port.id === wire.sourcePort)) &&
        (wire.target !== item.id || item.inputs.some(port => port.id === wire.targetPort))),
    });
  }
  function connect(connection: Connection) {
    const message = connectionError(workflow, connection);
    if (message || !connection.sourceHandle || !connection.targetHandle) { setFeedback(message ?? 'Thiếu thông tin cổng.'); return; }
    const newWire = { id: crypto.randomUUID(), source: connection.source, target: connection.target, sourcePort: connection.sourceHandle, targetPort: connection.targetHandle };
    onChange({ ...workflow, wires: [...workflow.wires, newWire] });
    setFeedback('');
    setSelected({ kind: 'wire', id: newWire.id });
  }
  function drop(event: DragEvent) {
    event.preventDefault();
    const kind = event.dataTransfer.getData('application/x-ai-office-step') as NodeKind;
    if (kinds.includes(kind)) add(kind, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
  }
  return <div className="graph-shell">
    <div className="graph-toolbar">
      <div className="graph-title-line"><GitBranch size={19} /><label className="sr-only" htmlFor="workflow-name">Tên workflow</label><input id="workflow-name" value={workflow.name} onChange={event => onChange({ ...workflow, name: event.target.value })} />{dirty && <span className="graph-dirty">Chưa lưu</span>}</div>
      <div className="button-row graph-actions">
        <Button variant="ghost" disabled={busy || dirty} title={dirty ? 'Lưu hoặc bỏ chỉnh sửa trước khi nhập' : 'Nhập workflow'} onClick={onImport}><Download size={16} /><span>Nhập</span></Button>
        <Button variant="ghost" disabled={busy || dirty} title={dirty ? 'Lưu chỉnh sửa trước khi xuất' : 'Xuất workflow'} onClick={onExport}><Upload size={16} /><span>Xuất</span></Button>
        {dirty && <Button variant="ghost" onClick={onDiscard} disabled={busy} title="Bỏ chỉnh sửa"><X size={16} /></Button>}
        <Button variant="primary" disabled={busy || !dirty} onClick={onSave}><Save size={16} />Lưu</Button>
      </div>
    </div>
    {(issues.length > 0 || feedback || changedOnDisk) && <div className="graph-feedback">
      {changedOnDisk && <Notice text="Workflow có bản mới trên đĩa. Chọn Lưu để xác nhận ghi đè hoặc bỏ chỉnh sửa để tải bản mới." />}
      {feedback && <Notice text={feedback}><Button variant="ghost" className="icon-button" onClick={() => setFeedback('')} aria-label="Bỏ thông báo"><X size={15} /></Button></Notice>}
      {issues.map((issue, index) => <Notice key={index} text={issue.message}>{(issue.stepId || issue.wireId) && <Button variant="ghost" onClick={() => setSelected(issue.stepId ? { kind: 'step', id: issue.stepId } : { kind: 'wire', id: issue.wireId! })}>Đi tới <ArrowRight size={15} /></Button>}</Notice>)}
    </div>}
    <div className="graph-layout">
      <aside className="graph-palette">
        <h3>Thêm bước</h3>
        <p>Kéo vào sơ đồ hoặc bấm để thêm.</p>
        {kinds.map(kind => <button key={kind} type="button" className="palette-item" draggable title={kindDescriptions[kind]}
          onDragStart={event => { event.dataTransfer.setData('application/x-ai-office-step', kind); event.dataTransfer.effectAllowed = 'copy'; }}
          onClick={() => add(kind)}><KindTile kind={kind} size={15} /><span>{kindLabels[kind]}</span><Plus size={13} className="palette-add" /></button>)}
        <ConnectForm workflow={workflow} onConnect={connect} />
      </aside>
      <div className="graph-canvas" onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }} onDrop={drop}>
        <ReactFlow<FlowNode, Edge> nodes={nodes} edges={edges} nodeTypes={nodeTypes} defaultEdgeOptions={edgeOptions}
          fitView fitViewOptions={{ padding: 0.2, maxZoom: 1.05 }}
          minZoom={0.18} maxZoom={1.7} deleteKeyCode={null} multiSelectionKeyCode={null}
          onNodeClick={(_event, node) => setSelected({ kind: 'step', id: node.id })}
          onEdgeClick={(_event, edge) => setSelected({ kind: 'wire', id: edge.id })}
          onPaneClick={() => setSelected(null)}
          onNodesChange={changes => {
            const selection = changes.find(change => change.type === 'select' && change.selected);
            if (selection?.type === 'select') setSelected({ kind: 'step', id: selection.id });
            const moved = changes.flatMap(change => change.type === 'position' && change.position ? [[change.id, change.position] as const] : []);
            if (moved.length) {
              const positions = new Map(moved);
              onChange({ ...workflow, steps: workflow.steps.map(item => positions.has(item.id) ? { ...item, position: positions.get(item.id)! } : item) });
            }
          }}
          onEdgesChange={changes => {
            const selection = changes.find(change => change.type === 'select' && change.selected);
            if (selection?.type === 'select') setSelected({ kind: 'wire', id: selection.id });
          }}
          onConnect={connect}
          isValidConnection={connection => !connectionError(workflow, connection)}
          colorMode={state.effectiveTheme}>
          <Background variant={BackgroundVariant.Dots} gap={18} size={1.15} color="var(--graph-dot)" />
          <Panel position="bottom-left" className="canvas-controls">
            <Button className="icon-button" variant="ghost" aria-label="Thu nhỏ" title="Thu nhỏ" onClick={() => void flow.zoomOut()}><Minus size={16} /></Button>
            <Button className="icon-button" variant="ghost" aria-label="Phóng to" title="Phóng to" onClick={() => void flow.zoomIn()}><Plus size={16} /></Button>
            <Button className="icon-button" variant="ghost" aria-label="Hiện toàn bộ sơ đồ" title="Hiện toàn bộ sơ đồ" onClick={() => void flow.fitView({ padding: 0.2, duration: 200 })}><Maximize2 size={15} /></Button>
          </Panel>
          {workflow.steps.length === 0 && <Panel position="top-center" className="canvas-empty"><Empty title="Sơ đồ trống" icon={<GitBranch size={24} />}>Thêm một bước từ bảng bên trái để bắt đầu.</Empty></Panel>}
        </ReactFlow>
      </div>
      <aside className={`graph-inspector${selected ? ' details-open' : ''}`} aria-label="Thuộc tính workflow">
        <div className="drawer-header"><strong>Chi tiết</strong><Button variant="ghost" className="icon-button" aria-label="Đóng thuộc tính" onClick={() => setSelected(null)}><X size={18} /></Button></div>
        {step ? <StepEditor key={step.id} step={step} workflow={workflow} state={state} updateStep={patchStep} removeStep={() => remove(selected)} act={act} /> :
          wire ? <WireEditor wire={wire} workflow={workflow} remove={() => remove(selected)} /> :
            <div className="inspector-idle"><h3>Thuộc tính</h3><p>Chọn một bước hoặc dây nối để chỉnh sửa.</p><hr /><h4>Nối các bước</h4><p>Kéo từ cổng ra bên phải sang cổng vào bên trái. Hai cổng cần cùng loại dữ liệu.</p></div>}
      </aside>
    </div>
  </div>;
}

export function WorkflowGraph(props: GraphProps) {
  return <ReactFlowProvider><GraphEditor {...props} /></ReactFlowProvider>;
}
