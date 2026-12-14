import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, protocol, safeStorage, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, realpath, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppState, Artifact, DesktopApi, Engine, RunCheck, ThemeMode, WorkflowRun } from '../shared/contracts.js';
import { AiHub } from './ai.js';
import { brainTools, checkBrain } from './brain.js';
import { EngineHub } from './engines.js';
import { episodeFrom, episodeWorkflow } from './episodes.js';
import { envatoLink, envatoTool, searchEnvato } from './envato.js';
import { inside, writeJson } from './files.js';
import { Media, mediaScheme } from './media.js';
import { Projects } from './projects.js';
import { Runner } from './runs.js';
import { reviewStep } from './review.js';
import { Store } from './store.js';
import { ToolHub } from './tools.js';

const source = path.dirname(fileURLToPath(import.meta.url));
const renderer = path.resolve(source, '..', 'renderer');
const appScheme = 'office-app';
const rendererOrigin = appScheme + '://app';
const rendererUrl = rendererOrigin + '/index.html';
const rendererMime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};
const regularFiles = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.mp4', '.mov', '.m4v', '.webm',
  '.mp3', '.wav', '.m4a', '.flac', '.aac', '.ogg', '.md', '.txt', '.srt', '.vtt', '.json', '.csv', '.tsv', '.pdf', '.zip', '.log']);

function overridePath(name: string): string | undefined {
  const value = process.env[name];
  return value && path.isAbsolute(value) ? path.normalize(value) : undefined;
}

const isolated = overridePath('AI_OFFICE_DATA_DIR');
const hiddenTest = !!isolated && process.env.AI_OFFICE_TEST_HIDDEN === '1';
if (isolated) {
  mkdirSync(isolated, { recursive: true });
  app.setPath('userData', isolated);
}
if (hiddenTest) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
}

protocol.registerSchemesAsPrivileged([
  { scheme: appScheme, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: mediaScheme, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } },
]);

async function readRenderer(request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  try {
    const url = new URL(request.url);
    const name = decodeURIComponent(url.pathname);
    const file = path.resolve(renderer, '.' + name);
    const type = rendererMime[path.extname(file)];
    if (url.hostname !== 'app' || !inside(renderer, file) || !type || (name !== '/index.html' && !name.startsWith('/assets/'))) {
      return new Response(null, { status: 404 });
    }
    const data = request.method === 'HEAD' ? null : new Uint8Array(await readFile(file));
    return new Response(data, { headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

function knownEngine(engine: Engine): Engine {
  if (engine !== 'codex' && engine !== 'opencode') throw new Error('AI engine không hợp lệ.');
  return engine;
}

async function openPath(target: string): Promise<void> {
  const error = await shell.openPath(target);
  if (error) throw new Error(error);
}

async function openWeb(target: string): Promise<void> {
  const message = 'Liên kết phải dùng HTTPS hoặc HTTP trên máy này.';
  let url: URL;
  try { url = new URL(target); } catch { throw new Error(message); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password) {
    throw new Error(message);
  }
  await shell.openExternal(url.href);
}

async function openTerminal(executable: string, args: string[], cwd: string): Promise<void> {
  if (hiddenTest) throw new Error('Hồ sơ kiểm thử dùng lượt đăng nhập mô phỏng.');
  const command = "$ErrorActionPreference='Stop'; $argv=@(ConvertFrom-Json -InputObject $env:AI_OFFICE_LOGIN_ARGS); " +
    'if ($argv.Count) { Start-Process -FilePath $env:AI_OFFICE_LOGIN_EXE -ArgumentList $argv -WindowStyle Normal } ' +
    'else { Start-Process -FilePath $env:AI_OFFICE_LOGIN_EXE -WindowStyle Normal }';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    cwd, windowsHide: true, stdio: 'ignore', env: { ...process.env, AI_OFFICE_LOGIN_EXE: executable, AI_OFFICE_LOGIN_ARGS: JSON.stringify(args) },
  });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error('Không mở được terminal cho kết nối.');
}

let window: BrowserWindow | null = null;
let shuttingDown = false;
let dispose: (() => void) | undefined;

function createWindow(): BrowserWindow {
  const view = new BrowserWindow({
    title: 'AI Office', width: 1320, height: 850, minWidth: 680, minHeight: 440, show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#111827' : '#F7F8FB',
    webPreferences: { preload: path.join(source, 'preload.cjs'), contextIsolation: true,
      sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: !hiddenTest },
  });
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  view.webContents.on('will-navigate', event => event.preventDefault());
  view.webContents.on('will-prevent-unload', event => {
    const decision = dialog.showMessageBoxSync(view, {
      type: 'warning', title: 'Thay đổi chưa lưu', message: 'Có workflow đang chỉnh sửa.',
      detail: 'Trở lại ứng dụng để lưu các thay đổi trước khi đóng.',
      buttons: ['Tiếp tục chỉnh sửa', 'Bỏ chỉnh sửa và đóng'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (decision === 1) event.preventDefault();
  });
  if (!hiddenTest) view.on('ready-to-show', () => view.show());
  view.on('closed', () => { if (window === view) window = null; });
  void view.loadURL(rendererUrl).catch(error => {
    if (hiddenTest) process.stderr.write(String(error) + '\n');
    else dialog.showErrorBox('Không mở được AI Office', String(error));
  });
  window = view;
  return view;
}

async function initialize(): Promise<void> {
  const data = app.getPath('userData');
  await mkdir(data, { recursive: true });
  const store = new Store(path.join(data, 'office.sqlite'));
  const media = new Media();
  protocol.handle(appScheme, readRenderer);
  protocol.handle(mediaScheme, request => media.respond(request, rendererOrigin));
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  nativeTheme.themeSource = store.theme();
  Menu.setApplicationMenu(null);
  let sendTimer: NodeJS.Timeout | undefined;
  let fullUpdate = false;
  const changedRuns = new Map<string, WorkflowRun>();
  const changed = (run?: WorkflowRun) => {
    if (shuttingDown) return;
    if (run) changedRuns.set(run.id, run);
    else fullUpdate = true;
    if (sendTimer) return;
    sendTimer = setTimeout(() => {
      sendTimer = undefined;
      if (window && !window.webContents.isDestroyed()) {
        if (fullUpdate) window.webContents.send('office:changed', snapshot());
        else if (changedRuns.size) window.webContents.send('office:runs-changed', [...changedRuns.values()]);
      }
      fullUpdate = false;
      changedRuns.clear();
    }, 45);
  };
  const projects = new Projects(store, overridePath('AI_OFFICE_PROJECTS_DIR') ??
    path.join(app.getPath('documents'), 'AI Office Projects'),
  overridePath('AI_OFFICE_BRAIN_DIR') ?? path.join(app.getPath('downloads'), "Khoa'sBrain"), changed);
  for (const tool of [...brainTools, envatoTool]) {
    const old = store.tool(tool.id);
    store.saveTool({ ...tool, status: old?.status ?? tool.status, detail: old?.detail ?? tool.detail });
  }
  const engines = new EngineHub(store, data, changed, openWeb);
  const connections = new AiHub(store, engines, data, changed, {
    openWeb, openTerminal,
    seal: value => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows chưa sẵn sàng lưu khóa kết nối.');
      return safeStorage.encryptString(value).toString('base64');
    },
    unseal: value => safeStorage.decryptString(Buffer.from(value, 'base64')),
  });
  const tools = new ToolHub(store, path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'assets'), changed);
  const agent = (ctx: Parameters<AiHub['execute']>[0]) => connections.execute(ctx);
  const runner = new Runner(store, ctx => reviewStep(ctx, agent, ctx.step.kind === 'agent' ? agent
    : ctx.step.config.toolId === envatoTool.id ? searchEnvato : tool => tools.execute(tool)), changed);

  function snapshot(): AppState {
    return { workspaces: store.workspaces(), runs: store.runs(), tools: store.tools(),
      engines: { codex: engines.profile('codex'), opencode: engines.profile('opencode') },
      connections: connections.list(),
      permissions: runner.permissions(), theme: store.theme(),
      effectiveTheme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light', defaultBrainRoot: projects.defaultBrain };
  }

  function parent(): BrowserWindow {
    if (!window || window.isDestroyed()) throw new Error('Cửa sổ AI Office đã đóng.');
    return window;
  }

  function artifact(runId: string, stepId: string, portId: string): Artifact {
    const output = store.run(runId)?.steps[stepId]?.outputs;
    const value = output && Object.hasOwn(output, portId) ? output[portId] : undefined;
    if (!value) throw new Error('Kết quả đã thay đổi. Mở lại bước để xem.');
    return value;
  }

  nativeTheme.on('updated', changed);
  const actions: Omit<DesktopApi, 'subscribe' | 'subscribeRuns'> = {
    async snapshot() { return snapshot(); },
    async pickPath(kind) {
      if (!['file', 'folder', 'exe'].includes(kind)) throw new Error('Loại đường dẫn không hợp lệ.');
      const result = await dialog.showOpenDialog(parent(), { title: kind === 'folder' ? 'Chọn thư mục' : 'Chọn tệp',
        properties: kind === 'folder' ? ['openDirectory', 'createDirectory'] : ['openFile'],
        filters: kind === 'exe' ? [{ name: 'Chương trình Windows', extensions: ['exe'] }] : undefined });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    async createWorkspace(input) { return projects.create(input); },
    async openWorkspace() {
      const result = await dialog.showOpenDialog(parent(), { title: 'Mở thư mục dự án', properties: ['openDirectory'] });
      return result.canceled || !result.filePaths[0] ? null : projects.open(result.filePaths[0]);
    },
    async saveWorkflow(id, workflow, expectedRevision) { return projects.save(id, workflow, expectedRevision); },
    async importWorkflow(id) {
      const workspace = projects.get(id);
      const result = await dialog.showOpenDialog(parent(), { title: 'Nhập workflow AI Office', defaultPath: workspace.root,
        properties: ['openFile'], filters: [{ name: 'Workflow JSON', extensions: ['json'] }] });
      if (result.canceled || !result.filePaths[0]) return false;
      await projects.import(id, result.filePaths[0], workspace.revision);
      return true;
    },
    async exportWorkflow(id) {
      const workspace = projects.get(id);
      const result = await dialog.showSaveDialog(parent(), { title: 'Xuất workflow AI Office',
        defaultPath: path.join(workspace.root, 'workflow.json'), filters: [{ name: 'Workflow JSON', extensions: ['json'] }] });
      if (result.canceled || !result.filePath) return false;
      if (path.basename(result.filePath).toLowerCase() === 'workspace.json') {
        const folder = path.dirname(result.filePath);
        const resolved = await realpath(folder).catch(() => folder);
        if ([folder, resolved].some(directory => path.basename(directory).toLowerCase() === '.ai-office')) {
          throw new Error('Chọn tệp xuất khác với .ai-office/workspace.json của dự án.');
        }
      }
      const current = await projects.sync(id);
      await writeJson(result.filePath, current.workflow);
      return true;
    },
    async setTheme(mode: ThemeMode) {
      if (!['system', 'light', 'dark'].includes(mode)) throw new Error('Giao diện không hợp lệ.');
      store.saveTheme(mode);
      nativeTheme.themeSource = mode;
      changed();
    },
    async startRun(id, expectedRevision, input) {
      const requestedRevision = expectedRevision ?? projects.get(id).revision;
      const workspace = await projects.sync(id);
      if (workspace.revision !== requestedRevision) {
        throw new Error('Workflow có bản mới trên đĩa. Xem lại sơ đồ trước khi chạy.');
      }
      if (!input) return runner.start(id);
      if (workspace.template !== 'brain') throw new Error('Chế độ tạo video dùng cho dự án Khoa’sBrain.');
      const episode = episodeFrom(input);
      const { voice: chosenVoice, sources, installCapCut, language, voiceId, stockFolder, music } = episode;
      if (sources === 'automatic' && !stockFolder) {
        const episodes = path.join(workspace.root, '.ai-office', 'episodes');
        if (!inside(workspace.root, await realpath(path.dirname(episodes)))) throw new Error('Thư mục dữ liệu video nằm ngoài dự án.');
        await mkdir(episodes, { recursive: true });
        const resolved = await realpath(episodes);
        if (!inside(workspace.root, resolved)) throw new Error('Thư mục dữ liệu video nằm ngoài dự án.');
        episode.stockFolder = path.join(resolved, episode.id, 'sources');
      }
      const voice = connections.list().find(item => item.id === 'voicestudio');
      const flow = episodeWorkflow(workspace, episode, voice ? { url: voice.target, voiceId: voice.defaultModel } : undefined);
      if (sources === 'automatic' && !stockFolder && episode.stockFolder) await mkdir(episode.stockFolder, { recursive: true });
      const runId = runner.start(id, { episode, workflow: flow });
      await projects.saveEpisodeDefaults(id, { voice: chosenVoice, sources, installCapCut, language, voiceId, stockFolder, music }, requestedRevision)
        .catch(error => process.stderr.write('Episode defaults: ' + String(error) + '\n'));
      return runId;
    },
    async checkEpisode(id, input) {
      const workspace = projects.get(id);
      const episode = episodeFrom(input);
      const providers = episode.mode === 'topic' ? ['codex', 'claude', episode.voice] : [];
      const list = connections.list();
      const checks: RunCheck[] = providers.map(connectionId => {
        const item = list.find(entry => entry.id === connectionId)!;
        const passed = item.test?.status === 'passed' && (connectionId !== 'voicestudio' || !episode.voiceId || item.test.model === episode.voiceId);
        return { id: connectionId, name: item.name, connectionId, status: passed ? 'ready' : 'action',
          detail: passed ? item.test!.detail : item.kind === 'muse' ? 'Mở Muse để kết nối và chuẩn bị nhận kết quả theo bài.' : item.detail + ' Chạy thử trong Quản lý AI.' };
      });
      const disk = await statfs(workspace.root).catch(() => null);
      if (disk) {
        const space = disk.bavail * disk.bsize / 1024 ** 3;
        checks.push({ id: 'disk', name: 'Ổ lưu dự án', status: space < 2 ? 'warning' : 'ready',
          detail: 'Còn ' + space.toFixed(1) + ' GB để lưu tư liệu và bản dựng.' });
      }
      if (workspace.brainRoot) {
        const readiness = await checkBrain(episode.installCapCut ? 'brain-install' : 'brain-draft', workspace.brainRoot);
        checks.push({ id: 'capcut', name: episode.installCapCut ? 'Cài CapCut' : 'Bản xem trước',
          status: readiness.status === 'ready' ? 'ready' : 'warning', detail: readiness.detail });
      }
      return checks;
    },
    async saveReferences(id, draft, version) { await projects.saveReferences(id, draft, version); },
    async cancelRun(id) { runner.cancel(id); },
    async retryStep(id, step) { runner.retry(id, step); },
    async confirmRemoteNotReceived(id, step, attempt) { runner.confirmRemoteNotReceived(id, step, attempt); },
    async restoreRemoteResult(id, step, attempt) { runner.restoreRemoteResult(id, step, attempt); },
    async submitInput(id, step, values) { await runner.submit(id, step, values); },
    async decide(id, step, attempt, decision, note) {
      if ((decision !== 'approve' && decision !== 'revise') || (note !== undefined && typeof note !== 'string')) {
        throw new Error('Lựa chọn duyệt không hợp lệ.');
      }
      await runner.decide(id, step, attempt, decision, note?.slice(0, 12000));
    },
    async sendAgentMessage(id, step, text) { runner.send(id, step, text); },
    async respondPermission(id, allow) {
      if (typeof allow !== 'boolean') throw new Error('Lựa chọn quyền không hợp lệ.');
      runner.respond(id, allow);
    },
    async configureEngine(engine, executable) { await engines.configure(knownEngine(engine), executable); },
    async checkEngine(engine) { await engines.check(knownEngine(engine)); },
    async loginEngine(engine) { await engines.signIn(knownEngine(engine)); },
    async cancelCodexLogin() { await engines.cancelCodexLogin(); },
    async saveConnection(input) { return connections.save(input); },
    async removeConnection(id) { connections.remove(id); },
    async checkConnection(id) { return connections.check(id); },
    async testConnection(id) { return connections.test(id); },
    async loginConnection(id) { await connections.login(id); },
    async setupConnection(id) { await connections.setup(id); },
    async saveTool(profile) { tools.save(profile); },
    async checkTool(id) {
      const brainRoot = store.workspaces().find(workspace => workspace.template === 'brain')?.brainRoot ?? projects.defaultBrain;
      await tools.check(id, brainRoot);
    },
    async previewArtifact(runId, stepId, portId) { return media.preview(artifact(runId, stepId, portId)); },
    async openEnvatoLink(runId, target) {
      const url = typeof target === 'string' && envatoLink(target);
      if (!url || store.run(runId)?.episode?.sources !== 'envato') throw new Error('Liên kết Envato này không thuộc lượt chạy.');
      const value = artifact(runId, 'envato-search', 'envatoCandidates');
      if (value.type !== 'file' || (await stat(value.value)).size > 2_000_000
        || !(await readFile(value.value, 'utf8')).includes('](' + url.href + ')')) throw new Error('Không tìm thấy liên kết trong phiếu Envato.');
      await openWeb(url.href);
    },
    async openArtifact(runId, stepId, portId) {
      const value = artifact(runId, stepId, portId);
      if (value.type !== 'file' && value.type !== 'folder') throw new Error('Kết quả này là nội dung văn bản.');
      const file = await realpath(value.value);
      if (path.relative(file, value.value)) throw new Error('Đường dẫn kết quả đã thay đổi.');
      if (value.type === 'folder' || regularFiles.has(path.extname(file).toLowerCase())) await openPath(file);
      else shell.showItemInFolder(file);
    },
    async openWorkspaceFolder(id) { await openPath(projects.get(id).root); },
    async openManual(id, stepId) {
      const run = store.run(id);
      const step = run?.workflow.steps.find(entry => entry.id === stepId);
      const target = step?.config.url?.trim();
      if (step?.kind !== 'manual' || !target || run?.steps[stepId]?.status !== 'input') throw new Error('Bước thao tác tay này không có liên kết đang chờ.');
      if (!path.isAbsolute(target)) return openWeb(target);
      const file = await realpath(target);
      if (!/\.exe$/i.test(file) || !(await stat(file)).isFile()) throw new Error('Chọn đường dẫn tới chương trình .exe.');
      await openPath(file);
    },
  };

  for (const [method, handler] of Object.entries(actions)) {
    ipcMain.handle('office:' + method, async (event, ...args) => {
      if (shuttingDown || !window || event.sender !== window.webContents
          || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== rendererUrl) {
        throw new Error('Cửa sổ không có quyền truy cập AI Office.');
      }
      return await Reflect.apply(handler, null, args);
    });
  }
  dispose = () => {
    clearTimeout(sendTimer);
    nativeTheme.removeListener('updated', changed);
    runner.close();
    connections.close();
    store.close();
  };
  runner.recover();
  createWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window || hiddenTest) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { shuttingDown = true; dispose?.(); });
  void app.whenReady().then(initialize).catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    if (hiddenTest) process.stderr.write(message + '\n');
    else dialog.showErrorBox('Không khởi động được AI Office', message);
    app.quit();
  });
}
