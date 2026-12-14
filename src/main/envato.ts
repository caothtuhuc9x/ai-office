import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Artifacts, ToolProfile } from '../shared/contracts.js';
import { csvRecords } from './brain-stock.js';
import { type ExecutionContext } from './runs.js';
import { runMcp } from './tools.js';

export const envatoTool: ToolProfile = { id: 'brain-envato-search', kind: 'builtin', name: 'Envato · Tìm footage và nhạc',
  description: 'Tìm bằng MCP chính thức rồi gom trang nguồn theo ID để bạn cấp phép và tải.', mcpUrl: 'https://mcp.envato.com/mcp' };

export function envatoLink(value: string): URL | null {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.hostname !== 'elements.envato.com' || url.username || url.password || url.port) return null;
  return url;
}

export function envatoResults(response: unknown): { title: string; url: string }[] {
  const result = response as { isError?: boolean; content?: unknown } | undefined;
  if (result?.isError || !Array.isArray(result?.content)) return [];
  const text = result.content.find(item => item?.type === 'text' && typeof item.text === 'string')?.text;
  if (typeof text !== 'string' || text.length > 200_000) return [];
  try {
    const value = JSON.parse(text) as { items?: { title?: unknown; item_url?: unknown }[] };
    return Array.isArray(value.items) ? value.items.flatMap(item => {
      const url = typeof item?.item_url === 'string' ? envatoLink(item.item_url) : null;
      if (!url || typeof item.title !== 'string' || !item.title.trim()) return [];
      return [{ url: url.href, title: item.title.replace(/[\r\n\[\]`]/g, ' ').trim().slice(0, 180) }];
    }).slice(0, 3) : [];
  } catch { return []; }
}

export async function searchEnvato(ctx: ExecutionContext): Promise<Artifacts> {
  const source = ctx.inputs.sourceRequest?.value;
  if (!source || (await stat(source)).size > 4_000_000) throw new Error('Không đọc được bảng yêu cầu tư liệu Envato.');
  const rows = csvRecords(await readFile(source, 'utf8'));
  const queries = [{ id: 'MUSIC', terms: 'instrumental atmospheric documentary soundtrack', tool: 'search_music' }, ...rows.flatMap(row => {
    if (!/^\d{3}$/.test(row.id)) return [];
    const terms = (row.english_query || row.subject_action_angle || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return terms ? [{ id: row.id, terms, tool: 'search_stock_video' }] : [];
  })];
  const found = new Map<string, ReturnType<typeof envatoResults>>();
  let unavailable = false;
  try {
    await runMcp(envatoTool, async (client, signal) => {
      for (const { terms, tool } of queries) {
        signal.throwIfAborted();
        const id = tool + ':' + terms;
        if (found.has(id)) continue;
        if (found.size >= 30) break;
        const response = await client.callTool({ name: tool, arguments: { searchTerms: terms, perPage: 3, sortBy: 'relevance',
          ...(tool === 'search_stock_video' ? { filters: { orientation: 'horizontal', categories: 'Stock Footage' } } : {}) } }, undefined,
        { signal, timeout: 9000 }).catch(() => ({ isError: true }));
        found.set(id, envatoResults(response));
      }
    }, ctx.signal, 75_000);
  } catch {
    ctx.signal.throwIfAborted();
    unavailable = true;
  }
  const markdown = ['# Tư liệu Envato cho bài', '', 'Chọn mục theo ID, tải và lấy chứng nhận cho bài trên Envato.',
    ...(unavailable ? ['', 'Envato MCP chưa trả đủ kết quả trong lượt này.'] : []),
    ...queries.flatMap(({ id, terms, tool }) => {
      const items = found.get(tool + ':' + terms) ?? [];
      const label = id === 'MUSIC' ? 'Nhạc nền' : 'Cảnh ' + id;
      return ['', `## ${label}`, '', terms, '', ...(items.length ? items.map(item => `- [${item.title}](${item.url})`)
        : ['Chưa có kết quả. [Mở Envato để tìm theo từ khóa](https://elements.envato.com/).'])];
    })];
  const file = path.join(ctx.attemptDir, 'goi-y-envato.md');
  await writeFile(file, markdown.join('\n') + '\n', 'utf8');
  return { envatoCandidates: { type: 'file', value: file, label: 'Gợi ý Envato theo ID' } };
}
