import type { GraphIssue, Port, Step, Workflow } from '../shared/contracts.js';

const kinds = new Set(['input', 'agent', 'tool', 'manual', 'approval', 'output']);
const valueKinds = new Set(['text', 'json', 'file', 'folder']);
const reservedWindowsName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,100}$/.test(id)
  && !['__proto__', 'constructor', 'prototype'].includes(id);
const object = (value: unknown): value is Record<string, unknown> => value !== null
  && typeof value === 'object' && !Array.isArray(value);

function portShape(value: unknown): value is Port {
  return object(value) && validId(value.id) && typeof value.label === 'string'
    && typeof value.type === 'string' && valueKinds.has(value.type)
    && (value.optional === undefined || typeof value.optional === 'boolean');
}

export function parseWorkflow(value: unknown): Workflow {
  if (!object(value) || value.schemaVersion !== 1 || typeof value.name !== 'string'
      || !Array.isArray(value.steps) || !Array.isArray(value.wires)) {
    throw new Error('Tệp không đúng định dạng workflow AI Office phiên bản 1.');
  }
  if (value.steps.length > 300 || value.wires.length > 2000) throw new Error('Sơ đồ vượt giới hạn 300 bước.');
  const steps = value.steps.map((entry): Step => {
    if (!object(entry) || !validId(entry.id) || typeof entry.kind !== 'string' || !kinds.has(entry.kind)
        || typeof entry.label !== 'string' || typeof entry.description !== 'string'
        || !object(entry.position) || !Number.isFinite(entry.position.x) || !Number.isFinite(entry.position.y)
        || !Array.isArray(entry.inputs) || !entry.inputs.every(portShape)
        || !Array.isArray(entry.outputs) || !entry.outputs.every(portShape) || !object(entry.config)) {
      throw new Error('Một bước trong sơ đồ có dữ liệu không hợp lệ.');
    }
    const config = entry.config;
    const outputMap = config.outputMap;
    if (outputMap !== undefined && (!object(outputMap)
        || Object.entries(outputMap).some(([output, input]) => !validId(output) || !validId(input)))) {
      throw new Error('Ánh xạ cổng đầu ra không hợp lệ.');
    }
    return {
      id: entry.id, kind: entry.kind as Step['kind'], label: entry.label, description: entry.description,
      position: { x: entry.position.x as number, y: entry.position.y as number },
      inputs: entry.inputs.map(port => ({ ...port })), outputs: entry.outputs.map(port => ({ ...port })),
      config: {
        engine: validId(config.engine) ? config.engine : undefined,
        model: typeof config.model === 'string' ? config.model : undefined,
        prompt: typeof config.prompt === 'string' ? config.prompt : undefined,
        toolId: validId(config.toolId) ? config.toolId : undefined,
        url: typeof config.url === 'string' ? config.url : undefined,
        reviseStepId: validId(config.reviseStepId) ? config.reviseStepId : undefined,
        outputMap: outputMap as Step['config']['outputMap'],
        skipIfMissing: validId(config.skipIfMissing) ? config.skipIfMissing : undefined,
        requiredPreviews: Array.isArray(config.requiredPreviews) ? config.requiredPreviews.filter(validId).slice(0, 12) : undefined,
        review: object(config.review) && validId(config.review.engine) && typeof config.review.criteria === 'string'
          ? { engine: config.review.engine, criteria: config.review.criteria.slice(0, 4000) } : undefined,
        values: object(config.values) ? Object.fromEntries(Object.entries(config.values)
          .filter(([key, item]) => validId(key) && typeof item === 'string')) as Record<string, string> : undefined,
      },
    };
  });
  const wires = value.wires.map(entry => {
    if (!object(entry) || !validId(entry.id) || !validId(entry.source) || !validId(entry.target)
        || !validId(entry.sourcePort) || !validId(entry.targetPort)) throw new Error('Một đường nối có dữ liệu không hợp lệ.');
    return { id: entry.id, source: entry.source, sourcePort: entry.sourcePort, target: entry.target, targetPort: entry.targetPort };
  });
  return { schemaVersion: 1, name: value.name, steps, wires };
}

export function ancestors(workflow: Workflow, id: string): Set<string> {
  const found = new Set<string>();
  const next = workflow.wires.filter(wire => wire.target === id).map(wire => wire.source);
  for (const source of next) {
    if (found.has(source)) continue;
    found.add(source);
    next.push(...workflow.wires.filter(wire => wire.target === source).map(wire => wire.source));
  }
  return found;
}

export function descendants(workflow: Workflow, id: string): Set<string> {
  const found = new Set([id]);
  for (const source of found) {
    for (const wire of workflow.wires) if (wire.source === source) found.add(wire.target);
  }
  return found;
}

export function passThroughInput(step: Step, output: Port): Port | undefined {
  const mapping = step.config.outputMap;
  const compatible = step.inputs.filter(input => input.type === output.type);
  if (mapping && Object.hasOwn(mapping, output.id)) {
    return compatible.find(input => input.id === mapping[output.id]);
  }
  return compatible.find(input => input.id === output.id) ?? (compatible.length === 1 ? compatible[0] : undefined);
}

export function validateWorkflow(workflow: Workflow, { allowEmpty = false } = {}): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const steps = new Map(workflow.steps.map(step => [step.id, step]));
  const occupied = new Set<string>();
  const wireIds = new Set<string>();
  const directoryIds = new Map<string, string>();
  if (!workflow.name.trim()) issues.push({ message: 'Đặt tên cho workflow.' });
  if (!steps.size && !allowEmpty) issues.push({ message: 'Thêm ít nhất một bước vào sơ đồ.' });
  if (steps.size !== workflow.steps.length) issues.push({ message: 'Sơ đồ có bước trùng ID.' });
  for (const wire of workflow.wires) {
    const from = steps.get(wire.source)?.outputs.find(port => port.id === wire.sourcePort);
    const to = steps.get(wire.target)?.inputs.find(port => port.id === wire.targetPort);
    const portKey = wire.target + ':' + wire.targetPort;
    if (wireIds.has(wire.id)) issues.push({ wireId: wire.id, message: 'Đường nối bị trùng.' });
    wireIds.add(wire.id);
    if (!from || !to || from.type !== to.type) {
      issues.push({ wireId: wire.id, message: 'Hai cổng cần tồn tại và có cùng kiểu dữ liệu.' });
    } else if (occupied.has(portKey)) {
      issues.push({ wireId: wire.id, message: 'Mỗi cổng đầu vào nhận một nguồn.' });
    } else {
      occupied.add(portKey);
    }
  }
  for (const step of workflow.steps) {
    const directoryId = step.id.toLowerCase();
    const otherId = directoryIds.get(directoryId);
    if (reservedWindowsName.test(step.id) || (otherId !== undefined && otherId !== step.id)) {
      issues.push({ stepId: step.id, message: 'ID bước “' + step.id + '” không tạo được thư mục riêng trên Windows.' });
    }
    directoryIds.set(directoryId, step.id);
    if (!step.label.trim()) issues.push({ stepId: step.id, message: 'Đặt tên cho bước.' });
    if (ancestors(workflow, step.id).has(step.id)) issues.push({ stepId: step.id, message: 'Sơ đồ có vòng lặp. Kiểm tra đường nối.' });
    if (step.config.reviseStepId && !ancestors(workflow, step.id).has(step.config.reviseStepId)) {
      issues.push({ stepId: step.id, message: 'Bước yêu cầu sửa phải nằm trước bước duyệt.' });
    }
    for (const side of [step.inputs, step.outputs]) {
      if (new Set(side.map(port => port.id)).size !== side.length) issues.push({ stepId: step.id, message: 'Tên cổng không được trùng nhau trong cùng một phía.' });
    }
    for (const port of step.inputs) {
      if (!port.optional && !occupied.has(step.id + ':' + port.id) && !step.config.values?.[port.id]?.trim()) {
        issues.push({ stepId: step.id, message: 'Nối đầu vào bắt buộc “' + port.label + '”.' });
      }
    }
    if (step.kind === 'approval' || step.kind === 'output') {
      const mapping = step.config.outputMap ?? {};
      for (const outputId of Object.keys(mapping)) {
        if (!step.outputs.some(port => port.id === outputId)) {
          issues.push({ stepId: step.id, message: 'Không tìm thấy cổng đầu ra “' + outputId + '” trong ánh xạ.' });
        }
      }
      for (const port of step.outputs) {
        if ((!port.optional || Object.hasOwn(mapping, port.id)) && !passThroughInput(step, port)) {
          issues.push({ stepId: step.id, message: 'Chọn cổng đầu vào cùng kiểu cho đầu ra “' + port.label + '”.' });
        }
      }
    }
    if (step.kind === 'tool' && !step.config.toolId) issues.push({ stepId: step.id, message: 'Chọn công cụ cho bước.' });
    if (step.kind === 'agent' && !step.config.prompt?.trim()) issues.push({ stepId: step.id, message: 'Viết yêu cầu cho AI của bước này.' });
    if (step.config.skipIfMissing && !step.inputs.some(port => port.id === step.config.skipIfMissing && port.optional)) {
      issues.push({ stepId: step.id, message: 'Bước bỏ qua cần cổng đầu vào tùy chọn.' });
    }
    if (step.config.requiredPreviews?.some(id => !step.inputs.some(port => port.id === id))) {
      issues.push({ stepId: step.id, message: 'Chọn cổng bản xem thuộc đầu vào của phiếu duyệt.' });
    }
  }
  return issues;
}
