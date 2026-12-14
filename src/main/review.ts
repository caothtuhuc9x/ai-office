import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Artifacts, Step } from '../shared/contracts.js';
import type { ExecutionContext } from './runs.js';
import { fingerprintFile, inside } from './files.js';

type Execute = (ctx: ExecutionContext) => Promise<Artifacts>;

function summary(ctx: ExecutionContext): string {
  const profile = ctx.run.references;
  if (!profile) return '';
  const selected = {
    version: profile.version,
    characters: profile.lockCharacters ? profile.characters.map(({ id, name, description, images }) => ({ id, name, description, images: images.length })) : [],
    style: profile.lockStyle ? profile.style : '', format: profile.lockStyle ? profile.format : '',
  };
  return JSON.stringify(selected);
}

async function referenceImages(ctx: ExecutionContext): Promise<Artifacts> {
  if (!ctx.run.references?.lockCharacters) return {};
  const folder = path.join(ctx.workspace.root, '.ai-office', 'references');
  const chosen = ctx.run.references.characters.flatMap(character => character.images.slice(0, 2).map(file => ({ character, file }))).slice(0, 8);
  const inputs: Artifacts = {};
  for (const [index, { character, file }] of chosen.entries()) {
    const resolved = await realpath(path.resolve(ctx.workspace.root, file)).catch(() => '');
    if (!resolved || !inside(folder, resolved) || !(await stat(resolved)).isFile()) {
      throw new Error('Thiếu ảnh đã lưu cho nhân vật ' + character.name + '.');
    }
    inputs[`ref-${character.id}-${index + 1}`] = { type: 'file', value: resolved, label: `Tham chiếu ${character.name} (${character.id})` };
  }
  return inputs;
}

export async function reviewStep(ctx: ExecutionContext, runAgent: Execute, produce: Execute): Promise<Artifacts> {
  const profile = summary(ctx);
  if (profile && ctx.step.kind === 'agent') {
    ctx = { ...ctx, inputs: { ...ctx.inputs, ...await referenceImages(ctx),
      projectStyle: { type: 'json', label: 'Hồ sơ dự án đã chọn', value: profile } } };
  }
  const review = ctx.step.config.review;
  if (!review) return produce(ctx);
  if (ctx.step.kind === 'agent' && review.engine === (ctx.step.config.engine ?? 'codex')) throw new Error('Chọn AI soát khác AI làm nội dung.');
  let note = ctx.revisionNote;
  const history: string[] = [];
  const { aiReview: _unused, ...original } = ctx.inputs;
  const author = { ...ctx.step, outputs: ctx.step.outputs.filter(port => port.id !== 'aiReview') };

  const revisions = ctx.step.kind === 'agent' ? 2 : 0;
  for (let round = 0; round <= revisions; round += 1) {
    ctx.signal.throwIfAborted();
    const authorDir = path.join(ctx.attemptDir, `ban-${round + 1}`);
    const reviewDir = path.join(ctx.attemptDir, `soat-${round + 1}`);
    await Promise.all([mkdir(authorDir, { recursive: true }), mkdir(reviewDir, { recursive: true })]);
    const candidate = await produce({ ...ctx, attemptDir: authorDir, sessionDir: authorDir, step: author,
      revisionNote: note, sessionId: undefined, setSession() {} });
    const authoredFiles = Object.values(candidate).filter(item => item.type === 'file');
    const hashes = await Promise.all(authoredFiles.map(item => fingerprintFile(item.value, ctx.signal)));
    const inputs = Object.fromEntries(Object.entries(original).map(([id, item]) => ['nguon-' + id, item]));
    const step: Step = { ...ctx.step, kind: 'agent', inputs: [], outputs: [{ id: 'report', type: 'json', label: 'Kết quả soát' }],
      config: { engine: review.engine, prompt: 'Rà độc lập dữ liệu gốc và đầu ra cần duyệt. ' + review.criteria +
        '\nChỉ trả cổng report với JSON {"verdict":"pass" hoặc "revise","findings":["ghi rõ phần cần sửa và căn cứ"]}. ' +
        'Chỉ cho pass khi đủ kết quả theo tiêu chí. Không tự sửa các tệp đưa vào để soát.' } };
    const response = await runAgent({ ...ctx, step, inputs: { ...inputs, ...candidate },
      attemptDir: reviewDir, sessionDir: reviewDir, sessionId: undefined, revisionNote: undefined, setSession() {} });
    const finalHashes = await Promise.all(authoredFiles.map(item => fingerprintFile(item.value, ctx.signal)));
    if (hashes.some((hash, index) => hash !== finalHashes[index])) throw new Error('Tệp ứng viên đã thay đổi trong khi soát.');
    const report = JSON.parse(response.report?.value ?? 'null');
    if (!report || !['pass', 'revise'].includes(report.verdict) || !Array.isArray(report.findings)
        || report.findings.some((item: unknown) => typeof item !== 'string')) {
      throw new Error('AI soát chưa trả kết luận và danh sách nhận xét hợp lệ.');
    }
    const findings: string[] = report.findings.map((item: string) => item.trim().slice(0, 1000)).filter(Boolean).slice(0, 15);
    if (report.verdict === 'revise' && !findings.length) throw new Error('AI soát chưa nêu điểm cần sửa.');
    history.push(`## Lượt soát ${round + 1}\n\n${report.verdict === 'pass' ? 'Đạt' : 'Cần chỉnh sửa'}\n\n${findings.map(item => '- ' + item).join('\n')}\n`);
    ctx.log(report.verdict === 'pass' ? 'info' : 'warning', `AI soát ${review.engine}, lượt ${round + 1}. ${findings.join(' · ') || 'Đạt kiểm tra.'}`);
    if (report.verdict === 'pass') {
      if (!ctx.step.outputs.some(port => port.id === 'aiReview')) return candidate;
      const file = path.join(ctx.attemptDir, 'ai-review.md');
      await writeFile(file, '# Kết quả soát AI\n\n' + history.join('\n'), 'utf8');
      return { ...candidate, aiReview: { type: 'file', value: file, label: 'Kết quả soát của AI' } };
    }
    note = [ctx.revisionNote, ...findings].filter(Boolean).join('\n');
  }
  throw new Error((revisions ? 'AI còn yêu cầu sửa sau hai lượt chỉnh tự động. ' : 'AI đã đánh dấu mục cần xử lý trong báo cáo. ') + note);
}
