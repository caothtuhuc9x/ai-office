import { createReadStream } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Artifact, Preview } from '../shared/contracts.js';

const mime = new Map<string, string>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
  ['.gif', 'image/gif'], ['.avif', 'image/avif'], ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'], ['.webm', 'video/webm'], ['.wav', 'audio/wav'], ['.mp3', 'audio/mpeg'],
  ['.ogg', 'audio/ogg'], ['.flac', 'audio/flac'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'],
]);
const textExtensions = new Set(['.txt', '.md', '.markdown', '.srt', '.vtt', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml']);
const maxText = 512_000;
export const mediaScheme = 'office-media';

function byteRange(header: string, size: number): [number, number] | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || !match[1] && !match[2] || size < 1) return;
  const first = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const last = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first <= last && first < size) return [first, last];
}

export class Media {
  private readonly registered = new Map<string, { file: string; type: string }>();

  async preview(artifact: Artifact): Promise<Preview> {
    if (artifact.type === 'text' || artifact.type === 'json') {
      return { kind: 'text', title: artifact.label, text: artifact.value.slice(0, maxText) };
    }
    const file = await realpath(artifact.value);
    if (path.relative(file, artifact.value) !== '') throw new Error('Đường dẫn kết quả đã thay đổi.');
    const title = path.basename(file);
    if (artifact.type === 'folder') return { kind: 'folder', title };
    const extension = path.extname(file).toLowerCase();
    if (textExtensions.has(extension)) {
      const reader = await open(file, 'r');
      try {
        const buffer = Buffer.alloc(maxText + 1);
        const read = await reader.read(buffer, 0, buffer.length, 0);
        const text = buffer.subarray(0, Math.min(read.bytesRead, maxText)).toString('utf8');
        return { kind: 'text', title, text: read.bytesRead > maxText ? text + '\n… [Bản xem trước đã rút gọn]' : text };
      } finally {
        await reader.close();
      }
    }
    const type = mime.get(extension);
    if (!type) return { kind: 'file', title };
    let token = [...this.registered].find(([, entry]) => entry.file === file)?.[0];
    if (!token) {
      token = randomUUID();
      if (this.registered.size >= 1024) this.registered.delete(this.registered.keys().next().value!);
      this.registered.set(token, { file, type });
    }
    return { kind: type.split('/')[0] as 'image' | 'video' | 'audio', title, url: mediaScheme + '://asset/' + token };
  }

  async respond(request: Request, appOrigin: string): Promise<Response> {
    const url = new URL(request.url);
    const entry = url.hostname === 'asset' ? this.registered.get(url.pathname.slice(1)) : undefined;
    if (!entry || (request.method !== 'GET' && request.method !== 'HEAD')) return new Response(null, { status: 404 });
    try {
      const resolved = await realpath(entry.file);
      const metadata = await stat(resolved);
      if (path.relative(resolved, entry.file) !== '' || !metadata.isFile()) return new Response(null, { status: 404 });
      const size = metadata.size;
      const requested = request.headers.get('range');
      const range = requested ? byteRange(requested, size) : undefined;
      const headers = new Headers({ 'Content-Type': entry.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': appOrigin });
      if (requested && !range) {
        headers.set('Content-Range', 'bytes */' + size);
        return new Response(null, { status: 416, headers });
      }
      const readLength = range ? range[1] - range[0] + 1 : size;
      headers.set('Content-Length', String(readLength));
      if (range) headers.set('Content-Range', 'bytes ' + range[0] + '-' + range[1] + '/' + size);
      const body = request.method === 'HEAD' || !readLength ? null
        : Readable.toWeb(createReadStream(resolved, range ? { start: range[0], end: range[1] } : {})) as ReadableStream<Uint8Array<ArrayBuffer>>;
      return new Response(body, { status: range ? 206 : 200, headers });
    } catch {
      return new Response(null, { status: 404 });
    }
  }
}
