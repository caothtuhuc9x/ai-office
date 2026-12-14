import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { brainTools, checkBrain, executeBrain } from '../dist/main/brain.js';
import { brainWorkflow, prepareBrainWorkspace } from '../dist/main/brain-template.js';
import { requireSuccess } from '../dist/main/files.js';
import { Runner } from '../dist/main/runs.js';
import { Store } from '../dist/main/store.js';

const brain = process.argv[2] || process.env.AI_OFFICE_BRAIN_DIR;
const intro = process.argv[3] || process.env.AI_OFFICE_BRAIN_SAMPLE_WAV;
assert.ok(brain && path.isAbsolute(brain), 'Đặt AI_OFFICE_BRAIN_DIR tới thư mục Khoa’sBrain.');
assert.ok(intro && path.isAbsolute(intro), 'Đặt AI_OFFICE_BRAIN_SAMPLE_WAV tới WAV kiểm thử.');
const script = intro.replace(/\.wav$/i, '.txt');
const folder = fileURLToPath(new URL('../test-results/', import.meta.url));
await mkdir(folder, { recursive: true });
const local = await mkdtemp(path.join(folder, 'brain-'));
const srt = path.join(local, 'ready.srt');
const music = path.join(local, 'fixture-music.wav');
const editorial = path.join(local, 'missing-source.tsv');
await writeFile(srt,
  '1\n00:00:00,045 --> 00:00:02,850\nThe sky is blue today.\n\n2\n00:00:02,900 --> 00:00:04,783\nThis is a local test.\n', 'utf8');
await writeFile(editorial, '1|2|R|Bầu trời|R: Wide sky view\n', 'utf8');
await requireSuccess('ffmpeg.exe', ['-nostdin','-y','-v','error','-f','lavfi','-i','sine=frequency=220:sample_rate=48000:duration=16','-c:a','pcm_s16le',music], local);
const db = new Store(path.join(local, 'office.sqlite'));
const runner = new Runner(db, executeBrain, () => {});
for (const profile of brainTools) db.saveTool(profile);

async function workspace(name) {
  const root = path.join(local, name);
  const item = { id: randomUUID(), root, name, template:'brain', brainRoot:brain, workflow:brainWorkflow(brain),
    revision:1, createdAt:new Date().toISOString() };
  await prepareBrainWorkspace(item);
  db.saveWorkspace(item);
  return item;
}

async function wait(id, step, target, timeout = 270000) {
  for (let end = Date.now() + timeout; Date.now() < end;) {
    const state = db.run(id).steps[step];
    if (state.status === target) return state;
    if (['failed','blocked','cancelled','interrupted'].includes(state.status)) {
      throw new Error(step + ': ' + state.status + ': ' + state.message);
    }
    await delay(200);
  }
  throw new Error(step + ': chờ quá lâu cho ' + target + '. Trạng thái hiện tại: ' + JSON.stringify(db.run(id).steps[step]));
}

async function approve(id, step) {
  const current = await wait(id, step, 'approval');
  runner.decide(id, step, current.attempt, 'approve');
}

async function input(id, step, values) {
  await wait(id, step, 'input');
  await runner.submit(id, step, values);
}

async function readJson(file) { return JSON.parse(await readFile(file, 'utf8')); }

try {
  const full = await workspace('WAV SRT - Xem trai nghiem');
  const id = runner.start(full.id);
  await input(id, 'voice-input', { voice: intro, srt, script });
  await approve(id, 'review-content');
  await input(id, 'muse', {});
  await input(id, 'envato', { music });
  const infographic = await wait(id, 'infographic', 'done');
  const infQa = await readFile(infographic.outputs.renderQa.value, 'utf8');
  assert.match(infQa, /"001","4\.783","143","143","4\.767"/);
  assert.ok((await stat(infographic.outputs.contact.value)).size > 10000);
  console.log('Infographic / 143 frames:', infographic.outputs.preview.value);
  await approve(id, 'review-source');
  const waitingDraft = await wait(id, 'review-draft', 'approval');
  const built = await readJson(waitingDraft.outputs.draftQa.value);
  assert.equal(built.tracks.PICTURE, 1);
  assert.equal(built.tracks.VOICE_MASTER, 1);
  assert.ok(built.tracks['MUSIC A'] > 0);
  assert.deepEqual(built.missing, []);
  assert.deepEqual(built.short, []);
  assert.equal(built.capcutPlaybackVerified, false);
  console.log('Draft:', waitingDraft.outputs.timeline.value);
  console.log('Playable proxy:', waitingDraft.outputs.draftPreview.value);
  runner.decide(id, 'review-draft', waitingDraft.attempt, 'approve');
  await input(id, 'capcut-choice', {});
  const finish = await wait(id, 'finish', 'done');
  assert.equal((await readJson(finish.outputs.installReport.value)).state, 'skipped');
  assert.match(await readFile(finish.outputs.srt.value, 'utf8'), /00:00:00,045/);
  assert.match(await readFile(finish.outputs.timestamp.value, 'utf8'), /^0:00:00 - 0:00:0[6-9]/);
  console.log('Delivery:', finish.outputs.delivery.value);

  const lacking = await workspace('WAV SRT - Kiem ID thieu');
  const second = runner.start(lacking.id);
  await input(second, 'voice-input', { voice: intro, srt, script, editorial });
  await approve(second, 'review-content');
  await input(second, 'muse', {});
  await input(second, 'envato', { music });
  const source = await wait(second, 'audit', 'blocked');
  assert.match(source.message, /ID 001/);
  console.log('Missing ID:', source.message);
  runner.cancel(second);
  const montage = await workspace('WAV SRT - Montage va the chuong');
  const montageVoice = path.join(local, 'voice-montage.wav');
  const montageSrt = path.join(local, 'voice-montage.srt');
  const chapters = path.join(local, 'chapters-montage.json');
  const plan = path.join(local, 'editorial-montage.tsv');
  const config = path.join(local, 'montage-config.json');
  const stock = path.join(local, 'stock');
  await mkdir(stock, { recursive: true });
  await requireSuccess('ffmpeg.exe', [
    '-nostdin','-y','-v','error','-i',intro,'-f','lavfi','-t','10','-i','anullsrc=r=48000:cl=mono','-i',intro,
    '-filter_complex','[0:a]aresample=48000[a];[2:a]aresample=48000[b];[a][1:a][b]concat=n=3:v=0:a=1[out]',
    '-map','[out]','-c:a','pcm_s16le',montageVoice,
  ], local);
  await writeFile(montageSrt, '1\n00:00:00,045 --> 00:00:04,772\nThe sky is blue today.\n\n2\n00:00:14,840 --> 00:00:19,567\nThis is a local test.\n', 'utf8');
  await writeFile(chapters, JSON.stringify([
    { chapter:1, role:'intro', start:'00:00:00,000', end:'00:00:04,783', title:'Clear sky' },
    { chapter:2, role:'chapter', start:'00:00:14,783', end:'00:00:19,567', title:'Studio timing' },
  ]), 'utf8');
  await writeFile(plan, '1|1|R|Bầu trời|R: Sky view\n2|2|R|Kiểm timing|R: Studio wide shot\n', 'utf8');
  await writeFile(config, JSON.stringify({
    chapter_card:'PART', card_titles:['CLEAR SKY','STUDIO TIMING'],
    montage:[[['Đổi chương','R: Sky wide shot'],['Thẻ chương','R: Window frame^^PART 2']]],
  }), 'utf8');
  for (const [id, color] of [['001','steelblue'],['002','navy'],['003','teal'],['004','slategray']]) {
    await requireSuccess('ffmpeg.exe', ['-nostdin','-y','-v','error','-f','lavfi','-i',
      'color=c=' + color + ':s=1920x1080:r=30:d=11', '-an','-c:v','libx264','-preset','ultrafast','-threads','2',path.join(stock,id+'.mp4')], local);
  }
  const third = runner.start(montage.id);
  await input(third, 'voice-input', { voice:montageVoice, srt:montageSrt, chapters, editorial:plan, projectConfig:config });
  await approve(third, 'review-content');
  await input(third, 'muse', {});
  await input(third, 'envato', { music, real:stock });
  await approve(third, 'review-source');
  const multiDraft = await wait(third, 'review-draft', 'approval');
  const multi = await readJson(multiDraft.outputs.draftQa.value);
  assert.equal(multi.tracks.PICTURE, 4);
  assert.equal(multi.tracks['TEXT 1'], 1);
  assert.equal(multi.tracks['Favorites - Transition SFX'], 2);
  assert.deepEqual(multi.gaps_ms, []);
  assert.ok(multi.texts[0].text.includes('STUDIO TIMING'));
  const multiPreview = multiDraft.outputs.draftPreview.value;
  console.log('Montage and chapter card draft:', multiDraft.outputs.timeline.value);
  console.log('Montage and chapter card proxy:', multiPreview);
  runner.decide(third, 'review-draft', multiDraft.attempt, 'approve');
  await input(third, 'capcut-choice', {});
  await wait(third, 'finish', 'done');
  const checks = await Promise.all(['brain-whisper','brain-llama','brain-install'].map(name => checkBrain(name, brain)));
  console.log('Capability checks:', JSON.stringify(checks));
  await writeFile(path.join(local, 'verification.json'), JSON.stringify({ result: 'pass', workspace:full.root, run:id,
    infographic:infographic.outputs.preview.value, contact:infographic.outputs.contact.value, draft:waitingDraft.outputs.timeline.value,
    draftPreview:waitingDraft.outputs.draftPreview.value, delivery:finish.outputs.delivery.value,
    missingSourceMessage:source.message, montageDraft:multiDraft.outputs.timeline.value, montagePreview:multiPreview, checks }, null, 2) + '\n', 'utf8');
  console.log('Verification:', path.join(local, 'verification.json'));
} finally {
  runner.close();
  db.close();
}
