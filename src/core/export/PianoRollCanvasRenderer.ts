import {
  PIANO_ROLL_TRACK_LABELS,
  type PianoRollChipKind,
  type PianoRollNoteEvent,
  type PianoRollTimeline,
} from './PianoRollTimelineBuilder';

export type Canvas2DLike = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const REF_WIDTH = 1280;
const REF_HEIGHT = 720;
const HEADER_HEIGHT = 64;
const DOCK_HEIGHT = 136;
const ROLL_TOP = HEADER_HEIGHT;
const ROLL_BOTTOM = REF_HEIGHT - DOCK_HEIGHT;
const ROLL_HEIGHT = ROLL_BOTTOM - ROLL_TOP;
const KEYBOARD_WIDTH = 96;
const ROLL_LEFT = KEYBOARD_WIDTH;
const PLAYHEAD_X = 220;

/** 4.42 px / 60Hz frame ≒ 265 px / sec (約 4.0 秒先のノーツまで表示)。 */
const PIXELS_PER_FRAME = 4.42;

interface ChipStyle {
  readonly label: string;
  readonly fillStart: string;
  readonly fillEnd: string;
  readonly border: string;
  readonly glow: string;
}

const CHIP_STYLES: Record<PianoRollChipKind, ChipStyle> = {
  psg1: {
    label: 'PSG 1',
    fillStart: '#0369a1',
    fillEnd: '#00d4ff',
    border: '#7dd3fc',
    glow: 'rgba(0, 212, 255, 0.85)',
  },
  psg2: {
    label: 'PSG 2',
    fillStart: '#1d4ed8',
    fillEnd: '#60a5fa',
    border: '#93c5fd',
    glow: 'rgba(96, 165, 250, 0.85)',
  },
  fm: {
    label: 'YM2151',
    fillStart: '#86198f',
    fillEnd: '#e879f9',
    border: '#f5d0fe',
    glow: 'rgba(232, 121, 249, 0.85)',
  },
  beep: {
    label: 'BEEP',
    fillStart: '#b45309',
    fillEnd: '#fbbf24',
    border: '#fde68a',
    glow: 'rgba(251, 191, 36, 0.85)',
  },
  noise: {
    label: 'NOISE',
    fillStart: '#047857',
    fillEnd: '#34d399',
    border: '#a7f3d0',
    glow: 'rgba(52, 211, 153, 0.85)',
  },
};

const BLACK_KEY_PCS = new Set([1, 3, 6, 8, 10]);

/**
 * 指定タイムラインの特定 60Hz フレームにおける「横スクロール・クールピアノロール」を描画する。
 * 任意の解像度 (1280x720 / 1920x1080 等) にスケーリングして決定論的に描画する。
 */
export function renderPianoRollFrame(
  ctx: Canvas2DLike,
  timeline: PianoRollTimeline,
  frameIndex: number,
  width: number,
  height: number,
): void {
  const clampedFrame = Math.max(0, Math.min(timeline.totalFrames - 1, Math.round(frameIndex)));
  const snapshot = timeline.frames[clampedFrame];

  ctx.save();
  ctx.scale(width / REF_WIDTH, height / REF_HEIGHT);

  drawStudioBackground(ctx, snapshot.masterLevel / 255);
  const activeKeys = collectVisibleAndActiveNotes(ctx, timeline, clampedFrame);
  drawPianoKeyboard(ctx, timeline.minNote, timeline.maxNote, activeKeys);
  drawPlayheadLaser(ctx, snapshot.masterLevel / 255, activeKeys.size > 0);
  drawHeaderBar(ctx, timeline, clampedFrame);
  drawBottomDock(ctx, timeline, clampedFrame);

  // 曲末フェードアウト完了間際のスタジオ暗転演出
  if (clampedFrame > timeline.leadInFrames + 30 && snapshot.fadeGain < 0.18) {
    const dim = Math.max(0, Math.min(0.88, (0.18 - snapshot.fadeGain) * 4.9));
    ctx.fillStyle = `rgba(4, 6, 11, ${dim.toFixed(3)})`;
    ctx.fillRect(0, 0, REF_WIDTH, REF_HEIGHT);
  }

  ctx.restore();
}

function drawStudioBackground(ctx: Canvas2DLike, masterNorm: number): void {
  const bgGrad = ctx.createLinearGradient(0, 0, 0, REF_HEIGHT);
  bgGrad.addColorStop(0, '#06080f');
  bgGrad.addColorStop(0.55, '#090d18');
  bgGrad.addColorStop(1, '#05070c');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, REF_WIDTH, REF_HEIGHT);

  // プレイヘッド背後のアンビエント放射グロー
  const glowAlpha = 0.06 + masterNorm * 0.14;
  const radial = ctx.createRadialGradient(PLAYHEAD_X, ROLL_TOP + ROLL_HEIGHT * 0.45, 20, PLAYHEAD_X, ROLL_TOP + ROLL_HEIGHT * 0.45, 520);
  radial.addColorStop(0, `rgba(0, 175, 255, ${glowAlpha.toFixed(3)})`);
  radial.addColorStop(0.55, `rgba(99, 102, 241, ${(glowAlpha * 0.45).toFixed(3)})`);
  radial.addColorStop(1, 'rgba(6, 8, 15, 0)');
  ctx.fillStyle = radial;
  ctx.fillRect(ROLL_LEFT, ROLL_TOP, REF_WIDTH - ROLL_LEFT, ROLL_HEIGHT);
}

function collectVisibleAndActiveNotes(
  ctx: Canvas2DLike,
  timeline: PianoRollTimeline,
  currentFrame: number,
): Map<number, PianoRollChipKind> {
  const noteSpan = timeline.maxNote - timeline.minNote + 1;
  const rowHeight = ROLL_HEIGHT / noteSpan;

  ctx.save();
  ctx.beginPath();
  ctx.rect(ROLL_LEFT, ROLL_TOP, REF_WIDTH - ROLL_LEFT, ROLL_HEIGHT);
  ctx.clip();

  // 1. ピッチレーン背景 (黒鍵レーンを暗くし、オクターブ C に補助線)
  for (let midi = timeline.minNote; midi <= timeline.maxNote; midi++) {
    const y = noteToRowY(midi, timeline.minNote, timeline.maxNote);
    const pc = ((midi % 12) + 12) % 12;
    if (BLACK_KEY_PCS.has(pc)) {
      ctx.fillStyle = 'rgba(2, 4, 9, 0.46)';
      ctx.fillRect(ROLL_LEFT, y, REF_WIDTH - ROLL_LEFT, rowHeight);
    } else if (pc === 0) {
      ctx.fillStyle = 'rgba(0, 168, 255, 0.045)';
      ctx.fillRect(ROLL_LEFT, y, REF_WIDTH - ROLL_LEFT, rowHeight);
    }

    ctx.strokeStyle = pc === 0 ? 'rgba(56, 189, 248, 0.22)' : 'rgba(255, 255, 255, 0.035)';
    ctx.lineWidth = pc === 0 ? 1.1 : 0.75;
    ctx.beginPath();
    ctx.moveTo(ROLL_LEFT, y + rowHeight);
    ctx.lineTo(REF_WIDTH, y + rowHeight);
    ctx.stroke();
  }

  // 2. 横スクロール小節・拍グリッド
  drawScrollingBeatGrid(ctx, timeline, currentFrame);

  // 3. 表示ウィンドウ内の音符バーを描画
  const lookBehindFrames = (PLAYHEAD_X - ROLL_LEFT) / PIXELS_PER_FRAME + 4;
  const lookAheadFrames = (REF_WIDTH - PLAYHEAD_X) / PIXELS_PER_FRAME + 4;
  const minVisibleFrame = currentFrame - lookBehindFrames;
  const maxVisibleFrame = currentFrame + lookAheadFrames;

  const activeKeys = new Map<number, PianoRollChipKind>();
  const notes = timeline.notes;
  const barPadding = Math.max(1.0, rowHeight * 0.14);
  const barHeight = Math.max(3.5, rowHeight - barPadding * 2);

  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    if (note.startFrame > maxVisibleFrame) {
      break;
    }
    if (note.endFrame < minVisibleFrame) {
      continue;
    }
    if (note.midiNote < timeline.minNote || note.midiNote > timeline.maxNote) {
      continue;
    }

    const startX = PLAYHEAD_X + (note.startFrame - currentFrame) * PIXELS_PER_FRAME;
    const rawEndX = PLAYHEAD_X + (note.endFrame - currentFrame) * PIXELS_PER_FRAME;
    const barWidth = Math.max(4, rawEndX - startX);
    const barX = Math.max(ROLL_LEFT - 4, startX);
    const clippedWidth = Math.min(REF_WIDTH + 8, startX + barWidth) - barX;
    if (clippedWidth <= 0) {
      continue;
    }

    const rowY = noteToRowY(note.midiNote, timeline.minNote, timeline.maxNote);
    const barY = rowY + barPadding;
    const isHitting = note.startFrame <= currentFrame && currentFrame < note.endFrame;
    const style = CHIP_STYLES[note.chipKind];

    if (isHitting) {
      activeKeys.set(note.midiNote, note.chipKind);
    }

    // プレイヘッド通過済みのノートは鍵盤側へ向かって自然にフェードアウト
    let alpha = 0.72 + note.velocity * 0.28;
    if (note.endFrame <= currentFrame) {
      const passedDist = Math.max(0, PLAYHEAD_X - (startX + barWidth));
      const fadeSpan = PLAYHEAD_X - ROLL_LEFT;
      alpha *= Math.max(0.14, 1 - (passedDist / Math.max(1, fadeSpan)) * 0.85);
    }

    ctx.save();
    ctx.globalAlpha = Math.max(0.08, Math.min(1, alpha));

    const grad = ctx.createLinearGradient(barX, barY, barX + clippedWidth, barY);
    grad.addColorStop(0, isHitting ? '#ffffff' : style.fillEnd);
    grad.addColorStop(isHitting ? 0.18 : 0.35, style.fillEnd);
    grad.addColorStop(1, style.fillStart);

    if (isHitting) {
      ctx.shadowColor = style.glow;
      ctx.shadowBlur = 14;
    }

    const radius = Math.min(4, barHeight * 0.42, clippedWidth * 0.45);
    fillRoundedRect(ctx, barX, barY, clippedWidth, barHeight, radius, grad);

    ctx.shadowBlur = 0;
    ctx.strokeStyle = isHitting ? '#ffffff' : style.border;
    ctx.lineWidth = isHitting ? 1.4 : 0.9;
    strokeRoundedRect(ctx, barX, barY, clippedWidth, barHeight, radius);

    // ノイズトラックには視覚識別の微細な斜線パターンを添える
    if (note.chipKind === 'noise' && clippedWidth > 8) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
      for (let sx = barX + 3; sx < barX + clippedWidth - 3; sx += 7) {
        ctx.fillRect(sx, barY + 1.5, 2, Math.max(1, barHeight - 3));
      }
    }

    // ヒット中の発音スパーク (フレーム数から決定論的に計算)
    const framesSinceAttack = currentFrame - note.startFrame;
    if (framesSinceAttack >= 0 && framesSinceAttack < 18 && isHitting) {
      drawDeterministicHitSparks(ctx, note, rowY + rowHeight * 0.5, framesSinceAttack, style);
    }

    ctx.restore();
  }

  ctx.restore();
  return activeKeys;
}

function drawScrollingBeatGrid(
  ctx: Canvas2DLike,
  timeline: PianoRollTimeline,
  currentFrame: number,
): void {
  const beatFrames = Math.max(6, timeline.quarterFrames);
  const startBeatIndex = Math.max(
    0,
    Math.floor((currentFrame - timeline.leadInFrames - (PLAYHEAD_X - ROLL_LEFT) / PIXELS_PER_FRAME) / beatFrames),
  );
  const endBeatIndex = Math.ceil(
    (currentFrame - timeline.leadInFrames + (REF_WIDTH - PLAYHEAD_X) / PIXELS_PER_FRAME) / beatFrames,
  );

  ctx.save();
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textBaseline = 'top';

  for (let b = startBeatIndex; b <= endBeatIndex; b++) {
    const framePos = timeline.leadInFrames + b * beatFrames;
    const x = PLAYHEAD_X + (framePos - currentFrame) * PIXELS_PER_FRAME;
    if (x < ROLL_LEFT || x > REF_WIDTH) {
      continue;
    }

    const isMeasure = b % 4 === 0;
    ctx.strokeStyle = isMeasure ? 'rgba(148, 163, 184, 0.18)' : 'rgba(148, 163, 184, 0.055)';
    ctx.lineWidth = isMeasure ? 1.1 : 0.8;
    ctx.beginPath();
    ctx.moveTo(x, ROLL_TOP);
    ctx.lineTo(x, ROLL_BOTTOM);
    ctx.stroke();

    if (isMeasure) {
      const measureNo = Math.floor(b / 4) + 1;
      ctx.fillStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.fillText(`M${measureNo}`, x + 5, ROLL_TOP + 6);
    }
  }
  ctx.restore();
}

function drawDeterministicHitSparks(
  ctx: Canvas2DLike,
  note: PianoRollNoteEvent,
  centerY: number,
  age: number,
  style: ChipStyle,
): void {
  const t = age / 18;
  const alpha = Math.pow(1 - t, 1.8);
  const flashRadius = 6 + t * 18;

  const flare = ctx.createRadialGradient(PLAYHEAD_X, centerY, 0, PLAYHEAD_X, centerY, flashRadius);
  flare.addColorStop(0, `rgba(255, 255, 255, ${(0.85 * alpha).toFixed(3)})`);
  flare.addColorStop(0.45, style.glow);
  flare.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = flare;
  ctx.beginPath();
  ctx.arc(PLAYHEAD_X, centerY, flashRadius, 0, Math.PI * 2);
  ctx.fill();

  // 決定論的マイクロパーティクル (シークしても完全に同一座標になる)
  ctx.fillStyle = style.border;
  for (let p = 0; p < 5; p++) {
    const seed = ((note.id * 73856093) ^ (p * 19349663)) >>> 0;
    const angle = ((seed % 360) * Math.PI) / 180;
    const speed = 1.4 + ((seed >> 8) % 24) / 10;
    const px = PLAYHEAD_X + Math.cos(angle) * age * speed;
    const py = centerY + Math.sin(angle) * age * speed * 0.7;
    const size = Math.max(1.1, (1 - t) * 2.8);
    ctx.globalAlpha = alpha * 0.85;
    ctx.fillRect(px - size * 0.5, py - size * 0.5, size, size);
  }
}

function drawPianoKeyboard(
  ctx: Canvas2DLike,
  minNote: number,
  maxNote: number,
  activeKeys: Map<number, PianoRollChipKind>,
): void {
  const noteSpan = maxNote - minNote + 1;
  const rowHeight = ROLL_HEIGHT / noteSpan;

  ctx.save();
  ctx.fillStyle = '#090b12';
  ctx.fillRect(0, ROLL_TOP, KEYBOARD_WIDTH, ROLL_HEIGHT);

  ctx.font = '600 9.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';

  for (let midi = minNote; midi <= maxNote; midi++) {
    const y = noteToRowY(midi, minNote, maxNote);
    const pc = ((midi % 12) + 12) % 12;
    const isBlack = BLACK_KEY_PCS.has(pc);
    const activeChip = activeKeys.get(midi);

    if (activeChip !== undefined) {
      const style = CHIP_STYLES[activeChip];
      const keyGrad = ctx.createLinearGradient(0, y, KEYBOARD_WIDTH, y);
      keyGrad.addColorStop(0, style.fillStart);
      keyGrad.addColorStop(1, style.fillEnd);
      ctx.fillStyle = keyGrad;
      ctx.fillRect(2, y + 0.5, KEYBOARD_WIDTH - 4, Math.max(2, rowHeight - 1));
    } else if (isBlack) {
      ctx.fillStyle = '#0a0d15';
      ctx.fillRect(0, y, KEYBOARD_WIDTH, rowHeight);
      ctx.fillStyle = '#141927';
      ctx.fillRect(2, y + 1, KEYBOARD_WIDTH * 0.62, Math.max(1.5, rowHeight - 2));
    } else {
      ctx.fillStyle = pc === 0 ? '#1b2234' : '#141926';
      ctx.fillRect(0, y + 0.4, KEYBOARD_WIDTH - 2, Math.max(1.5, rowHeight - 0.8));
    }

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.moveTo(0, y + rowHeight);
    ctx.lineTo(KEYBOARD_WIDTH, y + rowHeight);
    ctx.stroke();

    if (pc === 0 || activeChip !== undefined) {
      const label = midiNoteName(midi);
      ctx.fillStyle = activeChip !== undefined ? '#ffffff' : 'rgba(148, 163, 184, 0.85)';
      ctx.fillText(label, KEYBOARD_WIDTH - 7, y + rowHeight * 0.5 + 0.5);
    }
  }

  // 鍵盤右端のメタリック境界線
  const edgeGrad = ctx.createLinearGradient(KEYBOARD_WIDTH - 3, 0, KEYBOARD_WIDTH + 2, 0);
  edgeGrad.addColorStop(0, 'rgba(0, 168, 255, 0.15)');
  edgeGrad.addColorStop(1, 'rgba(0, 0, 0, 0.7)');
  ctx.fillStyle = edgeGrad;
  ctx.fillRect(KEYBOARD_WIDTH - 2, ROLL_TOP, 5, ROLL_HEIGHT);

  ctx.restore();
}

function drawPlayheadLaser(
  ctx: Canvas2DLike,
  masterNorm: number,
  hasActiveNotes: boolean,
): void {
  ctx.save();
  const haloWidth = hasActiveNotes ? 18 : 10;
  const haloGrad = ctx.createLinearGradient(PLAYHEAD_X - haloWidth, 0, PLAYHEAD_X + haloWidth, 0);
  const alpha = 0.18 + masterNorm * 0.25 + (hasActiveNotes ? 0.12 : 0);
  haloGrad.addColorStop(0, 'rgba(0, 212, 255, 0)');
  haloGrad.addColorStop(0.5, `rgba(0, 212, 255, ${alpha.toFixed(3)})`);
  haloGrad.addColorStop(1, 'rgba(0, 212, 255, 0)');
  ctx.fillStyle = haloGrad;
  ctx.fillRect(PLAYHEAD_X - haloWidth, ROLL_TOP, haloWidth * 2, ROLL_HEIGHT);

  ctx.strokeStyle = hasActiveNotes ? 'rgba(224, 247, 255, 0.95)' : 'rgba(56, 189, 248, 0.72)';
  ctx.lineWidth = hasActiveNotes ? 2.2 : 1.5;
  ctx.beginPath();
  ctx.moveTo(PLAYHEAD_X, ROLL_TOP);
  ctx.lineTo(PLAYHEAD_X, ROLL_BOTTOM);
  ctx.stroke();
  ctx.restore();
}

function drawHeaderBar(
  ctx: Canvas2DLike,
  timeline: PianoRollTimeline,
  currentFrame: number,
): void {
  const snapshot = timeline.frames[currentFrame];

  ctx.save();
  ctx.fillStyle = 'rgba(10, 13, 22, 0.96)';
  ctx.fillRect(0, 0, REF_WIDTH, HEADER_HEIGHT);

  // ヘッダー下部境界線 & 進行度プログレスバー
  ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.fillRect(0, HEADER_HEIGHT - 2, REF_WIDTH, 2);

  const progress = Math.max(0, Math.min(1, currentFrame / Math.max(1, timeline.totalFrames - 1)));
  const progGrad = ctx.createLinearGradient(0, 0, REF_WIDTH * progress, 0);
  progGrad.addColorStop(0, '#0284c7');
  progGrad.addColorStop(1, '#00e5ff');
  ctx.fillStyle = progGrad;
  ctx.fillRect(0, HEADER_HEIGHT - 2, REF_WIDTH * progress, 2);

  // 左側: スタジオタグ + 曲タイトル + コンポーザ
  ctx.fillStyle = 'rgba(0, 168, 255, 0.14)';
  fillRoundedRect(ctx, 18, 12, 118, 20, 4, 'rgba(0, 168, 255, 0.15)');
  strokeRoundedRect(ctx, 18, 12, 118, 20, 4, 'rgba(0, 168, 255, 0.45)', 1);
  ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = '#38bdf8';
  ctx.textBaseline = 'middle';
  ctx.fillText('MZ-1500 STUDIO', 27, 22.5);

  ctx.font = '700 20px "Segoe UI", "Inter", system-ui, sans-serif';
  ctx.fillStyle = '#f8fafc';
  const truncatedTitle = truncateText(ctx, timeline.title, 520);
  ctx.fillText(truncatedTitle, 148, 23);

  ctx.font = '500 12px "Segoe UI", "Inter", system-ui, sans-serif';
  ctx.fillStyle = '#94a3b8';
  const composerLabel = timeline.composer
    ? `Composer: ${timeline.composer}   •   BPM ${timeline.bpm.toFixed(1)}`
    : `BPM ${timeline.bpm.toFixed(1)}`;
  ctx.fillText(truncateText(ctx, composerLabel, 640), 18, 48);

  // 右側: 稼働中チップバッジ + タイムコード
  const psg1Active = maxTrackLevel(snapshot.trackLevels, 0, 3) > 8;
  const psg2Active = maxTrackLevel(snapshot.trackLevels, 4, 7) > 8;
  const beepActive = snapshot.trackLevels[8] > 8;
  const fmActive = maxTrackLevel(snapshot.trackLevels, 9, 16) > 8;

  let badgeX = REF_WIDTH - 486;
  badgeX = drawChipPill(ctx, badgeX, 17, 'PSG1', psg1Active, '#00d4ff');
  badgeX = drawChipPill(ctx, badgeX, 17, 'PSG2', psg2Active, '#60a5fa');
  badgeX = drawChipPill(ctx, badgeX, 17, 'BEEP', beepActive, '#fbbf24');
  drawChipPill(ctx, badgeX, 17, 'YM2151', fmActive, '#e879f9');

  const elapsedSec = Math.max(0, (currentFrame - timeline.leadInFrames) / timeline.frameRate);
  const totalSec = Math.max(0, (timeline.totalFrames - timeline.leadInFrames) / timeline.frameRate);
  const timeText = `${formatTimecode(elapsedSec)} / ${formatTimecode(totalSec)}`;
  ctx.font = '700 17px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = '#e2e8f0';
  ctx.textAlign = 'right';
  ctx.fillText(timeText, REF_WIDTH - 22, 33);

  ctx.restore();
}

function drawChipPill(
  ctx: Canvas2DLike,
  x: number,
  y: number,
  label: string,
  active: boolean,
  accentHex: string,
): number {
  const width = label.length * 7.4 + 16;
  const fill = active ? `${accentHex}30` : 'rgba(255, 255, 255, 0.03)';
  const stroke = active ? accentHex : 'rgba(255, 255, 255, 0.1)';
  fillRoundedRect(ctx, x, y, width, 26, 5, fill);
  strokeRoundedRect(ctx, x, y, width, 26, 5, stroke, active ? 1.2 : 0.8);

  ctx.font = '700 10.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = active ? '#ffffff' : 'rgba(148, 163, 184, 0.55)';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText(label, x + width * 0.5, y + 13.5);
  ctx.textAlign = 'left';
  return x + width + 7;
}

function drawBottomDock(
  ctx: Canvas2DLike,
  timeline: PianoRollTimeline,
  currentFrame: number,
): void {
  const snapshot = timeline.frames[currentFrame];

  ctx.save();
  ctx.fillStyle = '#080b13';
  ctx.fillRect(0, ROLL_BOTTOM, REF_WIDTH, DOCK_HEIGHT);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.fillRect(0, ROLL_BOTTOM, REF_WIDTH, 1);

  drawOscilloscopePanel(ctx, snapshot.waveform);
  drawVfdMetersPanel(ctx, snapshot.trackLevels);
  ctx.restore();
}

function drawOscilloscopePanel(ctx: Canvas2DLike, waveform: Int8Array): void {
  const x = 18;
  const y = ROLL_BOTTOM + 14;
  const w = 430;
  const h = DOCK_HEIGHT - 28;

  fillRoundedRect(ctx, x, y, w, h, 8, '#05070d');
  strokeRoundedRect(ctx, x, y, w, h, 8, 'rgba(56, 189, 248, 0.22)', 1);

  // CRT グラティキュールグリッド
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.moveTo(x + 8, y + h * 0.5);
  ctx.lineTo(x + w - 8, y + h * 0.5);
  for (let gx = 1; gx < 6; gx++) {
    const px = x + (w * gx) / 6;
    ctx.moveTo(px, y + 6);
    ctx.lineTo(px, y + h - 6);
  }
  ctx.stroke();

  ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = 'rgba(56, 189, 248, 0.72)';
  ctx.textBaseline = 'top';
  ctx.fillText('MASTER OSCILLOSCOPE', x + 12, y + 8);

  // 波形ライン描画
  const padX = 12;
  const plotW = w - padX * 2;
  const centerY = y + h * 0.54;
  const ampY = h * 0.36;

  ctx.save();
  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 2;
  ctx.shadowColor = 'rgba(34, 211, 238, 0.8)';
  ctx.shadowBlur = 8;
  ctx.beginPath();

  const count = waveform.length;
  for (let i = 0; i < count; i++) {
    const px = x + padX + (plotW * i) / Math.max(1, count - 1);
    const py = centerY - (waveform[i] / 127) * ampY;
    if (i === 0) {
      ctx.moveTo(px, py);
    } else {
      ctx.lineTo(px, py);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawVfdMetersPanel(ctx: Canvas2DLike, trackLevels: Uint8Array): void {
  const x = 464;
  const y = ROLL_BOTTOM + 14;
  const w = REF_WIDTH - x - 18;
  const h = DOCK_HEIGHT - 28;

  fillRoundedRect(ctx, x, y, w, h, 8, '#05070d');
  strokeRoundedRect(ctx, x, y, w, h, 8, 'rgba(255, 255, 255, 0.08)', 1);

  ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.75)';
  ctx.textBaseline = 'top';
  ctx.fillText('17CH STUDIO VFD TELEMETRY', x + 14, y + 8);

  // 凡例バッジ (右上)
  const legends: Array<{ text: string; color: string }> = [
    { text: 'PSG1', color: '#00d4ff' },
    { text: 'PSG2', color: '#60a5fa' },
    { text: 'BEEP', color: '#fbbf24' },
    { text: 'NOISE', color: '#34d399' },
    { text: 'YM2151', color: '#e879f9' },
  ];
  let lx = x + w - 286;
  for (const item of legends) {
    ctx.fillStyle = item.color;
    ctx.fillRect(lx, y + 10, 8, 8);
    ctx.fillStyle = '#94a3b8';
    ctx.fillText(item.text, lx + 12, y + 8);
    lx += 55;
  }

  const cols = PIANO_ROLL_TRACK_LABELS.length;
  const innerLeft = x + 16;
  const innerWidth = w - 32;
  const colSlot = innerWidth / cols;
  const barWidth = Math.min(26, colSlot - 10);
  const meterTop = y + 26;
  const meterBottom = y + h - 22;
  const meterHeight = meterBottom - meterTop;
  const segments = 10;
  const segGap = 2;
  const segHeight = (meterHeight - segGap * (segments - 1)) / segments;

  ctx.textAlign = 'center';
  for (let t = 0; t < cols; t++) {
    const colCenterX = innerLeft + colSlot * (t + 0.5);
    const bx = colCenterX - barWidth * 0.5;
    const level = trackLevels[t] / 255;
    const litCount = Math.round(level * segments);
    const chipKind = chipKindForTrack(t);
    const baseHex = CHIP_STYLES[chipKind].fillEnd;

    for (let s = 0; s < segments; s++) {
      const sy = meterBottom - (s + 1) * segHeight - s * segGap;
      const isLit = s < litCount;
      if (!isLit) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
      } else if (s >= segments - 1) {
        ctx.fillStyle = '#f43f5e';
      } else if (s >= segments - 3) {
        ctx.fillStyle = '#fbbf24';
      } else {
        ctx.fillStyle = baseHex;
      }
      ctx.fillRect(bx, sy, barWidth, segHeight);
    }

    ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = litCount > 0 ? '#e2e8f0' : 'rgba(148, 163, 184, 0.55)';
    ctx.textBaseline = 'top';
    ctx.fillText(PIANO_ROLL_TRACK_LABELS[t], colCenterX, meterBottom + 5);
  }
  ctx.textAlign = 'left';
}

function chipKindForTrack(trackIndex: number): PianoRollChipKind {
  if (trackIndex === 3 || trackIndex === 7) return 'noise';
  if (trackIndex <= 2) return 'psg1';
  if (trackIndex <= 6) return 'psg2';
  if (trackIndex === 8) return 'beep';
  return 'fm';
}

function noteToRowY(midiNote: number, minNote: number, maxNote: number): number {
  const span = maxNote - minNote + 1;
  const rowHeight = ROLL_HEIGHT / span;
  const indexFromTop = maxNote - midiNote;
  return ROLL_TOP + indexFromTop * rowHeight;
}

function midiNoteName(midi: number): string {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${names[pc]}${oct}`;
}

function maxTrackLevel(levels: Uint8Array, from: number, to: number): number {
  let max = 0;
  for (let i = from; i <= to; i++) {
    if (levels[i] > max) max = levels[i];
  }
  return max;
}

function formatTimecode(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const tenths = Math.floor((clamped * 10) % 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function truncateText(ctx: Canvas2DLike, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) {
    return text;
  }
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function fillRoundedRect(
  ctx: Canvas2DLike,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fillStyle: string | CanvasGradient,
): void {
  const radius = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

function strokeRoundedRect(
  ctx: Canvas2DLike,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  strokeStyle?: string,
  lineWidth?: number,
): void {
  const radius = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  if (strokeStyle !== undefined) ctx.strokeStyle = strokeStyle;
  if (lineWidth !== undefined) ctx.lineWidth = lineWidth;
  ctx.stroke();
}
