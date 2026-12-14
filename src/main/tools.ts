import { access, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Artifacts, ToolProfile } from '../shared/contracts.js';
import { checkBrain, executeBrain } from './brain.js';
import { findExecutable } from './engines.js';
import { guardedOutput, requireSuccess, writeJson } from './files.js';
import { CapabilityError, type ExecutionContext } from './runs.js';
import type { Store } from './store.js';
import { validId } from './workflow.js';

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mcpAddress(address: string): URL {
  const url = new URL(address);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.hash) {
    throw new Error('MCP cần địa chỉ HTTPS hoặc HTTP trên máy này.');
  }
  return url;
}

export function parseTool(value: unknown): ToolProfile {
  if (!object(value) || !validId(value.id) || typeof value.name !== 'string' || !value.name.trim()
      || typeof value.description !== 'string' || (value.kind !== 'cli' && value.kind !== 'mcp')) {
    throw new Error('Hồ sơ công cụ không hợp lệ.');
  }
  const result: ToolProfile = {
    id: value.id, name: value.name.trim().slice(0, 120), description: value.description.slice(0, 3000), kind: value.kind,
    resource: value.resource === 'gpu' || value.resource === 'capcut' ? value.resource : undefined,
    status: 'unchecked',
  };
  if (value.outputs !== undefined) {
    if (!object(value.outputs) || !Object.entries(value.outputs).every(([key, item]) => validId(key) && typeof item === 'string')) {
      throw new Error('Đầu ra cần tên cổng và giá trị dạng chuỗi.');
    }
    result.outputs = value.outputs as Record<string, string>;
  }
  if (value.kind === 'cli') {
    if (typeof value.executable !== 'string' || !value.executable.trim() || value.executable.includes('\0')
        || !Array.isArray(value.args) || value.args.length > 200 || !value.args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
      throw new Error('Nhập chương trình thực thi và mảng đối số.');
    }
    result.executable = value.executable.trim();
    result.args = value.args;
  } else {
    if (typeof value.mcpUrl !== 'string' || typeof value.mcpTool !== 'string' || !value.mcpTool.trim()
        || (value.mcpArguments !== undefined && !object(value.mcpArguments))) {
      throw new Error('Nhập địa chỉ, tên công cụ và đối số MCP.');
    }
    result.mcpUrl = mcpAddress(value.mcpUrl).href;
    result.mcpTool = value.mcpTool.trim();
    result.mcpArguments = value.mcpArguments as Record<string, unknown> | undefined;
  }
  return result;
}

async function resolveCli(program = ''): Promise<string> {
  if (path.isAbsolute(program) && (process.platform !== 'win32' || /\.exe$/i.test(program))) {
    if ((await stat(program).catch(() => null))?.isFile()) return program;
  } else if (/^[\w.-]+$/.test(program)) {
    const found = findExecutable(program.replace(/\.exe$/i, ''));
    if (found && (await stat(found).catch(() => null))?.isFile()) return found;
  }
  throw new CapabilityError('Chọn tệp chạy của công cụ trong Thư viện công cụ.');
}

function expand(input: string, variables: Record<string, string>, truncated?: ReadonlySet<string>): string {
  return input.replace(/\{(inputs\.[\w-]+|attemptDir|workspace|assets|stdout|stderr)\}/g, (_, key: string) => {
    if (truncated?.has(key)) throw new Error('Đầu ra {' + key + '} quá lớn. Dùng cổng tệp để giữ toàn bộ kết quả.');
    if (!Object.hasOwn(variables, key)) throw new Error('Thiếu giá trị cho {' + key + '}.');
    return variables[key];
  });
}

function expandJson(input: unknown, variables: Record<string, string>): unknown {
  if (typeof input === 'string') return expand(input, variables);
  if (Array.isArray(input)) return input.map(item => expandJson(item, variables));
  if (object(input)) return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, expandJson(value, variables)]));
  return input;
}

export async function runMcp<T>(profile: ToolProfile, action: (client: Client, signal: AbortSignal) => Promise<T>, stop?: AbortSignal, deadline = 35_000): Promise<T> {
  const timeout = AbortSignal.timeout(deadline);
  const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
  signal.throwIfAborted();
  const client = new Client({ name: 'ai-office', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(mcpAddress(profile.mcpUrl!), {
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error',
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }),
  });
  try {
    await client.connect(transport, { signal, timeout: 12_000 });
    return await action(client, signal);
  } finally {
    if (transport.sessionId && !signal.aborted) {
      const terminate = transport.terminateSession().catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([terminate, new Promise(resolve => { timer = setTimeout(resolve, 400); })]);
      clearTimeout(timer);
    }
    await client.close().catch(() => {});
  }
}

async function manifest(folder: string): Promise<Record<string, unknown>> {
  const file = path.join(folder, 'result.json');
  if (!(await access(file).then(() => true, () => false))) return {};
  if ((await stat(file)).size > 2_000_000) throw new Error('Kết quả JSON vượt quá 2 MB.');
  const value = JSON.parse(await readFile(file, 'utf8'));
  if (!object(value?.outputs)) throw new Error('result.json phải có đối tượng outputs.');
  return value.outputs;
}

export class ToolHub {
  constructor(private readonly store: Store, private readonly assets: string, private readonly changed: () => void) {}

  save(value: unknown): void {
    const profile = parseTool(value);
    if (this.store.tool(profile.id)?.kind === 'builtin') throw new Error('Công cụ tích hợp có cấu hình riêng.');
    this.store.saveTool(profile);
    this.changed();
  }

  async check(id: string, brainRoot: string): Promise<void> {
    const profile = this.store.tool(id);
    if (!profile) throw new Error('Công cụ không có trong thư viện.');
    let result: Pick<ToolProfile, 'status' | 'detail'>;
    try {
      if (profile.kind === 'builtin') {
        result = await checkBrain(id, brainRoot);
      } else if (profile.kind === 'cli') {
        const file = await resolveCli(profile.executable);
        result = { status: 'ready', detail: 'Đã tìm thấy chương trình ' + file + '. Đối số được kiểm khi chạy bước.' };
      } else {
        const listed = await runMcp(profile, async (client, signal) => {
          let cursor: string | undefined;
          for (let page = 0; page < 8; page++) {
            const result = await client.listTools({ cursor }, { signal, timeout: 10_000 });
            if (result.tools.some(tool => tool.name === profile.mcpTool)) return true;
            cursor = result.nextCursor;
            if (!cursor) return false;
          }
          return false;
        });
        result = listed ? { status: 'ready', detail: 'Máy chủ đã xác nhận công cụ ' + profile.mcpTool + '.' }
          : { status: 'action', detail: 'Đã kết nối nhưng chưa thấy công cụ ' + profile.mcpTool + '.' };
      }
    } catch (error) {
      result = { status: error instanceof CapabilityError ? 'action' : 'error', detail: error instanceof Error ? error.message : String(error) };
    }
    if (JSON.stringify(this.store.tool(id)) === JSON.stringify(profile)) {
      this.store.saveTool({ ...profile, ...result });
      this.changed();
    }
  }

  async execute(ctx: ExecutionContext): Promise<Artifacts> {
    const profile = ctx.toolProfile === undefined ? this.store.tool(ctx.step.config.toolId ?? '') : ctx.toolProfile;
    if (!profile) throw new CapabilityError('Chọn công cụ đã đăng ký trong Thư viện công cụ.');
    if (profile.kind === 'builtin') return executeBrain(ctx);
    await writeJson(path.join(ctx.attemptDir, 'inputs.json'), ctx.inputs);
    const variables: Record<string, string> = {
      attemptDir: ctx.attemptDir, workspace: ctx.workspace.root, assets: this.assets,
      ...Object.fromEntries(Object.entries(ctx.inputs).map(([key, artifact]) => ['inputs.' + key, artifact.value])),
    };
    let supplied: Record<string, unknown>;
    const truncated = new Set<string>();
    if (profile.kind === 'cli') {
      const executable = await resolveCli(profile.executable);
      const args = (profile.args ?? []).map(arg => expand(arg, variables));
      ctx.log('info', 'Đang chạy ' + profile.name + ' trong thư mục lượt.');
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const result = await requireSuccess(executable, args, ctx.attemptDir, ctx.signal,
        (line, warning) => ctx.log(warning ? 'warning' : 'info', line), undefined, env);
      variables.stdout = result.stdout.trim();
      variables.stderr = result.stderr.trim();
      if (result.stdoutTruncated) truncated.add('stdout');
      if (result.stderrTruncated) truncated.add('stderr');
      supplied = await manifest(ctx.attemptDir);
    } else {
      const mcpArguments = expandJson(profile.mcpArguments ?? {}, variables) as Record<string, unknown>;
      ctx.log('info', 'Đang gọi ' + profile.name + ' qua MCP.');
      const result = await runMcp(profile, (client, signal) => client.callTool(
        { name: profile.mcpTool!, arguments: mcpArguments }, undefined, { signal, timeout: 25_000 }), ctx.signal);
      const content = Array.isArray(result.content) ? result.content : [];
      variables.stdout = content.filter(entry => entry.type === 'text').map(entry => entry.text).join('\n');
      if (result.isError) throw new Error(variables.stdout.slice(0, 2200) || 'Công cụ MCP báo lỗi.');
      supplied = object(result.structuredContent) ? result.structuredContent : {};
      if (object(supplied.outputs)) supplied = supplied.outputs;
    }
    ctx.signal.throwIfAborted();
    const output: Artifacts = {};
    for (const port of ctx.step.outputs) {
      const override = profile.outputs?.[port.id];
      let value = override !== undefined ? expand(override, variables, truncated) : supplied[port.id];
      if (value === undefined && ctx.step.outputs.length === 1 && ['text', 'json'].includes(port.type)) {
        value = port.type === 'json' && Object.keys(supplied).length ? supplied : expand('{stdout}', variables, truncated);
      }
      if ((value === undefined || value === '') && port.optional) continue;
      if (port.type === 'json' && value !== undefined && typeof value !== 'string') value = JSON.stringify(value);
      if (typeof value !== 'string') throw new Error('Công cụ chưa trả giá trị cho cổng “' + port.label + '”.');
      output[port.id] = await guardedOutput(port, value, ctx.attemptDir);
    }
    return output;
  }
}
