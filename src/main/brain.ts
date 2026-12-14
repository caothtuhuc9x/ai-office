import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Artifacts, ToolProfile } from '../shared/contracts.js';
import { recoverDraftTransaction, writeDraftJournal, type DraftOwner } from './brain-install.js';
import { commonsCandidates, csvRecords, downloadCommons, localCertificate, readStockManifest, requireStockProof, stockManifestCsv, type StockProof } from './brain-stock.js';
import { brainBrief } from './brain-template.js';
import { parseNarration, speechChunks, voiceChunkCache, voiceStudio } from './brain-voice.js';
import { fingerprintFile, guardedOutput, inside, requireSuccess, runProcess, writeJson } from './files.js';
import { CapabilityError, type ExecutionContext } from './runs.js';

const definitions: [string, string, string, ToolProfile['resource']?][] = [
  ['voice', 'Khoa’sBrain · WAV/SRT', 'Chuẩn hóa voice master PCM mono 48 kHz và kiểm SRT.', undefined],
  ['synthesize', 'Khoa’sBrain · VoiceStudio', 'Tạo giọng cục bộ và lấy mốc phiên âm thực theo từng chương.', 'heavy'],
  ['map', 'Khoa’sBrain · Mapping', 'Dùng build_mapping.py để tạo shotlist và bộ prompt theo nội dung.', undefined],
  ['infographic', 'Khoa’sBrain · Infographic', 'Render Canvas gốc và QA clip 1920×1080, 30 fps.', 'gpu'],
  ['audit', 'Khoa’sBrain · Kiểm nguồn', 'Dùng source_status.py và FFprobe để kiểm theo ID.', undefined],
  ['auto-sources', 'Khoa’sBrain · Nguồn có quyền dùng', 'Chọn footage theo ID và nhạc nền từ nguồn có hồ sơ quyền dùng.', 'heavy'],
  ['draft', 'Khoa’sBrain · Draft xem trước', 'Ráp nháp pycapcut và video kiểm timing.', 'capcut'],
  ['delivery', 'Khoa’sBrain · Bàn giao', 'Gom draft, SRT, timestamp, dub và báo cáo.', undefined],
  ['install', 'Khoa’sBrain · Cài draft', 'Kiểm cache, font, tiến trình và sao lưu trước khi ghi.', 'capcut'],
  ['whisper', 'Whisper cục bộ', 'Kiểm tải model faster-whisper có sẵn. Có thể nhập SRT đã soát.', 'gpu'],
  ['llama', 'llama.cpp cục bộ', 'Kiểm runtime dịch Qwen đang cài. Có thể nhập bản dịch đã duyệt.', 'gpu'],
  ['tts', 'DgtAutoTTS Eleven', 'Tạo voice và dub để ở chế độ tạm gác.', undefined],
];

export const brainTools: ToolProfile[] = definitions.map(([id, name, description, resource]) => ({
  id: 'brain-' + id, name, description, resource, kind: 'builtin', status: id === 'tts' ? 'action' : 'unchecked',
  detail: id === 'tts' ? 'Tạm gác. Nhập WAV/SRT hoặc dub đã có.' : undefined,
}));

type BrainPaths = { root: string; scripts: string; kit: string; python: string };
type Cue = { id: number; start: number; end: number; text: string; placement?: string };
type Chapter = { chapter: number; role: string; start: string; end: string; title?: string };
type Shot = { id: string; kind: 'A' | 'R' | 'I'; start: number; end: number; narration: string; summary: string; direction: string; overlay: string };
type Stream = { codec_type: string; width?: number; height?: number; r_frame_rate?: string; codec_name?: string; nb_read_frames?: string;
  duration?: string; duration_ts?: number; time_base?: string; sample_rate?: string; channels?: number;
  disposition?: { attached_pic?: number } };
type Media = { format: { duration: string }; streams: Stream[] };
type PreviewReport = {
  written_to: string; draft: string; draft_duration_s: number; lead_in_s: number; tracks: Record<string, number>;
  missing: string[]; short: unknown[]; omitted_effects?: string[]; font_fallback?: boolean; preview_only?: boolean; preview_scope?: string;
  linkedMedia?: Record<string, string>;
};
type DraftContent = {
  duration: number; tracks: { name: string; segments: { target_timerange: { start: number; duration: number } }[] }[];
  materials: { videos: { path: string }[]; audios: { path: string }[]; material_animations?: { animations: { path: string }[] }[];
    transitions?: { path: string }[] };
};

const legacyDir = (root: string) => path.join(root, '.claude', 'skills', 'documentary-capcut');
const pythonPath = (root: string, venv = '.venv') => path.join(root, venv, 'Scripts', 'python.exe');
function asset(name: string): string | URL {
  const resource = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packaged = resource ? path.join(resource, 'assets', 'brain', name) : undefined;
  return packaged && existsSync(packaged) ? packaged : new URL('../../assets/brain/' + name, import.meta.url);
}
const projectPath = (ctx: ExecutionContext) => path.join(ctx.attemptDir, 'project');
const voiceFolder = (root: string) => path.join(root, 'VOICE_BAM_V1');
const voiceWav = (root: string) => path.join(voiceFolder(root), 'VOICE_BAM_V1.wav');
const voiceSrt = (root: string) => path.join(voiceFolder(root), 'VOICE_BAM_V1.srt');
const positionedVoiceSrt = (root: string) => path.join(voiceFolder(root), 'VOICE_BAM_V1_POSITIONED.srt');
const chapterFile = (root: string) => path.join(voiceFolder(root), 'chapters.json');
const prod = (root: string, name: string) => path.join(root, 'production', name);
async function readText(name: string): Promise<string> {
  const bytes = await readFile(name);
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding).decode(bytes).replace(/\r\n/g, '\n');
}
const readJson = async <T>(name: string): Promise<T> => JSON.parse(await readText(name)) as T;
const ensure = (file: string) => access(file).then(() => true, () => false);
const filename = (text: string) => {
  const clean = text.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').trim().replace(/[. ]+$/, '').slice(0, 86).replace(/[. ]+$/, '');
  return clean && !/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i.test(clean) ? clean : 'Video AI Office';
};
const episodeDraftTitle = (episode: NonNullable<ExecutionContext['run']['episode']>) =>
  filename(filename(episode.title).slice(0, 62) + ' - ' + createHash('sha256').update(episode.id).digest('hex').slice(0, 16));
const envFor = (root: string): NodeJS.ProcessEnv => ({
  ...process.env, DOC_BRAIN: root, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', HF_HUB_OFFLINE: '1',
});
const rawInput = (ctx: ExecutionContext, id: string) => ctx.inputs[id]?.value;
function mustInput(ctx: ExecutionContext, id: string): string {
  const value = rawInput(ctx, id);
  if (!value) throw new Error('Thiếu dữ liệu của bước: ' + id);
  return value;
}

async function output(ctx: ExecutionContext, mapped: Record<string, string | undefined>): Promise<Artifacts> {
  const result: Artifacts = {};
  for (const port of ctx.step.outputs) {
    const item = mapped[port.id];
    if (item === undefined && port.optional) continue;
    result[port.id] = await guardedOutput(port, item ?? '', ctx.attemptDir);
  }
  return result;
}

function getPaths(root: string | undefined): BrainPaths {
  if (!root || !path.isAbsolute(root) || !existsSync(legacyDir(root))) {
    throw new CapabilityError('Chọn thư mục gốc Khoa’sBrain có bộ script documentary-capcut.');
  }
  return { root, scripts: path.join(legacyDir(root), 'scripts'), kit: path.join(legacyDir(root), 'assets', 'infographic_kit'), python: pythonPath(root) };
}
function needPython(paths: BrainPaths): void {
  if (!existsSync(paths.python)) throw new CapabilityError('Chưa có Python .venv của Khoa’sBrain. Xem SETUP_MAY_MOI.md trong thư mục nguồn.');
}

const timeLong = 60 * 60 * 1000;
const draftFps = 30;
const firstPictureLeadFrames = 12;
function ms(code: unknown): number {
  if (typeof code !== 'string') throw new Error('Timecode phải có dạng HH:MM:SS,mmm.');
  const match = /^(\d{1,2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(code);
  if (!match) throw new Error('Timecode không đúng: ' + code);
  return Number(match[1]) * timeLong + Number(match[2]) * 60000 + Number(match[3]) * 1000 + Number(match[4]);
}

function tc(value: number): string {
  return [Math.floor(value / timeLong), Math.floor(value / 60000) % 60, Math.floor(value / 1000) % 60]
    .map(part => String(part).padStart(2, '0')).join(':') + ',' + String(value % 1000).padStart(3, '0');
}

function cueList(contents: string, total: number): Cue[] {
  const raw = contents.replace(/\r\n?/g, '\n').trim();
  if (!raw) throw new Error('Tệp SRT rỗng.');
  const cues = raw.split(/\n\s*\n/).map((block, index) => {
    const [id, time, ...lines] = block.split('\n');
    const times = time?.trim().match(/^(\d{1,2}:\d{2}:\d{2}[,.]\d{3})\s+-->\s+(\d{1,2}:\d{2}:\d{2}[,.]\d{3})(?:\s+(X1:-?\d+\s+X2:-?\d+\s+Y1:-?\d+\s+Y2:-?\d+))?$/);
    const content = lines.join('\n').trim();
    if (!/^\d+$/.test(id.trim()) || !times || !content) throw new Error('Kiểm tra định dạng SRT ở cue ' + (index + 1) + '.');
    const start = ms(times[1]);
    const measuredEnd = ms(times[2]);
    const end = Math.min(total, measuredEnd);
    if (start >= end || measuredEnd > total + 35) throw new Error('Cue ' + (index + 1) + ' nằm ngoài thời lượng WAV.');
    return { id: index + 1, start, end, text: content, placement: times[3] };
  });
  for (let n = 1; n < cues.length; n++) {
    if (cues[n].start < cues[n - 1].end) throw new Error('SRT chồng thời gian ở cue ' + cues[n].id + '.');
  }
  return cues;
}

function makeChapters(raw: Chapter[] | undefined, total: number, cues: Cue[]): Chapter[] {
  const chapters = raw ?? [{ chapter: 1, role: 'intro', start: tc(0), end: tc(total) }];
  if (!Array.isArray(chapters) || !chapters.length) throw new Error('chapters.json cần là mảng chương có thời gian.');
  let previous = 0;
  const checked = chapters.map((chapter, index) => {
    const first = ms(chapter.start);
    const last = ms(chapter.end);
    const end = index === chapters.length - 1 ? total : last;
    if (chapter.chapter !== index + 1 || (index === 0 && first !== 0) || end - first < 3000
        || last > total + 10 || (index === chapters.length - 1 && Math.abs(last - end) > 10)) {
      throw new Error('Mốc chương ' + (index + 1) + ' không khớp voice. Mỗi chương phải dài ít nhất 3 giây, chương cuối khớp cuối WAV.');
    }
    const gap = first - previous;
    if (index && (gap < 6000 || gap > 16000)) throw new Error('Khoảng montage trước chương ' + (index + 1) + ' cần 6–16 giây cho hai shot.');
    previous = end;
    if (!cues.some(cue => first <= cue.start && cue.end <= end)) throw new Error('Chương ' + (index + 1) + ' chưa có phụ đề lời.');
    return { chapter: index + 1, start: tc(first), end: tc(end), role: chapter.role || (index === 0 ? 'intro' : 'chapter'),
      ...(typeof chapter.title === 'string' ? { title: chapter.title } : {}) };
  });
  for (const cue of cues) {
    if (!checked.some(chapter => ms(chapter.start) <= cue.start && cue.end <= ms(chapter.end))) {
      throw new Error('Cue ' + cue.id + ' nằm trong montage hoặc vượt ranh giới chương.');
    }
  }
  return checked;
}

const hiddenPython = [
  'import os, runpy, subprocess, sys',
  'popen = subprocess.Popen',
  'class HiddenProcess(popen):',
  '    def __init__(self, *args, creationflags=0, **kwargs):',
  '        super().__init__(*args, creationflags=creationflags | subprocess.CREATE_NO_WINDOW, **kwargs)',
  'subprocess.Popen = HiddenProcess',
  'script = sys.argv[1]',
  'sys.argv = sys.argv[1:]',
  'sys.path.insert(0, os.path.dirname(script))',
  'runpy.run_path(script, run_name="__main__")',
].join('\n');

function hiddenPythonArgs(args: string[]): string[] {
  if (process.platform !== 'win32' || args[0] !== '-B' || !args[1]?.endsWith('.py')) return args;
  return ['-B', '-c', hiddenPython, ...args.slice(1)];
}

async function task(ctx: ExecutionContext, paths: BrainPaths, executable: string, args: string[], cwd = ctx.attemptDir,
  timeout = 15 * 60_000, quiet = false) {
  return await requireSuccess(executable, executable === paths.python ? hiddenPythonArgs(args) : args, cwd, ctx.signal,
    quiet ? undefined : (message, warning) => ctx.log(warning ? 'warning' : 'info', message.trim()), timeout, envFor(paths.root));
}

async function media(ctx: ExecutionContext, paths: BrainPaths, item: string, count = false): Promise<Media> {
  const result = await task(ctx, paths, 'ffprobe.exe', [
    '-v', 'error', ...(count ? ['-count_frames', '-select_streams', 'v:0'] : []),
    '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,nb_read_frames,duration,duration_ts,time_base,sample_rate,channels:stream_disposition=attached_pic',
    '-of', 'json', item,
  ], ctx.attemptDir, count ? 5 * 60_000 : 30000, true);
  return JSON.parse(result.stdout) as Media;
}

async function normalizeVoice(ctx: ExecutionContext, paths: BrainPaths, from: string, to: string): Promise<number> {
  await task(ctx, paths, 'ffmpeg.exe', ['-nostdin', '-y', '-v', 'error', '-i', from,
    '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', to]);
  return voiceSamples(await media(ctx, paths, to));
}

function voiceSamples(info: Media): number {
  const audio = info.streams.find(stream => stream.codec_type === 'audio');
  if (audio?.channels !== 1 || audio.sample_rate !== '48000' || audio.codec_name !== 'pcm_s16le'
      || audio.time_base !== '1/48000' || !audio.duration_ts || !Number.isSafeInteger(audio.duration_ts) || audio.duration_ts < 1) {
    throw new Error('Voice master chưa đúng PCM 16-bit, 48 kHz mono.');
  }
  return audio.duration_ts;
}

function voiceMilliseconds(samples: number): number {
  const total = Math.round(samples / 48);
  if (!Number.isSafeInteger(total) || total < 3000 || total > 999 * 8000) {
    throw new Error('Voice master cần từ 3 giây và nằm trong giới hạn 999 shot của Brain.');
  }
  return total;
}

async function synthesizeVoice(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  const narration = parseNarration(await readText(mustInput(ctx, 'script')));
  if (narration.length > 300) throw new CapabilityError('Kịch bản vượt số chương có thể ráp trong một bài.');
  const language = ctx.run.episode?.language ?? rawInput(ctx, 'language');
  if (!language || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language)) throw new CapabilityError('Chọn ngôn ngữ lời đọc của bài.');
  const voiceId = rawInput(ctx, 'voiceId') || ctx.run.episode?.voiceId || '';
  const endpoint = rawInput(ctx, 'endpoint') || '';
  const client = voiceStudio(endpoint, voiceId, ctx.signal);
  const cache = await voiceChunkCache(ctx.sessionDir, ctx.attemptDir, endpoint, voiceId, language).catch(error => {
    ctx.log('warning', 'Không đọc được cache lời đã tạo. Tạo lại các đoạn cần dùng. ' + (error as Error).message);
    return undefined;
  });
  const segmentsDir = path.join(ctx.attemptDir, 'speech');
  const montageSamples = 480_000;
  const chapters: Chapter[] = [];
  const cuts: string[] = [];
  const cues: Cue[] = [];
  let samples = 0;
  await mkdir(segmentsDir, { recursive: true });
  if (narration.length > 1) {
    await task(ctx, paths, 'ffmpeg.exe', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono',
      '-t', '10', '-c:a', 'pcm_s16le', path.join(segmentsDir, 'montage.wav')]);
  }
  for (const chapter of narration) {
    if (chapter.chapter > 1) { cuts.push('montage.wav'); samples += montageSamples; }
    const start = Math.round(samples / 48);
    ctx.log('info', 'Tạo voice và đối chiếu phiên âm chương ' + chapter.chapter + '/' + narration.length + '.');
    for (const [index, words] of speechChunks(chapter.text).entries()) {
      ctx.signal.throwIfAborted();
      const stem = 'chapter-' + chapter.chapter + '-' + (index + 1);
      const raw = path.join(segmentsDir, stem + '-raw.wav');
      const normalized = stem + '.wav';
      const wavPath = path.join(segmentsDir, normalized);
      let aligned = await cache?.restore(words);
      ctx.signal.throwIfAborted();
      if (aligned) {
        await writeFile(wavPath, aligned.wav);
        ctx.log('info', 'Dùng lại đoạn voice đã tạo và đối chiếu, chương ' + chapter.chapter + ', đoạn ' + (index + 1) + '.');
      } else {
        await writeFile(raw, await client.speech(words));
        const count = await normalizeVoice(ctx, paths, raw, wavPath);
        const wav = await readFile(wavPath);
        if (wav.byteLength > 64_000_000) throw new CapabilityError('Đoạn WAV vượt dung lượng phiên âm VoiceStudio.');
        const transcribed = await client.transcribe(wav, words, language, Math.round(count / 48));
        aligned = { wav, samples: count, cues: transcribed };
        await cache?.save(words, aligned).catch(() => ctx.log('warning', 'Không lưu được cache đoạn voice đã đối chiếu.'));
      }
      const { samples: count, cues: transcribed } = aligned;
      const offset = Math.round(samples / 48);
      for (const cue of transcribed) {
        cues.push({ id: cues.length + 1, start: offset + cue.start, end: Math.min(Math.round((samples + count) / 48), offset + cue.end), text: cue.text });
      }
      samples += count;
      if (samples > 48 * 999 * 8000) throw new CapabilityError('Lời đọc vượt thời lượng có thể ráp trong một bài.');
      cuts.push(normalized);
    }
    chapters.push({ chapter: chapter.chapter, title: chapter.title, role: chapter.chapter === 1 ? 'intro' : 'chapter',
      start: tc(start), end: tc(Math.round(samples / 48)) });
  }
  const total = voiceMilliseconds(samples);
  const srtText = cues.map(cue => cue.id + '\n' + tc(cue.start) + ' --> ' + tc(cue.end) + '\n' + cue.text + '\n\n').join('');
  const validated = makeChapters(chapters, total, cueList(srtText, total));
  const list = path.join(segmentsDir, 'concat.txt');
  const voice = path.join(ctx.attemptDir, 'VOICE_BAM_V1.wav');
  const srt = path.join(ctx.attemptDir, 'VOICE_BAM_V1.srt');
  const chapterPath = path.join(ctx.attemptDir, 'chapters.json');
  await writeFile(list, cuts.map(name => 'file ' + name).join('\n') + '\n', 'utf8');
  await task(ctx, paths, 'ffmpeg.exe', ['-nostdin', '-y', '-v', 'error', '-f', 'concat', '-safe', '1', '-i', list, '-c:a', 'copy', voice]);
  if (voiceSamples(await media(ctx, paths, voice)) !== samples) throw new Error('Số mẫu WAV ghép chưa khớp với thời gian của phụ đề.');
  await Promise.all([writeFile(srt, srtText, 'utf8'), writeJson(chapterPath, validated)]);
  return output(ctx, { voice, srt, chapters: chapterPath });
}

async function copiedAsset(name: string, to: string): Promise<string> {
  await mkdir(path.dirname(to), { recursive: true });
  await writeFile(to, await readFile(asset(name)));
  return to;
}

async function cloneProject(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const name of ['project.json', 'AGENT_BRIEF.md', 'editorial_plan.tsv', 'production', 'VOICE_BAM_V1', 'narration', 'references']) {
    const original = path.join(from, name);
    if (await ensure(original)) await cp(original, path.join(to, name), { recursive: true, dereference: false, force: false, errorOnExist: true });
  }
  if (await ensure(path.join(from, 'inputs.json'))) {
    const input: { chapters: { chapter: number; role: string; mode: string }[] } = await readJson(path.join(from, 'inputs.json'));
    await writeJson(path.join(to, 'inputs.json'), {
      ...input,
      chapters: input.chapters.map(chapter => ({
        ...chapter, text: path.join(to, 'narration', 'chapter-' + chapter.chapter + '.txt'), files: [voiceWav(to)],
      })),
    });
  }
}

async function episodeConfig(ctx: ExecutionContext, root: string, configured: Record<string, unknown>): Promise<Record<string, unknown>> {
  const episode = ctx.run.episode;
  const references = ctx.run.references;
  if (!episode && !references) return configured;
  const muse = { ...((configured.muse && typeof configured.muse === 'object' && !Array.isArray(configured.muse)) ? configured.muse : {}) } as Record<string, unknown>;
  const rules = Array.isArray(configured.style_rules) ? configured.style_rules.filter(rule => typeof rule === 'string') : [];
  if (episode) {
    configured.title = filename(episode.title);
    configured.lang = episode.language;
    const selectedThread = episode.museThread || ctx.run.workflow.steps.find(step => step.id === 'muse')?.config.url;
    if (selectedThread) {
      const url = URL.parse(selectedThread);
      if (url?.protocol === 'https:' && ['muse.ai', 'www.muse.ai'].includes(url.hostname)
          && !url.username && !url.password && (episode.museThread || url.pathname !== '/')) muse.thread = url.href;
    }
  }
  if (references?.lockStyle) {
    if (references.style.trim()) {
      rules.push(references.style);
      muse.look = references.style;
    }
    if (references.format.trim()) rules.push(references.format);
  }
  if (references?.lockCharacters && references.characters.length) {
    const srcRoot = path.join(await realpath(ctx.workspace.root), '.ai-office', 'references');
    const descriptions = [];
    const images: { label: string; file: string }[] = [];
    for (const [index, character] of references.characters.entries()) {
      const label = character.name + ' [' + character.id + ']';
      descriptions.push(label + ' — ' + character.description);
      for (const [imageIndex, item] of character.images.entries()) {
        const absolute = path.resolve(ctx.workspace.root, item);
        const actual = await realpath(absolute).catch(() => undefined);
        const ext = path.extname(absolute).toLowerCase();
        if (path.isAbsolute(item) || !actual || !inside(srcRoot, actual) || !inside(srcRoot, absolute)
            || !['.png', '.jpg', '.jpeg', '.webp'].includes(ext) || (await lstat(absolute)).isSymbolicLink()
            || !(await stat(actual)).isFile()) {
          throw new CapabilityError('Ảnh tham chiếu của ' + character.name + ' đã thay đổi. Kiểm tra mục Tư liệu tham chiếu của dự án.');
        }
        const file = 'references/character-' + (index + 1) + '-' + (imageIndex + 1) + ext;
        await mkdir(path.join(root, 'references'), { recursive: true });
        await copyFile(actual, path.join(root, file));
        images.push({ label, file });
      }
    }
    rules.push('Nhân vật khóa khi xuất hiện trong shot: ' + descriptions.join(' | '));
    muse.people = 'Use these references only for characters named in the shot. Preserve each named character across shots: ' + descriptions.join(' | ');
    muse.reference_images = images;
  }
  return { ...configured, style_rules: rules, muse };
}

async function importVoice(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  const bundle = rawInput(ctx, 'bundle');
  const selected = bundle && (await ensure(voiceFolder(bundle)) ? voiceFolder(bundle) : bundle);
  const wavFile = rawInput(ctx, 'voice') ?? (selected ? path.join(selected, 'VOICE_BAM_V1.wav') : undefined);
  const srtFile = rawInput(ctx, 'srt') ?? (selected ? path.join(selected, 'VOICE_BAM_V1.srt') : undefined);
  if (!wavFile || !(await ensure(wavFile)) || !srtFile || !(await ensure(srtFile))) {
    throw new CapabilityError('Bổ sung voice và SRT vào bước Nhập voice và SRT. DgtAutoTTS đang tạm gác. Nếu có bản đã chốt, chọn thư mục VOICE_BAM_V1 hoặc chọn riêng hai tệp.');
  }
  const root = projectPath(ctx);
  await Promise.all([mkdir(voiceFolder(root), { recursive: true }), mkdir(path.join(root, 'narration'), { recursive: true })]);
  const total = voiceMilliseconds(await normalizeVoice(ctx, paths, wavFile, voiceWav(root)));
  const cues = cueList(await readText(srtFile), total);
  const chapterInput = rawInput(ctx, 'chapters') ?? (selected && await ensure(path.join(selected, 'chapters.json')) ? path.join(selected, 'chapters.json') : undefined);
  const chapters = makeChapters(chapterInput ? await readJson(chapterInput) : undefined, total, cues);
  const scriptFile = rawInput(ctx, 'script');
  const scriptText = scriptFile ? await readText(scriptFile) : '';
  const splitScript = scriptText && ctx.run.episode?.mode === 'topic'
    ? parseNarration(scriptText).map(chapter => chapter.text)
    : chapters.length === 1 ? [scriptText] : scriptText.split(/^\s*#{1,2}\s+\d+[^\r\n]*\r?\n/gm).map(part => part.trim()).filter(Boolean);
  if (scriptText && splitScript.length !== chapters.length) {
    throw new Error('Kịch bản nhiều chương cần heading “## 1”, “## 2”… và đủ ' + chapters.length + ' phần.');
  }
  for (const chapter of chapters) {
    const selectedCues = cues.filter(cue => ms(chapter.start) <= cue.start && cue.end <= ms(chapter.end));
    const text = splitScript[chapter.chapter - 1] || selectedCues.map(cue => cue.text).join('\n');
    await writeFile(path.join(root, 'narration', 'chapter-' + chapter.chapter + '.txt'), text + '\n', 'utf8');
  }
  const configPath = rawInput(ctx, 'projectConfig');
  const config = configPath ? await readJson<Record<string, unknown>>(configPath) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('project.json cần một đối tượng JSON.');
  const included = ['lang','chapter_card','chapter_titles','style_rules','montage','real_groups','muse','card_titles','label_sfx','info_sfx','motion','look','seed','lead_in_frames','ai_in_point_s'];
  const passed = Object.fromEntries(Object.entries(config).filter(([key]) => included.includes(key)));
  if (passed.muse && typeof passed.muse === 'object') delete (passed.muse as Record<string, unknown>).reference_images;
  const projectTitle = filename(typeof config.title === 'string' ? config.title : ctx.workspace.name);
  const fallbackMontage = chapters.slice(0, -1).map((chapter, index) => [
    ['Chuyển từ chương ' + chapter.chapter, 'I: ' + (chapter.title ?? chapter.role)],
    ['Mở chương ' + chapters[index + 1].chapter, 'I: ' + (chapters[index + 1].title ?? chapters[index + 1].role)],
  ]);
  // The legacy timing scripts accept plain timecodes. Keep placement in the SRT exposed to the reviewer and delivery.
  const positionedSrt = cues.some(cue => cue.placement) ? positionedVoiceSrt(root) : undefined;
  const formatCues = (withPlacement: boolean) => cues.map(cue => {
    const placement = withPlacement && cue.placement ? ' ' + cue.placement : '';
    return cue.id + '\n' + tc(cue.start) + ' --> ' + tc(cue.end) + placement + '\n' + cue.text + '\n\n';
  }).join('');
  const qaFile = path.join(ctx.attemptDir, 'voice_qa.json');
  const projectConfig = await episodeConfig(ctx, root, { lang: 'und', montage: fallbackMontage, ...passed, title: projectTitle, fps: draftFps });
  await Promise.all([
    writeFile(voiceSrt(root), formatCues(false), 'utf8'),
    ...(positionedSrt ? [writeFile(positionedSrt, formatCues(true), 'utf8')] : []),
    writeFile(path.join(root, 'AGENT_BRIEF.md'), brainBrief, 'utf8'),
    writeJson(chapterFile(root), chapters),
    writeJson(path.join(root, 'project.json'), projectConfig),
    writeJson(path.join(root, 'inputs.json'), { chapters: chapters.map(chapter => ({
      chapter: chapter.chapter, role: chapter.role, mode: 'full', text: path.join(root, 'narration', 'chapter-' + chapter.chapter + '.txt'),
      files: [voiceWav(root)],
    })) }),
    writeJson(qaFile, { sampleRate: 48000, channels: 1, durationMs: total, cues: cues.length, chapters: chapters.length,
      transcriptSource: scriptFile ? 'supplied-script' : 'SRT', input: { wav: wavFile, srt: srtFile }, playbackReviewed: false }),
  ]);
  return output(ctx, { project: root, srt: positionedSrt ?? voiceSrt(root), voice: voiceWav(root), voiceQa: qaFile });
}

function replaceExact(text: string, original: string, changed: string): string {
  if (!text.includes(original)) throw new CapabilityError('Phiên bản script Khoa’sBrain đã khác bản hỗ trợ. Cần đối chiếu adapter trước khi chạy.');
  return text.replace(original, changed);
}

async function legacyCopy(ctx: ExecutionContext, paths: BrainPaths, name: string, compile: (source: string) => string): Promise<string> {
  const scripts = path.join(ctx.attemptDir, 'adapter');
  await mkdir(scripts, { recursive: true });
  const original = await readText(path.join(paths.scripts, name));
  const target = path.join(scripts, name);
  await Promise.all([copyFile(path.join(paths.scripts, 'common.py'), path.join(scripts, 'common.py')),
    writeFile(target, compile(original), 'utf8')]);
  return target;
}

async function projectShots(root: string): Promise<Shot[]> {
  const shots = await readJson<Shot[]>(prod(root, 'shots.json'));
  if (!Array.isArray(shots) || !shots.length || shots.length > 999 || shots.some(shot => !/^\d{3}$/.test(shot.id) || !['A','R','I'].includes(shot.kind))) {
    throw new Error('Shotlist bị thiếu hoặc có ID sai. Mỗi bài hỗ trợ tối đa 999 shot.');
  }
  return shots;
}

async function mapProject(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  needPython(paths);
  const root = projectPath(ctx);
  await cloneProject(mustInput(ctx, 'project'), root);
  const chapters = await readJson<Chapter[]>(chapterFile(root));
  const total = ms(chapters.at(-1)!.end);
  const cues = cueList(await readText(voiceSrt(root)), total);
  const editorial = path.join(root, 'editorial_plan.tsv');
  const manualPlan = rawInput(ctx, 'editorial');
  if (manualPlan) {
    await copyFile(manualPlan, editorial);
  } else {
    const rows = chapters.map(chapter => {
      const a = ms(chapter.start);
      const b = ms(chapter.end);
      const current = cues.filter(cue => a <= cue.start && cue.end <= b);
      const count = Math.ceil((b - a) / 8000);
      const clean = (value: string) => value.replace(/[\r\n|~^]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 210);
      const shotDirections = Array.from({ length: count }, (_, index) => {
        const center = a + (index + .5) * (b - a) / count;
        const nearest = current.find(cue => cue.start <= center && center < cue.end)
          ?? current.reduce((best, cue) => Math.abs(cue.start - center) < Math.abs(best.start - center) ? cue : best);
        return 'I: ' + clean(nearest.text);
      });
      return [current[0].id, current.at(-1)!.id, 'I', clean(chapter.title ?? current[0].text), shotDirections.join('~')].join('|');
    });
    await writeFile(editorial, '# Bản nháp từ lời đã chốt. Duyệt và thay editorial plan để chọn footage thật hoặc Muse.\n' + rows.join('\n') + '\n', 'utf8');
  }
  const mappingScript = await legacyCopy(ctx, paths, 'build_mapping.py', original => replaceExact(replaceExact(replaceExact(
    original, "line.split('|')", "line.split('|', 4)"), "'R': 'real — chờ Claude tìm/tải'", "'R': 'real — chờ footage đã duyệt'"),
    "start = caps[a - 1]['start']; end =", "start = ch['start_ms'] if a == ch['first'] else caps[a - 1]['start']; end ="));
  await task(ctx, paths, paths.python, ['-B', mappingScript, root]);
  const shots = await projectShots(root);
  let musePack: string | undefined;
  if (shots.some(shot => shot.kind === 'A')) {
    const museScript = await legacyCopy(ctx, paths, 'pack_muse.py', original => {
      let script = replaceExact(original, 'Chi gui qua Claude in Chrome co VPN, khong dung trinh duyet in-app (de bi ban tai khoan).',
        'Tai pack va mo dung thread Muse bang tai khoan cua ban. Chi gui ID con thieu.');
      script = replaceExact(script, '    archive = P /', [
        '    refs = m.get("reference_images", [])',
        '    if refs:',
        '        (out / "REFERENCES.txt").write_text("\\n".join(r["file"] + " — " + r["label"] for r in refs) + "\\n", encoding="utf-8")',
        '    archive = P /',
      ].join('\n'));
      script = replaceExact(script, '        for f in sorted(out.iterdir()): z.write(f, f.name)',
        '        for f in sorted(out.iterdir()): z.write(f, f.name)\n        for r in refs: z.write(P / r["file"], r["file"])');
      return replaceExact(script, 'len(z.namelist()) == nb + 3', 'len(z.namelist()) == nb + 3 + (1 + len(refs) if refs else 0)');
    });
    await task(ctx, paths, paths.python, ['-B', museScript, root]);
    const archives = (await readdir(path.join(root, 'production'))).filter(name => name.endsWith('_MUSE_PROMPT_PACK_V1.zip'));
    if (archives.length !== 1) throw new Error('Không xác định được gói prompt Muse V1.');
    musePack = prod(root, archives[0]);
  }

  const hook = prod(root, 'HOOK.md');
  if (rawInput(ctx, 'hook')) await copyFile(mustInput(ctx, 'hook'), hook);
  else {
    const first = shots.filter(shot => shot.start < Math.min(total, 60000));
    await writeFile(hook, [
      '# Hook theo lời đã chốt',
      '',
      'Bản nháp để duyệt. Mốc tính từ voice master.',
      '',
      '| Shot | Trong voice | Hướng hình |',
      '| --- | --- | --- |',
      ...first.map(shot => '| ' + shot.id + ' | ' + tc(shot.start) + ' → ' + tc(shot.end) + ' | ' + shot.direction.replace(/\|/g,' / ') + ' |'),
      '',
    ].join('\n'), 'utf8');
  }
  const qa: { script_srt_normalized_differences: unknown[] } = await readJson(prod(root, 'QA.json'));
  if (qa.script_srt_normalized_differences.length > 0) {
    ctx.log('warning', 'Kịch bản và lời trên SRT có khác biệt. Xem QA mapping trước khi duyệt nội dung.');
  }
  return output(ctx, { project: root, mapping: prod(root, 'MAPPING.md'), shots: prod(root, 'shots.json'),
    scene: prod(root, 'SCENE_MAP.srt'), hook, musePack, sourceRequest: prod(root, 'REAL_FOOTAGE_REQUEST.csv'), mappingQa: prod(root, 'QA.json') });
}

type Storyboard = { title?: string; mode?: 'sequence' | 'numeric' | 'comparison' | 'sky'; labels?: string[] };
function boards(data: unknown): Record<string, Storyboard> {
  if (data === undefined) return {};
  const raw = (data as { shots?: Record<string, Storyboard> }).shots;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Bố cục infographic cần đối tượng shots chứa ID và mô tả.');
  const result: Record<string, Storyboard> = {};
  for (const [id, board] of Object.entries(raw)) {
    if (!/^\d{3}$/.test(id) || !board || typeof board !== 'object'
      || (board.mode && !['sequence', 'numeric', 'comparison', 'sky'].includes(board.mode))
      || (board.title !== undefined && typeof board.title !== 'string')
      || (board.labels && (!Array.isArray(board.labels) || board.labels.some(value => typeof value !== 'string')))) {
      throw new Error('Bố cục infographic không hợp lệ: ' + id);
    }
    result[id] = { mode: board.mode, title: board.title?.trim().slice(0, 145),
      labels: board.labels?.filter(item => item.trim()).slice(0, 3).map(value => value.trim().slice(0, 145)) };
  }
  return result;
}

const csvCell = (value: unknown) => '"' + String(value ?? '').replaceAll('"', '""') + '"';
function roundedFrame(msTime: number): number {
  const frames = msTime * draftFps / 1000;
  const lower = Math.floor(frames);
  return frames - lower === .5 ? lower + lower % 2 : Math.round(frames);
}

async function draftEndFrame(ctx: ExecutionContext, paths: BrainPaths, root: string, voiceEnd: number): Promise<number> {
  const cues = cueList(await readText(voiceSrt(root)), voiceEnd);
  const source = await media(ctx, paths, voiceWav(root));
  const audio = source.streams.find(stream => stream.codec_type === 'audio');
  const samples = audio?.duration_ts;
  if (typeof samples !== 'number' || !Number.isSafeInteger(samples) || samples <= 0 || audio?.time_base !== '1/48000') {
    throw new Error('Không xác định được số mẫu của voice master PCM 48 kHz.');
  }
  const voiceFrames = Math.ceil(samples * draftFps / 48000);
  const speechWithTail = roundedFrame(cues.at(-1)!.end) + draftFps;
  return Math.max(voiceFrames, speechWithTail);
}

async function renderProject(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  needPython(paths);
  const input = mustInput(ctx, 'project');
  const shots = (await projectShots(input)).filter(shot => shot.kind === 'I');
  const root = projectPath(ctx);
  const info = path.join(root, 'INFOGRAPHIC');
  const source = path.join(info, 'src');
  const render = path.join(info, 'render');
  await Promise.all([mkdir(render, { recursive: true }), mkdir(source, { recursive: true }),
    mkdir(path.join(root, 'production'), { recursive: true }), mkdir(voiceFolder(root), { recursive: true })]);
  const qa = path.join(render, 'render_qa.csv');
  const header = 'ID,cell_s,frames_expected,frames,clip_s,diff_ms,res,fps,codec,overlay_baked,status';
  if (!shots.length) {
    await writeFile(qa, '\uFEFF' + header + '\n', 'utf8');
    ctx.log('info', 'Bài không có shot I, chuyển sang nguồn đã nhập.');
    return output(ctx, { infographics: render, renderQa: qa });
  }
  const storyboard = rawInput(ctx, 'storyboard');
  const layouts = boards(storyboard ? await readJson(storyboard) : undefined);
  const filenames = ['index.html','prep_shots.py','qa_render.py'];
  await Promise.all([
    ...filenames.map(name => copyFile(path.join(paths.kit, name), path.join(source, name))),
    copyFile(path.join(paths.kit, 'lib.example.js'), path.join(source, 'lib.js')),
    copiedAsset('scenes.js', path.join(source, 'scenes.js')),
    copyFile(prod(input, 'mapping.csv'), prod(root, 'mapping.csv')), copyFile(voiceSrt(input), voiceSrt(root)),
  ]);
  await writeFile(path.join(source, 'art-direction.js'),
    'const AI_OFFICE_SHOTS = ' + JSON.stringify(Object.fromEntries(shots.map(shot => [shot.id, shot]))) + ';\n'
    + 'const AI_OFFICE_STORYBOARD = ' + JSON.stringify(layouts) + ';\n', 'utf8');
  const entry = path.join(source, 'index.html');
  await writeFile(entry, replaceExact(await readText(entry), '<script src="scenes.js">', '<script src="art-direction.js"></script><script src="scenes.js">'), 'utf8');
  await task(ctx, paths, paths.python, ['-B', path.join(source, 'prep_shots.py')]);
  const timingCode = await readText(path.join(source, 'shots.js'));
  const expected = JSON.parse(timingCode.slice(timingCode.indexOf('{'), timingCode.indexOf(';\nconst GROUPS'))) as Record<string, { frames: number }>;
  if (Object.keys(expected).length !== shots.length) throw new Error('Số cảnh I không khớp giữa mapping và bảng render.');
  const drawing = await copiedAsset('render.mjs', path.join(ctx.attemptDir, 'adapter', 'render.mjs'));
  await task(ctx, paths, 'node.exe', [drawing, render, source], ctx.attemptDir, 3 * 60 * 60_000);
  await task(ctx, paths, paths.python, ['-B', path.join(source, 'qa_render.py')], ctx.attemptDir, 60 * 60_000);
  const records = [];
  for (const shot of shots) {
    const clip = path.join(render, shot.id + '.mp4');
    if (!(await ensure(clip))) throw new Error('Infographic thiếu clip ' + shot.id);
    const stream = (await media(ctx, paths, clip, true)).streams[0];
    const frames = Number(stream?.nb_read_frames);
    const target = expected[shot.id]?.frames;
    if (frames !== target || target !== roundedFrame(shot.end) - roundedFrame(shot.start)
        || stream.width !== 1920 || stream.height !== 1080 || stream.r_frame_rate !== '30/1' || stream.codec_name !== 'h264') {
      throw new Error('Infographic ' + shot.id + ' sai số frame hoặc thông số 1920×1080, 30 fps.');
    }
    const cell = (shot.end - shot.start) / 1000;
    records.push([shot.id,cell.toFixed(3),target,frames,(frames/30).toFixed(3),Math.round((frames/30-cell)*1000),
      '1920x1080','30/1','h264',shot.overlay,'ok'].map(csvCell).join(','));
  }
  await writeFile(qa, '\uFEFF' + header + '\n' + records.join('\n') + '\n', 'utf8');
  const qaTool = await copiedAsset('media_util.py', path.join(ctx.attemptDir, 'adapter', 'media_util.py'));
  await task(ctx, paths, paths.python, ['-B', qaTool, 'sheets', render, qa], ctx.attemptDir, 60 * 60_000);
  return output(ctx, { infographics: render, preview: path.join(render, shots[0].id + '.mp4'),
    contact: path.join(render, 'contact_01.png'), renderQa: qa });
}

async function walkFiles(root: string): Promise<string[]> {
  const all: string[] = [];
  async function walk(folder: string, level: number) {
    if (level > 8) throw new Error('Thư mục đầu vào lồng quá 8 cấp: ' + folder);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const location = path.join(folder, entry.name);
      if (entry.isDirectory() && entry.name !== '_orig' && !entry.name.startsWith('.')) await walk(location, level + 1);
      if (entry.isFile()) all.push(location);
      if (all.length > 30_000) throw new Error('Chọn thư mục hẹp hơn, tối đa 30.000 tệp.');
    }
  }
  await walk(root, 0);
  return all;
}

async function hasFootageVideo(ctx: ExecutionContext, paths: BrainPaths, item: string): Promise<boolean> {
  const probe = await runProcess('ffprobe.exe', [
    '-v', 'error', '-select_streams', 'V:0', '-show_entries', 'stream=codec_type', '-show_error', '-of', 'json', item,
  ], ctx.attemptDir, ctx.signal, undefined, 30_000, envFor(paths.root));
  const result: { streams?: unknown[]; error?: { code: number } } = JSON.parse(probe.stdout || '{}');
  if (probe.code) {
    if (typeof result.error?.code === 'number') return false;
    throw new Error('ffprobe.exe thoát mã ' + probe.code + '\n' + probe.stderr.trim().slice(-1800));
  }
  if (!Array.isArray(result.streams)) throw new Error('FFprobe không trả về danh sách luồng cho ' + item);
  return result.streams.length > 0;
}

const stockVideo = /\.(mp4|mov|mkv|webm)$/i;
const stockAudio = /\.(wav|mp3|ogg|oga|opus|m4a|flac|aac|aiff?)$/i;
const matchesShot = (item: string, id: string) => stockVideo.test(item) && new RegExp('^' + id + '(?:\\D.*)?$', 'i').test(path.parse(item).name);

async function stockManifest(folder: string): Promise<StockProof[]> {
  const manifest = path.join(folder, 'MANIFEST.csv');
  if (!await ensure(manifest)) return [];
  const meta = await lstat(manifest);
  if (!meta.isFile() || meta.isSymbolicLink() || meta.size > 4_000_000) throw new CapabilityError('MANIFEST.csv cần là tệp CSV cục bộ nhỏ hơn 4 MB.');
  const stock = await realpath(folder);
  const proof = readStockManifest(await readText(manifest));
  for (const row of proof) {
    const certificate = localCertificate(row.licenseUrl);
    if (!certificate || row.license.toLowerCase() !== 'envato elements') continue;
    const file = path.join(stock, certificate);
    const entry = await lstat(file).catch(() => null);
    if (!entry?.isFile() || entry.isSymbolicLink() || entry.size < 20 || entry.size > 5_000_000 || !inside(stock, await realpath(file))) continue;
    const bytes = await readFile(file);
    const isPdf = /\.pdf$/i.test(file);
    if (isPdf ? bytes.toString('ascii', 0, 5) !== '%PDF-' : !/\benvato\b/i.test(bytes.toString('utf8'))) continue;
    row.certificatePath = file;
    row.certificateSha256 = createHash('sha256').update(bytes).digest('hex');
  }
  return proof;
}

async function writeStockManifest(folder: string, items: StockProof[]): Promise<void> {
  for (const row of items) {
    if (!row.certificatePath) continue;
    const name = localCertificate(row.licenseUrl)!;
    const bytes = await readFile(row.certificatePath);
    if (createHash('sha256').update(bytes).digest('hex') !== row.certificateSha256) {
      throw new CapabilityError('Chứng nhận Envato đã thay đổi cho ' + row.id + '. Kiểm lại tệp nguồn.');
    }
    await writeFile(path.join(folder, name), bytes);
  }
  await writeFile(path.join(folder, 'MANIFEST.csv'), stockManifestCsv(items));
}

async function copySources(ctx: ExecutionContext, paths: BrainPaths, shots: Shot[], input: string | undefined, target: string,
  checkRights = false, exactFiles?: ReadonlySet<string>): Promise<string[]> {
  await mkdir(target, { recursive: true });
  if (!input || !shots.length) return [];
  const sourceFiles = await walkFiles(input);
  const rights = checkRights ? await stockManifest(input) : [];
  const used: StockProof[] = [];
  const invalid: string[] = [];
  for (const shot of shots) {
    const list = sourceFiles.filter(item => matchesShot(item, shot.id) && (!exactFiles || exactFiles.has(item)));
    const exact = list.filter(item => path.parse(item).name === shot.id);
    const candidates = exact.length ? exact : list;
    if (!candidates.length) continue; // source_status.py reports the exact missing ID
    if (candidates.length > 1) {
      invalid.push(shot.id);
      ctx.log('warning', 'Trùng nguồn cho ' + shot.id + ': ' + candidates.map(item => path.basename(item)).join(', '));
      continue;
    }
    const item = candidates[0];
    const ext = path.extname(item).toLowerCase();
    const proof = checkRights ? requireStockProof(rights, shot.id, item) : undefined;
    if (list.length > 1) ctx.log('warning', 'Có biến thể của ' + shot.id + '. Đã dùng tệp có tên đúng ID.');
    if (ext === '.mp4' || ext === '.mov') {
      await copyFile(item, path.join(target, shot.id + ext));
    } else {
      if (!(await hasFootageVideo(ctx, paths, item))) {
        ctx.log('warning', 'Không đọc được nguồn ID ' + shot.id + ' (' + path.basename(item) + ').');
        continue;
      }
      const destination = path.join(target, shot.id + '.mp4');
      await task(ctx, paths, 'ffmpeg.exe', ['-nostdin','-y','-v','error','-i',item,
        '-map','0:V:0','-an','-c:v','libx264','-preset','fast','-pix_fmt','yuv420p','-movflags','+faststart',destination]);
    }
    if (proof) used.push({ ...proof, file: shot.id + (ext === '.mov' ? ext : '.mp4') });
  }
  const manifest = path.join(input, 'MANIFEST.csv');
  if (checkRights) await writeStockManifest(target, used);
  else if (await ensure(manifest) && !(await lstat(manifest)).isSymbolicLink()) await copyFile(manifest, path.join(target, 'MANIFEST.csv'));
  return invalid;
}

async function musicProof(music: string, stock: string | undefined): Promise<StockProof> {
  const inMusicDir = await stockManifest(path.dirname(music));
  const hasMusic = inMusicDir.some(row => row.id === 'MUSIC' && row.file === path.basename(music));
  if (hasMusic || !stock || path.dirname(music) === stock || !inside(stock, music)) return requireStockProof(inMusicDir, 'MUSIC', music);
  return requireStockProof(await stockManifest(stock), 'MUSIC', music);
}

async function commonsSource(ctx: ExecutionContext, paths: BrainPaths, id: string, query: string, kind: 'video' | 'audio',
  folder: string, minimum: number, used = new Set<string>()): Promise<{ file: string; proof: StockProof } | undefined> {
  const candidates = await commonsCandidates(query, kind, ctx.signal).catch(error => {
    if (!(error instanceof CapabilityError)) throw error;
    throw new CapabilityError((id === 'MUSIC' ? 'Nhạc nền. ' : 'Footage ' + id + '. ') + error.message);
  });
  for (const candidate of candidates.filter(item => !used.has(item.proof.sourceUrl)).slice(0, 3)) {
    const name = id + candidate.extension;
    const file = path.join(folder, name);
    let accepted = false;
    try {
      await downloadCommons(candidate, kind, file, ctx.signal);
      const details = await media(ctx, paths, file);
      const stream = details.streams.find(track => track.codec_type === kind && track.disposition?.attached_pic !== 1);
      if (stream && Number(stream.duration ?? details.format.duration) >= minimum) {
        accepted = true;
        used.add(candidate.proof.sourceUrl);
        return { file, proof: { ...candidate.proof, id, file: name } };
      }
    } catch {
      ctx.signal.throwIfAborted();
      ctx.log('warning', 'Không đọc được một kết quả Wikimedia Commons cho ' + id + '.');
    } finally {
      if (!accepted) await unlink(file).catch(() => {});
    }
  }
  return undefined;
}

async function autoSources(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  const episode = ctx.run.episode;
  const records = csvRecords(await readText(mustInput(ctx, 'sourceRequest')));
  const ids = records.map(row => row.id);
  if (new Set(ids).size !== ids.length || ids.some(id => !/^\d{3}$/.test(id))) throw new Error('Bảng yêu cầu footage bị thiếu hoặc trùng ID.');
  const project = rawInput(ctx, 'project');
  const shots = project ? (await projectShots(project)).filter(shot => shot.kind === 'R') :
    records.map(row => ({ id: row.id, kind: 'R' as const, start: ms(row.start), end: ms(row.end), narration: '', summary: '',
      direction: row.english_query || row.subject_action_angle, overlay: '' }));
  if (shots.map(shot => shot.id).join(',') !== ids.join(',')) throw new Error('Bảng yêu cầu footage sai ID so với mapping đã duyệt.');
  const chosenStock = episode?.stockFolder || rawInput(ctx, 'stock');
  if (chosenStock && !(await stat(chosenStock).catch(() => null))?.isDirectory()) throw new CapabilityError('Chọn lại thư mục nguồn có MANIFEST.csv cho bài.');
  const stock = chosenStock ? await realpath(chosenStock) : undefined;
  const localFiles = stock ? await walkFiles(stock) : [];
  const manifest = stock ? await stockManifest(stock) : [];
  const footage = path.join(ctx.attemptDir, 'footage');
  const musicFolder = path.join(ctx.attemptDir, 'music');
  await Promise.all([mkdir(footage, { recursive: true }), mkdir(musicFolder, { recursive: true })]);
  let music: string | undefined;
  let proof: StockProof | undefined;
  const enteredMusic = episode?.music || rawInput(ctx, 'music');
  if (enteredMusic) {
    if (!(await stat(enteredMusic).catch(() => null))?.isFile()) throw new CapabilityError('Tệp nhạc đã chọn không còn. Chọn lại nhạc có MANIFEST.csv.');
    music = await realpath(enteredMusic);
    proof = await musicProof(music, stock);
    const info = await media(ctx, paths, music);
    if (!info.streams.some(stream => stream.codec_type === 'audio') || !(Number(info.format.duration) > 6.1)) {
      throw new CapabilityError('Tệp nhạc đã chọn cần có luồng audio dài hơn 6,1 giây.');
    }
  } else {
    for (const row of manifest.filter(row => row.id === 'MUSIC')) {
      const matches = localFiles.filter(item => stockAudio.test(item) && path.basename(item) === row.file);
      if (matches.length !== 1) continue;
      const candidate = matches[0];
      try {
        const checked = requireStockProof(manifest, 'MUSIC', candidate);
        const info = await media(ctx, paths, candidate);
        if (info.streams.some(stream => stream.codec_type === 'audio') && Number(info.format.duration) > 6.1) {
          music = candidate;
          proof = checked;
          break;
        }
      } catch {
        ctx.signal.throwIfAborted();
        ctx.log('warning', 'Bỏ qua một bản nhạc trong kho vì tệp hoặc hồ sơ quyền dùng chưa hợp lệ.');
      }
    }
  }
  const expectedFiles = new Set<string>();
  const pending: Shot[] = [];
  for (const shot of shots) {
    const matches = localFiles.filter(item => matchesShot(item, shot.id));
    const exact = matches.filter(item => path.parse(item).name === shot.id);
    const candidates = exact.length ? exact : matches;
    if (!candidates.length) { pending.push(shot); continue; }
    if (candidates.length > 1) throw new CapabilityError('Trùng footage ' + shot.id + ' trong kho đã chọn.');
    const item = candidates[0];
    try {
      requireStockProof(manifest, shot.id, item);
      expectedFiles.add(item);
    } catch (error) {
      if (!(error instanceof CapabilityError)) throw error;
      ctx.log('warning', error.message);
      pending.push(shot);
    }
  }
  await copySources(ctx, paths, shots.filter(shot => !pending.includes(shot)), stock, footage, true, expectedFiles);
  const footageProof = await stockManifest(footage);
  const usedUrls = new Set(footageProof.map(row => row.sourceUrl));
  const missing = [];
  for (const shot of pending) {
    const query = records.find(row => row.id === shot.id)?.english_query || shot.direction;
    const result = await commonsSource(ctx, paths, shot.id, query, 'video', footage, Math.max(3, (shot.end - shot.start) / 1000), usedUrls);
    if (result) footageProof.push(result.proof);
    else missing.push(shot.id);
  }
  if (!music) {
    const result = await commonsSource(ctx, paths, 'MUSIC', 'instrumental ambient music', 'audio', musicFolder, 6.11);
    if (result) { music = result.file; proof = result.proof; }
  }
  if (missing.length || !music || !proof) {
    const what = [missing.length ? 'footage ' + missing.join(', ') : '', !music ? 'nhạc nền' : ''].filter(Boolean).join(' và ');
    const supplied = stock ? ' Bổ sung tệp và MANIFEST.csv tại ' + stock + ', sau đó thử lại.' : ' Chọn kho có MANIFEST.csv hoặc nhập nguồn qua Envato.';
    throw new CapabilityError('Không tìm được ' + what + ' có quyền dùng và đủ thời lượng trong kho cục bộ hoặc Wikimedia Commons.' + supplied);
  }
  const bgm = path.join(musicFolder, path.basename(music));
  await Promise.all([
    ...(music === bgm ? [] : [copyFile(music, bgm)]),
    writeStockManifest(musicFolder, [proof]),
    ...(shots.length ? [writeStockManifest(footage, footageProof)] : []),
  ]);
  return output(ctx, { music: bgm, real: shots.length ? footage : undefined });
}

async function auditProject(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  needPython(paths);
  const root = projectPath(ctx);
  await cloneProject(mustInput(ctx, 'project'), root);
  const shots = await projectShots(root);
  const info = path.join(root, 'INFOGRAPHIC', 'render');
  const real = path.join(root, 'SOURCE_REAL');
  const ai = path.join(root, 'SOURCE_MUSE');
  await mkdir(path.dirname(info), { recursive: true });
  await cp(mustInput(ctx, 'infographics'), info, { recursive: true });
  const verifyRights = !!ctx.run.episode;
  const duplicates = [
    ...await copySources(ctx, paths, shots.filter(shot => shot.kind === 'A'), rawInput(ctx, 'muse'), ai),
    ...await copySources(ctx, paths, shots.filter(shot => shot.kind === 'R'), rawInput(ctx, 'real'), real, verifyRights),
  ];
  const bgm = mustInput(ctx, 'music');
  const bgmProof = verifyRights ? await musicProof(bgm, rawInput(ctx, 'real')) : undefined;
  const bgmInfo = await media(ctx, paths, bgm);
  const musicIssue = 'Nhạc nền phải có luồng audio dài hơn 6 giây để nối nhạc an toàn. Thay tệp ở Nhập footage và nhạc.';
  if (!bgmInfo.streams.some(stream => stream.codec_type === 'audio')) throw new CapabilityError(musicIssue);
  const copiedMusic = path.join(root, 'MUSIC', filename(path.parse(bgm).name) + '.wav');
  await mkdir(path.dirname(copiedMusic), { recursive: true });
  await task(ctx, paths, 'ffmpeg.exe', ['-nostdin', '-y', '-v', 'error', '-i', bgm,
    '-map', '0:a:0', '-c:a', 'pcm_f64le', '-rf64', 'auto', copiedMusic]);
  const musicDuration = Number((await media(ctx, paths, copiedMusic)).format.duration);
  if (!Number.isFinite(musicDuration) || musicDuration <= 6.1) throw new CapabilityError(musicIssue);
  if (bgmProof) await writeStockManifest(path.join(root, 'MUSIC'), [{ ...bgmProof, file: path.basename(copiedMusic) }]);
  const cfgName = path.join(root, 'project.json');
  const cfg = await readJson<Record<string, unknown>>(cfgName);
  await writeJson(cfgName, { ...cfg, ai_dirs: [ai], music: [{ name: path.basename(bgm), files: [[copiedMusic, 0]], lufs: -35 }] });

  const sourceResult = await runProcess(paths.python, hiddenPythonArgs(['-B', path.join(paths.scripts, 'source_status.py'), root]), ctx.attemptDir,
    ctx.signal, (message, warning) => ctx.log(warning ? 'warning' : 'info', message.trim()), 45 * 60_000, envFor(paths.root));
  const report = prod(root, 'SOURCE_STATUS.csv');
  const missing = sourceResult.stdout.split(/\r?\n/).find(line => line.startsWith('THIẾU:'))?.slice(6).trim().split(/\s+/) ?? [];
  if (sourceResult.code && !(await ensure(report))) throw new Error('Kiểm nguồn lỗi: ' + (sourceResult.stderr || sourceResult.stdout).trim().slice(-1500));
  const tooShort: string[] = [];
  const finalFrame = await draftEndFrame(ctx, paths, root, shots.at(-1)!.end);
  for (const [index, shot] of shots.entries()) {
    if (missing.includes(shot.id) || shot.kind === 'I') continue;
    const directory = shot.kind === 'A' ? ai : real;
    const item = (await readdir(directory)).find(name => path.parse(name).name === shot.id && ['.mp4','.mov'].includes(path.extname(name).toLowerCase()));
    if (!item) { missing.push(shot.id); continue; }
    const stream = await media(ctx, paths, path.join(directory, item));
    const video = stream.streams.find(item => item.codec_type === 'video' && item.disposition?.attached_pic !== 1);
    const duration = Number(video?.duration ?? stream.format.duration);
    const firstFrame = roundedFrame(shot.start) - (index === 0 ? firstPictureLeadFrames : 0);
    const lastFrame = index === shots.length - 1 ? finalFrame : roundedFrame(shot.end);
    const minimumDuration = (lastFrame - firstFrame) * 4 / (draftFps * 5);
    if (!video || !Number.isFinite(duration)) missing.push(shot.id);
    else if (duration < minimumDuration) tooShort.push(shot.id);
  }
  await writeJson(prod(root, 'AI_OFFICE_SOURCE_QA.json'), { sourceReady: sourceResult.code === 0 && !missing.length && !duplicates.length && !tooShort.length,
    missing, duplicates, tooShort, scriptReport: report, playbackReviewed: false,
    rights: verifyRights ? [...await stockManifest(real), ...await stockManifest(path.join(root, 'MUSIC'))]
      .map(({ certificatePath: _file, ...proof }) => proof) : undefined });
  if (sourceResult.code !== 0 || missing.length || duplicates.length || tooShort.length) {
    const facts = [
      missing.length ? 'Thiếu hoặc không đọc được ID ' + missing.join(', ') + '.' : '',
      duplicates.length ? 'Trùng nguồn ID ' + duplicates.join(', ') + '.' : '',
      tooShort.length ? 'Clip quá ngắn ID ' + tooShort.join(', ') + '.' : '',
    ].filter(Boolean).join(' ');
    throw new CapabilityError((facts || 'Nguồn chưa đạt READY.') + ' Bổ sung ở bước nhập nguồn, rồi thử lại. Bảng kiểm: ' + report);
  }
  let stockContact: string | undefined;
  if (shots.some(shot => shot.kind !== 'I')) {
    await task(ctx, paths, paths.python, ['-B', path.join(paths.scripts, 'contact_sheet.py'), root], ctx.attemptDir, 45 * 60_000);
    stockContact = prod(root, path.join('CONTACT_SHEETS','sheet_01.jpg'));
  }
  const first = shots.find(shot => shot.kind === 'I');
  return output(ctx, { project: root, sources: report,
    preview: first ? path.join(info, first.id + '.mp4') : undefined,
    contact: first ? path.join(info, 'contact_01.png') : undefined, stockContact });
}

type CapCutResources = { root: string | undefined; bold: string; mono: string; fallback: boolean; missing: string[] };
const transitionResources = [
  ['Superimpose', '6724845717472416269', '7b53f4c008c4c684fccf8c7d4d46cc92'],
  ['Film Blur', '7460753045761036801', 'a4efe5e3a9fd8ce07b1760f5e998acc4'],
  ['Pull Out', '6724226338418332167', '8d97f1c1a60d9393c97ff4e9da0669ae'],
] as const;

function normalizeEffectPath(original: string): string {
  const normalized = original.replaceAll('\\', '/');
  const marker = '/CapCut/User Data/Cache/';
  const start = normalized.indexOf(marker);
  if (start === -1 || !process.env.LOCALAPPDATA) return normalized;
  return path.join(process.env.LOCALAPPDATA, 'CapCut/User Data/Cache', normalized.slice(start + marker.length));
}

async function capcutResources(paths: BrainPaths): Promise<CapCutResources> {
  const local = process.env.LOCALAPPDATA;
  const root = process.env.CAPCUT_DRAFTS || (local ? path.join(local, 'CapCut/User Data/Projects/com.lveditor.draft') : undefined);
  const fonts = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts');
  const narrow = path.join(fonts, 'ARIALNB.TTF');
  const fallback = !(await ensure(narrow));
  const bold = fallback ? path.join(fonts, 'arialbd.ttf') : narrow;
  const mono = path.join(fonts, 'consolab.ttf');
  const missing: string[] = [];
  if (fallback) missing.push('Arial Narrow Bold');
  if (!(await ensure(mono))) missing.push('Consolas Bold');
  const refAnimation = path.join(paths.root, 'resources', 'capcut_ref', 'ref_anims.json');
  const anim = (await readJson<{ materials: { material_animations: { animations: { name: string; path: string }[] }[] } }>(refAnimation)
    .catch(() => null))?.materials.material_animations.flatMap(block => block.animations) ?? [];
  const specs = ['Fade In', 'Fade Out'].map(name => ({ name, file: normalizeEffectPath(anim.find(item => item.name === name)?.path ?? '') }));
  const cacheBase = specs[1].file ? path.dirname(path.dirname(specs[1].file)) : '';
  for (const [name, resource, digest] of transitionResources) specs.push({ name, file: cacheBase ? path.join(cacheBase, resource, digest) : '' });
  for (const item of specs) {
    if (!item.file || !(await stat(item.file).catch(() => null))?.isDirectory()
        || !(await readdir(item.file)).length) missing.push(item.name);
  }
  if (!root || !(await stat(root).catch(() => null))?.isDirectory()) missing.push('thư mục draft CapCut');
  return { root, bold, mono, fallback, missing };
}

function patchDraft(source: string, capcut: CapCutResources, endFrame: number): string {
  let adapted = replaceExact(source, 'tmp = Path(tempfile.mkdtemp(prefix="doc_draft_"))',
    'tmp = here.parent / ".tmp"\ntmp.mkdir()');
  const firstFont = adapted.indexOf('F_BOLD, F_MONO =');
  const lastFont = adapted.indexOf('\n', firstFont);
  if (firstFont < 0 || lastFont < 0) throw new Error('Không tìm thấy cấu hình font của bộ dựng Brain.');
  adapted = adapted.slice(0, firstFont)
    + 'F_BOLD, F_MONO = ' + JSON.stringify(capcut.bold) + ', ' + JSON.stringify(capcut.mono) + adapted.slice(lastFont);
  adapted = replaceExact(adapted,
    'FIRST_EARLY_FRAMES, TAIL_AFTER_SPEECH_FRAMES = round(0.4 * FPS), FPS', 'FIRST_EARLY_FRAMES = ' + firstPictureLeadFrames);
  adapted = replaceExact(adapted, 'LAST_SPEECH_END = sec(srt[-1].split("\\n")[1].split(" --> ")[1])', 'END_FRAME = ' + endFrame);
  adapted = replaceExact(adapted, 'b = L + fr(LAST_SPEECH_END) + TAIL_AFTER_SPEECH_FRAMES', 'b = L + END_FRAME');
  adapted = replaceExact(adapted, '(L + fr(LAST_SPEECH_END) + TAIL_AFTER_SPEECH_FRAMES) / FPS', '(L + END_FRAME) / FPS');
  adapted = replaceExact(adapted, 'montage = [r["ID"] for r in rows if not r["Narration"].strip()]',
    'montage = [r["ID"] for r in rows if "→" in r["Chapter"]]');
  adapted = replaceExact(adapted, '    t, p = choice[i]\n    plan.append(', [
    '    t, p = choice[i]',
    '    if t == "I":',
    '        head = FIRST_EARLY_FRAMES if n == 0 else 0',
    '        if head or n == len(rows) - 1:',
    '            handle = RND / f"infographic_handles_{i}.mp4"',
    '            video_filter = f"tpad=start_mode=clone:start={head}:stop_mode=clone:stop=-1"',
    '            ff("-i", p, "-map", "0:v:0", "-an", "-vf", video_filter, "-frames:v", b - a, "-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p", handle)',
    '            p = handle',
    '    plan.append(',
  ].join('\n'));
  const from = adapted.indexOf('for a in (A_IN, A_OUT):');
  const until = adapted.indexOf('vids = {m["id"]', from);
  if (from < 0 || until < 0) throw new Error('Không tìm thấy khâu hiệu ứng của bộ dựng Brain.');
  const anim = [
    'def cache_ready(p):',
    '    return Path(p).is_dir() and any(Path(p).iterdir())',
    'omitted = report.setdefault("omitted_effects", [])',
    'for a in (A_IN, A_OUT):',
    '    a["path"] = capcut_cache(a["path"])',
    '    if not cache_ready(a["path"]): omitted.append(a["name"])',
    'if not cache_ready(ANIM_IN["path"]):',
    '    ANIM_IN = dict(A_IN, start=0, duration=1500000) if "Fade In" not in omitted else None',
    'report["first_shot_anim"] = ANIM_IN["name"] if ANIM_IN else "Omitted: Fade In unavailable"',
    'mats.setdefault("material_animations", []); mats.setdefault("transitions", [])',
    'def add_anim(seg, anims):',
    '    if not anims: return',
    '    mid = uid(); mats["material_animations"].append({"id": mid, "type": "sticker_animation", "animations": anims, "multi_language_current": "none"})',
    '    seg["extra_material_refs"].append(mid)',
    'tracks = {t["name"]: t for t in gen["tracks"]}',
    'pic = tracks["PICTURE"]["segments"]',
    'if ANIM_IN: add_anim(pic[0], [dict(ANIM_IN)])',
    'if "Fade Out" not in omitted:',
    '    duration = min(pic[-1]["target_timerange"]["duration"], 2_000_000)',
    '    add_anim(pic[-1], [dict(A_OUT, start=pic[-1]["target_timerange"]["duration"] - duration, duration=duration)])',
    'fade_of = {us(t["a"]): t["fade"] for t in texts}',
    'for k in range(len(text_tracks)):',
    '    for seg in tracks[f"TEXT {k + 1}"]["segments"]:',
    '        fd = min(US(fade_of[seg["target_timerange"]["start"]]), seg["target_timerange"]["duration"] // 2)',
    '        ln = seg["target_timerange"]["duration"]',
    '        add_anim(seg, [dict(a, start=s, duration=fd) for a, s in ((A_IN, 0), (A_OUT, ln - fd)) if a["name"] not in omitted])',
    'cache = Path(A_OUT["path"]).parents[1]',
    'tdir, tglob = PATHS["transition_templates_glob"].split("|")',
    'template_path = next(Path(tdir).glob(tglob), None)',
    'templates = json.loads(template_path.read_bytes())["materials"]["transitions"] if template_path else []',
    '',
  ].join('\n');
  adapted = adapted.slice(0, from) + anim + adapted.slice(until);
  adapted = replaceExact(adapted, '    e = dict(templates[0], id=uid()', [
    '    effect_path = cache / res / digest',
    '    if not templates or not cache_ready(effect_path):',
    '        if name not in omitted: omitted.append(name)',
    '        continue',
    '    e = dict(templates[0], id=uid()',
  ].join('\n'));
  return adapted;
}

async function verifiedDraft(timeline: string): Promise<DraftContent> {
  const draft = await readJson<DraftContent>(timeline);
  const picture = draft.tracks?.find(track => track.name === 'PICTURE');
  const voice = draft.tracks?.find(track => track.name === 'VOICE_MASTER');
  if (!picture?.segments.length || voice?.segments.length !== 1 || !Number.isFinite(draft.duration)) throw new Error('Draft thiếu track hình hoặc voice.');
  const parts = picture.segments;
  if (parts.some((part, index) => {
    const t = part.target_timerange;
    return !(t.duration > 0) || (index > 0 && Math.abs(t.start - parts[index - 1].target_timerange.start - parts[index - 1].target_timerange.duration) > 1);
  })) throw new Error('Track hình có ô rỗng, khoảng trống hoặc đoạn chồng.');
  const final = parts.at(-1)!.target_timerange;
  if (final.start + final.duration !== draft.duration) throw new Error('Thời lượng track hình không khớp draft.');
  for (const material of [...draft.materials.videos, ...draft.materials.audios]) {
    if (typeof material.path !== 'string' || !path.isAbsolute(material.path) || !(await stat(material.path).catch(() => null))?.isFile()) {
      throw new Error('Draft tham chiếu media bị thiếu: ' + material.path);
    }
  }
  return draft;
}

async function linkedMedia(ctx: ExecutionContext, draft: DraftContent): Promise<Record<string, string>> {
  const ordered = [...new Set([...draft.materials.videos, ...draft.materials.audios].map(entry => path.normalize(entry.path)))].sort();
  const bindings = [];
  for (const name of ordered) bindings.push([name, await fingerprintFile(name, ctx.signal)]);
  return Object.fromEntries(bindings);
}

async function checkLinkedMedia(ctx: ExecutionContext, draft: DraftContent, report: PreviewReport): Promise<void> {
  if (!report.linkedMedia && !ctx.run.episode) return; // Older runs can finish with their original draft report.
  if (JSON.stringify(await linkedMedia(ctx, draft)) !== JSON.stringify(report.linkedMedia)) {
    throw new CapabilityError('Tệp audio hoặc video liên kết đã thay đổi. Ráp lại và duyệt draft mới.');
  }
}

async function buildDraft(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  needPython(paths);
  const source = mustInput(ctx, 'project');
  const ready = await readJson<{ sourceReady: boolean }>(prod(source, 'AI_OFFICE_SOURCE_QA.json'));
  if (!ready.sourceReady) throw new CapabilityError('Chạy Kiểm đủ nguồn và duyệt kết quả trước khi dựng draft.');
  const root = projectPath(ctx);
  await cloneProject(source, root);
  await Promise.all([
    cp(path.join(source, 'SOURCE_REAL'), path.join(root, 'SOURCE_REAL'), { recursive: true }),
    cp(path.join(source, 'INFOGRAPHIC'), path.join(root, 'INFOGRAPHIC'), { recursive: true }),
  ]);
  const configFile = path.join(root, 'project.json');
  const config = await readJson<{ title: string; ai_dirs?: string[]; music?: { files: [string, number][] }[] }>(configFile);
  if (ctx.run.episode) {
    config.title = episodeDraftTitle(ctx.run.episode);
    config.ai_dirs = [path.join(source, 'SOURCE_MUSE')];
    config.music = config.music?.map(track => ({ ...track, files: track.files.map(([file, start]) =>
      [path.join(source, 'MUSIC', path.basename(file)), start]) }));
    await writeJson(configFile, config);
  }
  const capcut = await capcutResources(paths);
  const boldAvailable = await ensure(capcut.bold);
  if (!boldAvailable || !(await ensure(capcut.mono))) throw new CapabilityError('Cài font Arial Bold hoặc Arial Narrow Bold và Consolas Bold để dựng nhãn.');
  const base = path.join(ctx.attemptDir, 'drafts');
  await mkdir(base, { recursive: true });
  const shots = await projectShots(root);
  const endFrame = await draftEndFrame(ctx, paths, root, shots.at(-1)!.end);
  const script = await legacyCopy(ctx, paths, 'build_draft.py', original => patchDraft(original, capcut, endFrame));
  await task(ctx, paths, paths.python, ['-B', script, root, '--out', base], ctx.attemptDir, 90 * 60_000);
  const post = path.join(root, 'POST', 'draft_build_report.json');
  const report = await readJson<PreviewReport>(post);
  if (!report.written_to || !inside(base, report.written_to)) throw new Error('Bộ dựng không trả về thư mục preview dự kiến.');
  const timeline = path.join(report.written_to, 'draft_content.json');
  const built = await verifiedDraft(timeline);
  if (built.tracks.find(track => track.name === 'PICTURE')!.segments.length !== shots.length || report.missing?.length || report.short?.length) {
    throw new Error('Draft chưa đạt QA về ID hoặc thời lượng clip. Kiểm báo cáo tại ' + post);
  }
  if (ctx.run.episode) report.linkedMedia = await linkedMedia(ctx, built);
  const proxy = path.join(ctx.attemptDir, 'draft_timing.mp4');
  const previewTool = await copiedAsset('media_util.py', path.join(ctx.attemptDir, 'adapter', 'media_util.py'));
  await task(ctx, paths, paths.python, ['-B', previewTool, 'preview', timeline, proxy], ctx.attemptDir, 90 * 60_000);
  report.preview_only = capcut.fallback || !!report.omitted_effects?.length;
  report.font_fallback = capcut.fallback;
  report.preview_scope = 'Video kiểm khớp số frame, mốc hình, thẻ và gain cơ bản theo timeline. Kiểm hiệu ứng và playback đầy đủ trực tiếp trong CapCut.';
  if (ctx.run.episode) await checkLinkedMedia(ctx, built, report);
  await writeJson(post, { ...report, compatibility: capcut.missing, capcutPlaybackVerified: false, audioPlaybackReviewed: false });
  if (report.preview_only) ctx.log('warning', 'Draft xem trước có giới hạn CapCut: ' + [...new Set([...capcut.missing, ...(report.omitted_effects ?? [])])].join(', ') + '.');
  return output(ctx, { draft: report.written_to, draftQa: post, draftPreview: proxy, timeline });
}

async function deliveryProject(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  needPython(paths);
  const root = mustInput(ctx, 'project');
  const draft = mustInput(ctx, 'draft');
  const draftQa = mustInput(ctx, 'draftQa');
  const result = path.join(ctx.attemptDir, 'BanGiao');
  const qa = path.join(result, 'QA');
  await mkdir(qa, { recursive: true });
  const chapters = await readJson<Chapter[]>(chapterFile(root));
  const config = await readJson<{ chapter_titles?: string[] }>(path.join(root, 'project.json'));
  const report = await readJson<PreviewReport>(draftQa);
  if (ctx.run.episode || report.linkedMedia) await checkLinkedMedia(ctx, await verifiedDraft(path.join(draft, 'draft_content.json')), report);
  const subtitles = path.join(result, 'VOICE_BAM_V1.srt');
  const subtitleSource = await ensure(positionedVoiceSrt(root)) ? positionedVoiceSrt(root) : voiceSrt(root);
  const times = path.join(result, 'timestamp.txt');
  const scope = path.join(result, 'BIEN_BAN.md');
  const hms = (value: number) => tc(Math.floor(value / 1000) * 1000).slice(0, 8).replace(/^0(?=\d:)/, '');
  const ranges = chapters.map((chapter, index) => {
    const start = index ? ms(chapter.start) + Math.round(report.lead_in_s * 1000) : 0;
    const end = index === chapters.length - 1 ? Math.round(report.draft_duration_s * 1000) : ms(chapter.end) + Math.round(report.lead_in_s * 1000);
    return hms(start) + ' - ' + hms(end) + ' ' + (chapter.title || config.chapter_titles?.[index] || 'Chương ' + chapter.chapter);
  });
  await Promise.all([
    cp(draft, path.join(result, 'Draft', path.basename(draft)), { recursive: true }),
    copyFile(subtitleSource, subtitles), copyFile(draftQa, path.join(qa, 'draft_build_report.json')),
    copyFile(mustInput(ctx, 'draftPreview'), path.join(result, 'draft_timing.mp4')),
    copyFile(prod(root, 'SCENE_MAP.srt'), path.join(result, 'SCENE_MAP.srt')),
    copyFile(prod(root, 'QA.json'), path.join(qa, 'mapping_qa.json')),
    copyFile(prod(root, 'SOURCE_STATUS.csv'), path.join(qa, 'source_status.csv')),
    copyFile(path.join(root, 'INFOGRAPHIC','render','render_qa.csv'), path.join(qa, 'render_qa.csv')),
    ...(ctx.run.episode ? [copyFile(prod(root, 'AI_OFFICE_SOURCE_QA.json'), path.join(qa, 'source_rights_qa.json'))] : []),
    writeFile(times, ranges.join('\n') + '\n', 'utf8'),
  ]);
  if (ctx.run.episode) {
    for (const category of ['SOURCE_REAL', 'MUSIC']) {
      const rights = await stockManifest(path.join(root, category));
      if (!rights.length) continue;
      const destination = path.join(qa, 'licenses', category);
      await mkdir(destination, { recursive: true });
      await writeStockManifest(destination, rights);
    }
  }
  const dubs: string[] = [];
  const dubDir = rawInput(ctx, 'dub');
  if (dubDir) {
    const items = (await walkFiles(dubDir)).filter(item => /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})?_voice_full\.wav$/i.test(path.basename(item)));
    if (!items.length) throw new CapabilityError('Thư mục dub cần WAV có tên <lang>_voice_full.wav.');
    const verifier = await copiedAsset('media_util.py', path.join(ctx.attemptDir, 'adapter', 'media_util.py'));
    for (const item of items) {
      const name = path.basename(item).toLowerCase();
      if (dubs.includes(name)) throw new Error('Trùng phiên bản dub ' + name + '.');
      const lang = name.slice(0, -'_voice_full.wav'.length).toUpperCase();
      await task(ctx, paths, paths.python, ['-B', verifier, 'dub', voiceWav(root), item, chapterFile(root)]);
      const destination = path.join(result, 'DUB', lang, 'PACED', name);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(item, destination);
      dubs.push(name);
    }
  }
  const translated: string[] = [];
  const translations = rawInput(ctx, 'translations');
  if (translations) {
    for (const item of (await walkFiles(translations)).filter(item => /\.(txt|md|srt)$/i.test(item))) {
      const relative = path.relative(translations, item);
      const destination = path.join(result, 'DUB', 'BAN_DICH', relative);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(item, destination);
      translated.push(relative);
    }
  }
  await writeFile(scope, [
    '# Biên bản bàn giao', '', '- Draft ráp từ shot ID, WAV 48 kHz mono và nhạc đã nhập.',
    '- Đã kiểm timecode, số segment, media liên kết, khoảng trống giữa các shot, thông số infographic và giảm gain trong báo cáo.',
    '- SRT lời dùng timecode voice master. timestamp.txt dùng timecode draft, đã cộng khoảng chừa đầu.',
    '- draft_timing.mp4 dùng để kiểm hình, thẻ chương và gain cơ bản. Kiểm hiệu ứng, mix và playback đầy đủ trong CapCut trước khi phát hành.',
    '- Tham chiếu media là đường dẫn cục bộ. Giữ thư mục workspace và tài nguyên gốc tại vị trí đang dùng khi mở draft.',
    '- Trạng thái cache và font: ' + (report.preview_only ? 'xem giới hạn trong QA/draft_build_report.json.' : 'đã kiểm trên tệp.'),
    '- Dub đã nhập: ' + (dubs.join(', ') || 'chưa có.'), '- Bản dịch: ' + (translated.join(', ') || 'chưa có.'), '',
    ...(ctx.run.episode ? [
      '- Xem quyền sử dụng footage và nhạc tại QA/source_rights_qa.json và hồ sơ đính kèm trong QA/licenses. Khi ghi công, dùng tên tác giả, liên kết nguồn và giấy phép trong báo cáo.',
      '- Đối chiếu tên bài trên chứng nhận Envato khi duyệt nguồn. Hồ sơ ghi ID, nguồn và chứng nhận đã nhập.',
      '- Tư liệu có thể đã được cắt, đổi tốc độ hoặc bỏ âm gốc. Nhạc được cắt và trộn với lời đọc.',
    ] : []), '',
  ].join('\n'), 'utf8');
  return output(ctx, { delivery: result, srt: subtitles, timestamp: times, deliveryQa: scope });
}

async function capcutClosed(ctx: ExecutionContext, paths: BrainPaths): Promise<boolean> {
  const tasks = await task(ctx, paths, 'tasklist.exe', ['/FI', 'IMAGENAME eq CapCut.exe', '/FO', 'CSV', '/NH'], ctx.attemptDir, 15_000, true);
  return !/^"CapCut\.exe"/im.test(tasks.stdout);
}

const markerFile = '.ai-office-install.json';
type InstallMarker = DraftOwner & { stagedSha: string; installedFiles: Record<string, string> };

async function hashFile(filename: string): Promise<string> {
  return createHash('sha256').update(await readFile(filename)).digest('hex');
}

async function inventory(folder: string, strict = false): Promise<Record<string, string>> {
  if (!strict) {
    const names = (await walkFiles(folder)).filter(name => name !== path.join(folder, markerFile)).sort();
    return Object.fromEntries(await Promise.all(names.map(async name => [path.relative(folder, name), await hashFile(name)])));
  }
  const names: string[] = [];
  const collect = async (current: string, depth: number) => {
    if (depth > 12) throw new CapabilityError('Thư mục draft lồng quá nhiều cấp.');
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const item = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new CapabilityError('Draft chứa liên kết thư mục hoặc tệp: ' + entry.name);
      if (entry.isDirectory()) await collect(item, depth + 1);
      else if (entry.isFile() && item !== path.join(folder, markerFile)) names.push(item);
      if (names.length > 30_000) throw new CapabilityError('Draft chứa quá nhiều tệp.');
    }
  };
  await collect(folder, 0);
  names.sort();
  const result: Record<string, string> = Object.create(null);
  for (const name of names) result[path.relative(folder, name)] = await hashFile(name);
  return result;
}

function capcutDraftId(owner: DraftOwner): string {
  const bits = createHash('sha256').update(JSON.stringify([owner.workspace, owner.episode])).digest('hex').slice(0, 32).toUpperCase();
  return bits.slice(0, 8) + '-' + bits.slice(8, 12) + '-8' + bits.slice(13, 16) + '-8' + bits.slice(17, 20) + '-' + bits.slice(20);
}

async function ownedInstall(folder: string, owner: DraftOwner): Promise<InstallMarker | undefined> {
  const marker = path.join(folder, markerFile);
  const entry = await lstat(marker).catch(() => null);
  if (!entry?.isFile() || entry.isSymbolicLink()) return undefined;
  const data = await readJson<InstallMarker>(marker).catch(() => undefined);
  return data?.workspace === owner.workspace && data.episode === owner.episode
    && typeof data.stagedSha === 'string' && data.installedFiles ? data : undefined;
}

async function installDraft(ctx: ExecutionContext, paths: BrainPaths): Promise<Artifacts> {
  const receipt = path.join(ctx.attemptDir, 'capcut_install.json');
  const decision = rawInput(ctx, 'installDecision')?.trim().toLocaleUpperCase('vi-VN');
  if (!decision) {
    await writeJson(receipt, { state: 'skipped', detail: 'Đã chọn bàn giao ở workspace.', delivery: mustInput(ctx, 'delivery') });
    return output(ctx, { installReport: receipt });
  }
  if (!['CÀI CAPCUT','CAI CAPCUT'].includes(decision)) throw new CapabilityError('Nhập CÀI CAPCUT hoặc để trống ở bước Cài CapCut nếu cần.');
  const capcut = await capcutResources(paths);
  const report = await readJson<PreviewReport>(mustInput(ctx, 'draftQa'));
  const prerequisites = capcut.missing.filter(item => ['Arial Narrow Bold','Consolas Bold','thư mục draft CapCut'].includes(item));
  if (!capcut.root || prerequisites.length || report.preview_only || report.omitted_effects?.length) {
    const blocked = [...new Set([...prerequisites, ...(report.omitted_effects ?? [])])];
    throw new CapabilityError('Chưa đủ điều kiện cài CapCut. ' + (blocked.length ? 'Cần: ' + blocked.join(', ') + '. ' : '')
      + 'Mở Kết nối để kiểm. Khi tài nguyên đã có, ráp lại và duyệt draft mới. Gói bàn giao hiện tại vẫn xem được.');
  }
  const staged = mustInput(ctx, 'draft');
  const title = path.basename(staged);
  const episode = ctx.run.episode;
  if (episode) {
    const review = ctx.run.steps['review-draft'];
    const accepted = ctx.run.workflow.steps.find(step => step.id === 'review-draft');
    if (!episode.installCapCut || accepted?.kind !== 'approval' || review?.status !== 'done'
        || review.outputs.draft?.value !== staged || review.outputs.draftQa?.value !== mustInput(ctx, 'draftQa')) {
      throw new CapabilityError('Chọn cài CapCut khi tạo bài và duyệt đúng draft của lần chạy này trước khi cài.');
    }
  }
  const owner: DraftOwner = { workspace: ctx.workspace.id, ...(episode ? { episode: episode.id } : {}) };
  const runRoot = path.join(await realpath(ctx.workspace.root), '.ai-office', 'runs', ctx.run.id);
  if (title !== filename(title) || (episode && title !== episodeDraftTitle(episode))
      || !inside(runRoot, staged) || !inside(runRoot, await realpath(staged)) || (await lstat(staged)).isSymbolicLink()) {
    throw new Error('Chọn draft đã được ráp, duyệt và lưu trong lần chạy này.');
  }
  const timeline = path.join(staged, 'draft_content.json');
  const draft = await verifiedDraft(timeline);
  await checkLinkedMedia(ctx, draft, report);
  const effectPaths = [...(draft.materials.transitions ?? []), ...(draft.materials.material_animations ?? []).flatMap(item => item.animations)];
  for (const effect of effectPaths) {
    if (!(await stat(effect.path).catch(() => null))?.isDirectory() || !(await readdir(effect.path)).length) {
      throw new CapabilityError('Cache hiệu ứng đã thay đổi. Ráp lại draft để kiểm.');
    }
  }
  if (!(await capcutClosed(ctx, paths))) throw new CapabilityError('Đóng CapCut hoàn toàn rồi bấm Thử lại bước.');
  const base = await realpath(capcut.root);
  const target = path.join(base, title);
  const stagedSha = episode ? createHash('sha256').update(JSON.stringify(await inventory(staged, true))).digest('hex') : await hashFile(timeline);
  const stagingArea = path.join(path.dirname(base), '.ai-office-install');
  if (await ensure(stagingArea)) {
    if ((await lstat(stagingArea)).isSymbolicLink() || await realpath(stagingArea) !== stagingArea) {
      throw new CapabilityError('Thư mục khôi phục CapCut đang trỏ sang vị trí khác.');
    }
    for (const entry of await readdir(stagingArea, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith('draft-')) continue;
      const transaction = path.join(stagingArea, entry.name);
      const resolution = await recoverDraftTransaction(transaction, base, target, owner, async folder => {
        const marker = await ownedInstall(folder, owner);
        if (!marker || JSON.stringify(await inventory(folder, !!episode)) !== JSON.stringify(marker.installedFiles)) return undefined;
        return marker.stagedSha;
      });
      if (resolution === 'restored') ctx.log('info', 'Đã phục hồi bản draft trước lần ghi gián đoạn.');
    }
  }
  let existing: InstallMarker | undefined;
  if (await ensure(target)) {
    if ((await lstat(target)).isSymbolicLink() || await realpath(target) !== target) throw new CapabilityError('Draft cùng tên đang trỏ đến thư mục khác.');
    existing = await ownedInstall(target, owner);
    if (!existing) {
      throw new CapabilityError('Đã có draft cùng tên. Mở bản hiện tại trong CapCut hoặc chọn tên bài khác trước khi tạo draft mới.');
    }
    const currentFiles = await inventory(target, !!episode);
    if (JSON.stringify(currentFiles) !== JSON.stringify(existing.installedFiles)) {
      throw new CapabilityError('Draft trong CapCut đã đổi kể từ lần AI Office cài. Mở bản hiện tại để giữ các chỉnh sửa đã thực hiện.');
    }
    if (existing.stagedSha === stagedSha) {
      await writeJson(receipt, { state: 'already-installed', draft: target, playbackVerified: false });
      return output(ctx, { installReport: receipt });
    }
  }
  if (!episode) {
    const permit = await ctx.permit('Cài draft vào CapCut', 'Ghi draft đã duyệt vào ' + target + '. CapCut cần đóng hoàn toàn.');
    if (!permit) throw new CapabilityError('Chọn Cài hoặc để trống ở bước Cài CapCut nếu cần.');
  }
  ctx.signal.throwIfAborted();
  await mkdir(stagingArea, { recursive: true });
  if ((await lstat(stagingArea)).isSymbolicLink() || await realpath(stagingArea) !== stagingArea) {
    throw new CapabilityError('Thư mục khôi phục CapCut đang trỏ sang vị trí khác.');
  }
  const transaction = await mkdtemp(path.join(stagingArea, 'draft-'));
  const incoming = path.join(transaction, 'incoming');
  const backup = path.join(transaction, 'backup');
  let preserve = false;
  try {
    await cp(staged, incoming, { recursive: true, dereference: false });
    const copiedSha = episode ? createHash('sha256').update(JSON.stringify(await inventory(incoming, true))).digest('hex')
      : await hashFile(path.join(incoming, 'draft_content.json'));
    if (copiedSha !== stagedSha) throw new CapabilityError('Bản draft đã đổi từ lúc kiểm. Ráp lại và duyệt draft mới.');
    const metaName = path.join(incoming, 'draft_meta_info.json');
    const meta = await readJson<Record<string, unknown>>(metaName);
    const capcutPath = (name: string) => name.replaceAll('\\', '/');
    await writeJson(metaName, { ...meta, ...(episode ? { draft_id: capcutDraftId(owner) } : {}), draft_fold_path: capcutPath(target),
      draft_name: title, draft_root_path: capcutPath(base), tm_duration: draft.duration });
    await checkLinkedMedia(ctx, await verifiedDraft(path.join(incoming, 'draft_content.json')), report);
    await writeJson(path.join(incoming, markerFile), {
      ...owner, stagedSha, installedFiles: await inventory(incoming, !!episode),
    });
    ctx.signal.throwIfAborted();
    if (!(await capcutClosed(ctx, paths))) throw new CapabilityError('CapCut vừa mở lại. Đóng ứng dụng trước khi cài draft.');
    await writeDraftJournal(transaction, base, target, owner, stagedSha);
    if (existing) {
      if (JSON.stringify(await inventory(target, !!episode)) !== JSON.stringify(existing.installedFiles)) {
        throw new CapabilityError('Draft đang thay đổi. Mở bản hiện tại rồi thử lại khi đã đóng CapCut.');
      }
      await rename(target, backup);
      preserve = true;
    } else if (await ensure(target)) {
      throw new CapabilityError('Có draft cùng tên vừa được tạo trong CapCut.');
    }
    try { await rename(incoming, target); }
    catch (error) {
      if (existing) {
        await rename(backup, target);
        preserve = false;
      }
      throw error;
    }
    await writeDraftJournal(transaction, base, target, owner, stagedSha, 'published');
    await writeJson(receipt, { state: 'installed', draft: target, ...(existing ? { backup } : {}),
      sha256: stagedSha, playbackVerified: false });
    return output(ctx, { installReport: receipt });
  } finally {
    if (!preserve) await rm(transaction, { recursive: true, force: true }).catch(() => {});
  }
}

const handlers: Record<string, (ctx: ExecutionContext, paths: BrainPaths) => Promise<Artifacts>> = {
  'brain-voice': importVoice, 'brain-synthesize': synthesizeVoice, 'brain-map': mapProject, 'brain-infographic': renderProject,
  'brain-auto-sources': autoSources, 'brain-audit': auditProject,
  'brain-draft': buildDraft, 'brain-delivery': deliveryProject, 'brain-install': installDraft,
};

export async function executeBrain(context: ExecutionContext): Promise<Artifacts> {
  const id = context.step.config.toolId ?? '';
  const action = handlers[id];
  if (!action) {
    if (id === 'brain-whisper') throw new CapabilityError('Dùng Kiểm tra công cụ để kiểm Whisper. Hiện có thể nhập SRT đã soát.');
    if (id === 'brain-llama') throw new CapabilityError('Dùng Kiểm tra công cụ để kiểm dịch local. Có thể nhập thư mục bản dịch.');
    if (id === 'brain-tts') throw new CapabilityError('Đã tạm gác DgtAutoTTS. Nhập WAV/SRT hoặc dub đã có.');
    throw new Error('Công cụ mẫu không tồn tại: ' + id);
  }
  try {
    if (context.revisionNote) context.log('user', 'Yêu cầu xem lại: ' + context.revisionNote);
    return await action(context, getPaths(context.workspace.brainRoot));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new CapabilityError('Chưa thấy chương trình hoặc tệp cần dùng. ' + (error as Error).message);
    }
    throw error;
  }
}

type Check = { status: 'ready' | 'action' | 'error'; detail: string };
const status = (kind: Check['status'], detail: string): Check => ({ status: kind, detail });

async function probeTool(paths: BrainPaths, executable: string, args: string[], timeout = 20000) {
  return await runProcess(executable, args, paths.root, undefined, undefined, timeout, envFor(paths.root));
}

function failureText(code: number): string {
  return code < 0 || code > 255 ? '0x' + (code >>> 0).toString(16).toUpperCase().padStart(8, '0') : 'mã ' + code;
}

export async function checkBrain(toolId: string, brainRoot: string): Promise<Check> {
  if (toolId === 'brain-tts') return status('action', 'Đang tạm gác theo yêu cầu. Nhập WAV/SRT và dub sẵn.');
  try {
    const paths = getPaths(brainRoot);
    if (toolId === 'brain-whisper') {
      const executable = pythonPath(paths.root, '.venv-asr');
      if (!(await ensure(executable))) return status('action', 'Chưa có Python ASR. Nhập SRT đã soát để tiếp tục.');
      const code = [
        'from faster_whisper import WhisperModel',
        'WhisperModel("mobiuslabsgmbh/faster-whisper-large-v3-turbo", device="cpu", compute_type="int8", local_files_only=True)',
        'print("MODEL_OK")',
      ].join('\n');
      const result = await probeTool(paths, executable, ['-B','-c',code], 60000);
      if (result.code !== 0 || !result.stdout.includes('MODEL_OK')) {
        return status('error', 'Whisper không tải được model: ' + failureText(result.code) + '. Nhập SRT đã soát để tiếp tục.');
      }
      return status('ready', 'Whisper nạp được model CPU. Kiểm timestamp khi chạy ASR ngoài mẫu nhập WAV/SRT.');
    }
    if (toolId === 'brain-llama') {
      const candidates = [
        path.join(paths.root, 'resources/dub-local/bin/llama-cli.exe'),
        path.join(paths.root, '.setup/llama-vulkan/llama-cli.exe'),
      ];
      const exe = candidates.find(existsSync);
      if (!exe) return status('action', 'Chưa tìm thấy llama.cpp. Có thể nhập thư mục bản dịch.');
      const result = await probeTool(paths, exe, ['--version']);
      return result.code ? status('error', 'llama.cpp không khởi động: ' + failureText(result.code) + '. Có thể nhập bản dịch đã duyệt.')
        : status('ready', 'llama.cpp trả phiên bản. Kiểm tải Qwen và thử dịch trong công cụ local trước khi dùng.');
    }
    if (toolId === 'brain-install') {
      const resources = await capcutResources(paths);
      return resources.missing.length
        ? status('action', 'Thiếu: ' + resources.missing.join(', ') + '. Có thể dựng bản xem trước.')
        : status('ready', 'Đủ font, hiệu ứng và thư mục. Đóng CapCut khi cài draft đã duyệt.');
    }
    if (!handlers[toolId]) return status('error', 'Không có công cụ này trong mẫu Khoa’sBrain.');
    const shouldUsePython = !['brain-voice', 'brain-synthesize', 'brain-auto-sources'].includes(toolId);
    if (shouldUsePython) needPython(paths);
    const ffmpeg = await probeTool(paths, 'ffmpeg.exe', ['-version']);
    const ffprobe = await probeTool(paths, 'ffprobe.exe', ['-version']);
    if (ffmpeg.code || ffprobe.code) return status('error', 'FFmpeg hoặc FFprobe không chạy.');
    if (toolId === 'brain-infographic') {
      const node = await probeTool(paths, 'node.exe', ['-e', 'if (typeof WebSocket !== "function") process.exit(1)']);
      if (node.code) return status('action', 'Cần Node có WebSocket tích hợp để dựng Canvas.');
      const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
        .filter((home): home is string => !!home).some(home => existsSync(path.join(home, 'Microsoft/Edge/Application/msedge.exe')));
      if (!edge || !(await ensure(paths.kit))) return status('action', 'Cần Microsoft Edge và infographic_kit của Brain.');
    }
    if (toolId === 'brain-draft') {
      const python = await probeTool(paths, paths.python, ['-B','-c','import pycapcut, numpy, PIL']);
      if (python.code) return status('error', 'Python chưa nạp được pycapcut, NumPy hoặc Pillow.');
      const resources = await capcutResources(paths);
      if (!(await ensure(resources.bold)) || !(await ensure(resources.mono))) return status('action', 'Thiếu font để xuất nhãn và thẻ chương.');
      return status('ready', 'Có thể dựng bản xem trước.' + (resources.missing.length ? ' Cài thật còn thiếu ' + resources.missing.join(', ') + '.' : ''));
    }
    return status('ready', 'Chương trình và đường dẫn cần dùng đã sẵn sàng.');
  } catch (error) {
    return status(error instanceof CapabilityError ? 'action' : 'error', error instanceof Error ? error.message : String(error));
  }
}
