import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { ArrowDownToLine, Bot, CircleAlert, ClipboardCheck, Hand, Hourglass, Layers3, Wrench } from 'lucide-react';
import { kindLabels, statusLabels } from '../shared/contracts';
import type { DesktopApi, NodeKind, RunStatus, StepStatus, Workflow } from '../shared/contracts';

declare global {
  interface Window { office: DesktopApi }
}

export type Action = (key: string, operation: () => Promise<unknown>, success?: string) => Promise<boolean>;

export const kinds = Object.keys(kindLabels) as NodeKind[];
const kindIcons = { input: ArrowDownToLine, agent: Bot, tool: Wrench, manual: Hand, approval: ClipboardCheck, output: Layers3 };
export const kindDescriptions: Record<NodeKind, string> = {
  input: 'Nhận văn bản, tệp hoặc thư mục',
  agent: 'Chạy chỉ dẫn bằng một AI engine',
  tool: 'Gọi công cụ đã đăng ký',
  manual: 'Mở ứng dụng hoặc nhập kết quả tay',
  approval: 'Chờ bạn duyệt hoặc yêu cầu chỉnh sửa',
  output: 'Tập hợp kết quả của quy trình',
};
export const runLabels: Record<RunStatus, string> = {
  running: 'Đang chạy', waiting: 'Đang chờ', done: 'Hoàn tất',
  failed: 'Có lỗi', interrupted: 'Gián đoạn', cancelled: 'Đã dừng',
};
export const portTypes = { text: 'Văn bản', json: 'JSON', file: 'Tệp', folder: 'Thư mục' } as const;
export const engineLabels = { codex: 'Codex', opencode: 'OpenCode' } as const;

export function KindIcon({ kind, size = 17 }: { kind: NodeKind; size?: number }) {
  const Icon = kindIcons[kind];
  return <Icon size={size} aria-hidden="true" />;
}

export function KindTile({ kind, size = 17 }: { kind: NodeKind; size?: number }) {
  return <span className={`kind-tile kind-${kind}`}><KindIcon kind={kind} size={size} /></span>;
}

export function Status({ status, run = false }: { status: StepStatus | RunStatus; run?: boolean }) {
  return <span className={`status status-${status}`}><i />{run ? runLabels[status as RunStatus] : statusLabels[status as StepStatus]}</span>;
}

export function Button({ className = '', variant = 'secondary', type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' }) {
  return <button {...props} type={type} className={`button button-${variant} ${className}`} />;
}

export function Empty({ title, children, icon, action }: { title: string; children?: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return <div className="empty-state">
    <div className="empty-icon">{icon ?? <Hourglass size={23} aria-hidden="true" />}</div>
    <h3>{title}</h3>
    {children && <p>{children}</p>}
    {action}
  </div>;
}

export function Notice({ text, children }: { text: string; children?: ReactNode }) {
  return <div className="notice" role="status"><CircleAlert size={17} /><span>{text}</span>{children}</div>;
}

export function shortTime(value: string) {
  try {
    return new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
  } catch {
    return value;
  }
}

export function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
}

export function orderedSteps(workflow: Workflow) {
  const remaining = [...workflow.steps];
  const incoming = new Map(remaining.map(step => [step.id, new Set<string>()]));
  for (const wire of workflow.wires) incoming.get(wire.target)?.add(wire.source);
  const ordered = [];
  while (remaining.length) {
    const index = remaining.findIndex(step => !(incoming.get(step.id)?.size));
    if (index === -1) break;
    const [next] = remaining.splice(index, 1);
    ordered.push(next);
    for (const predecessors of incoming.values()) predecessors.delete(next.id);
  }
  return [...ordered, ...remaining];
}
