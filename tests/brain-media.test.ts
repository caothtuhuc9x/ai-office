import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { executeBrain } from '../src/main/brain.js';
import { commonsCandidates, readStockManifest, requireStockProof, stockManifestCsv } from '../src/main/brain-stock.js';
import { parseNarration, voiceStudio } from '../src/main/brain-voice.js';
import { recoverDraftTransaction, writeDraftJournal } from '../src/main/brain-install.js';
import type { Artifacts, Port } from '../src/shared/contracts.js';
import type { ExecutionContext } from '../src/main/runs.js';

function waveform(hertz: number, seconds: number): Buffer<ArrayBuffer> {
  const rate = 24_000;
  const size = Math.round(rate * seconds) * 2;
  const wav = Buffer.alloc(44 + size);
  wav.write('RIFF'); wav.writeUInt32LE(36 + size, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(size, 40);
  for (let i = 0; i < size / 2; i++) wav.writeInt16LE(Math.floor(Math.sin(i / rate * hertz * Math.PI * 2) * 4000), 44 + i * 2);
  return wav;
}

describe('Brain voice generation', () => {
  it('gets WAVs with the selected voice and transcribes the actual bytes with verbose JSON', async () => {
    const requests: Array<{ url?: string; type?: string; body: Buffer }> = [];
    const server = createServer(async (request, response) => {
      const buffers = [];
      for await (const chunk of request) buffers.push(chunk);
      requests.push({ url: request.url, type: request.headers['content-type'], body: Buffer.concat(buffers) });
      if (request.url === '/v1/audio/speech') {
        const wav = Buffer.alloc(46);
        wav.write('RIFF'); wav.writeUInt32LE(38, 4); wav.write('WAVEfmt ', 8); wav.write('data', 36); wav.writeUInt32LE(2, 40);
        response.end(wav);
      } else {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ segments: [{ start: 0.25, end: 3.1, text: 'Lời đầu đúng kịch bản.' }] }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
      const client = voiceStudio(endpoint, 'saved-voice-id', new AbortController().signal);
      const wav = await client.speech('Lời đầu đúng kịch bản.');
      const srt = await client.transcribe(wav, 'Lời đầu đúng kịch bản.', 'vi-VN', 4000);
      expect(srt).toEqual([{ start: 250, end: 3100, text: 'Lời đầu đúng kịch bản.' }]);
      await expect(client.transcribe(wav, 'Nội dung hoàn toàn khác biệt.', 'vi', 4000)).rejects.toThrow(/kịch bản/);
      await expect(client.transcribe(wav, 'Lời đầu đúng kịch bản.', 'vi-VN', 2000)).rejects.toThrow(/thời gian/);
      expect(JSON.parse(requests[0].body.toString())).toEqual({
        model: 'tts-1', voice: 'saved-voice-id', input: 'Lời đầu đúng kịch bản.', response_format: 'wav',
      });
      expect(requests[1].url).toBe('/v1/audio/transcriptions');
      expect(requests[1].type).toMatch(/^multipart\/form-data; boundary=/);
      expect(requests[1].body.toString()).toMatch(/whisper-1[\s\S]*verbose_json[\s\S]*\r\nvi\r\n[\s\S]*RIFF/);
      expect(() => voiceStudio('https://example.test/', 'voice', new AbortController().signal)).toThrow(/localhost/);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('extracts numbered chapter titles and rejects missing numbers', () => {
    expect(parseNarration('# 1944 Documentary\n\n## 1 Opening\nSpeak here.\n\n## 2 Close\nSpeak again.')).toEqual([
      { chapter: 1, title: 'Opening', text: 'Speak here.' }, { chapter: 2, title: 'Close', text: 'Speak again.' },
    ]);
    expect(() => parseNarration('## 1 First\nText\n## 3 Third\nText')).toThrow(/chương 2/);
  });

  const browserlessFfmpeg = ['ffmpeg.exe', 'ffprobe.exe'].every(file => spawnSync(file, ['-version'], { windowsHide: true }).status === 0);
  it.runIf(browserlessFfmpeg)('runs the built-in node with FFmpeg, two measured chapters and a silent montage', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'office-brain-synth-')));
    const speech: string[] = [];
    let transcriptions = 0;
    const server = createServer(async (request, response) => {
      const buffers = [];
      for await (const chunk of request) buffers.push(chunk);
      if (request.url === '/v1/audio/speech') {
        speech.push(JSON.parse(Buffer.concat(buffers).toString()).input);
        response.end(waveform(speech.length === 1 ? 440 : 660, 4));
      } else {
        const audio = Buffer.concat(buffers);
        const offset = audio.indexOf('RIFF');
        if (offset < 0 || audio.readUInt32LE(offset + 24) !== 48_000) {
          response.statusCode = 422;
          response.end();
          return;
        }
        response.end(JSON.stringify({ segments: [{ start: .25, end: 3.5, text: speech[transcriptions++] }] }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      await mkdir(path.join(dir, '.claude', 'skills', 'documentary-capcut'), { recursive: true });
      const script = path.join(dir, 'script.md');
      await writeFile(script, '## 1 Mở bài\nXin chào từ chương một.\n## 2 Kết bài\nHẹn gặp ở chương sau.');
      const attempt = async (number: number, voiceId = 'fixture-voice') => {
        const attemptDir = path.join(dir, 'attempt-' + number);
        await mkdir(attemptDir);
        return executeBrain({
          run: { episode: { language: 'vi', voiceId } }, workspace: { brainRoot: dir },
          step: { config: { toolId: 'brain-synthesize' }, outputs: ['voice', 'srt', 'chapters'].map(id => ({ id, label: id, type: 'file' })) },
          inputs: { script: { type: 'file', value: script },
            endpoint: { type: 'text', value: 'http://127.0.0.1:' + (server.address() as AddressInfo).port } },
          sessionDir: dir, attemptDir, signal: new AbortController().signal, log() {},
        } as ExecutionContext);
      };
      const result = await attempt(1);
      expect(JSON.parse(await readFile(result.chapters.value, 'utf8'))).toEqual([
        { chapter: 1, title: 'Mở bài', role: 'intro', start: '00:00:00,000', end: '00:00:04,000' },
        { chapter: 2, title: 'Kết bài', role: 'chapter', start: '00:00:14,000', end: '00:00:18,000' },
      ]);
      expect(await readFile(result.srt.value, 'utf8')).toBe(
        '1\n00:00:00,250 --> 00:00:03,500\nXin chào từ chương một.\n\n2\n00:00:14,250 --> 00:00:17,500\nHẹn gặp ở chương sau.\n\n');
      const voice = await readFile(result.voice.value);
      const data = voice.indexOf('data') + 8;
      expect(voice.readUInt32LE(24)).toBe(48_000);
      expect(voice.subarray(data + 4 * 96_000, data + 14 * 96_000).every(value => value === 0)).toBe(true);
      expect(speech).toHaveLength(2);
      expect((await readFile((await attempt(2)).voice.value)).equals(voice)).toBe(true);
      expect(speech).toHaveLength(2);
      await writeFile(script, '## 1 Mở bài\nXin chào từ chương một.\n## 2 Kết bài\nĐây là phần kết đã đổi.');
      expect(await readFile((await attempt(3)).srt.value, 'utf8')).toContain('Đây là phần kết đã đổi.');
      expect(speech).toHaveLength(3);
      await attempt(4, 'different-test-voice');
      expect(speech).toHaveLength(5);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('Brain stock rights', () => {
  it('requires an unambiguous proof row of the selected media type, exact filename and shot ID', () => {
    const csv = '\uFEFFID,file,source_url,license,attribution\r\n002,"shot, two.mp4",https://example.test/clip,CC BY 4.0,"Author, Name"\r\nMUSIC,bed.wav,local:original-song,owned,Composer\r\n';
    const entries = readStockManifest(csv);
    expect(requireStockProof(entries, '002', 'shot, two.mp4')).toMatchObject({ license: 'CC BY 4.0', attribution: 'Author, Name' });
    expect(requireStockProof(entries, 'MUSIC', 'bed.wav')).toMatchObject({ license: 'owned' });
    expect(() => requireStockProof(entries, '002', 'other.mp4')).toThrow(/002/);
    expect(() => requireStockProof(readStockManifest(csv.replace('CC BY 4.0', 'CC BY-NC 4.0')), '002', 'shot, two.mp4')).toThrow(/002/);
    expect(readStockManifest(stockManifestCsv(entries))).toEqual(entries);
    const [certificate] = readStockManifest('ID,file,source_url,license,attribution,license_url\n002,shot.mp4,https://elements.envato.com/example,Envato Elements,Artist,local:episode-2.pdf');
    expect(() => requireStockProof([certificate], '002', 'shot.mp4')).toThrow(/002/);
    expect(requireStockProof([{ ...certificate, certificatePath: 'C:/evidence/episode-2.pdf', certificateSha256: 'token' }],
      '002', 'shot.mp4').certificateSha256).toBe('token');
  });

  it('looks up Commons candidates via the Action API and rejects conflicting or restricted licenses', async () => {
    const base = {
      url: 'https://upload.wikimedia.org/wikipedia/commons/0/01/Good.webm',
      descriptionurl: 'https://commons.wikimedia.org/wiki/File:Good.webm',
      mime: 'video/webm', size: 5000,
      extmetadata: {
        Artist: { value: '<a href="/wiki/User:Creator">Creator</a>' }, LicenseShortName: { value: 'CC BY 4.0' },
        LicenseUrl: { value: 'https://creativecommons.org/licenses/by/4.0/' },
      },
    };
    const mockFetch = async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe('commons.wikimedia.org');
      expect(url.searchParams.get('gsrsearch')).toBe('landscape timelapse filetype:video');
      return Response.json({ query: { pages: [
        { index: 2, imageinfo: [{ ...base, extmetadata: { ...base.extmetadata, Restrictions: { value: 'trademark' } } }] },
        { index: 1, imageinfo: [base] },
        { index: 3, imageinfo: [{ ...base, url: 'https://example.test/file.webm' }] },
      ] } });
    };
    await expect(commonsCandidates('landscape timelapse', 'video', new AbortController().signal, mockFetch)).resolves.toEqual([
      expect.objectContaining({ url: base.url, extension: '.webm', proof: expect.objectContaining({ license: 'CC BY 4.0', attribution: 'Creator' }) }),
    ]);
  }, 20_000);
});

describe('Brain CapCut recovery', () => {
  it('restores a protected predecessor after the publish process dies mid-rename', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'office-draft-recovery-')));
    try {
      const base = path.join(dir, 'drafts');
      const target = path.join(base, 'A video');
      const txn = path.join(dir, 'transactions', 'draft-test');
      await mkdir(target, { recursive: true });
      await mkdir(txn, { recursive: true });
      await writeFile(path.join(target, 'marker'), 'predecessor');
      await writeDraftJournal(txn, base, target, { workspace: 'ws', episode: 'ep' }, 'wanted');
      await rename(target, path.join(txn, 'backup'));
      const owned = async (candidate: string) => await readFile(path.join(candidate, 'marker'), 'utf8');
      expect(await recoverDraftTransaction(txn, base, target, { workspace: 'ws', episode: 'unrelated' }, owned)).toBe('ignored');
      expect(await recoverDraftTransaction(txn, base, target, { workspace: 'ws', episode: 'ep' }, owned)).toBe('restored');
      expect(await owned(target)).toBe('predecessor');
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 20_000);
});

describe('Brain project references', () => {
  const brainRoot = process.env.AI_OFFICE_BRAIN_DIR ?? '';
  const python = path.join(brainRoot, '.venv', 'Scripts', 'python.exe');
  it.runIf(path.isAbsolute(brainRoot) && existsSync(python))('passes managed references, style and the episode Muse link into the real mapping pack', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'office-brain-reference-')));
    try {
      const stage = (name: string) => path.join(dir, name);
      const relativeImage = path.join('.ai-office', 'references', 'v1-fixture', 'person.png');
      const museThread = 'https://muse.ai/thread/episode-1';
      const run = {
        episode: { id: 'episode-1', title: 'Tên bài', language: 'vi', museThread },
        references: { version: 1, lockCharacters: true, lockStyle: true,
          characters: [{ id: 'person-a', name: 'Minh', description: 'Áo nâu, tóc đen.', images: [relativeImage] }],
          style: 'Soft amber lighting.', format: 'Documentary wide framing.' },
      };
      const execute = async (node: string, inputs: Artifacts, outputs: Port[]) => {
        await mkdir(stage(node), { recursive: true });
        return executeBrain({
          run, workspace: { root: dir, name: 'Fixture', brainRoot }, step: { config: { toolId: 'brain-' + node }, outputs }, inputs,
          attemptDir: stage(node), signal: new AbortController().signal, log() {},
        } as ExecutionContext);
      };
      await mkdir(path.dirname(stage(relativeImage)), { recursive: true });
      await writeFile(stage(relativeImage), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9xQAAAAASUVORK5CYII=', 'base64'));
      await writeFile(stage('voice.wav'), waveform(440, 4));
      await writeFile(stage('voice.srt'), '1\n00:00:00,000 --> 00:00:03,700\nMinh kể câu chuyện.\n');
      await writeFile(stage('edit.tsv'), '1|1|A|Minh kể chuyện|A: Wide view of Minh telling the story\n');
      const file = (value: string) => ({ type: 'file' as const, value, label: value });
      const port = (id: string, type: Port['type'] = 'file'): Port => ({ id, label: id, type });
      const prepared = await execute('voice', { voice: file(stage('voice.wav')), srt: file(stage('voice.srt')) }, [port('project', 'folder')]);
      const mapped = await execute('map', { project: prepared.project, editorial: file(stage('edit.tsv')) }, [port('project', 'folder'), port('musePack')]);
      const cfg = JSON.parse(await readFile(path.join(mapped.project.value, 'project.json'), 'utf8'));
      expect(cfg.muse).toMatchObject({ thread: museThread, look: 'Soft amber lighting.' });
      expect(cfg.muse.people).toContain('Minh [person-a] — Áo nâu, tóc đen.');
      expect(cfg.style_rules).toContain('Documentary wide framing.');
      const archive = await readFile(mapped.musePack.value);
      expect(archive.includes('REFERENCES.txt')).toBe(true);
      expect(archive.includes('references/character-1-1.png')).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60_000);
});
