import { useState } from 'react';
import { CheckCircle2, FolderOpen, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { AiConnection, AppState, EpisodeInput, ReferenceDraft, RunCheck, Workspace } from '../shared/contracts';
import { Button, Empty, Notice } from './ui';
import type { Action } from './ui';

const states: Record<AiConnection['status'], string> = {
  unconfigured: 'Cần thiết lập', checking: 'Đang kiểm tra', 'signing-in': 'Chờ đăng nhập', ready: 'Sẵn sàng',
  action: 'Cần kiểm tra', error: 'Lỗi kết nối', manual: 'Kết nối qua trình duyệt',
};

function ConnectionCard({ connection, jobs, act, busy, onEdit }: {
  connection: AiConnection; jobs: string[]; act: Action; busy: (key: string) => boolean; onEdit: () => void;
}) {
  const key = 'connection-' + connection.id;
  const run = (operation: () => Promise<unknown>) => void act(key, async () => { await operation(); });
  const model = connection.defaultModel ?? '';
  const namedModel = connection.models.some(item => item.id === model);
  const editable = ['claude', 'antigravity', 'voicestudio', 'compatible'].includes(connection.kind);
  return <article className="settings-card ai-card">
    <div className="section-heading compact"><div><h3>{connection.name}</h3></div>
      <span className={`status status-${connection.status === 'ready' ? 'done' : connection.status === 'error' ? 'failed' : 'waiting'}`}><i />{states[connection.status]}</span></div>
    <p>{connection.detail}</p>
    <label>Model<select value={model} disabled={busy(key)} onChange={event => {
      const selected = event.target.value;
      run(() => window.office.saveConnection({ id: connection.id, kind: connection.kind, defaultModel: selected }));
    }}><option value="">Mặc định</option>{model && !namedModel && <option value={model}>{model}</option>}
      {connection.models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
    {jobs.length > 0 && <ul className="ai-active" aria-label="Tác vụ đang chạy">{jobs.map((job, index) => <li key={index}>{job}</li>)}</ul>}
    {connection.test && <p className="ai-test" role="status">
      {connection.test.status === 'passed' ? 'Chạy thử đạt. ' : connection.test.status === 'failed' ? 'Chạy thử lỗi. ' : ''}{connection.test.detail}
    </p>}
    <div className="button-row wrap ai-actions">
      <Button disabled={busy(key)} onClick={() => run(() => window.office.setupConnection(connection.id))}>Thiết lập</Button>
      {editable && <Button variant="ghost" disabled={busy(key)} onClick={onEdit}>Chỉnh kết nối</Button>}
      {['codex', 'opencode', 'claude', 'antigravity', 'muse'].includes(connection.kind) && <Button disabled={busy(key)} onClick={() => run(() => window.office.loginConnection(connection.id))}>Đăng nhập</Button>}
      {connection.kind === 'codex' && connection.status === 'signing-in' && <Button onClick={() => void act('cancel-code-login', () => window.office.cancelCodexLogin())}>Hủy đăng nhập</Button>}
      <Button disabled={busy(key)} onClick={() => run(() => window.office.checkConnection(connection.id))}><RefreshCw size={15} />Kiểm tra</Button>
      <Button variant="primary" disabled={busy(key) || connection.test?.status === 'running'} onClick={() => run(() => window.office.testConnection(connection.id))}><Play size={15} />Chạy thử</Button>
    </div>
  </article>;
}

function ConnectionForm({ existing, onClose, act, busy }: { existing?: AiConnection; onClose: () => void; act: Action; busy: boolean }) {
  const kind = existing?.kind ?? 'compatible';
  const [name, setName] = useState(existing?.name ?? '');
  const [target, setTarget] = useState(existing?.target ?? '');
  const [key, setKey] = useState('');
  const [model, setModel] = useState(existing?.defaultModel ?? '');
  const cli = kind === 'claude' || kind === 'antigravity';
  return <form className="settings-card form-stack ai-edit" onSubmit={async event => {
    event.preventDefault();
    if (await act('save-ai-connection', () => window.office.saveConnection({ id: existing?.id, kind, name, target, defaultModel: model,
      ...(key ? { apiKey: key } : {}) }))) onClose();
  }}>
    <h3>{existing ? 'Chỉnh kết nối' : 'Thêm AI tương thích OpenAI'}</h3>
    {kind === 'compatible' && <label>Tên AI<input required value={name} onChange={event => setName(event.target.value)} /></label>}
    <label>{cli ? 'Tệp CLI' : 'URL API'}<span className={cli ? 'path-field' : undefined}>
      <input required={kind === 'compatible'} value={target} onChange={event => setTarget(event.target.value)} placeholder={cli ? 'Đường dẫn tới .exe' : 'http://127.0.0.1:3900/'} />
      {cli && <Button onClick={() => void act('choose-ai-cli', async () => { const file = await window.office.pickPath('exe'); if (file) setTarget(file); })}>Chọn</Button>}
    </span></label>
    {kind === 'compatible' && <label>Khóa API<input type="password" value={key} autoComplete="off" onChange={event => setKey(event.target.value)} /></label>}
    <label>{kind === 'voicestudio' ? 'Mã giọng' : 'Model mặc định'}<input value={model} onChange={event => setModel(event.target.value)} /></label>
    <div className="button-row wrap"><Button variant="primary" type="submit" disabled={busy}>Lưu kết nối</Button><Button onClick={onClose}>Hủy</Button></div>
  </form>;
}

export function AiOfficeView({ state, act, busy }: { state: AppState; act: Action; busy: (key: string) => boolean }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [editing, setEditing] = useState<string>();
  const jobs = new Map<string, string[]>();
  for (const run of state.runs) for (const step of run.workflow.steps) {
    const item = run.steps[step.id];
    if (item?.status !== 'running' || (step.kind !== 'agent' && !item.remote)) continue;
    const connection = item.remote && !item.remote.completed ? item.remote.provider : step.config.engine ?? 'codex';
    const name = run.episode?.title ?? state.workspaces.find(item => item.id === run.workspaceId)?.name ?? 'Dự án';
    jobs.set(connection, [...(jobs.get(connection) ?? []), `${name} · ${step.label}`]);
  }
  const providers = state.connections.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase())
    && (filter === 'all' || (filter === 'working' ? jobs.has(item.id) : item.status === filter)));
  return <div className="page-pane ai-office-page">
    <div className="ai-toolbar">
      <label>Tìm AI<input type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label>Trạng thái<select value={filter} onChange={event => setFilter(event.target.value)}><option value="all">Tất cả</option>
        <option value="working">Đang làm việc</option><option value="ready">Sẵn sàng</option><option value="unconfigured">Cần thiết lập</option>
        <option value="action">Cần kiểm tra</option><option value="error">Lỗi kết nối</option></select></label>
      <Button variant="primary" onClick={() => setEditing('new')}><Plus size={16} />Thêm AI</Button>
    </div>
    {editing && <ConnectionForm key={editing} existing={state.connections.find(item => item.id === editing)} onClose={() => setEditing(undefined)} act={act} busy={busy('save-ai-connection')} />}
    <div className="ai-grid">{providers.map(item => <ConnectionCard key={item.id} connection={item} jobs={jobs.get(item.id) ?? []}
      act={act} busy={busy} onEdit={() => setEditing(item.id)} />)}</div>
    {!providers.length && <Empty title="Không có kết nối phù hợp" />}
  </div>;
}

export function EpisodeForm({ workspace, connections, act, loading, error, onSubmit, onClose, onSettings }: {
  workspace: Workspace; connections: AiConnection[]; act: Action; loading: boolean; error?: string;
  onSubmit: (episode: EpisodeInput) => void; onClose: () => void; onSettings: () => void;
}) {
  const [input, setInput] = useState<EpisodeInput>(() => ({ mode: 'topic', title: workspace.name, topic: '',
    voice: 'voicestudio', sources: 'automatic', language: 'vi', installCapCut: false, ...workspace.episodeDefaults }));
  const [checks, setChecks] = useState<RunCheck[]>([]);
  const [checking, setChecking] = useState(false);
  const voice = connections.find(item => item.id === 'voicestudio');
  const ready = !!input.title.trim() && !!input.language.trim() && (input.mode === 'legacy' || !!input.topic.trim());
  function update(change: Partial<EpisodeInput>) { setInput(value => ({ ...value, ...change })); setChecks([]); }
  const pick = (field: 'stockFolder' | 'music', kind: 'file' | 'folder') => void act('episode-' + field, async () => {
    const selected = await window.office.pickPath(kind);
    if (selected) update({ [field]: selected });
  });
  async function check() {
    setChecking(true);
    try { await act('episode-check', async () => setChecks(await window.office.checkEpisode(workspace.id, input))); }
    finally { setChecking(false); }
  }
  return <form className="form-stack" onSubmit={event => { event.preventDefault(); if (ready && !loading) onSubmit(input); }}>
    <fieldset className="template-fieldset episode-mode"><legend>Đầu vào</legend>
      <label><input type="radio" name="episode-mode" checked={input.mode === 'topic'} onChange={() => update({ mode: 'topic' })} />Từ chủ đề</label>
      <label><input type="radio" name="episode-mode" checked={input.mode === 'legacy'} onChange={() => update({ mode: 'legacy' })} />Nhập WAV/SRT</label>
    </fieldset>
    <div className="office-fields"><label>Tiêu đề video<input required value={input.title} onChange={event => update({ title: event.target.value })} /></label>
      <label>Ngôn ngữ<input required list="office-languages" value={input.language} onChange={event => update({ language: event.target.value })} />
        <datalist id="office-languages"><option value="vi">Tiếng Việt</option><option value="ru">Tiếng Nga</option><option value="en">Tiếng Anh</option></datalist></label></div>
    {input.mode === 'topic' && <label>Chủ đề<textarea rows={3} required value={input.topic} onChange={event => update({ topic: event.target.value })} /></label>}
    <div className="office-fields"><label>Giọng đọc<select aria-label="Giọng đọc" value={input.voice} onChange={event => update({ voice: event.target.value as EpisodeInput['voice'] })}>
      <option value="voicestudio">VoiceStudio trên máy</option><option value="muse">Tạo voice qua Muse</option></select></label>
    <label>Nguồn tư liệu<select aria-label="Nguồn tư liệu" value={input.sources} onChange={event => update({ sources: event.target.value as EpisodeInput['sources'] })}>
      <option value="automatic">Tự lấy nguồn hợp lệ</option><option value="envato">Ưu tiên Envato</option></select></label></div>
    {input.sources === 'envato' && <p className="subtle">Phiếu nguồn sẽ gom các cảnh cần tải và cấp phép trên Envato.</p>}
    {input.mode === 'topic' && input.voice === 'muse' && <p className="subtle">Giọng đọc chờ kết quả Muse tại thread của bài. Có thể kết nối Muse trong Quản lý AI.</p>}
    <details className="episode-options"><summary>Tùy chọn nguồn và giọng</summary><div className="form-stack">
      <label>Thread Muse<input type="url" value={input.museThread ?? ''} onChange={event => update({ museThread: event.target.value })} /></label>
      {input.voice === 'voicestudio' && <label>Giọng VoiceStudio<input list="registered-voices" value={input.voiceId ?? ''}
        placeholder={voice?.defaultModel || 'Giọng mặc định của kết nối'} onChange={event => update({ voiceId: event.target.value })} />
        <datalist id="registered-voices">{voice?.models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</datalist></label>}
      <label>Kho tư liệu đã cấp quyền<span className="path-field"><input value={input.stockFolder ?? ''} onChange={event => update({ stockFolder: event.target.value })} />
        <Button aria-label="Chọn kho tư liệu" onClick={() => pick('stockFolder', 'folder')}><FolderOpen size={16} /></Button></span></label>
      <label>Nhạc nền đã cấp quyền<span className="path-field"><input value={input.music ?? ''} onChange={event => update({ music: event.target.value })} />
        <Button aria-label="Chọn nhạc nền" onClick={() => pick('music', 'file')}><FolderOpen size={16} /></Button></span></label>
    </div></details>
    <label className="inline-checkbox"><input type="checkbox" checked={input.installCapCut} onChange={event => update({ installCapCut: event.target.checked })} />Cài vào CapCut sau khi duyệt</label>
    {checks.length > 0 && <div className="episode-checks" role="status">{checks.map(item => <div key={item.id}><strong>{item.name}</strong><p>{item.detail}</p></div>)}
      {checks.some(item => item.connectionId && item.status === 'action') && <Button onClick={onSettings}>Mở Quản lý AI</Button>}</div>}
    {error && <Notice text={error} />}
    <div className="modal-actions"><Button disabled={!ready || loading || checking} onClick={() => void check()}><CheckCircle2 size={16} />Kiểm tra sẵn sàng</Button>
      <Button onClick={onClose}>Hủy</Button><Button variant="primary" type="submit" disabled={!ready || loading}>Chạy workflow</Button></div>
  </form>;
}

export function ReferenceView({ workspace, act, busy }: { workspace: Workspace; act: Action; busy: (key: string) => boolean }) {
  const saved = workspace.references;
  const [draft, setDraft] = useState<ReferenceDraft>(() => saved ?? { style: '', format: '', characters: [], lockCharacters: false, lockStyle: true });
  const key = 'references-' + workspace.id;
  const update = (change: Partial<ReferenceDraft>) => setDraft(value => ({ ...value, ...change }));
  function row(id: string, change: Partial<ReferenceDraft['characters'][number]>) {
    setDraft(value => ({ ...value, characters: value.characters.map(item => item.id === id ? { ...item, ...change } : item) }));
  }
  return <div className="page-pane reference-page"><form className="form-stack settings-card" onSubmit={event => {
    event.preventDefault();
    void act(key, async () => { await window.office.saveReferences(workspace.id, draft, saved?.version ?? 0); }, 'Đã lưu hồ sơ dự án.');
  }}>
    <div className="section-heading"><div><h2>Nhân vật &amp; Phong cách</h2><p>{saved ? `Phiên bản ${saved.version} dùng cho các video mới.` : 'Lưu bộ tham chiếu để sử dụng lại trong dự án này.'}</p></div></div>
    <label className="inline-checkbox"><input type="checkbox" checked={draft.lockStyle} onChange={event => update({ lockStyle: event.target.checked })} />Giữ phong cách và format</label>
    <label>Phong cách hình ảnh<textarea aria-label="Phong cách hình ảnh" rows={3} value={draft.style} onChange={event => update({ style: event.target.value })} /></label>
    <label>Format video<textarea aria-label="Format video" rows={3} value={draft.format} onChange={event => update({ format: event.target.value })} /></label>
    <label className="inline-checkbox"><input type="checkbox" checked={draft.lockCharacters} onChange={event => update({ lockCharacters: event.target.checked })} />Giữ dàn nhân vật</label>
    {draft.characters.map(character => <article className="form-stack reference-row" key={character.id}>
      <div className="office-fields"><label>Tên nhân vật<input required value={character.name} onChange={event => row(character.id, { name: event.target.value })} /></label>
        <label>Mã nhân vật<input value={character.id} readOnly /></label></div>
      <label>Đặc điểm nhận diện<textarea rows={2} value={character.description} onChange={event => row(character.id, { description: event.target.value })} /></label>
      {character.images.map(image => <div className="reference-file" key={image}><span>{image.split(/[\\/]/).at(-1)}</span>
        <Button variant="ghost" aria-label="Gỡ ảnh" onClick={() => row(character.id, { images: character.images.filter(value => value !== image) })}><Trash2 size={15} /></Button></div>)}
      <div className="button-row wrap"><Button disabled={character.images.length >= 6} onClick={() => void act('reference-image-' + character.id, async () => {
        const selected = await window.office.pickPath('file');
        if (selected && !character.images.includes(selected)) row(character.id, { images: [...character.images, selected] });
      })}>Chọn ảnh tham chiếu</Button><Button variant="ghost" onClick={() => update({ characters: draft.characters.filter(item => item.id !== character.id) })}>Gỡ nhân vật</Button></div>
    </article>)}
    {draft.lockCharacters && !draft.characters.length && <Notice text="Thêm ít nhất một nhân vật để gắn mã vào shotlist." />}
    <div className="button-row wrap"><Button disabled={draft.characters.length >= 24} onClick={() => update({ characters: [...draft.characters,
      { id: 'nv-' + globalThis.crypto.randomUUID().slice(0, 8), name: '', description: '', images: [] }] })}><Plus size={16} />Thêm nhân vật</Button>
      <Button type="submit" variant="primary" disabled={busy(key)}>Lưu hồ sơ</Button></div>
  </form></div>;
}
