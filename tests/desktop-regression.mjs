import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packaged = process.env.AI_OFFICE_PACKAGED;
const sandbox = await mkdtemp(path.join(os.tmpdir(), 'ai-office-desktop-regression-'));
const brainRoot = path.join(sandbox, 'brain');
await mkdir(path.join(brainRoot, 'workflow'), { recursive: true });
await writeFile(path.join(brainRoot, 'workflow', 'WORKFLOW.md'), '# Khoa’sBrain local desktop fixture\n', 'utf8');
const environment = {
  ...process.env,
  AI_OFFICE_DATA_DIR: path.join(sandbox, 'data'),
  AI_OFFICE_PROJECTS_DIR: path.join(sandbox, 'projects'),
  AI_OFFICE_BRAIN_DIR: brainRoot,
  AI_OFFICE_TEST_HIDDEN: '1',
};
delete environment.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({
  executablePath: packaged || require('electron'),
  args: [...(packaged ? [] : [repo]), '--disable-gpu', '--force-device-scale-factor=1.5'],
  env: environment,
  cwd: repo,
  timeout: 25000,
});
const page = await app.firstWindow();
assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
page.setDefaultTimeout(15000);
const failures = [];
const testMatch = process.env.AI_OFFICE_TEST_MATCH?.toLowerCase();
const browserErrors = [];
page.on('pageerror', error => browserErrors.push(error.message));
const snapshot = () => page.evaluate(() => window.office.snapshot());
const currentProject = async id => (await snapshot()).workspaces.find(project => project.id === id);
const enterGraph = () => page.getByRole('button', { name: 'Sơ đồ', exact: true }).click();
const workflowName = () => page.getByLabel('Tên workflow', { exact: true });
const graphButton = name => page.locator('.graph-actions').getByRole('button', { name, exact: true });
const palette = name => page.locator('.graph-palette').getByRole('button', { name, exact: true }).press('Enter');
const drawer = page.getByRole('button', { name: 'Đóng thuộc tính' });
const sidebar = page.getByRole('navigation', { name: 'Dự án', exact: true });
const officeNav = page.getByRole('navigation', { name: 'Điều hướng ứng dụng' });
const reviewDetail = page.locator('.review-detail');
const toast = page.locator('.toast');
const port = (id, label, type = 'text') => ({ id, label, type });
const step = (id, kind, label, inputs, outputs, config = {}) => ({ id, kind, label, inputs, outputs, config, description: '', position: { x: 24, y: 35 } });

async function verify(name, check) {
  if (testMatch && !name.toLowerCase().includes(testMatch)) return;
  try {
    await check();
    console.log('PASS', name);
  } catch (error) {
    failures.push(error);
    console.error('FAIL', name, error.message);
    if (!page.isClosed()) {
      for (const modal of await page.getByRole('dialog').all()) {
        if (await modal.isVisible()) await page.keyboard.press('Escape');
      }
    }
  }
}

async function until(read, accepts) {
  const deadline = Date.now() + 15000;
  let result;
  while (Date.now() < deadline) {
    result = await read();
    if (accepts(result)) return result;
    await pause(45);
  }
  throw new Error('Không thấy trạng thái mong đợi: ' + JSON.stringify(result));
}

async function createProject(name, template = 'blank') {
  await page.locator('.rail-heading').getByRole('button', { name: 'Tạo dự án', exact: true }).click();
  const form = page.getByRole('dialog', { name: 'Tạo dự án' });
  await form.getByLabel('Tên dự án').fill(name);
  if (template === 'brain') await form.getByRole('radio', { name: /Khoa.sBrain/ }).check();
  await form.getByRole('button', { name: 'Tạo dự án', exact: true }).click();
  await form.waitFor({ state: 'hidden' });
  await page.locator('.top-title').getByRole('heading', { name, exact: true }).waitFor();
  return (await snapshot()).workspaces.find(project => project.name === name);
}

async function seedApproval(workspaceId, workflow, values) {
  const runId = await page.evaluate(async ({ workspaceId, workflow }) => {
    const issues = await window.office.saveWorkflow(workspaceId, workflow);
    if (issues.length) throw new Error(issues[0].message);
    return window.office.startRun(workspaceId);
  }, { workspaceId, workflow });
  const progress = async () => (await snapshot()).runs.find(run => run.id === runId)?.steps;
  await until(progress, steps => steps?.input.status === 'input');
  await page.evaluate(({ runId, values }) => window.office.submitInput(runId, 'input', values), { runId, values });
  await until(progress, steps => steps?.review.status === 'approval');
  return runId;
}

async function dialogPaths(location) {
  await app.evaluate(({ dialog }, location) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [location] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: location });
  }, location);
}

const openProjectFolder = () => page.getByRole('button', { name: 'Mở dự án từ thư mục' }).click();
const manifestPath = project => path.join(project.root, '.ai-office', 'workspace.json');
const workspaceFromDisk = async project => JSON.parse(await readFile(manifestPath(project), 'utf8'));

try {
  await app.evaluate(({ shell }) => { shell.openExternal = async () => { throw new Error('This desktop suite uses local fixtures only.'); }; });
  await page.getByRole('button', { name: 'Trang chủ AI Office' }).waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(850, 475));
  await page.getByRole('combobox', { name: 'Chế độ giao diện' }).selectOption('dark');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');

  await verify('Ctrl+S stays inside the discard dialog', async () => {
    const project = await createProject('Kiểm tra phím lưu');
    await enterGraph();
    await palette('Đầu vào');
    await workflowName().fill('Nháp phải bỏ');
    await graphButton('Bỏ chỉnh sửa').click();
    const confirm = page.getByRole('dialog', { name: 'Bỏ chỉnh sửa workflow?' });
    await confirm.waitFor();
    await page.keyboard.press('Control+s');
    await confirm.getByRole('button', { name: 'Bỏ chỉnh sửa', exact: true }).click();
    await workflowName().evaluate(node => node.focus());
    assert.equal(await workflowName().inputValue(), 'Workflow mới');
    assert.equal((await currentProject(project.id)).revision, project.revision);
    assert.equal((await workspaceFromDisk(project)).revision, project.revision);
  });

  await verify('closing the discard dialog restores keyboard focus to its trigger', async () => {
    await createProject('Tiêu điểm sau hộp thoại');
    await enterGraph();
    await workflowName().fill('Nháp vẫn còn khi bấm Escape');
    const trigger = graphButton('Bỏ chỉnh sửa');
    const confirm = page.getByRole('dialog', { name: 'Bỏ chỉnh sửa workflow?' });
    await trigger.press('Enter');
    await confirm.waitFor();
    for (let turn = 0; turn < 4; turn++) {
      await page.keyboard.press('Tab');
      assert.equal(await confirm.evaluate(dialog => dialog.contains(document.activeElement)), true);
    }
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate(button => button === document.activeElement), true);
    assert.equal(await workflowName().inputValue(), 'Nháp vẫn còn khi bấm Escape');
    await page.keyboard.press('Enter');
    await confirm.getByRole('button', { name: 'Giữ chỉnh sửa', exact: true }).click();
    await confirm.waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate(button => button === document.activeElement), true);
  });

  await verify('switching projects and themes keeps workflow drafts separate', async () => {
    const first = await createProject('Nháp dự án A');
    const second = await createProject('Nháp dự án B');
    await sidebar.getByRole('button', { name: first.name, exact: true }).click();
    await enterGraph();
    await workflowName().fill('Nháp riêng của A');
    await sidebar.getByRole('button', { name: second.name, exact: true }).click();
    await enterGraph();
    await page.getByRole('combobox', { name: 'Chế độ giao diện' }).selectOption('light');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    assert.equal(await workflowName().inputValue(), 'Workflow mới');
    await sidebar.getByRole('button', { name: first.name, exact: true }).click();
    await enterGraph();
    assert.equal(await workflowName().inputValue(), 'Nháp riêng của A');
    assert.equal((await currentProject(first.id)).revision, first.revision);
  });

  await verify('workspace names that collide remain distinguishable', async () => {
    const first = await createProject('Hai tên giống nhau');
    const second = await createProject('Hai tên giống nhau');
    assert.notEqual(first.id, second.id);
    const buttons = await sidebar.getByRole('button', { name: /Hai tên giống nhau/ }).all();
    assert.equal(buttons.length, 2);
    assert.notEqual(await buttons[0].innerText(), await buttons[1].innerText());
    assert.notEqual(await buttons[0].getAttribute('title'), await buttons[1].getAttribute('title'));
  });

  await verify('an invalid manual link is explained without opening it', async () => {
    const project = await createProject('Liên kết thao tác tay lỗi');
    const workflow = { schemaVersion: 1, name: 'Nhập tệp', steps: [
      step('manual', 'manual', 'Nhập tay', [], [], { url: 'example.invalid' }),
    ], wires: [] };
    await page.evaluate(async ({ project, workflow }) => {
      const issues = await window.office.saveWorkflow(project.id, workflow);
      if (issues.length) throw new Error(issues[0].message);
      await window.office.startRun(project.id);
    }, { project, workflow });
    await page.getByRole('button', { name: 'Lượt chạy', exact: true }).click();
    await page.getByRole('button', { name: 'Mở ứng dụng hoặc liên kết' }).click();
    await toast.getByText(/Liên kết phải dùng/).waitFor();
  });

  await verify('a corrupt preview explains the failure and keeps file access', async () => {
    const project = await createProject('Xem trước tệp lỗi');
    const broken = path.join(sandbox, 'broken-audio.wav');
    await writeFile(broken, 'This local test file does not contain audio frames.');
    const workflow = { schemaVersion: 1, name: 'Nhập tệp', steps: [
      step('manual', 'manual', 'Nhập tay', [], [port('sample', 'Tệp WAV', 'file')]),
    ], wires: [] };
    const runId = await page.evaluate(async ({ project, workflow }) => {
      const issues = await window.office.saveWorkflow(project.id, workflow);
      if (issues.length) throw new Error(issues[0].message);
      return window.office.startRun(project.id);
    }, { project, workflow });
    await page.getByRole('button', { name: 'Lượt chạy', exact: true }).click();
    await page.getByRole('textbox', { name: /Tệp WAV/ }).fill(broken);
    await page.getByRole('button', { name: 'Xác nhận hoàn thành' }).click();
    await until(async () => (await snapshot()).runs.find(run => run.id === runId)?.status, status => status === 'done');
    await page.getByText(/Không thể xem trước tệp này/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Mở trên máy' }).isVisible(), true);
  });

  await verify('UI-created approval routes both same-type values to their selected outputs', async () => {
    const project = await createProject('Hai cổng duyệt');
    await enterGraph();
    const stepName = page.getByLabel('Tên bước', { exact: true });
    await palette('Đầu vào');
    await stepName.fill('Nguồn A');
    await palette('Đầu vào');
    await stepName.fill('Nguồn B');
    await palette('Duyệt');
    await stepName.fill('Đối chiếu');
    await page.getByRole('button', { name: 'Thêm cổng vào', exact: true }).click();
    await page.getByRole('button', { name: 'Thêm cổng ra', exact: true }).click();
    const labels = page.getByRole('textbox', { name: 'Tên cổng', exact: true });
    await labels.nth(0).fill('A vào');
    await labels.nth(1).fill('B vào');
    await labels.nth(2).fill('Kết quả B');
    await labels.nth(3).fill('Kết quả A');
    await page.getByRole('combobox', { name: 'Nguồn của Kết quả B', exact: true }).selectOption({ label: 'B vào' });
    await page.getByRole('combobox', { name: 'Nguồn của Kết quả A', exact: true }).selectOption({ label: 'A vào' });
    await drawer.click();
    await page.getByText('Nối bằng biểu mẫu', { exact: true }).press('Enter');
    const source = page.getByLabel('Cổng ra', { exact: true });
    const target = page.getByLabel('Cổng vào', { exact: true });
    for (const [label, suffix] of [['Nguồn A', 'A'], ['Nguồn B', 'B']]) {
      await source.selectOption({ label: label + ' / Đầu ra (Văn bản)' });
      await target.selectOption({ label: 'Đối chiếu / ' + suffix + ' vào (Văn bản)' });
      await page.getByRole('button', { name: 'Tạo dây nối' }).press('Enter');
      await drawer.click();
    }

    await page.keyboard.press('Control+s');
    await toast.getByText('Đã lưu workflow.', { exact: true }).waitFor();
    const { workflow } = await currentProject(project.id);
    const first = workflow.steps.find(step => step.label === 'Nguồn A');
    const second = workflow.steps.find(step => step.label === 'Nguồn B');
    const gate = workflow.steps.find(step => step.kind === 'approval');
    await page.getByRole('button', { name: 'Chạy workflow', exact: true }).click();
    const run = await until(async () => (await snapshot()).runs.find(run => run.workspaceId === project.id),
      run => run?.steps[first.id].status === 'input' && run?.steps[second.id].status === 'input');
    await page.evaluate(async ({ id, first, second }) => {
      await window.office.submitInput(id, first, { out: 'Văn bản A' });
      await window.office.submitInput(id, second, { out: 'Văn bản B' });
    }, { id: run.id, first: first.id, second: second.id });
    await page.getByRole('button', { name: 'Duyệt và tiếp tục', exact: true }).click();
    const done = await until(async () => (await snapshot()).runs.find(item => item.id === run.id), run => run?.status === 'done');
    assert.deepEqual(Object.fromEntries(Object.values(done.steps[gate.id].outputs).map(output => [output.label, output.value])),
      { 'Kết quả B': 'Văn bản B', 'Kết quả A': 'Văn bản A' });
  });

  await verify('an empty workflow round-trips and cannot start', async () => {
    const project = await createProject('Workflow có thể để trống');
    await enterGraph();
    const file = path.join(sandbox, 'empty-workflow.json');
    await dialogPaths(file);
    await graphButton('Xuất').click();
    await toast.getByText('Đã xuất workflow.', { exact: true }).waitFor();
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).steps, []);
    await app.evaluate(({ BrowserWindow }, workspaceId) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      const send = contents.send;
      globalThis.restoreImportBroadcast = () => { contents.send = send; };
      contents.send = function(channel, ...message) {
        if (channel === 'office:changed' && message[0].workspaces.some(workspace => workspace.id === workspaceId && workspace.revision === 2)) return;
        return send.call(this, channel, ...message);
      };
    }, project.id);
    try {
      await graphButton('Nhập').click();
      await toast.getByText('Đã nhập workflow.', { exact: true }).waitFor();
      assert.equal((await currentProject(project.id)).revision, 2);
      assert.equal(await page.getByRole('button', { name: 'Chạy workflow', exact: true }).isDisabled(), true);
      await assert.rejects(page.evaluate(id => window.office.startRun(id), project.id), /Thêm ít nhất một bước/);
      await palette('Đầu vào');
      await page.getByRole('button', { name: 'Xóa bước' }).click();
      await graphButton('Lưu').click();
      await toast.getByText('Đã lưu workflow.', { exact: true }).waitFor();
      assert.deepEqual((await workspaceFromDisk(project)).workflow.steps, []);
    } finally {
      await app.evaluate(() => globalThis.restoreImportBroadcast());
    }
  });

  await verify('a blank workflow name stays unsaved and shows validation in the graph', async () => {
    const project = await createProject('Kiểm tên workflow');
    await enterGraph();
    await workflowName().fill('   ');
    await graphButton('Lưu').click();
    await page.locator('.graph-feedback').getByText('Đặt tên cho workflow.', { exact: true }).waitFor();
    assert.equal((await workspaceFromDisk(project)).workflow.name, 'Workflow mới');
    assert.equal(await workflowName().inputValue(), '   ');
  });

  await verify('opening a project rejects an invalid duplicate graph from a manifest', async () => {
    const root = path.join(sandbox, 'bad-project');
    await mkdir(path.join(root, '.ai-office'), { recursive: true });
    const input = step('same-id', 'input', 'Nhập', [], [port('out', 'Nội dung')]);
    await writeFile(manifestPath({ root }), JSON.stringify({
      schemaVersion: 1, name: 'Manifest lỗi', template: 'blank',
      workflow: { schemaVersion: 1, name: 'Có ID trùng', steps: [input, input], wires: [] },
    }));
    await dialogPaths(root);
    await openProjectFolder();
    await toast.getByText(/Sơ đồ có bước trùng ID/).waitFor();
    assert.equal((await snapshot()).workspaces.some(item => item.name === 'Manifest lỗi'), false);
  });

  await verify('workflow export cannot overwrite the workspace manifest', async () => {
    const project = await createProject('Bảo vệ tệp dự án');
    await enterGraph();
    const before = await workspaceFromDisk(project);
    await dialogPaths(manifestPath(project));
    await graphButton('Xuất').click();
    await toast.getByText(/Chọn tệp xuất khác/).waitFor();
    assert.deepEqual(await workspaceFromDisk(project), before);
  });

  await verify('export reads the workflow that is on disk when Save As is confirmed', async () => {
    const project = await createProject('Xuất đúng bản workflow');
    await enterGraph();
    const file = path.join(sandbox, 'updated-workflow-export.json');
    await app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = () => new Promise(resolve => {
        globalThis.completeWorkflowExport = () => {
          delete globalThis.completeWorkflowExport;
          resolve({ canceled: false, filePath: file });
        };
      });
    }, file);
    await graphButton('Xuất').click();
    await until(() => app.evaluate(() => typeof globalThis.completeWorkflowExport), status => status === 'function');
    const manifest = await workspaceFromDisk(project);
    const workflow = { ...manifest.workflow, name: 'Bản trên đĩa khi xuất' };
    await writeFile(manifestPath(project), JSON.stringify({ ...manifest, revision: manifest.revision + 1, workflow }));
    await app.evaluate(() => globalThis.completeWorkflowExport());
    await toast.getByText('Đã xuất workflow.', { exact: true }).waitFor();
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), workflow);
  });

  await verify('starting a saved workflow waits for the user to review a newer disk version', async () => {
    const project = await createProject('Chạy đúng bản workflow');
    await enterGraph();
    await palette('Đầu vào');
    await drawer.click();
    await workflowName().fill('Bản đang hiển thị');
    await graphButton('Lưu').click();
    await toast.getByText('Đã lưu workflow.', { exact: true }).waitFor();
    const manifest = await workspaceFromDisk(project);
    const workflow = { ...manifest.workflow, name: 'Bản trên đĩa khi chạy' };
    const revision = manifest.revision + 1;
    await writeFile(manifestPath(project), JSON.stringify({ ...manifest, revision, workflow }));

    const start = page.locator('.top-actions').getByRole('button', { name: 'Chạy workflow', exact: true });
    const projectRun = async () => {
      const state = await snapshot();
      return {
        workspace: state.workspaces.find(item => item.id === project.id),
        run: state.runs.find(item => item.workspaceId === project.id),
      };
    };
    await start.click();
    const refreshed = await until(projectRun, current => current.workspace?.revision === revision || current.run);
    assert.equal(refreshed.run, undefined, 'A run started before the disk version could be reviewed.');
    assert.equal(refreshed.workspace.workflow.name, workflow.name);
    await toast.getByText(/Workflow có bản mới trên đĩa/).waitFor();
    await page.waitForFunction(name => document.getElementById('workflow-name')?.value === name, workflow.name);
    await start.click();
    const { run } = await until(projectRun, current => current.run);
    assert.equal(run.revision, revision);
    assert.equal(run.workflow.name, workflow.name);
  });

  await verify('a newer disk manifest blocks a stale draft until explicitly overwritten', async () => {
    const project = await createProject('Giữ bản sửa khi tệp đổi');
    await enterGraph();
    await workflowName().fill('Bản nháp trong ứng dụng');
    const manifest = await workspaceFromDisk(project);
    await writeFile(manifestPath(project), JSON.stringify({
      ...manifest, name: 'Tên dự án từ tệp', revision: 2, workflow: { ...manifest.workflow, name: 'Bản cập nhật bên ngoài' },
    }));
    await page.keyboard.press('Control+s');
    await page.locator('.graph-feedback').getByText(/Workflow có bản mới/).waitFor();
    assert.equal((await workspaceFromDisk(project)).workflow.name, 'Bản cập nhật bên ngoài');
    assert.equal(await workflowName().inputValue(), 'Bản nháp trong ứng dụng');
    assert.equal((await currentProject(project.id)).name, 'Tên dự án từ tệp');

    await graphButton('Lưu').click();
    const dialog = page.getByRole('dialog', { name: 'Ghi đè workflow?' });
    await dialog.getByRole('button', { name: 'Giữ chỉnh sửa', exact: true }).click();
    assert.equal((await workspaceFromDisk(project)).revision, 2);
    await graphButton('Lưu').click();
    await dialog.getByRole('button', { name: 'Ghi đè và lưu', exact: true }).click();
    await toast.getByText('Đã lưu workflow.', { exact: true }).waitFor();
    assert.equal((await workspaceFromDisk(project)).workflow.name, 'Bản nháp trong ứng dụng');
    assert.equal((await workspaceFromDisk(project)).revision, 3);
  });

  await verify('reopening an existing folder refreshes its name and workflow under the same project ID', async () => {
    const project = await createProject('Tên trước khi mở lại');
    const manifest = await workspaceFromDisk(project);
    const disk = { ...manifest, name: 'Tên sau khi mở lại', workflow: { ...manifest.workflow, name: 'Workflow cập nhật' } };
    await writeFile(manifestPath(project), JSON.stringify(disk));
    await dialogPaths(project.root);
    await openProjectFolder();
    await page.locator('.top-title').getByRole('heading', { name: disk.name, exact: true }).waitFor();
    assert.equal((await currentProject(project.id)).workflow.name, 'Workflow cập nhật');
    assert.deepEqual(await workspaceFromDisk(project), disk);
  });

  await verify('Chung opens the requested approval even with an identical approval in another project', async () => {
    const first = await createProject('Phiếu duyệt được chọn');
    const second = await createProject('Phiếu duyệt cùng tên');
    const content = port('note', 'Văn bản riêng');
    const workflow = { schemaVersion: 1, name: 'Duyệt nội dung riêng', steps: [
      step('input', 'input', 'Nội dung', [], [content]),
      step('review', 'approval', 'Duyệt chung', [content], [content]),
    ], wires: [{ id: 'input-review', source: 'input', sourcePort: 'note', target: 'review', targetPort: 'note' }] };
    const firstRun = await seedApproval(first.id, workflow, { note: 'Nội dung của phiếu được chọn' });
    const secondRun = await seedApproval(second.id, workflow, { note: 'Nội dung của phiếu trùng tên' });

    await sidebar.getByRole('button', { name: first.name, exact: true }).click();
    await page.getByRole('button', { name: 'Duyệt kết quả', exact: true }).click();
    await page.locator('.top-title').getByRole('heading', { name: 'Chung', exact: true }).waitFor();
    await reviewDetail.getByText('Nội dung của phiếu được chọn', { exact: true }).waitFor();
    assert.equal(await reviewDetail.getByText('Nội dung của phiếu trùng tên', { exact: true }).count(), 0);
    await reviewDetail.getByRole('button', { name: 'Duyệt và tiếp tục', exact: true }).click();
    await until(async () => (await snapshot()).runs.find(run => run.id === firstRun)?.status, state => state === 'done');
    assert.equal((await snapshot()).runs.find(run => run.id === secondRun).steps.review.status, 'approval');
  });

  await verify('an unplayable required preview keeps the approval pending', async () => {
    const project = await createProject('Phiếu có audio lỗi');
    const broken = path.join(sandbox, 'invalid-preview.wav');
    await writeFile(broken, 'Not a WAV stream');
    const audio = port('audio', 'Audio bắt buộc', 'file');
    const report = port('report', 'Báo cáo', 'text');
    const workflow = { schemaVersion: 1, name: 'Preview bắt buộc', steps: [
      step('input', 'input', 'Nguồn thử', [], [audio, report]),
      step('review', 'approval', 'Duyệt audio bắt buộc', [audio, report], [audio, report], { requiredPreviews: ['audio'] }),
    ], wires: ['audio', 'report'].map(port => ({ id: `wire-${port}`, source: 'input', sourcePort: port, target: 'review', targetPort: port })) };
    const runId = await seedApproval(project.id, workflow, { audio: broken, report: 'Báo cáo đọc được' });
    await officeNav.getByRole('button', { name: /^Chung(?:\s|$)/ }).click();
    await page.getByRole('button', { name: /Duyệt audio bắt buộc.*Phiếu có audio lỗi/ }).click();
    try { await reviewDetail.getByText(/Không thể xem trước tệp này/).waitFor(); }
    catch (error) {
      const state = await reviewDetail.evaluate(node => ({
        text: node.innerText.slice(0, 500),
        previews: node.querySelectorAll('.artifact-preview').length,
        media: Array.from(node.querySelectorAll('audio,video')).slice(0, 3)
          .map(element => ({ readyState: element.readyState, networkState: element.networkState, error: element.error?.code })),
      }));
      throw new Error(error.message + '\nTrạng thái phiếu: ' + JSON.stringify(state));
    }
    const approve = reviewDetail.getByRole('button', { name: 'Duyệt và tiếp tục', exact: true });
    assert.equal(await reviewDetail.locator('.artifact-preview').count(), 1);
    assert.equal(await approve.isDisabled(), true);
    assert.equal(await reviewDetail.getByRole('button', { name: 'Mở trên máy', exact: true }).isVisible(), true);
    await reviewDetail.getByLabel('Chọn kết quả').selectOption({ label: 'Báo cáo (Văn bản)' });
    await reviewDetail.getByText('Báo cáo đọc được', { exact: true }).waitFor();
    assert.equal(await approve.isDisabled(), true);
    assert.equal((await snapshot()).runs.find(run => run.id === runId).steps.review.status, 'approval');
  });

  await verify('Brain opens a single preflight and can start the legacy WAV/SRT route', async () => {
    const project = await createProject('Video thử ở máy', 'brain');
    const projectRuns = async () => (await snapshot()).runs.filter(run => run.workspaceId === project.id);
    const open = page.locator('.top-actions').getByRole('button', { name: 'Chạy workflow', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Bắt đầu video', exact: true });
    await open.click();
    await dialog.waitFor();
    assert.equal(await page.getByRole('dialog').count(), 1);
    assert.equal(await dialog.getByLabel(/Tiêu đề/).inputValue(), project.name);
    assert.ok(await dialog.getByLabel(/Ngôn ngữ/).inputValue());
    assert.equal(await dialog.getByRole('button', { name: 'Kiểm tra sẵn sàng', exact: true }).isVisible(), true);
    assert.equal(await dialog.getByRole('button', { name: 'Chạy workflow', exact: true }).isDisabled(), true);
    assert.deepEqual(await projectRuns(), []);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await projectRuns(), []);

    await open.click();
    const voice = dialog.getByLabel('Giọng đọc', { exact: true });
    const sources = dialog.getByLabel('Nguồn tư liệu', { exact: true });
    await voice.selectOption('muse');
    await sources.selectOption('envato');
    await dialog.getByText('Nhập WAV/SRT', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Chạy workflow', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const [run] = await until(projectRuns, runs => runs.some(run => run.steps['voice-input']?.status === 'input'));
    assert.equal((await projectRuns()).length, 1);
    assert.deepEqual({ mode: run.episode.mode, title: run.episode.title, sources: run.episode.sources },
      { mode: 'legacy', title: project.name, sources: 'envato' });
  });

  await verify('visual references are stored by project and reloaded with its folder', async () => {
    const first = await createProject('Phong cách dự án A');
    const second = await createProject('Phong cách dự án B');
    const references = page.getByRole('button', { name: 'Nhân vật & Phong cách', exact: true });
    const style = page.getByLabel('Phong cách hình ảnh', { exact: true });
    const saveStyle = page.getByRole('button', { name: 'Lưu hồ sơ', exact: true });
    const edit = async (project, value) => {
      await sidebar.getByRole('button', { name: project.name, exact: true }).click();
      await references.click();
      assert.equal(await page.getByRole('button', { name: 'Thêm nhân vật', exact: true }).isVisible(), true);
      await style.fill(value);
      await saveStyle.click();
      const saved = await until(() => currentProject(project.id), item => item.references?.style === value);
      assert.deepEqual((await workspaceFromDisk(project)).references, saved.references);
      return saved.references;
    };
    const firstSaved = await edit(first, 'Màu nước xanh biển');
    const secondSaved = await edit(second, 'Ảnh tư liệu đen trắng');
    assert.notEqual(firstSaved.style, secondSaved.style);
    await dialogPaths(first.root);
    await openProjectFolder();
    await page.locator('.top-title').getByRole('heading', { name: first.name, exact: true }).waitFor();
    await references.click();
    assert.equal(await style.inputValue(), firstSaved.style);
    assert.deepEqual((await currentProject(first.id)).references, firstSaved);
  });

  await verify('AI management checks a loopback endpoint and tests the chosen model', async () => {
    const requestedModels = [];
    const endpoint = http.createServer(async (request, response) => {
      const respond = (status, body) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (request.method === 'GET' && request.url === '/v1/models') {
        return respond(200, { data: [{ id: 'fixture-ok' }, { id: 'fixture-fail' }] });
      }
      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        let payload = '';
        for await (const chunk of request) payload += chunk;
        const { model } = JSON.parse(payload);
        requestedModels.push(model);
        return respond(200, { model, choices: [{ message: { content: model === 'fixture-ok' ? 'OK' : 'Unexpected answer' } }] });
      }
      return respond(404, {});
    });
    await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    try {
      const countBefore = (await snapshot()).runs.length;
      await officeNav.getByRole('button', { name: 'Quản lý AI', exact: true }).click();
      for (const name of ['Codex', 'Claude Code', /Antigravity/, 'OpenCode', 'VoiceStudio', 'Muse']) {
        await page.locator('article').filter({ has: page.getByRole('heading', { name, exact: typeof name === 'string' }) }).waitFor();
      }
      const codex = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Codex', exact: true }) });
      assert.equal(await codex.getByRole('button', { name: 'Đăng nhập', exact: true }).isVisible(), true);
      await page.getByRole('button', { name: 'Thêm AI', exact: true }).click();
      await page.getByLabel('Tên AI', { exact: true }).fill('API giả lập desktop');
      await page.getByLabel('URL API', { exact: true }).fill(`http://127.0.0.1:${endpoint.address().port}/v1`);
      await page.getByRole('button', { name: 'Lưu kết nối', exact: true }).click();
      const card = page.locator('article').filter({ has: page.getByRole('heading', { name: 'API giả lập desktop', exact: true }) });
      await card.getByRole('button', { name: 'Kiểm tra', exact: true }).click();
      const connection = async () => (await snapshot()).connections.find(item => item.name === 'API giả lập desktop');
      await until(connection, item => item?.models.length === 2);
      assert.deepEqual(requestedModels, []);
      const model = card.getByRole('combobox', { name: 'Model', exact: true });
      assert.equal(await model.getByRole('option', { name: 'Mặc định', exact: true }).count(), 1);
      const test = card.getByRole('button', { name: 'Chạy thử', exact: true });

      await model.selectOption('fixture-ok');
      await test.click();
      await until(connection, item => item?.test?.status === 'passed' && item.test.model === 'fixture-ok');
      await model.selectOption('fixture-fail');
      await test.click();
      await until(connection, item => item?.test?.status === 'failed' && item.test.model === 'fixture-fail');
      assert.deepEqual(requestedModels, ['fixture-ok', 'fixture-fail']);
      assert.equal((await snapshot()).runs.length, countBefore);
    } finally {
      endpoint.closeAllConnections();
      await new Promise(resolve => endpoint.close(resolve));
    }
  });

  await verify('canceling quit keeps an unsaved workflow available for saving', async () => {
    const project = await createProject('Giữ nháp khi đóng');
    await enterGraph();
    await workflowName().fill('Nháp sau khi hủy đóng');
    await app.evaluate(({ app, dialog }) => {
      dialog.showMessageBoxSync = () => { globalThis.receivedDraftPrompt = true; return 0; };
      app.quit();
    });
    await until(() => app.evaluate(() => globalThis.receivedDraftPrompt), seen => seen === true);
    assert.equal(await workflowName().inputValue(), 'Nháp sau khi hủy đóng');
    await graphButton('Lưu').click();
    await toast.getByText('Đã lưu workflow.', { exact: true }).waitFor();
    assert.equal((await workspaceFromDisk(project)).workflow.name, 'Nháp sau khi hủy đóng');
  });

  assert.deepEqual(browserErrors, []);
  if (failures.length) throw new AggregateError(failures, 'Desktop regression checks failed.');
  console.log('Desktop regression checks passed.');
} finally {
  await app.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1; }).catch(() => {});
  await app.close().catch(() => {});
}
