import { useState } from 'react';
import type { FormEvent } from 'react';
import { AudioLines, Binary, ExternalLink, FolderOpen, Monitor, Moon, Plug, Plus, RefreshCw, Save, Sun, Terminal, Wrench, X } from 'lucide-react';
import type { AppState, Engine, EngineProfile, ThemeMode, ToolProfile } from '../shared/contracts';
import { Button, Empty, engineLabels, errorText, Notice } from './ui';
import type { Action } from './ui';

const themes = [
  { id: 'system', label: 'Theo hệ thống', icon: Monitor },
  { id: 'light', label: 'Sáng', icon: Sun },
  { id: 'dark', label: 'Tối', icon: Moon },
] as const;
const profileLabels = {
  unconfigured: 'Chưa thiết lập', checking: 'Đang kiểm tra', 'signing-in': 'Chờ đăng nhập', ready: 'Sẵn sàng', action: 'Cần thao tác', error: 'Có lỗi', unchecked: 'Chưa kiểm tra',
} as const;
const toolNames = { builtin: 'Tích hợp', cli: 'Dòng lệnh', mcp: 'MCP' } as const;

function ProfileStatus({ status }: { status: keyof typeof profileLabels }) {
  return <span className={`status status-${status === 'ready' ? 'done' : status === 'action' ? 'approval' : status === 'checking' || status === 'signing-in' ? 'running' : status === 'error' ? 'failed' : 'pending'}`}><i />{profileLabels[status]}</span>;
}

function EngineCard({ engine, profile, act, busy }: { engine: Engine; profile: EngineProfile; act: Action; busy: (key: string) => boolean }) {
  const [executable, setExecutable] = useState(profile.executable);
  const key = `engine-${engine}`;
  const signingIn = profile.status === 'signing-in';
  const engineBusy = busy(key) || profile.status === 'checking' || signingIn;
  return <article className="settings-card form-stack">
    <div className="section-heading compact">
      <div className="detail-step-title"><span className="kind-tile kind-agent"><Terminal size={18} /></span><div><h3>{engineLabels[engine]}</h3></div></div>
      <ProfileStatus status={profile.status} />
    </div>
    {profile.detail && <p className="profile-detail">{profile.detail}</p>}
    <label>Chương trình thực thi<span className="path-field"><input disabled={signingIn} value={executable} placeholder={engine} onChange={event => setExecutable(event.target.value)} />
      <Button disabled={signingIn} onClick={() => void act(`${key}-pick`, async () => { const path = await window.office.pickPath('exe'); if (path) setExecutable(path); })}><FolderOpen size={16} />Chọn</Button></span></label>
    <div className="button-row wrap">
      <Button disabled={engineBusy || !executable.trim() || executable.trim() === profile.executable} onClick={() => void act(key, () => window.office.configureEngine(engine, executable.trim()), 'Đã lưu chương trình thực thi.')}><Save size={15} />Lưu</Button>
      <Button disabled={engineBusy || !profile.executable} onClick={() => void act(key, () => window.office.checkEngine(engine))}><RefreshCw size={15} />Kiểm tra</Button>
      <Button disabled={engineBusy || !profile.executable} onClick={() => void act(key, () => window.office.loginEngine(engine))}><ExternalLink size={15} />Đăng nhập</Button>
      {engine === 'codex' && signingIn && <Button disabled={busy('cancel-codex-login')} onClick={() => void act('cancel-codex-login', () => window.office.cancelCodexLogin())}><X size={15} />Hủy đăng nhập</Button>}
    </div>
    <div className="models-block">
      <h4>Model khả dụng</h4>
      {profile.models.length ? <ul className="model-list">{profile.models.map(model => <li key={model.id} title={model.id}>{model.label}</li>)}</ul> :
        <p className="subtle">Chọn model mặc định của engine hoặc nhập mã model trong thuộc tính của bước AI.</p>}
    </div>
  </article>;
}

export function SettingsView({ state, act, busy }: { state: AppState; act: Action; busy: (key: string) => boolean }) {
  return <div className="page-pane settings-page">
    <section className="settings-section">
      <div className="section-heading"><div><h2>Giao diện</h2><p>Chọn màu ở tất cả dự án trên máy này.</p></div></div>
      <div className="theme-choices" aria-label="Chế độ giao diện">
        {themes.map(theme => <ThemeChoice key={theme.id} mode={theme.id} label={theme.label} icon={theme.icon} selected={state.theme === theme.id} pending={busy('theme')} choose={mode => void act('theme', () => window.office.setTheme(mode))} />)}
      </div>
    </section>
    <section className="settings-section">
      <div className="section-heading"><div><h2>AI engine</h2><p>Thiết lập Codex và OpenCode cho các bước AI.</p></div></div>
      <div className="settings-grid">{(Object.keys(engineLabels) as Engine[]).map(engine => <EngineCard key={`${engine}-${state.engines[engine].executable}`} engine={engine} profile={state.engines[engine]} act={act} busy={busy} />)}</div>
    </section>
  </div>;
}

function ThemeChoice({ mode, label, icon: Icon, selected, pending, choose }: {
  mode: ThemeMode; label: string; icon: typeof Monitor; selected: boolean; pending: boolean; choose: (mode: ThemeMode) => void;
}) {
  return <button className={`theme-choice ${selected ? 'active' : ''}`} type="button" aria-pressed={selected} disabled={pending} onClick={() => choose(mode)}>
    <span className={`theme-illustration theme-${mode}`} aria-hidden="true"><i /><span><i /><i /></span></span>
    <span className="theme-label"><Icon size={16} />{label}<i className="theme-radio" /></span>
  </button>;
}

type ToolKind = 'cli' | 'mcp';
type ToolFormState = {
  name: string; description: string; kind: ToolKind; executable: string; args: string;
  outputs: string; resource: NonNullable<ToolProfile['resource']> | '';
  mcpUrl: string; mcpTool: string; mcpArguments: string;
};

function readJson(text: string, fallback: unknown) {
  return text.trim() ? JSON.parse(text) as unknown : fallback;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function ToolEditor({ profile, act, busy, onSave }: { profile?: ToolProfile; act: Action; busy: (key: string) => boolean; onSave: (id: string) => void }) {
  const [fields, setFields] = useState<ToolFormState>({
    name: profile?.name ?? '', description: profile?.description ?? '', kind: profile?.kind === 'mcp' ? 'mcp' : 'cli',
    executable: profile?.executable ?? '', args: JSON.stringify(profile?.args ?? [], null, 2),
    outputs: JSON.stringify(profile?.outputs ?? {}, null, 2), resource: profile?.resource ?? '',
    mcpUrl: profile?.mcpUrl ?? '', mcpTool: profile?.mcpTool ?? '', mcpArguments: JSON.stringify(profile?.mcpArguments ?? {}, null, 2),
  });
  const [error, setError] = useState('');
  const patch = (change: Partial<ToolFormState>) => setFields(current => ({ ...current, ...change }));
  const key = `save-tool-${profile?.id ?? 'new'}`;
  const ready = fields.name.trim() && (fields.kind === 'cli' ? fields.executable.trim() : fields.mcpUrl.trim() && fields.mcpTool.trim());
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy(key)) return;
    setError('');
    try {
      const id = profile?.id ?? crypto.randomUUID();
      const next: ToolProfile = { id, name: fields.name.trim(), kind: fields.kind, description: fields.description.trim(), resource: fields.resource || undefined };
      const outputs = readJson(fields.outputs, {});
      if (!isObject(outputs) || !Object.values(outputs).every(value => typeof value === 'string')) throw new Error('Đầu ra JSON cần là một đối tượng có giá trị là chuỗi.');
      next.outputs = outputs as Record<string, string>;
      if (fields.kind === 'cli') {
        const args = readJson(fields.args, []);
        if (!Array.isArray(args) || !args.every(value => typeof value === 'string')) throw new Error('Đối số JSON cần là một mảng chuỗi.');
        next.executable = fields.executable.trim();
        next.args = args;
      } else {
        const args = readJson(fields.mcpArguments, {});
        if (!isObject(args)) throw new Error('Tham số MCP cần là một đối tượng JSON.');
        next.mcpUrl = fields.mcpUrl.trim();
        next.mcpTool = fields.mcpTool.trim();
        next.mcpArguments = args;
      }
      if (await act(key, () => window.office.saveTool(next), 'Đã lưu công cụ.')) onSave(id);
    } catch (cause) { setError(errorText(cause)); }
  }
  return <form className="settings-card form-stack" onSubmit={event => void submit(event)}>
    <div className="section-heading compact"><div><h3>{profile ? 'Chỉnh sửa công cụ' : 'Đăng ký công cụ'}</h3></div>{profile && <ProfileStatus status={profile.status ?? 'unchecked'} />}</div>
    {profile?.detail && <p className="profile-detail">{profile.detail}</p>}
    {error && <Notice text={error} />}
    <div className="two-fields">
      <label>Tên công cụ<input required value={fields.name} onChange={event => patch({ name: event.target.value })} /></label>
      <label>Loại<select value={fields.kind} onChange={event => patch({ kind: event.target.value as ToolKind })}><option value="cli">Dòng lệnh</option><option value="mcp">MCP</option></select></label>
    </div>
    <label>Mô tả<textarea rows={2} value={fields.description} onChange={event => patch({ description: event.target.value })} /></label>
    {fields.kind === 'cli' ? <>
      <label>Chương trình thực thi<span className="path-field"><input required value={fields.executable} onChange={event => patch({ executable: event.target.value })} /><Button onClick={() => void act('tool-exe', async () => { const executable = await window.office.pickPath('exe'); if (executable) patch({ executable }); })}><FolderOpen size={16} />Chọn</Button></span></label>
      <label>Đối số (mảng JSON)<textarea className="code-field" rows={4} value={fields.args} onChange={event => patch({ args: event.target.value })} spellCheck={false} /></label>
    </> : <>
      <label>Địa chỉ máy chủ MCP<input required type="url" value={fields.mcpUrl} placeholder="https://" onChange={event => patch({ mcpUrl: event.target.value })} /></label>
      <label>Tên công cụ trên máy chủ<input required value={fields.mcpTool} onChange={event => patch({ mcpTool: event.target.value })} /></label>
      <label>Tham số MCP (đối tượng JSON)<textarea className="code-field" rows={4} value={fields.mcpArguments} onChange={event => patch({ mcpArguments: event.target.value })} spellCheck={false} /></label>
    </>}
    <p className="subtle tool-help">Dùng <code>{'{inputs.port}'}</code> với mã cổng để lấy đầu vào. <code>{'{attemptDir}'}</code> là thư mục lần chạy, <code>{'{workspace}'}</code> là thư mục dự án và <code>{'{assets}'}</code> là thư mục tài nguyên Khoa’sBrain.</p>
    <label>Đầu ra theo mã cổng (đối tượng JSON)<textarea className="code-field" rows={4} value={fields.outputs} onChange={event => patch({ outputs: event.target.value })} spellCheck={false} /></label>
    {fields.kind === 'mcp' && <p className="subtle">AI Office đọc các kết quả MCP theo mã cổng từ <code>structuredContent</code> khi máy chủ có trả trường này.</p>}
    <label>Tài nguyên độc quyền<select value={fields.resource} onChange={event => patch({ resource: event.target.value as ToolFormState['resource'] })}><option value="">Không dùng</option><option value="gpu">GPU</option><option value="capcut">CapCut</option></select></label>
    <div className="button-row wrap">
      <Button type="submit" variant="primary" disabled={!ready || busy(key)}><Save size={15} />Lưu công cụ</Button>
      {profile && <Button disabled={busy(`check-${profile.id}`)} onClick={() => void act(`check-${profile.id}`, () => window.office.checkTool(profile.id))}><RefreshCw size={15} />Kiểm tra kết nối</Button>}
    </div>
  </form>;
}

export function ToolsView({ state, act, busy }: { state: AppState; act: Action; busy: (key: string) => boolean }) {
  const [selected, setSelected] = useState('');
  const tool = state.tools.find(candidate => candidate.id === selected);
  return <div className="page-pane tools-page">
    <div className="section-heading"><div><h2>Thư viện công cụ</h2><p>Dùng công cụ tích hợp hoặc đăng ký lệnh và máy chủ MCP để gọi từ workflow.</p></div><Button variant="primary" onClick={() => setSelected('new')}><Plus size={17} />Đăng ký công cụ</Button></div>
    <div className="tool-layout">
      <div className="tool-list">
        {state.tools.map(item => {
          const Icon = item.kind === 'builtin' ? AudioLines : item.kind === 'mcp' ? Plug : Binary;
          return <button key={item.id} type="button" className={`tool-entry ${item.id === selected ? 'active' : ''}`} aria-pressed={item.id === selected} onClick={() => setSelected(item.id)}><span className="kind-tile kind-tool"><Icon size={17} /></span><div><strong>{item.name}</strong><small>{toolNames[item.kind]}</small></div><ProfileStatus status={item.status ?? 'unchecked'} /></button>;
        })}
      </div>
      <div>
        {selected === 'new' || (tool && tool.kind !== 'builtin') ? <ToolEditor key={selected} profile={tool} act={act} busy={busy} onSave={setSelected} /> : tool ? <article className="settings-card form-stack">
          <div className="section-heading compact"><div><h3>{tool.name}</h3><p>Công cụ tích hợp</p></div><ProfileStatus status={tool.status ?? 'unchecked'} /></div>
          {tool.description && <p>{tool.description}</p>}{tool.detail && <p className="profile-detail">{tool.detail}</p>}
          <Button disabled={busy(`check-${tool.id}`)} onClick={() => void act(`check-${tool.id}`, () => window.office.checkTool(tool.id))}><RefreshCw size={15} />Kiểm tra công cụ</Button>
        </article> : <Empty title="Chọn một công cụ" icon={<Wrench size={24} />}>Xem cấu hình và tình trạng của công cụ tại đây.</Empty>}
      </div>
    </div>
  </div>;
}
