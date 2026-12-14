import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [outDir, source] = process.argv.slice(2);
if (!outDir || !source) throw new Error('Thiếu đường dẫn render.');
const homes = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
let edge;
for (const home of homes) {
  const exe = path.join(home, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  if (await access(exe).then(() => true, () => false)) { edge = exe; break; }
}
if (!edge) throw new Error('Cần Microsoft Edge để render Canvas cục bộ.');

const profile = await mkdtemp(path.join(os.tmpdir(), 'ai-office-render-'));
const browser = spawn(edge, [
  '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--no-first-run', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--window-size=1920,1080', 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
let browserError;
browser.on('error', error => { browserError = error; });
let socket;
let encoder;
const waiting = new Map();
let serial = 0;
const request = (method, params = {}) => new Promise((resolve, reject) => {
  const requestId = ++serial;
  const timer = setTimeout(() => {
    waiting.delete(requestId);
    reject(new Error('Edge chờ quá lâu: ' + method));
  }, 15000);
  waiting.set(requestId, { resolve, reject, timer });
  try { socket.send(JSON.stringify({ id: requestId, method, params })); }
  catch (error) { clearTimeout(timer); waiting.delete(requestId); reject(error); }
});
async function evaluate(expression) {
  const result = await request('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}
try {
  let url;
  for (let i = 0; i < 100 && !url; i++) {
    if (browserError || browser.exitCode !== null) throw browserError || new Error('Edge kết thúc trước khi tạo trang Canvas.');
    const port = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').then(value => Number(value.split(/\r?\n/)[0]), () => 0);
    if (port > 0) {
      const pages = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) })
        .then(response => response.json()).catch(() => []);
      url = pages.find(item => item.type === 'page')?.webSocketDebuggerUrl;
    }
    if (!url) await delay(140);
  }
  if (!url) throw new Error('Edge không mở được trang render Canvas.');
  socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Lỗi kết nối Edge cục bộ.')), { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const handler = waiting.get(message.id);
    if (!handler) return;
    clearTimeout(handler.timer);
    waiting.delete(message.id);
    if (message.error) handler.reject(new Error(message.error.message));
    else handler.resolve(message.result);
  });
  await request('Page.navigate', { url: pathToFileURL(path.join(source, 'index.html')).href });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await evaluate('typeof window.render === "function" && typeof SHOTS === "object" && typeof AI_OFFICE_SHOTS === "object"').catch(() => false);
    if (!ready) await delay(80);
  }
  if (!ready) throw new Error('Trang Canvas không có dữ liệu cảnh để dựng.');
  await evaluate('document.fonts.ready.then(() => 1)');
  const target = await evaluate('Object.fromEntries(Object.entries(SHOTS).map(([id, shot]) => [id, shot.frames]))');
  await mkdir(outDir, { recursive: true });
  for (const [id, count] of Object.entries(target)) {
    if (!/^\d{3}$/.test(id) || !Number.isSafeInteger(count) || count < 1) throw new Error('ID hoặc số frame sai: ' + id);
    encoder = spawn('ffmpeg', [
      '-nostdin', '-y', '-v', 'error', '-f', 'image2pipe', '-framerate', '30', '-c:v', 'png', '-i', 'pipe:0',
      '-c:v', 'libx264', '-threads', '4', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      path.join(outDir, id + '.mp4'),
    ], { windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] });
    const exited = once(encoder, 'close');
    void exited.catch(() => {});
    let pipeError;
    encoder.stdin.on('error', error => { pipeError = error; });
    for (let frame = 0; frame < count; frame++) {
      if (encoder.exitCode !== null || pipeError) throw pipeError || new Error('FFmpeg dừng giữa shot ' + id);
      const png = await evaluate('render(' + JSON.stringify(id) + ',' + frame / 30 + ')');
      if (typeof png !== 'string' || !png.startsWith('data:image/png;base64,')) throw new Error('Canvas trả frame sai: ' + id);
      await new Promise((resolve, reject) => encoder.stdin.write(Buffer.from(png.slice(22), 'base64'), error => error ? reject(error) : resolve()));
    }
    encoder.stdin.end();
    const [code] = await exited;
    if (code !== 0) throw new Error('FFmpeg không xuất được shot ' + id + ': ' + code);
    encoder = undefined;
    console.log(id, count, 'frames');
  }
} finally {
  socket?.close();
  if (encoder?.exitCode === null) encoder.kill();
  if (browser.exitCode === null) browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }).catch(() => {});
}
