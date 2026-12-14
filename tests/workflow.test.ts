import { describe, expect, it } from 'vitest';
import { parseWorkflow, validateWorkflow } from '../src/main/workflow.js';
import type { Step, Workflow } from '../src/shared/contracts.js';

function step(id: string): Step {
  return { id, kind: 'manual', label: id, description: '', position: { x: 0, y: 0 },
    inputs: [{ id: 'in', type: 'text', label: 'Input', optional: true }],
    outputs: [{ id: 'out', type: 'text', label: 'Output' }], config: {} };
}

describe('workflow validation', () => {
  it('rejects graphs that would keep steps permanently waiting on one another', () => {
    const workflow: Workflow = { schemaVersion: 1, name: 'Cycle', steps: [step('one'), step('two')], wires: [
      { id: 'a', source: 'one', sourcePort: 'out', target: 'two', targetPort: 'in' },
      { id: 'b', source: 'two', sourcePort: 'out', target: 'one', targetPort: 'in' },
    ] };
    expect(validateWorkflow(workflow).some(issue => /vòng lặp/.test(issue.message))).toBe(true);
  });

  it('rejects incompatible connections', () => {
    const second = step('second');
    second.inputs[0].type = 'file';
    expect(validateWorkflow({ schemaVersion: 1, name: 'Types', steps: [step('first'), second], wires: [
      { id: 'cross', source: 'first', sourcePort: 'out', target: 'second', targetPort: 'in' },
    ] }).find(issue => issue.wireId === 'cross')).toBeDefined();
  });

  it('rejects step IDs that share a Windows directory or name a reserved device', () => {
    const workflow: Workflow = { schemaVersion: 1, name: 'Windows', steps: ['Check', 'check', 'AUX'].map(step), wires: [] };
    const issues = validateWorkflow(workflow);
    expect(issues.some(issue => issue.stepId === 'check')).toBe(true);
    expect(issues.some(issue => issue.stepId === 'AUX')).toBe(true);
  });

  it('allows a named empty draft but rejects empty runs and blank draft names', () => {
    const draft: Workflow = { schemaVersion: 1, name: 'Draft', steps: [], wires: [] };
    expect(validateWorkflow(draft, { allowEmpty: true })).toEqual([]);
    expect(validateWorkflow(draft)).not.toEqual([]);
    expect(validateWorkflow({ ...draft, name: '  ' }, { allowEmpty: true })).not.toEqual([]);
  });

  it('checks and preserves explicit routing for same-type output ports', () => {
    const target = step('deliver');
    target.kind = 'output';
    target.inputs.push({ id: 'other', type: 'text', label: 'Second input', optional: true });
    const workflow: Workflow = { schemaVersion: 1, name: 'Routing', steps: [target], wires: [] };
    expect(validateWorkflow(workflow).some(issue => issue.stepId === 'deliver')).toBe(true);
    target.config.outputMap = { out: 'other' };
    const parsed = parseWorkflow(workflow);
    expect(parsed.steps[0].config.outputMap).toEqual({ out: 'other' });
    expect(validateWorkflow(parsed)).toEqual([]);
    target.config.outputMap = { out: 'missing' };
    expect(validateWorkflow(parseWorkflow(workflow)).some(issue => issue.stepId === 'deliver')).toBe(true);
  });

});
