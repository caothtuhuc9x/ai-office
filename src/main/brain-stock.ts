import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CapabilityError } from './runs.js';

export type StockProof = { id: string; file: string; sourceUrl: string; license: string; attribution: string; licenseUrl: string;
  certificatePath?: string; certificateSha256?: string };

export function localCertificate(value: string): string | undefined {
  return /^local:([a-zA-Z0-9][a-zA-Z0-9._ -]{1,100}\.(?:pdf|txt))$/i.exec(value)?.[1];
}

export function csvRecords(contents: string): Record<string, string>[] {
  const source = contents.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let insideQuote = false;
  let afterQuote = false;
  const finish = () => { row.push(field.trim()); field = ''; afterQuote = false; };
  const line = () => { finish(); if (row.some(Boolean)) rows.push(row); row = []; };
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (insideQuote) {
      if (char === '"' && source[index + 1] === '"') { field += char; index++; }
      else if (char === '"') { insideQuote = false; afterQuote = true; }
      else field += char;
      continue;
    }
    if (char === ',') finish();
    else if (char === '\n') line();
    else if (char === '"' && !field && !afterQuote) insideQuote = true;
    else if (afterQuote) {
      if (char !== ' ' && char !== '\t') throw new CapabilityError('CSV có dấu nháy hoặc dấu phân cách sai.');
    } else field += char;
  }
  if (insideQuote) throw new CapabilityError('CSV có trường thiếu dấu nháy đóng.');
  line();
  const [header, ...data] = rows;
  if (!header) return [];
  const keys = header.map(name => name.toLowerCase());
  if (new Set(keys).size !== keys.length || data.some(fields => fields.length !== keys.length)) {
    throw new CapabilityError('CSV có cột trùng tên hoặc số trường khác hàng tiêu đề.');
  }
  return data.map(fields => Object.fromEntries(keys.map((key, index) => [key, fields[index]])));
}

export function readStockManifest(contents: string): StockProof[] {
  return csvRecords(contents).map(row => ({
    id: (row.id ?? '').toUpperCase(), file: row.file ?? '', sourceUrl: row.source_url ?? '',
    license: row.license ?? '', attribution: row.attribution ?? '', licenseUrl: row.license_url ?? '',
  }));
}

function httpsUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password ? url : undefined;
}

export function usableStockLicense(entry: StockProof): boolean {
  const source = httpsUrl(entry.sourceUrl);
  const license = entry.license.trim().toUpperCase().replace(/\s+/g, ' ');
  const location = /^(?:CC0(?: 1\.0)?|PUBLIC DOMAIN(?: MARK 1\.0)?|CC BY [1-4]\.0)$/.test(license);
  if (source && location) return !!entry.attribution;
  const local = /^local:[a-zA-Z0-9][a-zA-Z0-9._-]{1,120}$/.test(entry.sourceUrl);
  if (license === 'OWNED' && (local || source)) return !!entry.attribution;
  const proof = httpsUrl(entry.licenseUrl);
  if (!source || !entry.attribution || license !== 'ENVATO ELEMENTS') return false;
  const envato = (url: URL) => url.hostname === 'envato.com' || url.hostname.endsWith('.envato.com');
  return envato(source) && (proof ? (envato(proof) || proof.hostname === 'drive.google.com') && source.href !== proof.href
    : !!(localCertificate(entry.licenseUrl) && entry.certificatePath && entry.certificateSha256));
}

export function requireStockProof(entries: StockProof[], id: string, file: string): StockProof {
  const matches = entries.filter(entry => entry.id === id && entry.file === path.basename(file));
  if (matches.length !== 1 || !usableStockLicense(matches[0])) {
    throw new CapabilityError('Chưa có bằng chứng quyền dùng cho ' + id + ' (' + path.basename(file) +
      '). Cập nhật MANIFEST.csv với cột ID,file,source_url,license,attribution,license_url. Envato cần chứng nhận đúng bài. Có thể ghi local:chung-nhan.pdf và đặt tệp cạnh CSV.');
  }
  return matches[0];
}

export function stockManifestCsv(entries: StockProof[]): string {
  const rows = entries.map(item => [item.id, item.file, item.sourceUrl, item.license, item.attribution, item.licenseUrl]
    .map(value => '"' + value.replaceAll('"', '""') + '"').join(','));
  return '\uFEFFID,file,source_url,license,attribution,license_url\r\n' + rows.map(row => row + '\r\n').join('');
}

type StockKind = 'video' | 'audio';
type CommonsCandidate = { url: string; extension: string; proof: Omit<StockProof, 'id' | 'file'> };
type CommonsFile = { url?: string; descriptionurl?: string; mime?: string; size?: number; extmetadata?: Record<string, { value?: string }> };
const commonsApi = 'https://commons.wikimedia.org/w/api.php';
const commonsClient = { 'User-Agent': 'AIOfficeBrain/0.1.2 (https://commons.wikimedia.org/; desktop media search)' };
const maxCommonsBytes = 100_000_000;
const mediaExtensions: Record<StockKind, string[]> = {
  video: ['.webm', '.mp4', '.mov'],
  audio: ['.ogg', '.oga', '.mp3', '.opus', '.wav', '.flac', '.m4a'],
};

function textMetadata(value: string | undefined): string {
  return (value ?? '').replace(/<[^>]*>/g, '').replace(/&(?:amp|#38);/g, '&')
    .replace(/&(?:nbsp|#160);/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim().slice(0, 500);
}

function commonsAsset(file: CommonsFile, kind: StockKind): CommonsCandidate | undefined {
  const url = httpsUrl(file.url ?? '');
  const source = httpsUrl(file.descriptionurl ?? '');
  const extension = path.extname(url?.pathname ?? '').toLowerCase();
  if (!url || url.hostname !== 'upload.wikimedia.org' || url.port || !url.pathname.startsWith('/wikipedia/commons/')
      || !source || source.hostname !== 'commons.wikimedia.org' || source.port || !source.pathname.startsWith('/wiki/File:') || !file.mime?.startsWith(kind + '/')
      || !mediaExtensions[kind].includes(extension) || !Number.isSafeInteger(file.size) || !file.size || file.size < 1 || file.size > maxCommonsBytes) return;
  const metadata = (key: string) => textMetadata(file.extmetadata?.[key]?.value);
  if (metadata('Restrictions')) return;
  const license = metadata('LicenseShortName');
  const licenseUrl = httpsUrl(metadata('LicenseUrl'));
  const attribution = metadata('Attribution') || metadata('Artist') || metadata('Credit');
  if (!licenseUrl || licenseUrl.hostname !== 'creativecommons.org' || licenseUrl.port || !attribution) return;
  const by = /^CC BY ([1-4]\.0)$/i.exec(license);
  const expected = by ? '/licenses/by/' + by[1] + '/' : /^CC0(?: 1\.0)?$/i.test(license) ? '/publicdomain/zero/1.0/'
    : /^Public domain(?: mark 1\.0)?$/i.test(license) && metadata('Copyrighted').toLowerCase() === 'false' ? '/publicdomain/mark/1.0/' : '';
  if (!expected || licenseUrl.pathname !== expected) return;
  return { url: url.href, extension, proof: { sourceUrl: source.href, attribution, license, licenseUrl: licenseUrl.href } };
}

export async function commonsCandidates(query: string, kind: StockKind, signal: AbortSignal, ask: typeof fetch = fetch): Promise<CommonsCandidate[]> {
  const terms = query.replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (terms.length < 3) return [];
  const url = new URL(commonsApi);
  url.search = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', generator: 'search', gsrlimit: '8', gsrnamespace: '6',
    gsrsearch: terms + ' filetype:' + kind, prop: 'imageinfo', iiprop: 'url|mime|size|extmetadata',
    iiextmetadatafilter: 'Artist|Attribution|Credit|LicenseShortName|LicenseUrl|Restrictions|Copyrighted',
  }).toString();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  try {
    const response = await ask(url, { headers: commonsClient, signal: timeout, redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw new Error('HTTP ' + response.status); }
    const payload = await response.json() as { error?: unknown; query?: { pages?: { index?: number; imageinfo?: CommonsFile[] }[] } };
    if (payload.error) throw new Error('API error');
    const results = payload.query?.pages ?? [];
    return results.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).flatMap(page => {
      const item = page.imageinfo?.[0];
      const accepted = item ? commonsAsset(item, kind) : undefined;
      return accepted ? [accepted] : [];
    });
  } catch {
    signal.throwIfAborted();
    throw new CapabilityError('Chưa tra cứu được Wikimedia Commons. Thử lại hoặc bổ sung kho cục bộ có MANIFEST.csv.');
  }
}

export async function downloadCommons(candidate: CommonsCandidate, kind: StockKind, target: string, signal: AbortSignal): Promise<void> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  const response = await fetch(candidate.url, { headers: commonsClient, signal: timeout, redirect: 'error' });
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxCommonsBytes
      || !(type.startsWith(kind + '/') || type === 'application/octet-stream' || type === 'application/ogg')) {
    await response.body?.cancel();
    throw new Error('Tệp trả về từ Wikimedia Commons sai định dạng hoặc vượt 100 MB.');
  }
  const writer = await open(target, 'wx');
  const reader = response.body.getReader();
  let received = 0;
  let finished = false;
  try {
    while (true) {
      const piece = await reader.read();
      if (piece.done) break;
      timeout.throwIfAborted();
      received += piece.value.byteLength;
      if (received > maxCommonsBytes) throw new Error('Tệp từ Wikimedia Commons vượt 100 MB.');
      await writer.writeFile(piece.value);
    }
    if (!received) throw new Error('Wikimedia Commons trả tệp rỗng.');
    finished = true;
  } finally {
    await reader.cancel().catch(() => {});
    await writer.close();
    if (!finished) await unlink(target).catch(() => {});
  }
}
