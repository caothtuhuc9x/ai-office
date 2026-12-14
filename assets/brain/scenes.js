/* AI Office original illustrations. SHOTS, GROUPS and the timing primitives come from Khoa’sBrain. */
const SG = document.createElement('canvas');
SG.width = 1540;
SG.height = 545;

function preparedText(text, max, size = 40, limit = 2) {
  const lines = wrap(String(text || ''), max, size, 600, FB);
  if (lines.length > limit) lines[limit - 1] = lines[limit - 1].slice(0, 85).trimEnd() + '…';
  return lines.slice(0, limit);
}

function drawSky(t, titleText) {
  const canvas = SG.getContext('2d');
  const gradient = canvas.createLinearGradient(0, 0, 0, 545);
  gradient.addColorStop(0, '#163f84');
  gradient.addColorStop(.66, '#4f9edb');
  gradient.addColorStop(1, '#bce4f6');
  canvas.fillStyle = gradient;
  canvas.fillRect(0, 0, 1540, 545);
  const X = 1160 - 34 * Math.sin(t * .5), Y = 128 + 10 * Math.sin(t * .8);
  const sunlight = canvas.createRadialGradient(X, Y, 24, X, Y, 164);
  sunlight.addColorStop(0, '#fff4c4');
  sunlight.addColorStop(.3, 'rgba(255,229,155,.48)');
  sunlight.addColorStop(1, 'rgba(255,230,172,0)');
  canvas.fillStyle = sunlight;
  canvas.fillRect(0, 0, 1540, 545);
  canvas.fillStyle = '#fff5ca';
  canvas.beginPath();
  canvas.arc(X, Y, 34, 0, Math.PI * 2);
  canvas.fill();
  for (const [y, c, v] of [[418, '#315d82', .035], [470, '#203c56', .065], [503, '#182b42', .10]]) {
    canvas.beginPath();
    canvas.moveTo(0, 545);
    canvas.lineTo(0, y);
    for (let x = 0; x <= 1540; x += 20) {
      const offset = x * .005 - t * v;
      canvas.lineTo(x, y + 35 * Math.sin(offset) - 26 * Math.cos(offset * .62) + 12 * Math.sin(offset * 3.2));
    }
    canvas.lineTo(1540, 545);
    canvas.closePath();
    canvas.fillStyle = c;
    canvas.fill();
  }
  rr(190, 255, 1540, 545, 28);
  ctx.save();
  ctx.clip();
  ctx.drawImage(SG, 190, 255);
  ctx.restore();
  rr(190, 255, 1540, 545, 28);
  stroke(C.ICE, 2, .52);
  A(ap(t, .45, .6), () => {
    const c = [116, 190, 239];
    circ(805, 431, 17); fill(c, .22); stroke(C.CR, 2, .9);
    circ(805, 431, 5); fill(C.CR);
    line(805, 431, 885, 487, C.CR, 2, .8);
    line(885, 487, 1010, 487, C.CR, 2, .8);
    const titleWidth = Math.min(560, titleText.length * 22 + 94);
    rr(1010, 454, titleWidth, 66, 10); fill(C.DARK, .9); stroke(c, 2, .85);
    rr(1031, 473, 28, 28, 4); fill(c);
    T(titleText, 1079, 497, { size: 33, w: 650, max: titleWidth - 85 });
  });
}

function drawConcept(t, activeCue, notes, mode) {
  const labels = notes.filter(Boolean).slice(0, 3);
  const count = Math.max(1, labels.length);
  const width = (1470 - (count - 1) * 40) / count;
  const color = mode === 'numeric' ? C.AM : C.ICE;
  const y = 326;
  const activeLabel = Math.floor(clamp(t / Math.max(G.dur, .1), 0, .999) * count);
  if (labels.length) {
    for (let i = 0; i < count; i++) {
      A(ap(t, Math.min(G.dur * .2, .5) + i * .09, .45), () => {
        const x = 225 + i * (width + 40);
        const active = activeLabel === i;
        card(x, y, width, 335, color, active ? .95 : .57);
        if (mode === 'numeric') {
          T(labels[i], x + width / 2, y + 192, { size: 98, w: 700, max: width - 85, align: 'center', c: color });
        } else {
          const lines = preparedText(labels[i], width - 90, 47, 3);
          for (let j = 0; j < lines.length; j++) {
            T(lines[j], x + width / 2, y + 174 + (j - (lines.length - 1) / 2) * 61,
              { size: 47, w: 650, max: width - 80, align: 'center' });
          }
          if (mode === 'sequence' && i < count - 1) {
            arrow(x + width + 4, y + 170, x + width + 36, y + 170, color, 3, ap(t, .25 + i * .09, .45), 10);
          }
        }
      });
    }
  }
  const from = activeCue ? activeCue[1] : 0;
  const sentence = activeCue ? activeCue[3] : '';
  A(ap(t, Math.max(0, from), .25), () => {
    const lines = preparedText(sentence, 1380, 39, 2);
    for (let j = 0; j < lines.length; j++) {
      T(lines[j], 960, 776 + j * 51, { size: 39, w: 550, max: 1390, align: 'center', c: C.CR });
    }
  });
}

for (const [group, data] of Object.entries(GROUPS)) {
  SC[group] = { draw(t, id) {
    const row = AI_OFFICE_SHOTS[id] || {};
    const spec = AI_OFFICE_STORYBOARD[id] || {};
    const activeCue = data.cues.find(cue => t >= cue[1] && t < cue[2]) || [...data.cues].reverse().find(cue => t >= cue[1]) || data.cues[0];
    const narration = activeCue?.[3] || '';
    const visual = row.narration || row.summary || row.direction || '';
    const sky = /\bthe sky is blue\b|bầu trời(?: hôm nay)? xanh|небо голубое/i.test(visual + ' ' + narration);
    const figures = [...visual.matchAll(/(?:[-−]?\d+(?:[.,]\d+)?(?:\s?(?:°[cfcс]|%|km|kg|mm|ms|m²|m³|kwh|gb|mw))?)/gi)]
      .map(match => match[0]).filter((figure, index, all) => all.indexOf(figure) === index).slice(0, 3);
    const mode = spec.mode || (sky ? 'sky' : figures.length ? 'numeric' : 'sequence');
    const fallbackTitle = (visual.split(/(?<=[.!?])\s+/)[0] || ' ').slice(0, 145);
    const [overlayTitle, ...overlayDetails] = String(row.overlay || '').split('|');
    const heading = spec.title || overlayTitle.replace(/^[@#!]/, '').trim() || fallbackTitle;
    const notes = spec.labels || (mode === 'numeric' ? figures : [...new Set(data.cues.map(cue => cue[3]))].slice(0, 3));
    const headingLines = preparedText(heading, 1500, 51, 2);
    for (let j = 0; j < headingLines.length; j++) {
      title(t, headingLines[j], 0, { x: 960, y: 151 + j * 56, size: 51, max: 1500, align: 'center' });
    }
    if (mode === 'sky') {
      const colorLabel = spec.labels?.[0] || (/bầu trời/i.test(visual) ? 'Xanh da trời' : /небо/i.test(visual) ? 'Голубой' : 'Sky blue');
      A(ap(t, 0, .45), () => drawSky(t, colorLabel));
    } else {
      const showNotes = notes.filter(value => value !== heading || notes.length > 1);
      drawConcept(t, activeCue, showNotes.length ? showNotes : [heading], mode);
    }
    const progress = clamp((t - SHOTS[id].off) / SHOTS[id].dur);
    line(225, 928, 1695, 928, C.FAINT, 3);
    line(225, 928, 225 + progress * 1470, 928, C.ICE, 4);
    circ(225 + progress * 1470, 928, 8);
    fill(C.ICE);
    const overlaySubtitle = overlayDetails.join(' · ').trim();
    if (overlaySubtitle) {
      T(overlaySubtitle, 960, 990, { size: 27, w: 550, max: 1370, align: 'center', c: C.DIM });
    }
    return { tag: '' };
  } };
}
