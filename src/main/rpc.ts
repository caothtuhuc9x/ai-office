import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { stopChild } from './files.js';

export type Message = Record<string, any>; // JSON-RPC fields vary by provider and protocol version.
type Pending = { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout };

export class Rpc {
  readonly child: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private stopped?: Error;
  readonly listeners = new Set<(method: string, params: Message) => void>();
  agentCapabilities?: Message;
  onRequest?: (method: string, params: Message, id: number | string) => Promise<unknown>;
  onClose?: (error: Error) => void;

  constructor(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, private readonly acp: boolean) {
    this.child = spawn(executable, args, { cwd, env, windowsHide: true, shell: false, stdio: 'pipe' });
    this.child.stdin.on('error', error => this.break(error));
    this.child.stderr.resume();
    const reader = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    reader.on('line', line => {
      if (line.length > 4_000_000) { this.break(new Error('Phản hồi AI quá lớn.')); return; }
      let message: Message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message !== 'object') return;
      void this.receive(message);
    });
    this.child.once('error', error => this.break(error));
    this.child.once('close', code => this.break(new Error('Tiến trình AI đã đóng (' + code + ').')));
  }

  private transmit(payload: Message): void {
    if (this.stopped || this.child.stdin.destroyed) return;
    const frame = this.acp ? { jsonrpc: '2.0', ...payload } : payload;
    this.child.stdin.write(JSON.stringify(frame) + '\n');
  }

  private async receive(message: Message): Promise<void> {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        try {
          if (!this.onRequest) throw new Error('Yêu cầu không được hỗ trợ.');
          const result = await this.onRequest(message.method, message.params ?? {}, message.id);
          this.transmit({ id: message.id, result });
        } catch (error) {
          this.transmit({ id: message.id, error: { code: -32601, message: error instanceof Error ? error.message : String(error) } });
        }
      } else {
        for (const listener of this.listeners) listener(message.method, message.params ?? {});
      }
      return;
    }
    const found = this.pending.get(message.id);
    if (!found) return;
    this.pending.delete(message.id);
    clearTimeout(found.timer);
    if (message.error) {
      const error = new Error(String(message.error.message ?? 'RPC thất bại.'));
      Object.assign(error, { code: message.error.code, data: message.error.data });
      found.reject(error);
    } else found.resolve(message.result);
  }

  call(method: string, params: Message = {}, timeout = 12000): Promise<any> {
    if (this.stopped) return Promise.reject(this.stopped);
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('AI không phản hồi yêu cầu ' + method + '.'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.transmit({ id, method, params });
    });
  }

  notify(method: string, params?: Message): void {
    this.transmit(params ? { method, params } : { method });
  }

  private break(error: Error): void {
    if (this.stopped) return;
    this.stopped = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onClose?.(error);
  }

  close(): void {
    this.child.stdin.end();
    this.break(new Error('Đã đóng kết nối AI.'));
    const timer = setTimeout(() => {
      stopChild(this.child);
    }, 1200);
    timer.unref();
  }
}
