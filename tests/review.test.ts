import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ExecutionContext } from '../src/main/runs.js';
import { reviewStep } from '../src/main/review.js';

it('returns the revised version and makes the independent review visible to the gate', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'office-cross-review-'));
  const authored = [];
  const checkPaths = [];
  const step = { id: 'script', kind: 'agent' as const, label: 'Kịch bản', description: '', position: { x: 0, y: 0 }, inputs: [],
    outputs: [{ id: 'script', type: 'file' as const, label: 'Kịch bản' }, { id: 'aiReview', type: 'file' as const, label: 'QA', optional: true }],
    config: { engine: 'claude', review: { engine: 'codex', criteria: 'Kiểm mốc năm.' } } };
  const ctx = { attemptDir: root, sessionDir: root, step, run: {}, inputs: {}, signal: new AbortController().signal, log() {} } as ExecutionContext;
  const result = await reviewStep(ctx, async review => {
    expect(review.step.config.engine).toBe('codex');
    const file = review.inputs.script.value;
    checkPaths.push(file);
    const pass = (await readFile(file, 'utf8')) === 'Năm 1999';
    return { report: { type: 'json', label: 'QA', value: JSON.stringify({ verdict: pass ? 'pass' : 'revise', findings: pass ? [] : ['Sửa năm'] }) } };
  }, async author => {
    expect(author.step.config.engine).toBe('claude');
    authored.push(author.revisionNote);
    const file = path.join(author.attemptDir, 'script.md');
    await mkdir(author.attemptDir, { recursive: true });
    await writeFile(file, author.revisionNote ? 'Năm 1999' : 'Năm 1998');
    return { script: { type: 'file', label: 'Kịch bản', value: file } };
  });
  expect(authored).toEqual([undefined, 'Sửa năm']);
  expect(new Set(checkPaths).size).toBe(2);
  expect(await readFile(result.script.value, 'utf8')).toBe('Năm 1999');
  expect(await readFile(result.aiReview.value, 'utf8')).toMatch(/Sửa năm[\s\S]+Đạt/);
});
