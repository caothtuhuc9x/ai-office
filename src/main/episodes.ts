import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Episode, EpisodeInput, Port, Step, Workflow, Workspace } from '../shared/contracts.js';
import { brainWorkflow } from './brain-template.js';

function entered(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

export function episodeFrom(input: EpisodeInput): Episode {
  if (!input || !['topic', 'legacy'].includes(input.mode) || !['voicestudio', 'muse'].includes(input.voice)
      || !['automatic', 'envato'].includes(input.sources) || typeof input.installCapCut !== 'boolean') {
    throw new Error('Kiểm tra các lựa chọn của video.');
  }
  const title = entered(input.title, 120);
  const topic = entered(input.topic, 8000);
  const language = entered(input.language, 20);
  if (!title || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language) || (input.mode === 'topic' && !topic)) {
    throw new Error('Nhập tên video, mã ngôn ngữ và chủ đề nếu bắt đầu từ đề bài.');
  }
  const stockFolder = entered(input.stockFolder, 2000);
  const music = entered(input.music, 2000);
  if ([stockFolder, music].some(item => item && !path.isAbsolute(item))) throw new Error('Chọn nguồn cục bộ bằng đường dẫn tuyệt đối.');
  const museThread = entered(input.museThread, 2000);
  if (museThread) {
    const url = URL.parse(museThread);
    if (!url || url.protocol !== 'https:' || !['muse.ai', 'www.muse.ai'].includes(url.hostname) || url.username || url.password) {
      throw new Error('Thread của bài cần là URL HTTPS trên Muse.');
    }
  }
  return { id: randomUUID(), mode: input.mode, title, topic, language, voice: input.voice, sources: input.sources,
    installCapCut: input.installCapCut, voiceId: entered(input.voiceId, 250) || undefined,
    stockFolder: stockFolder || undefined, music: music || undefined, museThread: museThread || undefined };
}

const port = (id: string, label: string, type: Port['type'] = 'file', optional = false): Port => ({ id, label, type, optional });
const script = port('script', 'Kịch bản theo chương');
const reviewReport = port('aiReview', 'Kết quả soát của AI', 'file', true);
const review = (engine: string, criteria: string): Step['config']['review'] => ({ engine, criteria });

export function episodeWorkflow(workspace: Workspace, episode: Episode, voiceStudio?: { url: string; voiceId?: string }): Workflow {
  const flow = episode.mode === 'topic' ? brainWorkflow(workspace.brainRoot, true) : structuredClone(workspace.workflow);
  const get = (id: string) => flow.steps.find(step => step.id === id);
  const link = (source: string, target: string, sourcePort: string, targetPort = sourcePort) => {
    flow.wires.push({ id: `${source}-${target}-${targetPort}`, source, target, sourcePort, targetPort });
  };
  const drop = (id: string) => {
    flow.steps = flow.steps.filter(step => step.id !== id);
    flow.wires = flow.wires.filter(wire => wire.source !== id && wire.target !== id);
  };
  const make = (id: string, kind: Step['kind'], label: string, description: string, x: number,
    inputs: Port[], outputs: Port[], config: Step['config']): Step => ({
    id, kind, label, description, position: { x, y: 160 }, inputs, outputs, config,
  });

  const muse = get('muse');
  if (muse?.kind === 'manual') {
    muse.config = { ...muse.config, url: episode.museThread || muse.config.url || 'https://muse.ai/',
      ...(muse.inputs.some(input => input.id === 'musePack' && input.optional) ? { skipIfMissing: 'musePack' } : {}) };
    muse.description = 'Chờ clip của bài này trong Muse. Nhận theo đúng ID trong gói và đối chiếu bản xem trước khi ráp.';
  }
  const draftGate = get('review-draft');
  if (draftGate?.inputs.some(input => input.id === 'draftPreview')) draftGate.config.requiredPreviews = ['draftPreview'];
  if (get('capcut-choice') && get('install')?.config.toolId === 'brain-install') {
    drop('capcut-choice');
    if (episode.installCapCut) {
      const install = get('install')!;
      install.config.values = { ...install.config.values, installDecision: 'CÀI CAPCUT' };
    } else {
      drop('install');
      const finish = get('finish');
      if (finish) {
        finish.inputs = finish.inputs.filter(input => input.id !== 'installReport');
        finish.outputs = finish.outputs.filter(output => output.id !== 'installReport');
      }
    }
  }

  if (episode.mode === 'topic') {
    const narration = [port('voice', 'WAV lời đọc'), port('srt', 'Phụ đề lời'), port('chapters', 'Mốc chương .json', 'file', true)];
    const voiceInput = episode.voice === 'muse'
      ? make('voice-input', 'manual', 'Chờ voice từ Muse', 'Mở thread đã kết nối, lấy bản voice và SRT khớp lời rồi nhập kết quả của bài.', -700,
        [script], narration, { url: episode.museThread || 'https://muse.ai/' })
      : make('voice-input', 'tool', 'VoiceStudio · Tạo giọng và SRT', 'Tạo giọng cục bộ theo kịch bản đã duyệt và kiểm thời gian phụ đề.', -700,
        [script, port('endpoint', 'VoiceStudio cục bộ', 'text', true), port('voiceId', 'Giọng đã chọn', 'text', true)], narration,
        { toolId: 'brain-synthesize', values: { endpoint: voiceStudio?.url || '', voiceId: episode.voiceId || voiceStudio?.voiceId || '' } });
    drop('voice-input');
    const topic = port('topic', 'Chủ đề', 'text');
    const language = port('language', 'Ngôn ngữ lời đọc', 'text');
    const facts = port('facts', 'Dữ kiện và nguồn');
    flow.steps.unshift(
      make('topic', 'input', 'Đề bài', 'Chủ đề đã chọn khi bắt đầu video.', -2100, [], [topic, language],
        { values: { topic: episode.topic, language: episode.language } }),
      make('script', 'agent', 'Claude · Kịch bản', 'Soạn lời đọc theo chủ đề và cấu trúc dự án để Codex rà trước khi gửi duyệt.', -1750,
        [topic, language], [script, facts, reviewReport], { engine: 'claude', review: review('codex', 'Kiểm luận điểm, tên riêng, số liệu, nguồn, ngôn ngữ và cấu trúc chương.'), prompt:
          'Viết lời đọc bằng ngôn ngữ đã chọn. Mỗi chương bắt đầu bằng heading `## 1 Tên chương`, `## 2 Tên chương`… Sau đó chỉ có lời để đọc. ' +
          'Ưu tiên nhiều câu tự nhiên với tên riêng và số liệu có thể kiểm. Không cho chỉ thị sản xuất vào lời đọc. ' +
          'Xuất script.md và facts.md riêng. Ghi nguồn đã xác minh, nói rõ dữ kiện chưa xác minh. Tên cổng script và facts.' }),
      make('review-script', 'approval', 'Duyệt kịch bản', 'Xem bản lời đọc và dữ kiện sau khi hai AI đã rà.', -1400,
        [script, facts, reviewReport], [script], { reviseStepId: 'script' }),
      voiceInput,
      make('review-voice', 'approval', 'Duyệt voice và SRT', 'Nghe giọng đọc và so phụ đề trước khi chốt nhịp hình.', -350,
        [...narration, script], [...narration, script], { reviseStepId: 'voice-input', requiredPreviews: ['voice'] }),
    );
    link('topic', 'script', 'topic');
    link('topic', 'script', 'language');
    for (const item of [script, facts, reviewReport]) link('script', 'review-script', item.id);
    link('review-script', 'voice-input', 'script');
    link('review-script', 'review-voice', 'script');
    for (const item of narration) link('voice-input', 'review-voice', item.id);
    for (const item of [...narration, script]) link('review-voice', 'voice', item.id);
    if (voiceInput.kind === 'tool') {
      voiceInput.config.review = review('codex', 'So lại kịch bản với SRT và mốc chương theo tệp. Chỉ kết luận dựa trên tài liệu, phần nghe thử do người duyệt kiểm.');
      voiceInput.outputs = [...voiceInput.outputs, reviewReport];
      const voiceGate = get('review-voice')!;
      voiceGate.inputs = [...voiceGate.inputs, reviewReport];
      link('voice-input', 'review-voice', 'aiReview');
    }
    const editorial = get('codex-editorial')!;
    editorial.config.review = review('claude', 'Kiểm phạm vi cue, R/A/I, dữ kiện, bố cục/nhân vật đã khóa, thuật ngữ và gợi ý nguồn cho từng ID.');
    editorial.outputs.push(reviewReport);
    const contentGate = get('review-content')!;
    const storyboard = editorial.outputs.find(item => item.id === 'storyboard')!;
    contentGate.inputs = [...contentGate.inputs, storyboard, reviewReport];
    contentGate.outputs = [...contentGate.outputs, storyboard];
    flow.wires = flow.wires.filter(wire => !(wire.target === 'infographic' && wire.targetPort === 'storyboard'));
    link('codex-editorial', 'review-content', 'storyboard');
    link('codex-editorial', 'review-content', 'aiReview');
    link('review-content', 'infographic', 'storyboard');
    for (const { id, gate, engine, criteria } of [
      { id: 'audit', gate: 'review-source', engine: 'codex', criteria: 'Rà bảng nguồn theo shot, dữ liệu QA và contact sheet nếu đọc được. Chỉ báo sai lệch có bằng chứng hoặc thiếu quyền dùng.' },
      { id: 'draft', gate: 'review-draft', engine: 'claude', criteria: 'Đối chiếu báo cáo kỹ thuật về số cảnh, thời lượng và track. Bản xem thiếu hiệu ứng CapCut được phép bàn giao với ghi chú, chỉ đánh dấu lỗi nếu số cảnh, độ dài hoặc media lệch.' },
    ]) {
      const task = get(id)!;
      const approval = get(gate)!;
      task.config.review = review(engine, criteria);
      task.outputs = [...task.outputs, reviewReport];
      approval.inputs = [...approval.inputs, reviewReport];
      link(id, gate, 'aiReview');
    }
  }

  const source = get('envato');
  if (source?.kind === 'manual' && source.inputs.some(port => port.id === 'sourceRequest') && episode.sources === 'automatic') {
    source.kind = 'tool';
    source.label = 'Tìm và lấy nguồn có quyền dùng';
    source.description = 'Tìm theo từng ID trong kho đã kết nối và tiếp tục với tư liệu có giấy phép phù hợp.';
    source.config = { toolId: 'brain-auto-sources' };
    if (get('review-content')?.outputs.some(item => item.id === 'project')) {
      source.inputs.push(port('project', 'Sản xuất đã duyệt', 'folder'));
      link('review-content', source.id, 'project');
    }
  } else if (source?.kind === 'manual' && episode.sources === 'envato' && get('review-content')?.outputs.some(port => port.id === 'sourceRequest')) {
    const candidates = port('envatoCandidates', 'Gợi ý Envato theo ID');
    const request = source.inputs.find(port => port.id === 'sourceRequest')!;
    if (request) {
      flow.steps.push(make('envato-search', 'tool', 'Tìm trên Envato', 'Dùng danh sách cảnh đã duyệt để tìm clip và nhạc trên Envato.',
        source.position.x - 140, [request], [candidates], { toolId: 'brain-envato-search' }));
      get('envato-search')!.position.y = source.position.y + 210;
      source.inputs = [...source.inputs, candidates];
      link('review-content', 'envato-search', 'sourceRequest');
      link('envato-search', source.id, 'envatoCandidates');
    }
  }
  return flow;
}
