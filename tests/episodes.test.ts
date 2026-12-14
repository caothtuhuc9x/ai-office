import { expect, it } from 'vitest';
import type { EpisodeInput, Workspace } from '../src/shared/contracts.js';
import { brainWorkflow } from '../src/main/brain-template.js';
import { episodeFrom, episodeWorkflow } from '../src/main/episodes.js';
import { validateWorkflow } from '../src/main/workflow.js';

const workspace: Workspace = { id: 'series', name: 'Series', root: 'C:/demo', template: 'brain', revision: 1,
  createdAt: '', workflow: brainWorkflow() };

it.each(['voicestudio', 'muse'] as const)('starts a valid five-gate episode with %s and routes storyboard through approval', voice => {
  const episode = episodeFrom({ mode: 'topic', title: 'Tập 1', topic: 'Trạm thời tiết', language: 'vi',
    voice, sources: 'automatic', installCapCut: false });
  const graph = episodeWorkflow(workspace, episode);
  expect(validateWorkflow(graph)).toEqual([]);
  expect(graph.steps.filter(step => step.kind === 'approval')).toHaveLength(5);
  expect(graph.wires.find(wire => wire.target === 'infographic' && wire.targetPort === 'storyboard')?.source).toBe('review-content');
  expect(graph.steps.find(step => step.id === 'capcut-choice')).toBeUndefined();
});

it.each(['automatic', 'envato'] as const)('keeps the three-gate WAV/SRT path valid with %s and configured CapCut installation', sources => {
  const input: EpisodeInput = { mode: 'legacy', title: 'Tập 2', topic: '', language: 'ru',
    voice: 'voicestudio', sources, installCapCut: true };
  const graph = episodeWorkflow(workspace, episodeFrom(input));
  expect(validateWorkflow(graph)).toEqual([]);
  expect(graph.steps.filter(step => step.kind === 'approval')).toHaveLength(3);
  expect(graph.steps.find(step => step.id === 'voice-input')?.kind).toBe('input');
  expect(graph.steps.find(step => step.id === 'install')?.config.values?.installDecision).toBe('CÀI CAPCUT');
  expect(graph.steps.some(step => step.id === 'envato-search')).toBe(sources === 'envato');
});

it('keeps a Muse thread URL already set on the saved WAV/SRT workflow', () => {
  const existing = structuredClone(workspace);
  const thread = 'https://muse.ai/thread/fixture-scoped-to-video';
  existing.workflow.steps.find(step => step.id === 'muse')!.config.url = thread;
  const graph = episodeWorkflow(existing, episodeFrom({ mode: 'legacy', title: 'Tập 1', topic: '', language: 'vi',
    voice: 'voicestudio', sources: 'envato', installCapCut: false }));
  expect(graph.steps.find(step => step.id === 'muse')?.config.url).toBe(thread);
});
