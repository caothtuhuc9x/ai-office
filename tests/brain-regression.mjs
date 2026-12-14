import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';

const dist = process.env.AI_OFFICE_TEST_DIST_DIR || new URL('../dist/', import.meta.url);
const load = name => import(new URL('main/' + name, dist instanceof URL ? dist : pathToFileURL(path.resolve(dist) + path.sep)));
const { brainTools, executeBrain } = await load('brain.js');
const { brainWorkflow } = await load('brain-template.js');
const { requireSuccess } = await load('files.js');
const { Runner } = await load('runs.js');
const { Store } = await load('store.js');

const brain = process.env.AI_OFFICE_BRAIN_DIR;
assert.ok(brain && path.isAbsolute(brain), 'Đặt AI_OFFICE_BRAIN_DIR tới thư mục Khoa’sBrain.');
const fixtures = await mkdtemp(path.join(os.tmpdir(), 'office-brain-regression-'));
const db = new Store(path.join(fixtures, 'office.sqlite'));
const runner = new Runner(db, executeBrain, () => {});
for (const profile of brainTools) db.saveTool(profile);
const file = name => path.join(fixtures, name);
const readJson = async name => JSON.parse(await readFile(name, 'utf8'));
const ffmpeg = args => requireSuccess('ffmpeg.exe', ['-nostdin', '-y', '-v', 'error', ...args], fixtures);
const tone = duration => 'sine=frequency=220:sample_rate=48000:duration=' + duration;
const image = duration => 'color=c=steelblue:s=1280x720:r=30:d=' + duration;
const h264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2'];
const clip = (seconds, name) => ffmpeg(['-f', 'lavfi', '-i', image(seconds), '-an', ...h264, file(name)]);
const voice = (seconds, name) => ffmpeg(['-f', 'lavfi', '-i', tone(3), '-af', 'apad', '-t', seconds, '-c:a', 'pcm_s16le', file(name)]);
const music = (seconds, name) => ffmpeg(['-f', 'lavfi', '-i', image(16), '-f', 'lavfi', '-i', tone(seconds), ...h264, '-c:a', 'aac', file(name)]);
const cue = (time, suffix = '') => '1\n00:00:00,045 --> ' + time + suffix + '\nTrời xanh và có mây.\n';
const placement = ' X1:10 X2:390 Y1:10 Y2:30';
const workspaceName = 'Kiểm thử';

before(async () => {
  console.log('Fixture directory:', fixtures);
  await Promise.all([mkdir(file('stock')), mkdir(file('stock-too-short')), mkdir(file('stock-cover'))]);
  await Promise.all([
    voice('5', 'voice.wav'), voice('12.016', 'sparse.wav'), voice('5.016', 'fractional.wav'),
    music(2, 'short-audio.mp4'), music(7, 'usable-audio.mp4'),
    ffmpeg(['-f', 'lavfi', '-i', tone(16), '-c:a', 'pcm_s16le', file('music.wav')]),
    ffmpeg(['-f', 'lavfi', '-i', image(1), '-frames:v', '1', file('cover.jpg')]).then(() =>
      ffmpeg(['-f', 'lavfi', '-i', tone(9), '-i', file('cover.jpg'), '-map', '0:a:0', '-map', '1:v:0',
        '-c:a', 'aac', '-c:v', 'copy', '-disposition:v', 'attached_pic', file('stock-cover/001.mp4')])),
    clip(9, 'stock/001.mp4'), clip(9, 'stock/002.mp4'), clip(5.1, 'stock-too-short/001.mp4'),
    writeFile(file('plain.srt'), cue('00:00:05,000'), 'utf8'),
    writeFile(file('silence.srt'), cue('00:00:03,000'), 'utf8'),
    writeFile(file('positioned.srt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(cue('00:00:05,000', placement), 'utf16le')])),
    writeFile(file('one.tsv'), '1|1|R|Bầu trời|R: Wide sky\n', 'utf8'),
    writeFile(file('two.tsv'), '1|1|R|Bầu trời|R: Wide sky~R: Hold on sky\n', 'utf8'),
  ]);
});

after(() => {
  runner.close();
  db.close();
});

async function wait(id, step, wanted) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const current = db.run(id).steps[step];
    if (current.status === wanted) return current;
    if (['failed', 'blocked', 'cancelled', 'interrupted', 'done'].includes(current.status)) {
      throw new Error(step + ' ' + current.status + ' while waiting for ' + wanted + '. ' + (current.message ?? ''));
    }
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + step + ' to become ' + wanted + '.');
}

async function submit(id, step, values) {
  await wait(id, step, 'input');
  await runner.submit(id, step, values);
}

async function approve(id, step) {
  runner.decide(id, step, (await wait(id, step, 'approval')).attempt, 'approve');
}

async function run(t, { voicePath = 'voice.wav', subtitles = 'plain.srt',
  editorial = 'one.tsv', real = 'stock', bgm = 'music.wav', base = fixtures, name = workspaceName } = {}) {
  const root = await mkdtemp(path.join(base, 'project-'));
  const workspace = { id: randomUUID(), root, name, template: 'brain', brainRoot: brain,
    workflow: brainWorkflow(brain), revision: 1, createdAt: new Date().toISOString() };
  db.saveWorkspace(workspace);
  const id = runner.start(workspace.id);
  t.after(() => runner.cancel(id));
  await submit(id, 'voice-input', { voice: file(voicePath), srt: file(subtitles), editorial: file(editorial) });
  await wait(id, 'voice', 'done');
  await wait(id, 'map', 'done');
  await approve(id, 'review-content');
  await submit(id, 'muse', {});
  await submit(id, 'envato', { music: file(bgm), real: file(real) });
  return id;
}

async function openDraft(id) {
  await approve(id, 'review-source');
  return await wait(id, 'draft', 'done');
}

test('Unicode SRT placement survives delivery', async t => {
  const id = await run(t, { subtitles: 'positioned.srt' });
  await openDraft(id);
  await approve(id, 'review-draft');
  await submit(id, 'capcut-choice', {});
  const finish = await wait(id, 'finish', 'done');
  assert.equal(await readFile(finish.outputs.srt.value, 'utf8'), cue('00:00:05,000', placement) + '\n');
});

test('Audio duration governs music acceptance and staging', async t => {
  const id = await run(t, { bgm: 'short-audio.mp4' });
  const blocked = await wait(id, 'audit', 'blocked');
  assert.match(blocked.message, /Nhạc nền/u);
  await runner.submit(id, 'envato', { music: file('usable-audio.mp4'), real: file('stock') });
  const audit = await wait(id, 'audit', 'done');
  const root = audit.outputs.project.value;
  const config = await readJson(path.join(root, 'project.json'));
  const [[staged]] = config.music[0].files;
  const probe = await requireSuccess('ffprobe.exe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', staged], root);
  const { streams } = JSON.parse(probe.stdout);
  assert.deepEqual(streams.map(stream => stream.codec_type), ['audio']);
  assert.ok(Number(streams[0].duration) >= 6.9 && Number(streams[0].duration) <= 7.1);
  const draft = await openDraft(id);
  const report = await readJson(draft.outputs.draftQa.value);
  assert.ok(report.music[0].length >= 5.95);
});

test('Source audit blocks footage below the draft slowdown floor', async t => {
  const id = await run(t, { real: 'stock-too-short' });
  const blocked = await wait(id, 'audit', 'blocked');
  assert.match(blocked.message, /ngắn ID 001/u);
});

test('Source audit lists unreadable MKV and WebM shot IDs and accepts replacements', async t => {
  await Promise.all([mkdir(file('stock-unreadable')), mkdir(file('stock-replacements'))]);
  await Promise.all([
    writeFile(file('stock-unreadable/001.mkv'), 'Broken MKV fixture'),
    writeFile(file('stock-unreadable/002.webm'), 'Broken WebM fixture'),
    clip(9, 'stock-replacements/001.mkv'),
    copyFile(file('stock/002.mp4'), file('stock-replacements/002.mp4')),
  ]);
  const id = await run(t, { voicePath: 'sparse.wav', subtitles: 'silence.srt', editorial: 'two.tsv', real: 'stock-unreadable' });
  const blocked = await wait(id, 'audit', 'blocked');
  assert.match(blocked.message, /Thiếu hoặc không đọc được ID 001, 002/u);
  await runner.submit(id, 'envato', { music: file('music.wav'), real: file('stock-replacements') });
  const audit = await wait(id, 'audit', 'done');
  const source = await readFile(audit.outputs.sources.value, 'utf8');
  assert.match(source, /001\.mp4/u);
});

test('Album art does not satisfy a footage requirement', async t => {
  const id = await run(t, { real: 'stock-cover' });
  const blocked = await wait(id, 'audit', 'blocked');
  assert.match(blocked.message, /Thiếu hoặc không đọc được ID 001/u);
});

test('Sparse narration leaves ordinary silent shots in the draft', async t => {
  const id = await run(t, { voicePath: 'sparse.wav', subtitles: 'silence.srt', editorial: 'two.tsv' });
  const draft = await openDraft(id);
  const report = await readJson(draft.outputs.draftQa.value);
  assert.equal(report.tracks.PICTURE, 2);
  assert.equal(report.tracks['Favorites - Transition SFX'], 0);
});

test('The draft contains the full normalized WAV between frame boundaries', async t => {
  const id = await run(t, { voicePath: 'fractional.wav', subtitles: 'silence.srt' });
  const draft = await openDraft(id);
  const timeline = await readJson(draft.outputs.timeline.value);
  const [voice] = timeline.tracks.find(track => track.name === 'VOICE_MASTER').segments;
  assert.ok(voice.target_timerange.start + voice.target_timerange.duration <= timeline.duration);
});

test('A nested workspace can stage its draft on Windows', async t => {
  const name = 'Bản nháp thử trong thư mục dự án';
  const original = path.join('project-xxxxxx', '.ai-office', 'runs', randomUUID(), 'draft', 'attempt-1',
    'stage-xxxxxxxx', name, 'draft_meta_info.json');
  const nesting = Math.max(1, 265 - (await realpath(fixtures)).length - original.length - 2);
  const base = file('n'.repeat(nesting));
  await mkdir(base);
  const id = await run(t, { base, name });
  const draft = await openDraft(id);
  assert.equal((await readJson(draft.outputs.draftQa.value)).draft, name);
  assert.equal(path.basename(draft.outputs.draft.value), name);
});
