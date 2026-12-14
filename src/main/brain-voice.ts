import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeJson } from './files.js';
import { CapabilityError } from './runs.js';

type Narration = { chapter: number; title: string; text: string };
type Caption = { start: number; end: number; text: string };

export function parseNarration(script: string): Narration[] {
  const cleaned = script.replace(/\r\n?/g, '\n');
  const headings = [...cleaned.matchAll(/^##[ \t]+(\d+)(?:[.):-][ \t]*|[ \t]+|(?=\n|$))([^\n]*)$/gm)];
  if (!headings.length) throw new CapabilityError('Kịch bản VoiceStudio cần heading chương “## 1 Tên chương”, “## 2 Tên chương”…');
  return headings.map((heading, index) => {
    const chapter = index + 1;
    const text = cleaned.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim();
    if (Number(heading[1]) !== chapter || !text) throw new CapabilityError('Kiểm số thứ tự hoặc lời đọc ở chương ' + chapter + '.');
    return { chapter, title: heading[2].trim(), text };
  });
}

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const maxCacheBytes = 512 * 1024 * 1024;
const maxCacheChunks = 256;
const maxChunkBytes = 64_000_000;
type AlignedVoice = { wav: Buffer<ArrayBuffer>; samples: number; cues: Caption[] };
type VoiceReceipt = { version: 1; key: string; sha256: string; samples: number; cues: Caption[] };

function pcm48Samples(wav: Buffer): number | undefined {
  if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE'
      || wav.readUInt32LE(4) + 8 !== wav.length) return;
  let formatMatches = false;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + size > wav.length) return;
    if (id === 'fmt ' && size >= 16) {
      formatMatches = wav.readUInt16LE(data) === 1 && wav.readUInt16LE(data + 2) === 1 && wav.readUInt32LE(data + 4) === 48_000
        && wav.readUInt16LE(data + 12) === 2 && wav.readUInt16LE(data + 14) === 16;
    } else if (id === 'data') {
      return formatMatches && size > 0 && size % 2 === 0 ? size / 2 : undefined;
    }
    offset = data + size + (size % 2);
  }
  return undefined;
}

export async function voiceChunkCache(sessionDir: string, attemptDir: string, endpoint: string, voice: string, language: string) {
  if (!sessionDir || path.relative(sessionDir, path.dirname(attemptDir)) !== '') return;
  const root = path.join(await realpath(sessionDir), 'voice-cache-v1');
  await mkdir(root, { recursive: true });
  if ((await lstat(root)).isSymbolicLink() || await realpath(root) !== root) {
    throw new Error('Đường dẫn cache VoiceStudio đang trỏ ra ngoài bước.');
  }
  const service = serviceUrl(endpoint);
  const keyFor = (text: string) => sha256(JSON.stringify([service.href, voice, language, text]));
  const entries = new Map<string, { modified: number; size: number }>();
  let bytes = 0;
  for (const item of await readdir(root, { withFileTypes: true })) {
    if (!item.isFile()) continue;
    if (/^[\da-f]{64}(?:\.json)?\.[\da-f-]{36}\.tmp$/i.test(item.name)) {
      await unlink(path.join(root, item.name)).catch(() => {});
      continue;
    }
    const match = /^([a-f0-9]{64})\.wav$/.exec(item.name);
    if (!match) continue;
    const metadata = await lstat(path.join(root, item.name));
    if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
    entries.set(match[1], { modified: metadata.mtimeMs, size: metadata.size });
    bytes += metadata.size;
  }
  async function trim(keep?: string) {
    if (entries.size <= maxCacheChunks && bytes <= maxCacheBytes) return;
    const byAge = [...entries].sort((a, b) => a[1].modified - b[1].modified);
    for (const [key, entry] of byAge) {
      if (entries.size <= maxCacheChunks && bytes <= maxCacheBytes) break;
      if (key === keep) continue;
      await unlink(path.join(root, key + '.json')).catch(() => {});
      const removed = await unlink(path.join(root, key + '.wav')).then(() => true, () => false);
      if (!removed) continue;
      entries.delete(key);
      bytes -= entry.size;
    }
  }
  await trim();
  return {
    async restore(text: string): Promise<AlignedVoice | undefined> {
      const key = keyFor(text);
      const info = entries.get(key);
      if (!info || info.size > maxChunkBytes) return undefined;
      try {
        const filename = path.join(root, key + '.json');
        const wavPath = path.join(root, key + '.wav');
        const [meta, wavMeta] = await Promise.all([lstat(filename), lstat(wavPath)]);
        if (!meta.isFile() || meta.isSymbolicLink() || meta.size > 2_000_000
            || !wavMeta.isFile() || wavMeta.isSymbolicLink() || wavMeta.size > maxChunkBytes) return undefined;
        const receipt: VoiceReceipt = JSON.parse(await readFile(filename, 'utf8'));
        if (receipt.version !== 1 || receipt.key !== key || !Number.isSafeInteger(receipt.samples) || !Array.isArray(receipt.cues)) return undefined;
        const wav = await readFile(wavPath);
        if (sha256(wav) !== receipt.sha256 || pcm48Samples(wav) !== receipt.samples) return undefined;
        const segments = receipt.cues.map(cue => ({ ...cue, start: cue.start / 1000, end: cue.end / 1000 }));
        return { wav, samples: receipt.samples, cues: captions({ segments }, text, language, Math.round(receipt.samples / 48)) };
      } catch {
        return undefined;
      }
    },
    async save(text: string, result: AlignedVoice): Promise<void> {
      if (result.wav.byteLength > maxChunkBytes || pcm48Samples(result.wav) !== result.samples) return;
      const key = keyFor(text);
      const receipt: VoiceReceipt = { version: 1, key, sha256: sha256(result.wav), samples: result.samples, cues: result.cues };
      const temp = path.join(root, key + '.' + randomUUID() + '.tmp');
      try {
        await writeFile(temp, result.wav, { flag: 'wx' });
        await rename(temp, path.join(root, key + '.wav'));
        await writeJson(path.join(root, key + '.json'), receipt);
        bytes += result.wav.length - (entries.get(key)?.size ?? 0);
        entries.set(key, { size: result.wav.length, modified: Date.now() });
        await trim(key);
      } finally {
        await unlink(temp).catch(() => {});
      }
    },
  };
}

export function speechChunks(text: string): string[] {
  const parts: string[] = [];
  const characters = Array.from(text.replace(/\s+/g, ' ').trim());
  const limit = 1500;
  for (let start = 0; start < characters.length;) {
    let end = Math.min(start + limit, characters.length);
    if (end < characters.length) {
      const window = characters.slice(start, end);
      const lowerBound = Math.floor(limit / 2);
      const sentence = window.findLastIndex((character, index) => index >= lowerBound
        && /[.!?。！？…]/u.test(character) && (character.charCodeAt(0) > 127 || window[index + 1] === ' '));
      const word = window.lastIndexOf(' ');
      if (sentence >= lowerBound) end = start + sentence + 1;
      else if (word >= lowerBound) end = start + word;
    }
    const part = characters.slice(start, end).join('').trim();
    if (part) parts.push(part);
    start = end;
  }
  return parts;
}

function serviceUrl(endpoint: string): URL {
  const url = URL.parse(endpoint);
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CapabilityError('Lưu URL máy chủ VoiceStudio localhost trong mục Kết nối.');
  }
  const base = url.pathname.replace(/\/+$/, '');
  url.pathname = (base.endsWith('/v1') ? base : base + '/v1') + '/audio/';
  return url;
}

async function payload(response: Response, limit: number): Promise<Buffer<ArrayBuffer>> {
  if (!response.body || Number(response.headers.get('content-length')) > limit) throw new Error('Phản hồi VoiceStudio vượt dung lượng cho phép.');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const row = await reader.read();
      if (row.done) break;
      length += row.value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('Phản hồi VoiceStudio vượt dung lượng cho phép.');
      }
      chunks.push(row.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}

function matchesScript(expected: string, transcript: string, locale: string): boolean {
  const words = new Intl.Segmenter(locale, { granularity: 'word' });
  const tokens = (text: string) => [...words.segment(text.toLocaleLowerCase(locale).normalize('NFKC'))]
    .filter(token => token.isWordLike).map(token => token.segment);
  const left = tokens(expected);
  const right = tokens(transcript);
  const threshold = Math.ceil((left.length + right.length) * .34);
  if (!left.length || !right.length || Math.min(left.length, right.length) < threshold) return false;
  const ordered = new Uint16Array(right.length + 1);
  for (const expectedWord of left) {
    let preceding = 0;
    for (const [index, word] of right.entries()) {
      const prior = ordered[index + 1];
      ordered[index + 1] = expectedWord === word ? preceding + 1 : Math.max(ordered[index], prior);
      preceding = prior;
    }
    if (ordered[right.length] >= threshold) return true;
  }
  return false;
}

function captions(result: unknown, expected: string, language: string, durationMs: number): Caption[] {
  const segments = (result as { segments?: unknown } | null)?.segments;
  if (!Array.isArray(segments) || !segments.length) {
    throw new CapabilityError('VoiceStudio cần bật bộ phiên âm và trả verbose_json có mốc thực của từng đoạn.');
  }
  let endOfPrevious = 0;
  const checked = segments.map((row: unknown, index): Caption => {
    const fields = row as { start?: unknown; end?: unknown; text?: unknown } | null;
    const start = typeof fields?.start === 'number' ? Math.round(fields.start * 1000) : NaN;
    const measuredEnd = typeof fields?.end === 'number' ? Math.round(fields.end * 1000) : NaN;
    const end = Math.min(durationMs, measuredEnd);
    const text = typeof fields?.text === 'string' ? fields.text.replace(/\s+/g, ' ').trim() : '';
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < endOfPrevious || end <= start
        || measuredEnd > durationMs + 35 || !text) {
      throw new CapabilityError('VoiceStudio trả mốc thời gian SRT sai ở đoạn ' + (index + 1) + '.');
    }
    endOfPrevious = end;
    return { start, end, text };
  });
  if (!matchesScript(expected, checked.map(item => item.text).join(' '), language)) {
    throw new CapabilityError('Bản phiên âm VoiceStudio lệch nhiều so với kịch bản đã duyệt. Kiểm giọng/ngôn ngữ và thử lại.');
  }
  return checked;
}

export function voiceStudio(endpoint: string, voice: string, signal: AbortSignal) {
  const base = serviceUrl(endpoint);
  if (!voice.trim()) throw new CapabilityError('Chọn mã giọng VoiceStudio trong bài hoặc mục Kết nối.');
  async function request(route: string, body: BodyInit, headers?: HeadersInit): Promise<Response> {
    const url = new URL(route, base);
    try {
      const response = await fetch(url, {
        method: 'POST', body, headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new CapabilityError('VoiceStudio trả HTTP ' + response.status + ' cho ' + url.pathname + '. Kiểm dịch vụ và giọng hoặc bộ phiên âm đã chọn.');
      }
      return response;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CapabilityError) throw error;
      throw new CapabilityError('Không gọi được ' + url.pathname + ' trên VoiceStudio localhost. Kiểm dịch vụ, cổng và cấu hình.');
    }
  }
  return {
    async speech(input: string): Promise<Buffer<ArrayBuffer>> {
      const response = await request('speech', JSON.stringify({ input, voice, model: 'tts-1', response_format: 'wav' }),
        { 'Content-Type': 'application/json' });
      const wav = await payload(response, 64_000_000);
      if (wav.length <= 44 || !['RIFF', 'RF64'].includes(wav.toString('ascii', 0, 4)) || wav.toString('ascii', 8, 12) !== 'WAVE') {
        throw new CapabilityError('VoiceStudio chưa trả WAV có dữ liệu.');
      }
      return wav;
    },
    async transcribe(wav: Buffer<ArrayBuffer>, expected: string, language: string, durationMs: number): Promise<Caption[]> {
      const form = new FormData();
      form.set('model', 'whisper-1');
      form.set('response_format', 'verbose_json');
      form.set('language', language.toLowerCase().split('-')[0]);
      form.set('file', new Blob([wav], { type: 'audio/wav' }), 'narration.wav');
      const response = await request('transcriptions', form);
      let result: unknown;
      try { result = JSON.parse((await payload(response, 2_000_000)).toString('utf8')); }
      catch {
        signal.throwIfAborted();
        throw new CapabilityError('VoiceStudio chưa trả JSON phiên âm hợp lệ. Kiểm tra hỗ trợ response_format=verbose_json.');
      }
      return captions(result, expected, language, durationMs);
    },
  };
}
