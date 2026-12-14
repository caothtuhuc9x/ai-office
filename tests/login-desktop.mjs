import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const sandbox = await mkdtemp(path.join(os.tmpdir(), 'ai-office-login-test-'));
const data = path.join(sandbox, 'app-data');
const terminalReport = path.join(sandbox, 'terminal.json');
const packaged = process.env.AI_OFFICE_PACKAGED;
const env = {
  ...process.env,
  AI_OFFICE_DATA_DIR: data,
  AI_OFFICE_PROJECTS_DIR: path.join(sandbox, 'projects'),
  AI_OFFICE_TERMINAL_REPORT: terminalReport,
  AI_OFFICE_TEST_HIDDEN: '1',
};
delete env.ELECTRON_RUN_AS_NODE;

let app;
let page;
async function boot() {
  app = await electron.launch({
    executablePath: packaged || require('electron'), args: [...(packaged ? [] : [root]), '--disable-gpu'],
    env, cwd: root, timeout: 25_000,
  });
  page = await app.firstWindow();
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  page.setDefaultTimeout(12_000);
  await app.evaluate(({ shell }) => {
    globalThis.testLoginUrls = [];
    shell.openExternal = async address => {
      const url = new URL(address);
      const callback = new URL(url.searchParams.get('redirect_uri'));
      globalThis.testLoginUrls.push({ host: url.hostname, callback: callback.hostname });
    };
  });
  await page.getByRole('button', { name: 'Cài đặt', exact: true }).click();
}

const card = engine => page.locator('article.settings-card').filter({ has: page.getByRole('heading', { name: engine, exact: true }) });
const check = engine => card(engine).getByRole('button', { name: 'Kiểm tra', exact: true }).click();
const login = engine => card(engine).getByRole('button', { name: 'Đăng nhập', exact: true }).click();
const status = (engine, state) => card(engine).getByText(state, { exact: true }).waitFor();

async function waitForHandoffs(count) {
  const stop = Date.now() + 12_000;
  for (;;) {
    const opened = await app.evaluate(() => globalThis.testLoginUrls);
    if (opened.length >= count) return opened;
    if (Date.now() >= stop) throw new Error('Timed out waiting for Codex to open the login URL');
    await pause(60);
  }
}

const probe = path.join(data, 'probe-opencode');
const launch = path.join(data, 'opencode-login');
await Promise.all([mkdir(probe, { recursive: true }), mkdir(launch, { recursive: true })]);
const authFixture = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const marker = path.join(process.env.XDG_DATA_HOME, 'qa-provider-registered');",
  "if (process.argv[2] === 'list') { console.log(fs.existsSync(marker) ? '1 credential' : '0 credentials'); process.exit(0); }",
  "if (process.argv[2] !== 'login') process.exit(1);",
  "fs.writeFileSync(process.env.AI_OFFICE_TERMINAL_REPORT, JSON.stringify({input:process.stdin.isTTY === true,output:process.stdout.isTTY === true,cwd:process.cwd()}));",
  "fs.mkdirSync(path.dirname(marker),{recursive:true});",
  "fs.writeFileSync(marker,'mock provider auth');",
].join('\n');
await Promise.all([
  writeFile(path.join(probe, 'auth'), authFixture),
  writeFile(path.join(launch, 'auth'), authFixture),
  writeFile(path.join(probe, 'acp'), [
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    "  const {id,method}=JSON.parse(line);",
    "  if (id === undefined) return;",
    "  const result = method === 'initialize' ? {protocolVersion:1,agentCapabilities:{}} : {sessionId:'mock-session',configOptions:[{id:'model',options:[{value:'fixture/model',name:'Fixture model'}]}]};",
    "  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));",
    "});",
  ].join('\n')),
]);

try {
  await boot();
  await check('Codex');
  await card('Codex').getByText(/CLI phản hồi/).waitFor();
  await login('Codex');
  await status('Codex', 'Chờ đăng nhập');
  await waitForHandoffs(1);
  const cancel = card('Codex').getByRole('button', { name: 'Hủy đăng nhập' });
  await cancel.click();
  await card('Codex').getByText(/đã hủy phiên đăng nhập/i).waitFor();
  await login('Codex');
  await status('Codex', 'Chờ đăng nhập');
  assert.deepEqual(await waitForHandoffs(2), [
    { host: 'auth.openai.com', callback: '127.0.0.1' },
    { host: 'auth.openai.com', callback: '127.0.0.1' },
  ]);
  await app.close();
  app = undefined;
  await boot();
  assert.notEqual(await page.evaluate(async () => (await window.office.snapshot()).engines.codex.status), 'signing-in');
  await check('Codex');
  await card('Codex').getByText(/CLI phản hồi/).waitFor();
  console.log('Codex browser handoff, native cancellation, retry and restart passed (isolated account profile).');

  await page.evaluate(executable => window.office.configureEngine('opencode', executable), process.execPath);
  await card('OpenCode').getByText(/ACP phản hồi/).waitFor();
  await login('OpenCode');
  await status('OpenCode', 'Sẵn sàng');
  await card('OpenCode').getByText('Fixture model', { exact: true }).waitFor();
  const terminal = JSON.parse(await readFile(terminalReport, 'utf8'));
  assert.equal(terminal.input, true);
  assert.equal(terminal.output, true);
  assert.equal(path.relative(await realpath(launch), await realpath(terminal.cwd)), '');
  console.log('OpenCode login launcher opened an interactive Windows console and auto-checked the test credential.');
} finally {
  await app?.close().catch(() => {});
}
