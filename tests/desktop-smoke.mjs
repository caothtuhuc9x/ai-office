import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packaged = process.env.AI_OFFICE_PACKAGED;
const screenshotDir = process.env.AI_OFFICE_SCREENSHOTS ?? path.join(repo, 'test-results');
const sandbox = await mkdtemp(path.join(os.tmpdir(), 'ai-office-desktop-'));
await mkdir(screenshotDir, { recursive: true });
const inputFile = path.join(sandbox, 'input.wav');
const replacement = path.join(sandbox, 'replacement.wav');

function wave(hertz) {
  const rate = 16000;
  const size = rate * 2 * 2;
  const output = Buffer.alloc(44 + size);
  output.write('RIFF', 0);
  output.writeUInt32LE(output.length - 8, 4);
  output.write('WAVEfmt ', 8);
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(rate, 24);
  output.writeUInt32LE(rate * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write('data', 36);
  output.writeUInt32LE(size, 40);
  for (let i = 0; i < size / 2; i++) output.writeInt16LE(Math.trunc(Math.sin(i * hertz * 2 * Math.PI / rate) * 800), 44 + i * 2);
  return output;
}

await writeFile(inputFile, wave(440));
await writeFile(replacement, wave(330));
const seenMcp = [];
const mcp = http.createServer(async (request, response) => {
  if (request.method !== 'POST') { response.writeHead(405).end(); return; }
  let body = '';
  for await (const chunk of request) body += chunk;
  const { id, method, params } = JSON.parse(body);
  seenMcp.push(method);
  const results = {
    initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Local fixture', version: '1.0.0' } },
    'tools/list': { tools: [{ name: 'annotate', description: 'Add a status annotation', inputSchema: { type: 'object' } }] },
    'tools/call': { content: [{ type: 'text', text: 'Đã nhận' }], structuredContent: { outputs: { summary: { received: params?.arguments?.topic } } } },
  };
  if (id === undefined) { response.writeHead(202).end(); return; }
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
});
await new Promise(resolve => mcp.listen(0, '127.0.0.1', resolve));

const environment = {
  ...process.env,
  AI_OFFICE_DATA_DIR: path.join(sandbox, 'app-data'),
  AI_OFFICE_PROJECTS_DIR: path.join(sandbox, 'projects'),
  AI_OFFICE_TEST_HIDDEN: '1',
};
delete environment.ELECTRON_RUN_AS_NODE;

let app;
let page;
const browserErrors = [];
async function boot(compressed = false) {
  app = await electron.launch({
    executablePath: packaged || require('electron'),
    args: [...(packaged ? [] : [repo]), ...(compressed ? ['--force-device-scale-factor=1.5'] : [])],
    cwd: repo, env: environment, timeout: 25000,
  });
  page = await app.firstWindow();
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => browserErrors.push(error.message));
  await page.getByRole('button', { name: 'Trang chủ AI Office' }).waitFor();
  await app.evaluate(({ BrowserWindow }, small) => {
    BrowserWindow.getAllWindows()[0].setContentSize(small ? 850 : 1280, small ? 475 : 720);
  }, compressed);
  await app.evaluate(({ dialog, shell }) => {
    dialog.showMessageBoxSync = () => 1;
    shell.openExternal = async () => { throw new Error('This desktop suite uses local fixtures only.'); };
  });
}

async function waitFor(read, predicate, description, ms = 12000) {
  const deadline = Date.now() + ms;
  let observation;
  while (Date.now() < deadline) {
    observation = await read();
    if (predicate(observation)) return observation;
    await pause(80);
  }
  throw new Error(description + ': ' + JSON.stringify(observation));
}

const getState = () => page.evaluate(() => window.office.snapshot());
const theme = mode => page.getByRole('combobox', { name: 'Chế độ giao diện' }).selectOption(mode);
const themeReady = mode => page.waitForFunction(theme => document.documentElement.dataset.theme === theme, mode);
const snapshotRun = (id, expected) => waitFor(async () => (await getState()).runs.find(run => run.id === id), expected, 'Trạng thái lượt chạy ' + id);
async function photo(name) {
  const png = await app.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const snapshot = await window.capturePage(undefined, { stayHidden: true });
    if (window.isVisible() || snapshot.isEmpty()) throw new Error('Expected a captured image from a hidden window.');
    return snapshot.toPNG().toString('base64');
  });
  await writeFile(path.join(screenshotDir, name), Buffer.from(png, 'base64'));
}
const sidebarProject = name => page.getByRole('navigation', { name: 'Dự án', exact: true }).getByRole('button', { name, exact: true });
const chung = () => page.getByRole('navigation', { name: 'Điều hướng ứng dụng' }).getByRole('button', { name: /^Chung(?:\s|$)/ });

async function createProject(name) {
  await page.locator('.rail-heading').getByRole('button', { name: 'Tạo dự án', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Tạo dự án' });
  await form.getByLabel('Tên dự án').fill(name);
  await form.getByRole('button', { name: 'Tạo dự án', exact: true }).click();
  await page.locator('.top-title').getByRole('heading', { name, exact: true }).waitFor();
  return (await getState()).workspaces.find(workspace => workspace.name === name);
}

const p = (id, label, type = 'text') => ({ id, label, type });
const point = (x, y, id, kind, label, inputs, outputs, config = {}) => ({
  id, kind, label, inputs, outputs, config, position: { x, y }, description: '',
});
const link = (source, sourcePort, target, targetPort = sourcePort) => ({ id: source + '-' + target + '-' + sourcePort, source, sourcePort, target, targetPort });

try {
  await boot();
  await page.getByRole('heading', { name: 'Chào mừng đến AI Office' }).waitFor();
  await theme('light');
  await themeReady('light');
  await photo('ai-office-light.png');
  const first = await createProject('Quy trình bàn phím');
  await page.getByRole('button', { name: 'Sơ đồ', exact: true }).click();
  const add = label => page.locator('.graph-palette').getByRole('button', { name: label, exact: true }).press('Enter');
  await add('Đầu vào');
  await add('Duyệt');
  await add('Đầu ra');
  assert.equal(await page.locator('.react-flow__node').count(), 3);
  await page.getByText('Nối bằng biểu mẫu', { exact: true }).press('Enter');
  const source = page.getByLabel('Cổng ra', { exact: true });
  const target = page.getByLabel('Cổng vào', { exact: true });
  await source.selectOption({ label: 'Đầu vào / Đầu ra (Văn bản)' });
  await target.selectOption({ label: 'Duyệt / Đầu vào (Văn bản)' });
  await page.getByRole('button', { name: 'Tạo dây nối' }).press('Enter');
  await source.selectOption({ label: 'Duyệt / Đầu ra (Văn bản)' });
  await target.selectOption({ label: 'Đầu ra / Đầu vào (Văn bản)' });
  await page.getByRole('button', { name: 'Tạo dây nối' }).press('Enter');
  await page.keyboard.press('Control+s');
  await page.getByText('Đã lưu workflow.', { exact: true }).waitFor();
  const saved = (await getState()).workspaces.find(workspace => workspace.id === first.id);
  assert.equal(saved.workflow.wires.length, 2);
  const inputStep = saved.workflow.steps.find(step => step.kind === 'input');
  const graphNode = page.locator(`.react-flow__node[data-id="${inputStep.id}"]`);
  const heading = graphNode.locator('.flow-node-heading');
  await heading.hover();
  const nodeBounds = await heading.boundingBox();
  assert.ok(nodeBounds);
  await page.mouse.down();
  await page.mouse.move(nodeBounds.x + nodeBounds.width / 2 + 65, nodeBounds.y + nodeBounds.height / 2 + 15, { steps: 6 });
  await page.mouse.up();
  await page.getByText('Chưa lưu', { exact: true }).waitFor();
  await page.keyboard.press('Control+s');
  const changed = await waitFor(async () => (await getState()).workspaces.find(workspace => workspace.id === first.id),
    workspace => workspace.revision > saved.revision, 'Lưu vị trí kéo thả');
  const moved = changed.workflow;
  assert.notDeepEqual(moved.steps.find(step => step.id === inputStep.id).position, inputStep.position);
  await page.getByRole('button', { name: 'Chạy workflow', exact: true }).click();
  await page.getByRole('heading', { name: 'Cung cấp đầu vào' }).waitFor();
  await page.locator('.run-detail').getByLabel(/Đầu ra/).fill('Văn bản cho dự án một');
  await page.getByRole('button', { name: 'Gửi và tiếp tục' }).press('Enter');
  const firstRun = await waitFor(async () => (await getState()).runs.find(run => run.workspaceId === first.id),
    run => run && Object.values(run.steps).some(step => step.status === 'approval'), 'Luồng bàn phím chờ duyệt');

  const second = await createProject('Chuyển tệp và MCP');
  const audio = p('audio', 'Tệp mẫu WAV', 'file');
  const json = p('summary', 'Xác nhận MCP', 'json');
  const commandProfile = { id: 'fixture-copy', kind: 'cli', name: 'Sao âm thanh', description: 'Sao tệp mẫu trong lượt chạy',
    executable: process.execPath, args: ['-e', "require('node:fs').copyFileSync(process.argv[1], 'copied.wav')", '{inputs.audio}'],
    outputs: { audio: 'copied.wav' } };
  const mcpProfile = { id: 'fixture-mcp', kind: 'mcp', name: 'MCP nội bộ', description: 'Phản hồi JSON',
    mcpUrl: 'http://127.0.0.1:' + mcp.address().port + '/mcp', mcpTool: 'annotate', mcpArguments: { topic: '{inputs.topic}' } };
  const workflow = {
    schemaVersion: 1, name: 'Luồng kiểm truyền tệp và MCP',
    steps: [
      point(0, 20, 'receive', 'input', 'Nhập âm thanh', [], [audio]),
      point(270, 20, 'copy', 'tool', 'Sao tệp bằng Node', [audio], [audio], { toolId: commandProfile.id }),
      point(270, 250, 'echo', 'tool', 'Gọi MCP', [p('topic', 'Chủ đề')], [json], { toolId: mcpProfile.id, values: { topic: 'Nội dung gửi qua MCP' } }),
      point(540, 20, 'review', 'approval', 'Duyệt âm thanh', [audio, json], [audio, json], { reviseStepId: 'receive', requiredPreviews: ['audio'] }),
      point(810, 20, 'done', 'output', 'Bàn giao tệp', [audio, json], [audio, json]),
    ],
    wires: [link('receive', 'audio', 'copy'), link('copy', 'audio', 'review'), link('echo', 'summary', 'review'), link('review', 'audio', 'done'), link('review', 'summary', 'done')],
  };

  const secondRun = await page.evaluate(async ({ second, commandProfile, mcpProfile, workflow }) => {
    await window.office.saveTool(commandProfile);
    await window.office.saveTool(mcpProfile);
    await window.office.checkTool(commandProfile.id);
    await window.office.checkTool(mcpProfile.id);
    const issues = await window.office.saveWorkflow(second.id, workflow);
    if (issues.length) throw new Error(JSON.stringify(issues));
    return window.office.startRun(second.id);
  }, { second, commandProfile, mcpProfile, workflow });
  await snapshotRun(secondRun, run => run?.steps.receive.status === 'input');
  await page.evaluate(({ secondRun, inputFile }) => window.office.submitInput(secondRun, 'receive', { audio: inputFile }), { secondRun, inputFile });
  const pending = await snapshotRun(secondRun, run => run?.steps.review.status === 'approval');
  assert.equal(pending.steps.done.status, 'pending');
  assert.deepEqual(JSON.parse(pending.steps.echo.outputs.summary.value), { received: 'Nội dung gửi qua MCP' });
  assert.ok(seenMcp.includes('tools/list') && seenMcp.includes('tools/call'));
  assert.ok((await getState()).tools.filter(tool => tool.id.startsWith('fixture-')).every(tool => tool.status === 'ready'));

  await chung().click();
  await page.getByRole('button', { name: /Duyệt âm thanh.*Chuyển tệp và MCP/ }).click();
  await page.locator('.review-detail audio').waitFor();
  await page.waitForFunction(() => {
    const audio = document.querySelector('.review-detail audio');
    return audio?.readyState >= 1 && audio.duration === 2;
  });
  const position = await page.locator('.review-detail audio').evaluate(async audio => {
    audio.currentTime = 1.35;
    await new Promise(resolve => audio.addEventListener('seeked', resolve, { once: true }));
    return audio.currentTime;
  });
  assert.ok(Math.abs(position - 1.35) < 0.05);
  await theme('dark');
  await themeReady('dark');
  await photo('ai-office-dark-review.png');
  await page.getByLabel(/Góp ý gửi lại/).fill('Đổi sang bản âm thanh khác');
  await page.getByRole('button', { name: 'Yêu cầu chỉnh sửa' }).click();
  const changedInput = await snapshotRun(secondRun, run => run?.steps.receive.status === 'input');
  assert.equal(changedInput.steps.review.status, 'pending');
  await page.evaluate(({ secondRun, replacement }) => window.office.submitInput(secondRun, 'receive', { audio: replacement }), { secondRun, replacement });
  const updated = await snapshotRun(secondRun, run => run?.steps.review.status === 'approval');
  assert.ok(updated.steps.review.attempt > pending.steps.review.attempt);
  await assert.rejects(page.evaluate(({ secondRun, old }) => window.office.decide(secondRun, 'review', old, 'approve'),
    { secondRun, old: pending.steps.review.attempt }), /hết hiệu lực/);
  await page.getByRole('button', { name: /Duyệt âm thanh.*Chuyển tệp và MCP/ }).click();
  await page.getByRole('button', { name: 'Duyệt và tiếp tục' }).click();
  const completed = await snapshotRun(secondRun, run => run?.status === 'done');
  assert.deepEqual(await readFile(completed.steps.done.outputs.audio.value), await readFile(replacement));
  assert.deepEqual(await readFile(pending.steps.copy.outputs.audio.value), await readFile(inputFile));
  assert.equal((await getState()).runs.find(run => run.id === firstRun.id).status, 'waiting');
  await sidebarProject('Quy trình bàn phím').click();
  await page.getByRole('button', { name: 'Duyệt kết quả', exact: true }).click();
  await page.getByRole('button', { name: 'Duyệt và tiếp tục' }).click();
  await snapshotRun(firstRun.id, run => run?.status === 'done');

  await app.evaluate(({ dialog }, exportFile) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile });
    dialog.showOpenDialog = async options => ({ canceled: false, filePaths: [exportFile] });
  }, path.join(sandbox, 'workflow-export.json'));
  assert.equal(await page.evaluate(id => window.office.exportWorkflow(id), first.id), true);
  assert.deepEqual(JSON.parse(await readFile(path.join(sandbox, 'workflow-export.json'), 'utf8')), moved);
  assert.equal(await page.evaluate(id => window.office.importWorkflow(id), first.id), true);

  const slow = { ...commandProfile, id: 'fixture-slow', name: 'Tác vụ có thể gián đoạn', args: ['-e', 'setTimeout(() => {}, 60000)'], outputs: {} };
  const quick = { ...slow, args: ['-e', "console.log('Đã khôi phục')"], outputs: { text: '{stdout}' } };
  const interruption = await page.evaluate(async ({ slow, id, workflow }) => {
    await window.office.saveTool(slow);
    const issues = await window.office.saveWorkflow(id, workflow);
    if (issues.length) throw new Error(JSON.stringify(issues));
    return window.office.startRun(id);
  }, { slow, id: first.id,
    workflow: { schemaVersion: 1, name: 'Kiểm tra gián đoạn', steps: [point(0, 0, 'slow', 'tool', 'Tác vụ nền', [], [p('text', 'Kết quả')], { toolId: slow.id })], wires: [] } });
  await snapshotRun(interruption, run => run?.steps.slow.status === 'running');
  await pause(300);
  await app.close();
  app = undefined;

  await boot(true);
  assert.equal((await getState()).theme, 'dark');
  await themeReady('dark');
  const interrupted = await snapshotRun(interruption, run => run?.steps.slow.status === 'interrupted');
  assert.equal(interrupted.steps.slow.attempt, 1);
  await sidebarProject('Quy trình bàn phím').click();
  await page.getByRole('button', { name: 'Sơ đồ', exact: true }).click();
  await page.locator('.react-flow__node').click();
  const closeDrawer = page.getByRole('button', { name: 'Đóng thuộc tính' });
  await closeDrawer.waitFor();
  assert.ok(await page.evaluate(() => innerWidth < 950));
  await photo('ai-office-compact-150.png');
  await closeDrawer.click();
  await closeDrawer.waitFor({ state: 'hidden' });
  await page.evaluate(profile => window.office.saveTool(profile), quick);
  await page.getByRole('button', { name: 'Tổng quan', exact: true }).click();
  await page.getByRole('button', { name: 'Chạy lại bước' }).click();
  const recovered = await snapshotRun(interruption, run => run?.status === 'done');
  assert.equal(recovered.steps.slow.attempt, 2);
  assert.equal(recovered.steps.slow.outputs.text.value, 'Đã khôi phục');
  await theme('system');
  assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'system');
  assert.equal((await getState()).theme, 'system');
  const themeStatus = await app.evaluate(({ nativeTheme }) => ({ mode: nativeTheme.themeSource, effective: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' }));
  assert.equal((await getState()).effectiveTheme, themeStatus.effective);

  const brainEvidence = process.env.AI_OFFICE_BRAIN_EVIDENCE;
  if (brainEvidence) {
    const brainRoot = environment.AI_OFFICE_BRAIN_DIR;
    const voice = environment.AI_OFFICE_BRAIN_SAMPLE_WAV;
    assert.ok(brainRoot && path.isAbsolute(brainRoot), 'Đặt AI_OFFICE_BRAIN_DIR tới thư mục Khoa’sBrain.');
    assert.ok(voice && path.isAbsolute(voice), 'Đặt AI_OFFICE_BRAIN_SAMPLE_WAV tới WAV kiểm thử.');
    const brainInput = { voice, srt: path.join(brainEvidence, 'ready.srt'), script: voice.replace(/wav$/, 'txt') };
    const brainId = await page.evaluate(async brainRoot => {
      const workspaceId = await window.office.createWorkspace({ name: 'Khoa’sBrain · Kiểm thử preview', root: '', template: 'brain', brainRoot });
      return window.office.startRun(workspaceId);
    }, brainRoot);
    const reach = (id, status) => waitFor(async () => {
      const run = (await getState()).runs.find(run => run.id === brainId);
      const step = run.steps[id];
      if (['failed', 'blocked', 'interrupted'].includes(step.status)) throw new Error(id + ': ' + step.message);
      return step;
    }, step => step.status === status, 'Brain · ' + id + ' → ' + status, 150000);
    const submit = (step, values) => page.evaluate(({ brainId, step, values }) => window.office.submitInput(brainId, step, values), { brainId, step, values });
    await reach('voice-input', 'input');
    await submit('voice-input', brainInput);
    const approval = await reach('review-content', 'approval');
    await page.evaluate(({ brainId, attempt }) => window.office.decide(brainId, 'review-content', attempt, 'approve'), { brainId, attempt: approval.attempt });
    await reach('muse', 'input');
    await reach('envato', 'input');
    await submit('muse', {});
    await submit('envato', { music: path.join(brainEvidence, 'fixture-music.wav') });
    await reach('review-source', 'approval');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1080, 650));
    await theme('dark');
    await themeReady('dark');
    await chung().click();
    await page.getByRole('button', { name: /Duyệt nguồn và infographic/ }).click();
    const video = page.locator('.review-detail video');
    await video.waitFor();
    await page.waitForFunction(() => {
      const video = document.querySelector('.review-detail video');
      return video?.readyState >= 2 && video.videoWidth === 1920 && video.videoHeight === 1080;
    });
    await video.evaluate(node => { node.currentTime = 2.3; });
    await page.waitForFunction(() => {
      const node = document.querySelector('.review-detail video');
      return !node?.seeking && Math.abs(node?.currentTime - 2.3) < 0.02;
    });
    const timing = await video.evaluate(node => ({ duration: node.duration, position: node.currentTime }));
    assert.ok(timing.duration > 4.7 && timing.duration < 4.8 && Math.abs(timing.position - 2.3) < 0.02);
    await video.scrollIntoViewIfNeeded();
    await page.mouse.move(130, 108);
    await pause(800);
    await photo('ai-office-brain-preview.png');
    console.log('Packaged Brain preview passed: generated Canvas MP4, audited sources and seekable player.');
  }
  assert.deepEqual(browserErrors, []);
  console.log('Desktop smoke passed: keyboard graph, workspaces, files, MCP, seek, gates, export/import, restart, themes, 150% layout.');
} catch (error) {
  if (page) {
    await photo('desktop-smoke-error.png').catch(() => {});
    console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2200));
  }
  throw error;
} finally {
  if (app) await app.close().catch(() => {});
  mcp.closeAllConnections();
  await new Promise(resolve => mcp.close(resolve));
}
