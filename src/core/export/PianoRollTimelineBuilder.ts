import { MmlCompiler } from '../mml/MmlCompiler';
import { DiagnosticSeverity } from '../mml/TrackId';
import { AudioFrameMixer, DefaultSampleRate } from '../player/AudioFrameMixer';
import { MzsdSequencer } from '../player/MzsdSequencer';
import { MzsdSong } from '../player/MzsdSong';
import { extractMmlHeaderInfo, quarterFramesToBpm } from './QdfPlayerBuilder';

export type PianoRollChipKind = 'psg1' | 'psg2' | 'noise' | 'beep' | 'fm';

export interface PianoRollNoteEvent {
  readonly id: number;
  readonly trackIndex: number;
  readonly chipKind: PianoRollChipKind;
  readonly midiNote: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly velocity: number;
}

export interface PianoRollFrameSnapshot {
  /** 17 トラックの正規化レベル (0..255)。 */
  readonly trackLevels: Uint8Array;
  /** マスター音量レベル (0..255)。 */
  readonly masterLevel: number;
  /** オシロスコープ表示用のダウンサンプル波形 (-127..127)。 */
  readonly waveform: Int8Array;
  /** 現在のフェードゲイン (0.0..1.0)。 */
  readonly fadeGain: number;
}

export interface PianoRollTimeline {
  readonly title: string;
  readonly composer: string;
  readonly bpm: number;
  readonly quarterFrames: number;
  readonly hasWholeLoop: boolean;
  readonly sampleRate: number;
  readonly frameRate: number;
  readonly leadInFrames: number;
  readonly songFrames: number;
  readonly totalFrames: number;
  readonly durationSeconds: number;
  readonly minNote: number;
  readonly maxNote: number;
  readonly notes: readonly PianoRollNoteEvent[];
  readonly frames: readonly PianoRollFrameSnapshot[];
  /** 全フレーム分のインターリーブ済みステレオ PCM (L, R, L, R...)。 */
  readonly audioPcm: Float32Array;
}

export interface PianoRollTimelineOptions {
  /** L ループ時の目標周回数 (デフォルト: 2)。L 非存在時は無視される。 */
  readonly loopCount?: number;
  /** フェードアウト秒数 (デフォルト: 4.0)。L ループ時または末尾フェードに使用。 */
  readonly fadeOutSeconds?: number;
  /** 先頭リードイン時間 (秒、デフォルト: 0.5)。ピアノロールが右から流れ込む助走。 */
  readonly leadInSeconds?: number;
  /** 終了後の余韻時間 (秒、デフォルト: 0.8)。 */
  readonly outroSeconds?: number;
  /** 無限暴走防止用の最大シミュレーション秒数 (デフォルト: 480)。 */
  readonly maxDurationSeconds?: number;
}

export const PIANO_ROLL_WAVEFORM_SAMPLES = 96;

export const PIANO_ROLL_TRACK_LABELS: readonly string[] = [
  'P1', 'P2', 'P3', 'N1',
  'P4', 'P5', 'P6', 'N2',
  'B1',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8',
];

export function resolvePianoRollChipKind(trackIndex: number): PianoRollChipKind {
  if (trackIndex === 3 || trackIndex === 7) return 'noise';
  if (trackIndex <= 2) return 'psg1';
  if (trackIndex <= 6) return 'psg2';
  if (trackIndex === 8) return 'beep';
  return 'fm';
}

interface OpenNoteState {
  id: number;
  trackIndex: number;
  chipKind: PianoRollChipKind;
  midiNote: number;
  startFrame: number;
  endFrame: number;
  velocity: number;
  attackSequence: number;
}

/**
 * MML ソースをコンパイルしてピアノロール用タイムラインと音声 PCM を生成する。
 */
export function buildPianoRollTimelineFromMml(
  mmlSource: string,
  fallbackTitle: string,
  options: PianoRollTimelineOptions = {},
): PianoRollTimeline {
  const compileResult = new MmlCompiler().compile(mmlSource);
  if (!compileResult.success || compileResult.musicData === null) {
    const firstError = compileResult.diagnostics.find((d) => d.severity === DiagnosticSeverity.Error);
    const detail = firstError ? `L${firstError.line}: ${firstError.message}` : 'コンパイルに失敗しました。';
    throw new Error(`MML コンパイルエラー (${detail})`);
  }

  const header = extractMmlHeaderInfo(mmlSource, fallbackTitle);
  return buildPianoRollTimeline(compileResult.musicData, {
    ...options,
    title: header.title,
    composer: header.composer,
  });
}

export interface BuildTimelineFromDataOptions extends PianoRollTimelineOptions {
  readonly title?: string;
  readonly composer?: string;
}

/**
 * コンパイル済み MZSD バイナリを 60Hz でオフライン演奏し、
 * 音符イベント・17ch VU・オシロ波形・ステレオ PCM を完全同期で抽出する。
 */
export function buildPianoRollTimeline(
  musicData: Uint8Array,
  options: BuildTimelineFromDataOptions = {},
): PianoRollTimeline {
  const sampleRate = DefaultSampleRate;
  const frameRate = 60;
  const samplesPerFrame = Math.floor(sampleRate / frameRate);

  const song = MzsdSong.parse(musicData);
  const mixer = new AudioFrameMixer(sampleRate);
  const loopEnabled = song.hasWholeLoop;
  const targetLoops = loopEnabled ? Math.max(1, Math.min(options.loopCount ?? 2, 16)) : 0;
  const fadeOutSeconds = Math.max(0, Math.min(options.fadeOutSeconds ?? 4.0, 20));
  const leadInFrames = Math.max(0, Math.round((options.leadInSeconds ?? 0.5) * frameRate));
  const outroFrames = Math.max(15, Math.round((options.outroSeconds ?? 0.8) * frameRate));
  const maxSimFrames = Math.max(frameRate * 10, Math.round((options.maxDurationSeconds ?? 480) * frameRate));

  const sequencer = new MzsdSequencer(song, mixer.chips, loopEnabled);
  mixer.attachDriver(sequencer);

  const fadeOutFrames = loopEnabled ? Math.round(fadeOutSeconds * frameRate) : Math.round(Math.min(fadeOutSeconds, 1.5) * frameRate);

  const rawAudioChunks: Float32Array[] = [];
  const songSnapshots: PianoRollFrameSnapshot[] = [];
  const notes: PianoRollNoteEvent[] = [];
  const openNotes: Array<OpenNoteState | null> = new Array(MzsdSong.TrackCount).fill(null);
  const prevAttackSeq = new Int32Array(MzsdSong.TrackCount);
  let nextNoteId = 1;

  let fadeStartedAtFrame = -1;
  let finishedAtFrame = -1;
  let simFrame = 0;

  while (simFrame < maxSimFrames) {
    // ループ曲は targetLoops 周回完了したらフェード開始、非ループ曲は演奏終了後 outro へ
    if (loopEnabled) {
      if (fadeStartedAtFrame < 0 && sequencer.completedLoops >= targetLoops) {
        fadeStartedAtFrame = simFrame;
      }
      if (fadeStartedAtFrame >= 0 && simFrame - fadeStartedAtFrame >= fadeOutFrames) {
        break;
      }
    } else {
      if (sequencer.isFinished && finishedAtFrame < 0) {
        finishedAtFrame = simFrame;
      }
      if (finishedAtFrame >= 0 && simFrame - finishedAtFrame >= outroFrames) {
        break;
      }
    }

    const frameBuffer = new Float32Array(samplesPerFrame * 2);
    mixer.read(frameBuffer);

    // フェードゲイン計算とサンプル補間適用
    let fadeStartGain = 1;
    let fadeEndGain = 1;
    if (loopEnabled && fadeStartedAtFrame >= 0 && fadeOutFrames > 0) {
      const t0 = Math.min(1, (simFrame - fadeStartedAtFrame) / fadeOutFrames);
      const t1 = Math.min(1, (simFrame + 1 - fadeStartedAtFrame) / fadeOutFrames);
      fadeStartGain = 0.5 * (1 + Math.cos(Math.PI * t0));
      fadeEndGain = 0.5 * (1 + Math.cos(Math.PI * t1));
    } else if (!loopEnabled && finishedAtFrame >= 0 && outroFrames > 0) {
      const t0 = Math.min(1, (simFrame - finishedAtFrame) / outroFrames);
      const t1 = Math.min(1, (simFrame + 1 - finishedAtFrame) / outroFrames);
      fadeStartGain = 1 - t0;
      fadeEndGain = 1 - t1;
    }

    if (fadeStartGain < 1 || fadeEndGain < 1) {
      for (let s = 0; s < samplesPerFrame; s++) {
        const g = fadeStartGain + ((fadeEndGain - fadeStartGain) * s) / samplesPerFrame;
        frameBuffer[s * 2] *= g;
        frameBuffer[s * 2 + 1] *= g;
      }
    }

    rawAudioChunks.push(frameBuffer);

    const frameGain = 0.5 * (fadeStartGain + fadeEndGain);
    const trackLevels = new Uint8Array(MzsdSong.TrackCount);
    for (let t = 0; t < MzsdSong.TrackCount; t++) {
      const lvl = Math.min(1, Math.max(0, mixer.getTrackLevel(t) * frameGain));
      trackLevels[t] = Math.round(lvl * 255);
    }

    const masterLevel = Math.round(Math.min(1, Math.max(0, mixer.getMasterLevel() * frameGain)) * 255);
    const waveform = downsampleWaveform(frameBuffer, PIANO_ROLL_WAVEFORM_SAMPLES);

    songSnapshots.push({
      trackLevels,
      masterLevel,
      waveform,
      fadeGain: frameGain,
    });

    // シーケンサのノート発音状態を追跡 (leadInFrames 分オフセットして格納)
    const videoTimelineFrame = leadInFrames + simFrame;
    for (let t = 0; t < MzsdSong.TrackCount; t++) {
      const track = sequencer.tracks[t];
      const seq = track.attackSequence;
      const open = openNotes[t];

      if (track.isNoteOn && !track.isEnded) {
        if (open === null || seq !== prevAttackSeq[t] || open.midiNote !== track.currentMidiNote) {
          if (open !== null) {
            open.endFrame = Math.max(open.startFrame + 1, videoTimelineFrame);
            notes.push(finalizeNote(open));
          }
          const created: OpenNoteState = {
            id: nextNoteId++,
            trackIndex: t,
            chipKind: resolvePianoRollChipKind(t),
            midiNote: track.currentMidiNote,
            startFrame: videoTimelineFrame,
            endFrame: videoTimelineFrame + 1,
            velocity: Math.max(0.2, Math.min(1, track.normalizedLevel)),
            attackSequence: seq,
          };
          openNotes[t] = created;
          prevAttackSeq[t] = seq;
        } else {
          open.endFrame = videoTimelineFrame + 1;
        }
      } else if (open !== null) {
        notes.push(finalizeNote(open));
        openNotes[t] = null;
      }
    }

    simFrame++;
  }

  for (let t = 0; t < MzsdSong.TrackCount; t++) {
    const open = openNotes[t];
    if (open !== null) {
      notes.push(finalizeNote(open));
      openNotes[t] = null;
    }
  }

  // 非ループ曲で無音余韻後にまだ終わりきっていない場合の末尾アウトロ保証
  const trailingSilenceFrames = loopEnabled ? Math.round(0.45 * frameRate) : 0;

  const totalFrames = leadInFrames + songSnapshots.length + trailingSilenceFrames;
  const frames: PianoRollFrameSnapshot[] = new Array(totalFrames);
  const emptyLevels = new Uint8Array(MzsdSong.TrackCount);
  const emptyWave = new Int8Array(PIANO_ROLL_WAVEFORM_SAMPLES);

  for (let i = 0; i < leadInFrames; i++) {
    frames[i] = {
      trackLevels: emptyLevels,
      masterLevel: 0,
      waveform: emptyWave,
      fadeGain: 1,
    };
  }
  for (let i = 0; i < songSnapshots.length; i++) {
    frames[leadInFrames + i] = songSnapshots[i];
  }
  for (let i = 0; i < trailingSilenceFrames; i++) {
    frames[leadInFrames + songSnapshots.length + i] = {
      trackLevels: emptyLevels,
      masterLevel: 0,
      waveform: emptyWave,
      fadeGain: 0,
    };
  }

  // 全フレーム分の連続 Float32Array PCM を組み立てる (リードインと末尾は無音)
  const totalSamples = totalFrames * samplesPerFrame;
  const audioPcm = new Float32Array(totalSamples * 2);
  let writeOffset = leadInFrames * samplesPerFrame * 2;
  for (const chunk of rawAudioChunks) {
    audioPcm.set(chunk, writeOffset);
    writeOffset += chunk.length;
  }

  const { minNote, maxNote } = computeDisplayNoteRange(notes);

  notes.sort((a, b) => a.startFrame - b.startFrame || a.trackIndex - b.trackIndex);

  return {
    title: (options.title ?? 'UNTITLED').trim() || 'UNTITLED',
    composer: (options.composer ?? '').trim(),
    bpm: quarterFramesToBpm(song.initialQuarterFrames),
    quarterFrames: song.initialQuarterFrames,
    hasWholeLoop: loopEnabled,
    sampleRate,
    frameRate,
    leadInFrames,
    songFrames: songSnapshots.length,
    totalFrames,
    durationSeconds: totalFrames / frameRate,
    minNote,
    maxNote,
    notes,
    frames,
    audioPcm,
  };
}

function finalizeNote(open: OpenNoteState): PianoRollNoteEvent {
  return {
    id: open.id,
    trackIndex: open.trackIndex,
    chipKind: open.chipKind,
    midiNote: open.midiNote,
    startFrame: open.startFrame,
    endFrame: Math.max(open.startFrame + 1, open.endFrame),
    velocity: open.velocity,
  };
}

function downsampleWaveform(interleavedStereo: Float32Array, pointCount: number): Int8Array {
  const out = new Int8Array(pointCount);
  const stereoFrames = Math.floor(interleavedStereo.length / 2);
  if (stereoFrames === 0 || pointCount <= 0) {
    return out;
  }

  const windowSize = stereoFrames / pointCount;
  for (let i = 0; i < pointCount; i++) {
    const start = Math.floor(i * windowSize);
    const end = Math.min(stereoFrames, Math.max(start + 1, Math.floor((i + 1) * windowSize)));
    let sum = 0;
    for (let s = start; s < end; s++) {
      sum += 0.5 * (interleavedStereo[s * 2] + interleavedStereo[s * 2 + 1]);
    }
    const avg = sum / (end - start);
    const scaled = Math.round(Math.max(-1, Math.min(1, avg * 1.35)) * 127);
    out[i] = scaled;
  }
  return out;
}

function computeDisplayNoteRange(notes: readonly PianoRollNoteEvent[]): {
  minNote: number;
  maxNote: number;
} {
  let rawMin = 127;
  let rawMax = 0;
  let foundTonal = false;

  for (const n of notes) {
    if (n.chipKind !== 'noise') {
      foundTonal = true;
      if (n.midiNote < rawMin) rawMin = n.midiNote;
      if (n.midiNote > rawMax) rawMax = n.midiNote;
    }
  }

  if (!foundTonal) {
    for (const n of notes) {
      if (n.midiNote < rawMin) rawMin = n.midiNote;
      if (n.midiNote > rawMax) rawMax = n.midiNote;
    }
  }

  if (rawMin > rawMax) {
    return { minNote: 36, maxNote: 84 };
  }

  let minNote = Math.max(12, rawMin - 4);
  let maxNote = Math.min(108, rawMax + 4);

  // 鍵盤が細長くなりすぎず、かつ狭すぎない 36〜54 半音レンジを確保
  const minSpan = 36;
  if (maxNote - minNote + 1 < minSpan) {
    const needed = minSpan - (maxNote - minNote + 1);
    const addBelow = Math.floor(needed / 2);
    const addAbove = needed - addBelow;
    minNote = Math.max(12, minNote - addBelow);
    maxNote = Math.min(108, maxNote + addAbove);
    if (maxNote - minNote + 1 < minSpan) {
      minNote = Math.max(12, maxNote - minSpan + 1);
    }
  }

  return { minNote, maxNote };
}
