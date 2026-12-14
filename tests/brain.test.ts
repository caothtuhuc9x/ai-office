import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Workspace } from '../src/shared/contracts.js';
import { brainTools } from '../src/main/brain.js';
import { brainWorkflow, prepareBrainWorkspace } from '../src/main/brain-template.js';
import { ancestors, validateWorkflow } from '../src/main/workflow.js';

describe('Khoa’sBrain template', () => {
  it('gates the install step behind the draft review and registers each automatic tool', () => {
    const flow = brainWorkflow('E:/Khoa');
    expect(validateWorkflow(flow)).toEqual([]);
    const installed = flow.steps.find(step => step.config.toolId === 'brain-install')!;
    expect(ancestors(flow, installed.id)).toContain('review-draft');
    expect(flow.steps.filter(step => step.kind === 'tool').map(step => step.config.toolId)
      .every(id => brainTools.some(tool => tool.id === id))).toBe(true);
  });

  it('writes a portable Codex skill and an importable Codex workflow beside the project', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'office-brain-template-'));
    const workspace: Workspace = {
      root, id: 'fixture', name: 'Brain test', template: 'brain', brainRoot: 'E:/Khoa',
      workflow: brainWorkflow('E:/Khoa'), revision: 1, createdAt: new Date().toISOString(),
    };
    await prepareBrainWorkspace(workspace);
    const instructions = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
    expect(instructions).toMatch(/Codex/);
    await expect(readFile(path.join(root, '.agents', 'skills', 'khoasbrain-production', 'SKILL.md'), 'utf8')).resolves.toMatch(/name: khoasbrain-production/);
    const workflow = JSON.parse(await readFile(path.join(root, 'KHOA_BRAIN_CODEX.workflow.json'), 'utf8'));
    expect(validateWorkflow(workflow)).toEqual([]);
    expect(workflow.steps.find((step: {id: string}) => step.id === 'codex-editorial').config.engine).toBe('codex');
  });
});
