import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Port, Step, Wire, Workflow, Workspace } from '../shared/contracts.js';

const file = (id: string, label: string, optional = false): Port => ({ id, label, type: 'file', optional });
const folder = (id: string, label: string, optional = false): Port => ({ id, label, type: 'folder', optional });
const text = (id: string, label: string, optional = false): Port => ({ id, label, type: 'text', optional });
const project = folder('project', 'Thư mục dữ liệu sản xuất');

function step(id: string, kind: Step['kind'], label: string, description: string, x: number, y: number,
  inputs: Port[], outputs: Port[], config: Step['config'] = {}): Step {
  return { id, kind, label, description, position: { x, y }, inputs, outputs, config };
}

const tool = (id: string, label: string, description: string, x: number, y: number, inputs: Port[], outputs: Port[]) =>
  step(id, 'tool', label, description, x, y, inputs, outputs, { toolId: 'brain-' + id });

function approval(id: string, label: string, description: string, x: number, y: number, artifacts: Port[], reviseStepId: string): Step {
  return step(id, 'approval', label, description, x, y, artifacts, artifacts, { reviseStepId });
}

const srt = file('srt', 'SRT lời đã soát');
const editorial = file('editorial', 'Editorial plan .tsv', true);
const storyboard = file('storyboard', 'Bố cục infographic .json', true);
const hook = file('hook', 'Đề xuất hook .md', true);
const mapping = file('mapping', 'Mapping theo nội dung');
const shots = file('shots', 'Shotlist theo ID');
const scene = file('scene', 'Scene SRT');
const mappingQa = file('mappingQa', 'QA mapping');
const musePack = file('musePack', 'Gói prompt Muse', true);
const sourceRequest = file('sourceRequest', 'Yêu cầu footage thật');
const preview = file('preview', 'Tệp infographic xem trước', true);
const contact = file('contact', 'Contact sheet infographic', true);
const stockContact = file('stockContact', 'Contact sheet footage nhập', true);
const renderQa = file('renderQa', 'QA số frame và kích thước');
const sources = file('sources', 'Bảng kiểm nguồn theo ID');
const draft = folder('draft', 'Thư mục draft CapCut');
const draftQa = file('draftQa', 'QA timeline và âm thanh');
const timeline = file('timeline', 'Timeline draft CapCut');
const delivery = folder('delivery', 'Gói bàn giao');
const timestamp = file('timestamp', 'Timestamp các chương');
const dub = folder('dub', 'Dub WAV đã căn mẫu (tùy chọn)', true);
const translations = folder('translations', 'Bản dịch đã duyệt (tùy chọn)', true);
const decision = text('installDecision', 'Nhập CÀI CAPCUT nếu muốn cài sau khi duyệt', true);
const installReport = file('installReport', 'Kết quả cài vào CapCut');
const music = file('music', 'Nhạc nền đã chọn (.wav, .mp3…)');

function buildWorkflow(withCodex: boolean): Workflow {
  const x = 354;
  const steps = [
    step('voice-input', 'input', 'Nhập voice và SRT', 'Chọn thư mục VOICE_BAM_V1 có WAV/SRT hoặc chọn riêng hai tệp. Có thể kèm kịch bản, chapters.json và cấu hình bài. Nếu cần Codex viết hook và editorial plan, nhập KHOA_BRAIN_CODEX.workflow.json từ thư mục workspace.', 0, 160, [], [
      folder('bundle', 'Thư mục VOICE_BAM_V1', true),
      file('voice', 'Voice master (.wav hoặc tệp audio)', true),
      { ...srt, optional: true },
      file('script', 'Kịch bản .txt hoặc .md', true),
      file('chapters', 'Mốc chương .json', true),
      file('projectConfig', 'Cấu hình bài project.json', true),
      ...(!withCodex ? [editorial, storyboard, hook] : []),
    ]),
    tool('voice', 'Khóa WAV/SRT', 'Sao vào lần chạy, chuẩn hóa voice 48 kHz mono và đối chiếu timecode với chương.', x, 160, [
      folder('bundle', 'Thư mục VOICE_BAM_V1', true),
      file('voice', 'Voice master (.wav hoặc tệp audio)', true), { ...srt, optional: true },
      file('script', 'Kịch bản .txt hoặc .md', true), file('chapters', 'Mốc chương .json', true),
      file('projectConfig', 'Cấu hình bài project.json', true),
    ], [project, srt, file('voice', 'WAV 48 kHz mono'), file('voiceQa', 'Biên bản nhập voice')]),
    ...(withCodex ? [
      step('codex-editorial', 'agent', 'Codex · Hook và shotlist', 'Viết hook gợi ý và editorial plan từ đúng kịch bản, cue và chương. Giữ riêng nội dung đề xuất và dấu thời gian đã chốt.', 2 * x, 160, [
        project, srt,
      ], [{ ...editorial, optional: false }, { ...hook, optional: false }, storyboard], { engine: 'codex', prompt: editorialPrompt }),
    ] : []),
  ];
  const offset = withCodex ? x : 0;
  steps.push(
    tool('map', 'Lập mapping R / A / I', 'Tạo mapping, shotlist, Scene SRT và bộ prompt Muse. Khi chưa nhập editorial plan, ứng dụng lập bản nháp infographic từ chính lời đã chốt.', 2 * x + offset, 160,
      [project, editorial, hook], [mapping, shots, scene, hook, musePack, sourceRequest, mappingQa, project]),
    approval('review-content', 'Duyệt nội dung và shotlist', 'Đối chiếu hook, nội dung từng ID và loại nguồn trước khi dựng hình.', 3 * x + offset, 160,
      [mapping, hook, scene, musePack, sourceRequest, mappingQa, project], withCodex ? 'codex-editorial' : 'voice-input'),
    tool('infographic', 'Dựng infographic bằng code', 'Vẽ Canvas theo lời và bố cục đã chọn, xuất từng shot 1920×1080 ở 30 fps cùng QA và ảnh đầu–giữa–cuối.', 4 * x + offset, 160,
      [project, storyboard], [preview, contact, renderQa, folder('infographics', 'Clip và contact sheet theo ID')]),
    step('muse', 'manual', 'Nhập clip Muse', 'Lấy gói prompt ở Đầu vào của bước. Với shot A, dùng thread Muse của bài rồi nhập thư mục clip theo ID. Có thể gắn link thread ở thuộc tính bước trên Sơ đồ. Nếu bài không có shot A, để trống và xác nhận.', 4 * x + offset, 580,
      [musePack], [folder('muse', 'Thư mục clip Muse', true)]),
    step('envato', 'manual', 'Nhập footage và nhạc', 'Dùng bảng yêu cầu theo ID để chọn footage thật có quyền dùng. Chọn một bản nhạc nền đã duyệt. Có thể kèm WAV dub và bản dịch đã hoàn thiện.', 4 * x + offset, 940,
      [sourceRequest], [music, folder('real', 'Thư mục footage thật', true), dub, translations], { url: 'https://elements.envato.com/' }),
    tool('audit', 'Kiểm đủ nguồn', 'Chỉ cho ráp khi có video đúng ID, độ dài dùng được và đủ nhạc. ID thiếu hiện ngay để bổ sung ở bước nhập footage hoặc Muse.', 5 * x + offset, 160,
      [project, folder('infographics', 'Clip infographic'), folder('muse', 'Thư mục clip Muse', true), folder('real', 'Thư mục footage thật', true), music],
      [sources, contact, stockContact, preview, project]),
    approval('review-source', 'Duyệt nguồn và infographic', 'Xem video infographic đã dựng, contact sheet và tình trạng mỗi ID trước khi ráp draft.', 6 * x + offset, 160,
      [preview, contact, stockContact, sources, project], 'audit'),
    tool('draft', 'Ráp bản xem trước CapCut', 'Dựng nháp cục bộ. Báo timing, media liên kết, track, mix mô phỏng và các hiệu ứng chưa có trong máy.', 7 * x + offset, 160,
      [project], [draftQa, timeline, draft, file('draftPreview', 'Video kiểm timing và track hình')]),
    approval('review-draft', 'Duyệt draft', 'Kiểm video kiểm timing và track hình của draft, sau đó xem báo cáo cùng timeline trước khi bàn giao hoặc cài.', 8 * x + offset, 160,
      [file('draftPreview', 'Video kiểm timing và track hình'), draftQa, timeline, draft], 'draft'),
    tool('delivery', 'Đóng gói bàn giao', 'Gom draft, SRT lời, timestamp, kiểm nguồn, kiểm draft và bản dub đã nhập. Nhật ký ghi rõ phạm vi đã kiểm.', 9 * x + offset, 160,
      [project, draft, draftQa, file('draftPreview', 'Video kiểm timing và track hình'), dub, translations],
      [delivery, srt, timestamp, file('deliveryQa', 'Biên bản bàn giao')]),
    step('capcut-choice', 'manual', 'Cài CapCut nếu cần', 'Bạn có thể kết thúc với gói bàn giao. Để cài draft đã duyệt vào CapCut, nhập CÀI CAPCUT và đóng CapCut trước.', 9 * x + offset, 660,
      [draftQa], [decision]),
    tool('install', 'Xử lý cài CapCut', 'Khi bạn yêu cầu, kiểm font, cache, tình trạng CapCut, quyền ghi và lịch sử draft rồi mới cài đã duyệt.', 10 * x + offset, 660,
      [draft, draftQa, delivery, decision], [installReport]),
    step('finish', 'output', 'Hồ sơ hoàn tất', 'Mở gói bàn giao, SRT, timestamp và biên bản CapCut.', 11 * x + offset, 160,
      [delivery, srt, timestamp, installReport], [delivery, srt, timestamp, installReport]),
  );
  const wires: Wire[] = [];
  function connect(source: string, target: string, ids: string[]): void {
    for (const id of ids) wires.push({ id: source + '-' + target + '-' + id, source, target, sourcePort: id, targetPort: id });
  }
  connect('voice-input', 'voice', ['bundle', 'voice', 'srt', 'script', 'chapters', 'projectConfig']);
  if (withCodex) {
    connect('voice', 'codex-editorial', ['project', 'srt']);
    connect('codex-editorial', 'map', ['editorial', 'hook']);
    connect('codex-editorial', 'infographic', ['storyboard']);
  } else {
    connect('voice-input', 'map', ['editorial', 'hook']);
    connect('voice-input', 'infographic', ['storyboard']);
  }
  connect('voice', 'map', ['project']);
  connect('map', 'review-content', ['mapping', 'hook', 'scene', 'musePack', 'sourceRequest', 'mappingQa', 'project']);
  connect('review-content', 'infographic', ['project']);
  connect('review-content', 'muse', ['musePack']);
  connect('review-content', 'envato', ['sourceRequest']);
  connect('review-content', 'audit', ['project']);
  connect('infographic', 'audit', ['infographics']);
  connect('muse', 'audit', ['muse']);
  connect('envato', 'audit', ['real', 'music']);
  connect('audit', 'review-source', ['preview', 'contact', 'stockContact', 'sources', 'project']);
  connect('review-source', 'draft', ['project']);
  connect('draft', 'review-draft', ['draftPreview', 'draftQa', 'timeline', 'draft']);
  connect('review-source', 'delivery', ['project']);
  connect('review-draft', 'delivery', ['draft', 'draftQa', 'draftPreview']);
  connect('envato', 'delivery', ['dub', 'translations']);
  connect('review-draft', 'capcut-choice', ['draftQa']);
  connect('review-draft', 'install', ['draft', 'draftQa']);
  connect('delivery', 'install', ['delivery']);
  connect('capcut-choice', 'install', ['installDecision']);
  connect('delivery', 'finish', ['delivery', 'srt', 'timestamp']);
  connect('install', 'finish', ['installReport']);
  return { schemaVersion: 1, name: withCodex ? 'Khoa’sBrain · Biên tập với Codex' : 'Khoa’sBrain · Từ WAV/SRT đến CapCut', steps, wires };
}

const editorialPrompt = [
  'Đọc AGENT_BRIEF.md và cấu trúc chương trong cổng project, cùng tệp SRT lời ở cổng srt.',
  'Lập đề xuất hook 30–60 giây, hoặc toàn bộ lời nếu bài ngắn hơn. Nêu ID cue, lời, nhịp hình, dữ kiện cụ thể và nội dung cần kiểm. Ghi hook.md ở UTF-8.',
  'Viết editorial_plan.tsv UTF-8, mỗi dòng caption_đầu|caption_cuối|A/R/I|tóm tắt VI|direction EN. Nhiều shot trong beat phân tách bằng ~.',
  'Không bỏ sót hay trùng cue. Beat không vượt chương. Chia shot theo lưới mỗi shot 3–8 giây. R yêu cầu nguồn thật; RA cơ quan; RM bảo tàng; RH tư liệu lưu trữ. A là tái dựng Muse. I dùng đồ họa gốc. Shot có thể tự khai tiền tố A:, R:, I:, RA:, RM: hoặc RH:. Không dùng mô tả hình do AI bịa để thay nguồn thật.',
  'Có thể xuất storyboard.json dạng {"shots":{"001":{"title":"Nhãn theo ngôn ngữ đích","mode":"sequence","labels":["Nhãn 1","Nhãn 2"]}}}. Mode hợp lệ: sequence, numeric, comparison, sky. Chỉ gán ID khi biết kết quả đánh số ổn định. Giữ số liệu, tên và đơn vị đúng nguồn.',
  'result.json có outputs.editorial là editorial_plan.tsv, outputs.hook là hook.md, và outputs.storyboard nếu đã tạo.',
].join('\n');

export function brainWorkflow(_brainRoot?: string, withCodex = false): Workflow {
  return buildWorkflow(withCodex);
}

export const brainBrief = [
  '# Khoa’sBrain · Hướng dẫn sản xuất',
  '',
  'Dùng Codex cho hook, shotlist và bố cục hình. AI Office kiểm đầu ra và chờ duyệt ở ba mốc. Kịch bản và WAV/SRT đã chọn là nguồn nội dung của bài.',
  '',
  '- Voice: giữ nguyên bản nhập, chuẩn hóa PCM mono 48 kHz, kiểm khớp nội dung từng chương và timecode. Khi có sẵn VOICE_BAM_V1, dùng WAV, SRT và chapters.json.',
  '- Mapping: caption liên tục, một beat nằm trong một chương. Shot 3–8 giây, mốc theo voice. R = footage thật, A = tái dựng Muse, I = infographic do code dựng. Tách phụ đề lời và Scene SRT.',
  '- Hook: ưu tiên lời và hình có nội dung cụ thể ở 30–60 giây đầu, ghi nguồn của số liệu và yêu cầu tìm hình rõ ràng.',
  '- Nguồn ngoài: người dùng đăng nhập Muse hoặc Envato rồi nhập clip theo ID. Xác minh quyền sử dụng trước khi ghi “đã sẵn sàng”. Infographic do Canvas vẽ và xuất 1920×1080, 30 fps, có QA và contact sheet.',
  '- Draft: chỉ ráp sau khi nguồn READY. Kiểm số segment, mốc hình, nguồn audio/video, nhạc, nhãn, hiệu ứng và mức mix. CapCut playback cần kiểm riêng.',
  '- Dub: nhập WAV từng ngôn ngữ có tên <lang>_voice_full.wav, PCM 48 kHz mono, đúng số mẫu của voice master và im lặng trong khoảng montage. Ghi nhận bản dịch đã hoàn thiện. DgtAutoTTS đang tạm gác.',
  '- Bàn giao: draft, SRT lời, timestamp từng chương, báo cáo QA và dub nếu có. Ghi rõ phần đã duyệt bằng mắt hoặc tai và phần kiểm trên tệp.',
  '',
].join('\n');

async function createGuide(filePath: string, contents: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents, { encoding: 'utf8', flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

export async function prepareBrainWorkspace(workspace: Workspace): Promise<void> {
  const guide = [
    '# AI Office · Khoa’sBrain',
    '',
    'Workspace này sử dụng Codex cho các khâu biên tập và AI Office để chạy workflow. Skill sản xuất nằm trong .agents/skills/khoasbrain-production/SKILL.md.',
    '',
    'Mẫu có sẵn chạy từ WAV/SRT đã chốt. Để thêm Codex viết hook và editorial plan, vào Sơ đồ → Nhập JSON và chọn KHOA_BRAIN_CODEX.workflow.json. Sau đó đăng nhập Codex trong Kết nối và chạy workflow.',
    '',
    'Tài liệu gốc trên máy: ' + (workspace.brainRoot || 'chọn thư mục Khoa’sBrain khi tạo workspace') + '. Mở workflow/WORKFLOW.md và từng module liên quan khi cần tra cứu chi tiết.',
    '',
    brainBrief,
  ].join('\n');
  const skill = '---\nname: khoasbrain-production\ndescription: Hỗ trợ biên tập hook, kiểm mapping R/A/I và bàn giao draft cho workflow Khoa’sBrain trong AI Office.\n---\n\n' + brainBrief;
  await Promise.all([
    createGuide(path.join(workspace.root, 'AGENTS.md'), guide),
    createGuide(path.join(workspace.root, '.agents', 'skills', 'khoasbrain-production', 'SKILL.md'), skill),
    createGuide(path.join(workspace.root, 'KHOA_BRAIN_CODEX.workflow.json'), JSON.stringify(buildWorkflow(true), null, 2) + '\n'),
  ]);
}
