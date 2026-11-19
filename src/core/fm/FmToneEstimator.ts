/**
 * WAV 解析結果から YM2151 (OPM) の FmToneData を推定するエンジン。
 *
 * 以下の3原則に基づいてボトムアップで音色を構築・最適化する:
 * 1. 発音中の倍音 (Steady Body Harmonics):
 *    立ち上がり収束後の定常区間スペクトルから、発音中の倍音骨格 (ALG, FB, MUL, TL, DT1, DT2) を決定する。
 *    発音中の倍音を受け持つモジュレータは D2R = 0 とし、発音中に音色が崩れないようにする。
 * 2. 立ち上がりの倍音と継続時間 (Attack Harmonics & Duration):
 *    立ち上がりスペクトルの突出成分と継続時間 (attackHarmonicDurationMs) から、
 *    モジュレータの初期ブースト減衰 (TL_attack -> D1R -> D1L = TL_body) および
 *    立ち上がり専用オペレータの MUL / TL / D1R (継続時間) を決定する。
 * 3. リリースは音色を変化させずに音量のみ減衰 (Timbre-Preserving Volume Decay & Release):
 *    音量減衰 (D1R, D1L, D2R) および KeyOff 後のリリース減衰 (RR) はキャリアのみが担当し、
 *    発音中の倍音を作るモジュレータは D2R = 0, RR = 0 (スウェル音色のみ緩やかな RR) に保つことで、
 *    減衰・リリース中に音色が正弦波へ変化してしまう現象を防ぐ。
 */

import { DecayTable1, DecayTable2 } from '../chips/fm/FmTables';
import { ReferenceClockHz, StandardClockHz, Ym2151 } from '../chips/fm/Ym2151';
import {
  FM_PITCH_UNIT,
  fmKcKfForPitch,
  fmToneDataToParameters,
  writeFmToneRegisters,
} from '../player/FmToneRegisters';
import { type FmToneData, type OperatorParams, isOpCarrier } from './FmTone';
import {
  ANALYSIS_BAND_COUNT,
  HARMONIC_COUNT,
  type EnvelopeKind,
  type WavAnalysisResult,
  computeHarmonicProfile,
  computeLogSpectrum,
  extractEnvelope,
} from './WavToneAnalyzer';

export type EnvelopeEstimationMode = 'auto' | 'decay' | 'sustain';

export interface EstimateFmToneOptions {
  /** エンベロープ解釈モード (既定: 'auto') */
  envelopeMode?: EnvelopeEstimationMode;
  /** sustain モード時の Key Off 時刻 (ms)。未指定時は解析の suggestedKeyOffMs を使用 */
  keyOffMs?: number;
  /** 推定対象とする最大時間長 (ms, 既定: 480) */
  renderDurationMs?: number;
  /** 進捗コールバック (0..100, フェーズ説明) */
  onProgress?: (percent: number, phase: string) => void;
  /** 非同期チャンク間の yield 間隔 (評価回数単位。0 で yield なし) */
  yieldEveryEvaluations?: number;
  /** 中断シグナル */
  signal?: AbortSignal;
}

export interface FmToneCandidate {
  tone: FmToneData;
  /** 類似度スコア (0..100) */
  similarity: number;
  /** エンベロープ誤差 */
  envelopeError: number;
  /** スペクトル誤差 */
  spectralError: number;
  /** 自動生成された抽象トーン名 / 構造ラベル */
  label: string;
}

export interface FmToneEstimateResult {
  candidates: FmToneCandidate[];
  usedMidiNote: number;
  usedEnvelopeKind: EnvelopeKind;
  usedKeyOffMs: number;
}

interface EvalMetrics {
  totalLoss: number;
  envelopeError: number;
  spectralError: number;
  bodySpectralError: number;
  attackSpectralError: number;
}

type CarrierEgParams = Pick<OperatorParams, 'ar' | 'd1r' | 'd1l' | 'd2r' | 'rr'>;

const BODY_RENDER_MS = 100;
const TRANSIENT_RENDER_MS = 300;
const FULL_RENDER_MS = 480;

const HARMONIC_WEIGHTS = Float32Array.from(
  { length: HARMONIC_COUNT },
  (_, idx) => 1 / Math.pow(idx + 1, 0.25)
);

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

function createSilentOp(): OperatorParams {
  return {
    tl: 127,
    ar: 31,
    d1r: 0,
    d1l: 0,
    d2r: 0,
    rr: 7,
    mul: 1,
    dt1: 0,
    dt2: 0,
    ks: 0,
    ame: false,
  };
}

function createEmptyTone(alg: number = 4, fb: number = 0, name: string = 'EST_TONE'): FmToneData {
  return {
    id: 0,
    name,
    alg,
    fb,
    ops: [createSilentOp(), createSilentOp(), createSilentOp(), createSilentOp()],
  };
}

function cloneTone(tone: FmToneData, name?: string): FmToneData {
  return {
    id: tone.id,
    name: name ?? tone.name,
    alg: tone.alg,
    fb: tone.fb,
    ops: [
      { ...tone.ops[0] },
      { ...tone.ops[1] },
      { ...tone.ops[2] },
      { ...tone.ops[3] },
    ] as [OperatorParams, OperatorParams, OperatorParams, OperatorParams],
  };
}

/**
 * 4MHz YM2151 で目標周波数 f0Hz を発音するための内部ピッチ値 (KC=0x40 が C#4 基準, 64/semitone) を算出する。
 */
function pitchValueForTargetHz(f0Hz: number): number {
  // YM2151 (3.579545MHz) では KC=0x40 (noteCode=0) が C#4 (277.182631Hz) に対応するため半音分を補正する
  const baseAtPitchZero = 277.182631 * (ReferenceClockHz / StandardClockHz);
  const semitones = 12 * Math.log2(Math.max(20, f0Hz) / baseAtPitchZero);
  return Math.round(semitones * FM_PITCH_UNIT);
}

/**
 * 目標周波数 f0Hz と KS (0..3) から YM2151 内部の Key Scale Rate (0..31) を算出する。
 */
function computeKeyScaleRate(f0Hz: number, ks: number = 0): number {
  const pitch = pitchValueForTargetHz(f0Hz);
  const { kc } = fmKcKfForPitch(pitch);
  const bn = (kc >> 2) & 31;
  return bn >> (3 - (ks & 3));
}

/**
 * YM2151 の実効レート (0..63) に対する 1ms あたりの減衰量 (dB/ms) を厳密計算する。
 */
function getDecayDbPerMsForEffectiveRate(effRate: number): number {
  const r = clamp(effRate, 0, 63);
  if (r <= 1) return 0;
  const row = DecayTable1[r];
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += row[i];
  const avgStep = sum / 8;
  const stepFreqPerMs =
    ((ReferenceClockHz / 64 / (2047 * 3)) * DecayTable2[Math.min(15, Math.floor(r / 4))]) / 1000;
  return stepFreqPerMs * avgStep * (3 / 32);
}

/**
 * 指定した時間 durationMs (ms) で dropDb (dB) だけ減衰させるための D1R / D2R (0..31) を逆算する。
 */
export function findDecayRateForDbAndMs(
  dropDb: number,
  durationMs: number,
  ksr: number,
  minRate: number = 1,
  maxRate: number = 31
): number {
  if (dropDb <= 0.25 || durationMs <= 0) return 0;
  const targetDbPerMs = dropDb / Math.max(3, durationMs);
  let bestRate = minRate;
  let bestErr = Infinity;
  for (let r = minRate; r <= maxRate; r++) {
    const eff = Math.min(63, r * 2 + ksr);
    const speed = getDecayDbPerMsForEffectiveRate(eff);
    if (speed <= 0) continue;
    const err = Math.abs(Math.log(speed / targetDbPerMs));
    if (err < bestErr) {
      bestErr = err;
      bestRate = r;
    }
  }
  return clamp(bestRate, minRate, maxRate);
}

/**
 * 指定した減衰速度 dbPerSec (dB/sec) に最も近い Release Rate (RR: 1..15) を逆算する。
 */
export function findReleaseRateForDbPerSec(
  dbPerSec: number,
  ksr: number,
  minRr: number = 3,
  maxRr: number = 14
): number {
  const targetDbPerMs = Math.max(6, dbPerSec) / 1000;
  let bestRr = 6;
  let bestErr = Infinity;
  for (let rr = minRr; rr <= maxRr; rr++) {
    const eff = Math.min(63, rr * 4 + 2 + ksr);
    const speed = getDecayDbPerMsForEffectiveRate(eff);
    if (speed <= 0) continue;
    const err = Math.abs(Math.log(speed / targetDbPerMs));
    if (err < bestErr) {
      bestErr = err;
      bestRr = rr;
    }
  }
  return clamp(bestRr, minRr, maxRr);
}

/**
 * アタック時間 attackMs (10% -> 90%) から YM2151 の Attack Rate (AR: 10..31) を算出する。
 */
export function findAttackRateForMs(attackMs: number, ksr: number = 0): number {
  const ksrComp = Math.floor(ksr / 2);
  let baseAr: number;
  if (attackMs <= 3) baseAr = 31;
  else if (attackMs <= 6) baseAr = 27;
  else if (attackMs <= 12) baseAr = 22;
  else if (attackMs <= 20) baseAr = 20;
  else if (attackMs <= 35) baseAr = 18;
  else if (attackMs <= 60) baseAr = 16;
  else if (attackMs <= 110) baseAr = 14;
  else baseAr = 12;
  return baseAr === 31 ? 31 : clamp(baseAr - ksrComp, 10, 31);
}

/**
 * 「リリース（および定常後の減衰）は音色を変化させずに音量のみ減衰」の原則を全オペレータに適用する。
 * - 発音中の倍音を作るモジュレータ (d1l < 15) は D2R = 0 とし、RR = 0 (スウェル時は緩やかな RR) に固定する。
 * - 立ち上がり専用モジュレータ (d1l === 15) は D1R で減衰しきった後、無音を維持する。
 */
function enforceTimbrePreservingRelease(tone: FmToneData, carrierRr: number): void {
  for (let i = 0; i < 4; i++) {
    const op = tone.ops[i];
    if (isOpCarrier(tone.alg, i)) {
      if (op.tl < 120 && op.rr <= 0) {
        op.rr = clamp(carrierRr, 3, 14);
      }
      continue;
    }

    // モジュレータの mul=0 は非調和な 0.5 倍音うねりを起こすため禁止
    if (op.mul <= 0) {
      op.mul = 1;
    }

    if (op.tl >= 120) {
      op.d1r = 0;
      op.d1l = 0;
      op.d2r = 0;
      op.rr = 15;
      continue;
    }

    if (op.d1l >= 15) {
      // 立ち上がり専用トランジェントモジュレータ: アタック継続時間で減衰消滅し、発音中・リリースには残らない
      op.d1l = 15;
      op.d2r = Math.max(14, op.d1r);
      op.rr = 12;
    } else {
      // 発音中の倍音を担当するモジュレータ:
      // D1L に到達した後は D2R = 0 で一定変調度を保ち、リリース時も変調度を落とさない
      if (op.d1r === 0) {
        op.d1l = 0;
      }
      op.d2r = 0;
      op.rr = op.ar >= 28 ? 0 : clamp(Math.floor(carrierRr / 2) - 1, 1, 3);
    }
  }
}

/**
 * 候補音色を Ym2151 でモノラル PCM としてレンダリングする。
 */
export function renderCandidateOpm(
  tone: FmToneData,
  midiNoteOrHz: number,
  sampleRate: number,
  durationMs: number,
  keyOffMs: number,
  isTargetHz: boolean = false
): Float32Array {
  const ym = new Ym2151(3_580_000);
  ym.setChipClock(ReferenceClockHz);
  ym.initialize(sampleRate);

  const ch = 0;
  const params = fmToneDataToParameters(tone);
  writeFmToneRegisters(params, ch, (reg, val) => ym.setReg(reg, val));

  const pitch = isTargetHz
    ? pitchValueForTargetHz(midiNoteOrHz)
    : (midiNoteOrHz - 60) * FM_PITCH_UNIT;
  const { kc, kf } = fmKcKfForPitch(pitch);
  ym.setReg(0x28 + ch, kc);
  ym.setReg(0x30 + ch, kf << 2);
  ym.setReg(0x08, 0x78 | ch);

  const totalSamples = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const keyOffSample =
    keyOffMs > 0 && keyOffMs < durationMs
      ? Math.floor((sampleRate * keyOffMs) / 1000)
      : totalSamples + 1;

  const out = new Float32Array(totalSamples);
  const blockSize = 128;
  const stereoBuf = new Int32Array(blockSize * 2);
  let keyOffSent = false;
  let pos = 0;

  while (pos < totalSamples) {
    if (!keyOffSent && pos >= keyOffSample) {
      ym.setReg(0x08, ch);
      keyOffSent = true;
    }
    const nextLimit = !keyOffSent && keyOffSample < totalSamples ? keyOffSample : totalSamples;
    const chunk = Math.min(blockSize, nextLimit - pos);
    if (chunk <= 0) {
      ym.setReg(0x08, ch);
      keyOffSent = true;
      continue;
    }
    stereoBuf.fill(0);
    ym.mix(stereoBuf, chunk);
    for (let i = 0; i < chunk; i++) {
      out[pos + i] = ((stereoBuf[i * 2] + stereoBuf[i * 2 + 1]) * 0.5) / 16384;
    }
    pos += chunk;
  }

  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-6) {
    const inv = 1 / peak;
    for (let i = 0; i < out.length; i++) out[i] *= inv;
  }
  return out;
}

/**
 * 1つの区間におけるターゲットスペクトルと候補スペクトルの距離を計算する。
 * 倍音プロフィール (L2距離 + コサイン距離 + 基音/倍音バランス差) と対数バンド距離、
 * 重心・非整数倍音差、およびアタック時の高域ハードネス（1kHz〜8kHz 帯域）の一致度を統合する。
 */
function computeSegmentSpectralDistance(
  tHarm: Float32Array,
  tBands: Float32Array,
  tCentroid: number,
  tInharm: number,
  cHarm: Float32Array,
  cBands: Float32Array,
  cCentroid: number,
  cInharm: number,
  pitchConfidence: number,
  targetHz: number = 261.63,
  isAttackSegment: boolean = false
): number {
  let dotHarm = 0;
  let tNormSq = 0;
  let cNormSq = 0;
  let diffSqSum = 0;
  let wSum = 0;

  for (let h = 0; h < HARMONIC_COUNT; h++) {
    const w = HARMONIC_WEIGHTS[h];
    const th = tHarm[h];
    const ch = cHarm[h];
    dotHarm += th * ch * w * w;
    tNormSq += th * th * w * w;
    cNormSq += ch * ch * w * w;
    const d = th - ch;
    diffSqSum += d * d * w;
    wSum += w;
  }

  const harmCosDist =
    tNormSq > 1e-8 && cNormSq > 1e-8
      ? 1 - Math.max(0, Math.min(1, dotHarm / Math.sqrt(tNormSq * cNormSq)))
      : 1;
  const harmRmse = Math.sqrt(diffSqSum / Math.max(1, wSum));
  // 基音 (h=0) の占有率の差 (正弦波と倍音豊富な音の誤一致を防ぐ)
  const fundDiff = Math.abs(tHarm[0] - cHarm[0]);
  const harmDist = harmCosDist * 0.45 + harmRmse * 0.35 + fundDiff * 0.2;

  let dotBand = 0;
  let bandDiffSq = 0;
  // 高域バンド (バンド 11..23 ≒ 900Hz〜9kHz: スラップベースの金属アタックや硬さを決める帯域)
  const highBandStart = 11;
  let highDiffSq = 0;
  let tHighEnergy = 0;
  let cHighEnergy = 0;
  const highCount = ANALYSIS_BAND_COUNT - highBandStart;

  for (let b = 0; b < ANALYSIS_BAND_COUNT; b++) {
    const tb = tBands[b];
    const cb = cBands[b];
    dotBand += tb * cb;
    const d = tb - cb;
    bandDiffSq += d * d;
    if (b >= highBandStart) {
      highDiffSq += d * d;
      tHighEnergy += tb;
      cHighEnergy += cb;
    }
  }
  const bandCosDist = 1 - Math.max(0, Math.min(1, dotBand));
  const bandRmse = Math.sqrt(bandDiffSq / ANALYSIS_BAND_COUNT);
  const highBandRmse = Math.sqrt(highDiffSq / Math.max(1, highCount));
  const bandDist = bandCosDist * 0.45 + bandRmse * 0.35 + highBandRmse * 0.2;

  const centroidDiff = Math.abs(tCentroid - cCentroid);
  const inharmDiff = Math.abs(tInharm - cInharm);

  // アタック区間における高域エネルギー不足（硬さ不足・丸まり）および
  // 発音中（定常部）における高域・倍音過多（ブラス化）に対する片側ペナルティ
  const tHighMean = tHighEnergy / Math.max(1, highCount);
  const cHighMean = cHighEnergy / Math.max(1, highCount);
  let directionalBrightnessPenalty = 0;
  if (isAttackSegment) {
    const highShortfall = Math.max(0, tHighMean - cHighMean);
    const centroidShortfall = Math.max(0, tCentroid - cCentroid);
    directionalBrightnessPenalty = highShortfall * 0.75 + centroidShortfall * 0.35;
  } else {
    const highExcess = Math.max(0, cHighMean - tHighMean);
    const centroidExcess = Math.max(0, cCentroid - tCentroid);
    const lowFreqWeight = targetHz < 160 ? 1.4 : 1.0;
    directionalBrightnessPenalty =
      (highExcess * 0.85 + centroidExcess * 0.45) * lowFreqWeight;
    // 有音程音の発音中において、基音（1倍音）が抜けて高倍音だけになる現象を防止
    if (pitchConfidence >= 0.45 && (tHarm[0] ?? 0) >= 0.12) {
      const targetRatio = targetHz < 120 ? 0.8 : 0.65;
      const fundWeight = targetHz < 120 ? 3.2 : 2.2;
      const fundShortfall = Math.max(0, (tHarm[0] ?? 0) * targetRatio - (cHarm[0] ?? 0));
      directionalBrightnessPenalty += fundShortfall * fundWeight;
    }
    // 低音ベース (targetHz < 120Hz) の低域ボディ (bands[0..3]) 不足を抑制
    if (targetHz < 120 && pitchConfidence >= 0.45) {
      let lowBandShortfall = 0;
      for (let b = 0; b < 4; b++) {
        lowBandShortfall += Math.max(0, (tBands[b] ?? 0) - (cBands[b] ?? 0));
      }
      directionalBrightnessPenalty += (lowBandShortfall / 4) * 1.1;
    }
  }

  const isInharmonic =
    tInharm >= 0.55 ||
    pitchConfidence < 0.45 ||
    (tInharm >= 0.18 && (tHarm[0] ?? 0) < 0.22);
  // 低音域 (f0 < 150Hz) では 1〜12倍音が 1kHz 未満しかカバーしないため、対数バンド距離の比重を高める
  const isLowBass = targetHz < 150;

  if (isInharmonic) {
    return (
      harmDist * 0.25 +
      bandDist * 0.48 +
      centroidDiff * 0.17 +
      inharmDiff * 0.1 +
      directionalBrightnessPenalty
    );
  }
  if (isLowBass) {
    return (
      harmDist * 0.35 +
      bandDist * 0.42 +
      centroidDiff * 0.15 +
      inharmDiff * 0.08 +
      directionalBrightnessPenalty
    );
  }
  return (
    harmDist * 0.52 +
    bandDist * 0.28 +
    centroidDiff * 0.12 +
    inharmDiff * 0.08 +
    directionalBrightnessPenalty
  );
}

/**
 * 発音中 (Body) の定常スペクトルのみを高速評価する (100ms 定常レンダリング)。
 */
function evaluateSteadyBodyCandidate(
  tone: FmToneData,
  analysis: WavAnalysisResult,
  targetHz: number
): number {
  const sampleRate = analysis.sampleRate;
  const pcm = renderCandidateOpm(tone, targetHz, sampleRate, BODY_RENDER_MS, BODY_RENDER_MS + 20, true);
  const winLen = Math.min(512, Math.max(128, Math.floor(pcm.length / 2)));
  const start = Math.min(Math.floor(sampleRate * 0.025), Math.max(0, pcm.length - winLen));

  const spec = computeLogSpectrum(pcm, start, winLen, sampleRate, ANALYSIS_BAND_COUNT);
  const harm = computeHarmonicProfile(pcm, start, winLen, sampleRate, targetHz, HARMONIC_COUNT);

  let peak = 0;
  for (let i = start; i < start + winLen; i++) {
    const a = Math.abs(pcm[i] ?? 0);
    if (a > peak) peak = a;
  }
  const silencePenalty = peak < 1e-4 ? 2.0 : 0;

  return (
    computeSegmentSpectralDistance(
      analysis.harmonicSegments[1],
      analysis.spectralSegments[1],
      analysis.spectralCentroids[1],
      analysis.inharmonicity,
      harm.harmonics,
      spec.bands,
      spec.centroid,
      harm.inharmonicity,
      analysis.pitchConfidence,
      targetHz,
      false
    ) + silencePenalty
  );
}

/**
 * レンダリング済み波形とターゲット解析結果の総合距離（発音中倍音・立ち上がり倍音と継続時間・音量エンベロープ）を計算する。
 */
function evaluateRenderedCandidate(
  rendered: Float32Array,
  target: WavAnalysisResult,
  evalSamples: number,
  targetHz: number,
  isTransientOnly: boolean
): EvalMetrics {
  const sampleRate = target.sampleRate;
  const subPcm = rendered.length > evalSamples ? rendered.subarray(0, evalSamples) : rendered;
  const candEnv = extractEnvelope(subPcm, sampleRate, target.frameDurationMs);

  const envLen = Math.min(target.envelope.length, candEnv.length);
  let envErrSum = 0;
  for (let i = 0; i < envLen; i++) {
    const tLin = target.envelope[i];
    const cLin = candEnv[i];
    const dLin = tLin - cLin;
    const dLog = (Math.log1p(tLin * 10) - Math.log1p(cLin * 10)) / Math.log1p(10);
    const d = dLin * 0.5 + dLog * 0.5;
    envErrSum += d * d;
  }
  const envelopeError = Math.sqrt(envErrSum / Math.max(1, envLen));

  const winLen = Math.min(512, Math.max(128, Math.floor(subPcm.length / 3)));

  // 1. 立ち上がり (Attack) スペクトル評価
  const atkStart = Math.min(target.attackSampleStart, Math.max(0, subPcm.length - winLen));
  const atkSpec = computeLogSpectrum(subPcm, atkStart, winLen, sampleRate, ANALYSIS_BAND_COUNT);
  const atkHarm = computeHarmonicProfile(subPcm, atkStart, winLen, sampleRate, targetHz, HARMONIC_COUNT);
  const attackPeakDist = computeSegmentSpectralDistance(
    target.harmonicSegments[0],
    target.spectralSegments[0],
    target.spectralCentroids[0],
    target.attackInharmonicity,
    atkHarm.harmonics,
    atkSpec.bands,
    atkSpec.centroid,
    atkHarm.inharmonicity,
    target.pitchConfidence,
    targetHz,
    true
  );

  // 2. 立ち上がり倍音の継続時間 (attackHarmonicDurationMs) 検証:
  //    立ち上がり完了直後 (attackStart + attackHarmonicDurationMs) の時点で、
  //    倍音が発音中 (Body) スペクトルへ正しく収束しているかを評価する
  const settleTimeSec =
    atkStart / sampleRate + (target.attackHarmonicDurationMs ?? 30) / 1000;
  const settleSample = Math.min(
    Math.floor(sampleRate * settleTimeSec),
    Math.max(0, subPcm.length - winLen)
  );
  const settleSpec = computeLogSpectrum(subPcm, settleSample, winLen, sampleRate, ANALYSIS_BAND_COUNT);
  const settleHarm = computeHarmonicProfile(subPcm, settleSample, winLen, sampleRate, targetHz, HARMONIC_COUNT);
  const settleDist = computeSegmentSpectralDistance(
    target.harmonicSegments[1],
    target.spectralSegments[1],
    target.spectralCentroids[1],
    target.inharmonicity,
    settleHarm.harmonics,
    settleSpec.bands,
    settleSpec.centroid,
    settleHarm.inharmonicity,
    target.pitchConfidence,
    targetHz,
    false
  );

  // 立ち上がりと発音中の重心差（ブライトネス変化量と向き）の一致度
  const targetDrop = target.spectralCentroids[0] - target.spectralCentroids[1];
  const candDrop = atkSpec.centroid - settleSpec.centroid;
  const dropShortfall = targetDrop > 0.02 ? Math.max(0, targetDrop - candDrop) : 0;
  const dropDiff = Math.abs(targetDrop - candDrop) + dropShortfall * 0.65;

  // 極短アタック (128サンプル ~ 5.8ms) による打鍵クリック / 立ち上がり硬度の検証 (Multi-Scale Spectral Loss)
  let shortAttackErr = 0;
  let hasShortLoss = false;
  if (
    target.shortAttackBands &&
    target.pitchConfidence >= 0.45 &&
    (target.detectedEnvelopeKind === 'decay' || (target.attackTransientStrength ?? 0) >= 0.16)
  ) {
    const shortWinLen = Math.min(128, Math.max(64, Math.floor(subPcm.length / 4)));
    const shortStart = Math.min(
      target.shortAttackSampleStart ?? atkStart,
      Math.max(0, subPcm.length - shortWinLen)
    );
    const shortSpec = computeLogSpectrum(
      subPcm,
      shortStart,
      shortWinLen,
      sampleRate,
      ANALYSIS_BAND_COUNT
    );
    let sq = 0;
    let highShort = 0;
    for (let b = 0; b < ANALYSIS_BAND_COUNT; b++) {
      const tb = target.shortAttackBands[b] ?? 0;
      const cb = shortSpec.bands[b] ?? 0;
      const d = tb - cb;
      sq += d * d;
      if (b >= 8) {
        highShort += Math.max(0, tb - cb);
      }
    }
    shortAttackErr = Math.sqrt(sq / ANALYSIS_BAND_COUNT) * 0.65 + (highShort / 16) * 0.6;
    hasShortLoss = true;
  }

  const attackSpectralError = hasShortLoss
    ? attackPeakDist * 0.46 + settleDist * 0.24 + dropDiff * 0.14 + shortAttackErr * 0.16
    : attackPeakDist * 0.58 + settleDist * 0.27 + dropDiff * 0.15;

  // 3. 発音中 (Steady Body) スペクトル評価
  const bodyCenterMs = isTransientOnly
    ? Math.min(250, Math.max(150, (target.bodyWindowMs?.[0] ?? 120) + 30))
    : Math.min(340, Math.max(150, ((target.bodyWindowMs?.[0] ?? 120) + (target.bodyWindowMs?.[1] ?? 280)) * 0.5));
  const bodySample = Math.min(
    Math.floor((sampleRate * bodyCenterMs) / 1000),
    Math.max(0, subPcm.length - winLen)
  );
  const bodySpec = computeLogSpectrum(subPcm, bodySample, winLen, sampleRate, ANALYSIS_BAND_COUNT);
  const bodyHarm = computeHarmonicProfile(subPcm, bodySample, winLen, sampleRate, targetHz, HARMONIC_COUNT);
  const bodySpectralError = computeSegmentSpectralDistance(
    target.harmonicSegments[1],
    target.spectralSegments[1],
    target.spectralCentroids[1],
    target.inharmonicity,
    bodyHarm.harmonics,
    bodySpec.bands,
    bodySpec.centroid,
    bodyHarm.inharmonicity,
    target.pitchConfidence,
    targetHz,
    false
  );

  let candEnergy = 0;
  for (let i = 0; i < candEnv.length; i++) candEnergy += candEnv[i];
  const silencePenalty = candEnergy < 0.3 ? 2.0 : 0;

  const spectralError = bodySpectralError * 0.6 + attackSpectralError * 0.4;
  const totalLoss =
    bodySpectralError * 0.44 +
    attackSpectralError * 0.3 +
    envelopeError * 0.26 +
    silencePenalty;

  return {
    totalLoss,
    envelopeError,
    spectralError,
    bodySpectralError,
    attackSpectralError,
  };
}

/**
 * Phase 1: WAV の音量エンベロープ軌跡に対して、YM2151 の EG 数理モデルで
 * キャリアの (AR, D1R, D1L, D2R, RR) を最小二乗フィッティングする。
 */
function fitCarrierEnvelope(
  analysis: WavAnalysisResult,
  envKind: EnvelopeKind,
  keyOffMs: number,
  targetHz: number
): CarrierEgParams {
  const ksr = computeKeyScaleRate(targetHz, 0);
  // 立ち上がりの方が発音中より明るい音色（ピアノ、エレピ、ベル等）や高速アタック減衰音は
  // AR=31 に固定する。一方、木管楽器・ピチカート・チャーチオルガン等の柔らかな立ち上がりは
  // 実際の attackMs に合わせた AR を維持し、不自然な打撃クリックを防ぐ
  const hasHardOnset =
    envKind === 'decay'
      ? analysis.attackMs < 15 || (analysis.attackTransientStrength ?? 0) >= 0.3
      : analysis.attackMs <= 6 && (analysis.attackTransientStrength ?? 0) >= 0.25;
  const rawAr = hasHardOnset ? 31 : findAttackRateForMs(analysis.attackMs, ksr);
  const ar =
    envKind === 'sustain' && (analysis.attackTransientStrength ?? 0) < 0.24
      ? Math.min(rawAr, 22)
      : rawAr;
  const rr = findReleaseRateForDbPerSec(analysis.releaseDecayDbPerSec ?? 30, ksr, 3, 13);

  const env = analysis.envelope;
  const frameMs = analysis.frameDurationMs;
  let peakIdx = 0;
  for (let i = 0; i < env.length; i++) {
    if (env[i] > env[peakIdx]) peakIdx = i;
  }

  const keyOffFrame =
    envKind === 'sustain'
      ? Math.min(env.length - 1, Math.max(peakIdx + 4, Math.floor(keyOffMs / frameMs)))
      : env.length;

  const d1lGrid = envKind === 'sustain' ? [0, 1, 2, 3, 4] : [0, 2, 4, 6, 8, 10, 12, 14];
  const d1rGrid = envKind === 'sustain' ? [0, 4, 8, 12, 16] : [4, 7, 10, 13, 16, 19, 22, 25];
  const d2rGrid = envKind === 'sustain' ? [0, 2] : [2, 4, 6, 8, 10, 12, 15, 18];

  let bestParams: CarrierEgParams = {
    ar,
    d1r: envKind === 'sustain' ? 4 : 12,
    d1l: envKind === 'sustain' ? 2 : 6,
    d2r: envKind === 'sustain' ? 0 : 6,
    rr,
  };
  let bestErr = Infinity;

  const rrSpeed = getDecayDbPerMsForEffectiveRate(Math.min(63, rr * 4 + 2 + ksr));

  for (const d1l of d1lGrid) {
    const slDb = d1l * 3.0;
    for (const d1r of d1rGrid) {
      if (d1l === 0 && d1r > 0) continue;
      if (d1l > 0 && d1r === 0) continue;
      const d1Speed = d1r === 0 ? 0 : getDecayDbPerMsForEffectiveRate(Math.min(63, d1r * 2 + ksr));
      for (const d2r of d2rGrid) {
        const d2Speed = d2r === 0 ? 0 : getDecayDbPerMsForEffectiveRate(Math.min(63, d2r * 2 + ksr));

        let errSq = 0;
        let count = 0;
        let curDb = 0;
        for (let f = peakIdx; f < env.length; f++) {
          const lin = Math.pow(10, -curDb / 20);
          const tLin = env[f];
          const dLin = tLin - lin;
          const dLog = (Math.log1p(tLin * 10) - Math.log1p(lin * 10)) / Math.log1p(10);
          const d = dLin * 0.5 + dLog * 0.5;
          errSq += d * d;
          count++;

          if (f >= keyOffFrame) {
            curDb += rrSpeed * frameMs;
          } else if (curDb < slDb && d1Speed > 0) {
            curDb = Math.min(slDb, curDb + d1Speed * frameMs);
          } else {
            curDb += d2Speed * frameMs;
          }
        }

        const rmse = Math.sqrt(errSq / Math.max(1, count));
        if (rmse < bestErr) {
          bestErr = rmse;
          bestParams = { ar, d1r, d1l, d2r, rr };
        }
      }
    }
  }

  return bestParams;
}

/**
 * 発音中の倍音プロフィールから ALG 7 (4キャリア加算合成) の MUL と TL を直接逆算して初期候補を生成する。
 */
function buildDirectAdditiveCandidates(
  analysis: WavAnalysisResult,
  carrierEg: CarrierEgParams
): FmToneData[] {
  const bodyHarm = analysis.harmonicSegments[1];
  const peaks: { mul: number; val: number }[] = [];
  for (let h = 1; h <= HARMONIC_COUNT; h++) {
    peaks.push({ mul: h, val: bodyHarm[h - 1] ?? 0 });
  }
  peaks.sort((a, b) => b.val - a.val);

  const topMuls = peaks
    .slice(0, 4)
    .filter((p, idx) => idx === 0 || p.val >= peaks[0].val * 0.12)
    .map((p) => p.mul);
  if (analysis.pitchConfidence >= 0.4 && (bodyHarm[0] ?? 0) >= 0.08 && !topMuls.includes(1)) {
    if (topMuls.length >= 4) topMuls[topMuls.length - 1] = 1;
    else topMuls.push(1);
  }
  while (topMuls.length < 4) {
    const nextMul = [1, 2, 3, 4].find((m) => !topMuls.includes(m)) ?? 1;
    topMuls.push(nextMul);
  }
  topMuls.sort((a, b) => a - b);

  const maxVal = Math.max(1e-5, ...topMuls.map((m) => bodyHarm[m - 1] ?? 0));
  const directTone = createEmptyTone(7, 0, 'ADDITIVE_DIRECT');
  for (let i = 0; i < 4; i++) {
    const mul = topMuls[i];
    const v = bodyHarm[mul - 1] ?? 0;
    const ratio = v / maxVal;
    const isEssentialFundamental = mul === 1 && analysis.pitchConfidence >= 0.4 && v >= 0.08;
    const tl =
      ratio < 0.08 && !isEssentialFundamental
        ? 127
        : clamp(Math.round(-22 * Math.log10(Math.max(0.05, ratio))), 0, isEssentialFundamental ? 24 : 48);
    directTone.ops[i] = {
      ...createSilentOp(),
      ...carrierEg,
      mul,
      tl,
    };
  }

  const results: FmToneData[] = [directTone];

  // 代表的なオルガン / ベル加算プリセット構造も追加
  const presetMulsList: [number, number, number, number][] = analysis.hasSubHarmonic
    ? [
      [0, 1, 2, 4],
      [0, 1, 2, 3],
      [0, 1, 3, 6],
    ]
    : [
        [1, 2, 3, 4],
        [1, 2, 4, 8],
        [1, 2, 4, 6],
        [1, 3, 5, 7],
        [1, 3, 7, 11],
      ];

  for (const muls of presetMulsList) {
    const cand = createEmptyTone(7, 0, 'ADDITIVE_DRAWBAR');
    const tls = [6, 0, 10, 14];
    for (let i = 0; i < 4; i++) {
      cand.ops[i] = {
        ...createSilentOp(),
        ...carrierEg,
        mul: muls[i],
        tl: tls[i],
      };
    }
    results.push(cand);
  }

  // サステイン音色 (パーカッシブオルガン・教会オルガン等) 向けに ALG=6 (1組だけ変調 + 2加算) も用意
  if (analysis.detectedEnvelopeKind === 'sustain') {
    const alg6Configs: {
      muls: [number, number, number, number];
      tls: [number, number, number, number];
      modDecay: boolean;
    }[] = [
      { muls: [1, 1, 2, 4], tls: [28, 2, 6, 12], modDecay: false },
      { muls: [3, 1, 2, 4], tls: [24, 4, 8, 12], modDecay: true },
      { muls: [2, 2, 1, 4], tls: [24, 2, 10, 8], modDecay: false },
      { muls: [4, 2, 1, 8], tls: [20, 6, 0, 6], modDecay: false },
      { muls: [2, 1, 8, 6], tls: [22, 0, 8, 12], modDecay: false },
    ];
    for (const cfg of alg6Configs) {
      const cand = createEmptyTone(6, 2, 'ORGAN_ALG6');
      for (let i = 0; i < 4; i++) {
        cand.ops[i] = {
          ...createSilentOp(),
          ...(i === 0
            ? {
                ar: cfg.modDecay ? 31 : Math.min(31, carrierEg.ar + 4),
                d1r: cfg.modDecay ? 18 : 0,
                d1l: cfg.modDecay ? 14 : 0,
                d2r: 0,
                rr: 10,
              }
            : carrierEg),
          mul: cfg.muls[i],
          tl: cfg.tls[i],
        };
      }
      results.push(cand);
    }
  } else if ((bodyHarm[3] ?? 0) >= 0.18 && (bodyHarm[0] ?? 0) >= 0.4) {
    // マリンバ / ビブラフォン等の純粋な 1f + 4f バー共鳴 + 短い木琴アタック
    for (const [m1Tl, m1D1r, c3Tl] of [
      [26, 23, 10],
      [32, 20, 12],
    ]) {
      const cand = createEmptyTone(6, 0, 'MALLET_BAR');
      cand.ops[0] = { ...createSilentOp(), tl: m1Tl, mul: 3, ar: 31, d1r: m1D1r, d1l: 15, d2r: 20, rr: 12 };
      cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1, ar: 31 };
      cand.ops[2] = { ...createSilentOp(), ...carrierEg, tl: c3Tl, mul: 4, ar: 31, d1r: Math.min(28, carrierEg.d1r + 3) };
      cand.ops[3] = { ...createSilentOp(), ...carrierEg, tl: 22, mul: 2, ar: 31, d1r: 24, d1l: 15 };
      results.push(cand);
    }
  }

  return results;
}

/**
 * スネアドラム・ハイハット・シンバル等の非整数倍音・金属ノイズ打楽器向けに、
 * FB=7 (自己発振カオス変調) と高 MUL + DT2 (非整数デチューン) を組み合わせた YM2151 打楽器候補群を生成する。
 */
function buildPercussionNoiseCandidates(
  analysis: WavAnalysisResult,
  carrierEg: CarrierEgParams,
  ksr: number
): FmToneData[] {
  const results: FmToneData[] = [];
  const transientD1r = findDecayRateForDbAndMs(
    18,
    Math.max(18, analysis.attackHarmonicDurationMs ?? 35),
    ksr,
    12,
    28
  );

  // 1. スネアドラム構造 (ALG 4):
  //    ペア1 (OP1[FB=7] -> OP2): スネアワイヤーの高域ホワイトノイズ成分
  //    ペア2 (OP3 -> OP4): ドラムヘッドの胴鳴り成分 (基音 + アタックのピッチ/倍音パンチ)
  const snareMuls: [number, number, number, number][] = [
    [13, 9, 2, 1],
    [15, 11, 1, 1],
    [14, 7, 3, 1],
  ];
  for (const [m1, m2, m3, m4] of snareMuls) {
    for (const wireTl of [0, 6, 12]) {
      for (const headTl of [2, 8, 16]) {
        const cand = createEmptyTone(4, 7, 'PERC_SNARE');
        // OP1: カオスノイズ源
        cand.ops[0] = {
          ...createSilentOp(),
          tl: 0,
          mul: m1,
          dt1: 5,
          dt2: 3,
          ar: 31,
          d1r: 0,
          d1l: 0,
          d2r: 0,
          rr: 0,
        };
        // OP2: スネアワイヤーのキャリア
        cand.ops[1] = {
          ...createSilentOp(),
          ...carrierEg,
          tl: wireTl,
          mul: m2,
          dt1: 3,
          dt2: 2,
          ar: 31,
        };
        // OP3: 胴鳴りアタック変調
        cand.ops[2] = {
          ...createSilentOp(),
          tl: 14,
          mul: m3,
          ar: 31,
          d1r: transientD1r,
          d1l: 15,
          d2r: 18,
          rr: 12,
        };
        // OP4: 胴鳴りキャリア
        cand.ops[3] = {
          ...createSilentOp(),
          ...carrierEg,
          tl: headTl,
          mul: m4,
          ar: 31,
        };
        results.push(cand);
      }
    }
  }

  // 2. ハイハット / シンバル構造 (ALG 4/5 金属シマー & ALG 0/2 カスケードノイズ)
  const cymbalPresets: {
    alg: number;
    fb: number;
    muls: [number, number, number, number];
    dt2s: [number, number, number, number];
    tls: [number, number, number, number];
  }[] = [
    { alg: 4, fb: 5, muls: [15, 11, 13, 7], dt2s: [3, 2, 1, 3], tls: [14, 0, 18, 4] },
    { alg: 4, fb: 5, muls: [15, 14, 13, 12], dt2s: [3, 2, 1, 3], tls: [12, 0, 14, 2] },
    { alg: 4, fb: 4, muls: [13, 7, 15, 11], dt2s: [2, 3, 1, 2], tls: [16, 0, 14, 2] },
    { alg: 5, fb: 5, muls: [11, 7, 13, 15], dt2s: [3, 1, 2, 3], tls: [16, 0, 4, 8] },
    { alg: 5, fb: 6, muls: [15, 13, 11, 14], dt2s: [3, 2, 3, 1], tls: [12, 2, 0, 4] },
    { alg: 4, fb: 6, muls: [15, 11, 14, 9], dt2s: [3, 2, 3, 1], tls: [12, 0, 14, 4] },
    { alg: 4, fb: 7, muls: [15, 11, 14, 9], dt2s: [3, 2, 3, 1], tls: [0, 2, 4, 4] },
    { alg: 0, fb: 7, muls: [15, 13, 11, 7], dt2s: [3, 2, 3, 2], tls: [0, 6, 8, 0] },
    { alg: 2, fb: 7, muls: [14, 15, 11, 9], dt2s: [3, 2, 3, 1], tls: [2, 4, 8, 0] },
  ];

  for (const p of cymbalPresets) {
    const cand = createEmptyTone(p.alg, p.fb, 'PERC_CYMBAL');
    for (let i = 0; i < 4; i++) {
      const isCar = isOpCarrier(p.alg, i);
      cand.ops[i] = isCar
        ? {
          ...createSilentOp(),
          ...carrierEg,
          tl: p.tls[i],
          mul: p.muls[i],
          dt1: (i * 2 + 3) % 8,
          dt2: p.dt2s[i],
          ar: 31,
        }
        : {
          ...createSilentOp(),
          tl: p.tls[i],
          mul: p.muls[i],
          dt1: (i * 3 + 2) % 8,
          dt2: p.dt2s[i],
          ar: 31,
          d1r: 0,
          d1l: 0,
          d2r: 0,
          rr: 0,
        };
    }
    results.push(cand);
  }

  return results;
}

/**
 * 推定されたパラメータ構造・特徴量から 80年代レトロPC音源風の抽象トーン名称を自動生成する。
 */
function generateRetroToneName(
  tone: FmToneData,
  analysis: WavAnalysisResult,
  envKind: EnvelopeKind,
  usedNames: Set<string>
): string {
  const maxModMul = tone.ops.reduce(
    (acc, op, idx) => (!isOpCarrier(tone.alg, idx) && op.tl < 100 ? Math.max(acc, op.mul) : acc),
    0
  );
  const maxCarrierMul = tone.ops.reduce(
    (acc, op, idx) => (isOpCarrier(tone.alg, idx) && op.tl < 60 ? Math.max(acc, op.mul) : acc),
    1
  );
  const hasDetune = tone.ops.some((op) => op.dt1 !== 0 || op.dt2 !== 0);
  const isBright = analysis.spectralCentroids[0] > 0.36 || maxModMul >= 4 || maxCarrierMul >= 6;
  const isLow = analysis.detectedMidiNote <= 50 && analysis.pitchConfidence >= 0.45;
  const isSerial = tone.alg <= 3;
  const isNoisePerc =
    tone.fb === 7 &&
    tone.ops.some((op) => op.dt2 >= 2 && op.mul >= 7) &&
    (analysis.inharmonicity >= 0.2 || analysis.pitchConfidence < 0.55);

  let pool: string[];
  if (isNoisePerc) {
    pool = ['METAL CLASH', 'SNAP SNARE', 'CHROME HAT', 'CYBER PERC', 'NOISE BURST'];
  } else if (isLow) {
    pool = ['SOLID PULSE', 'DEEP DRIVE', 'SUB PLUCK', 'IRON BASS', 'HEAVY THUMP'];
  } else if (
    analysis.inharmonicity > 0.18 ||
    maxCarrierMul >= 7 ||
    (maxModMul >= 6 && analysis.f0Hz >= 320)
  ) {
    pool = ['CRYSTAL BELL', 'AQUA CHIME', 'PRISM KEY', 'GLASS SPARK', 'STAR CELESTA'];
  } else if (envKind === 'decay') {
    pool = ['AMBER TINE', 'SILK PLUCK', 'RETRO KEY', 'SPARK HARP', 'ECHO MALLET'];
  } else if (envKind === 'sustain' && hasDetune && !isSerial) {
    pool = ['NEBULA PAD', 'AERO MIST', 'WARM WAVE', 'VELVET DRIFT', 'CLOUD SWEEP'];
  } else if (isSerial && isBright) {
    pool = ['CYBER HORN', 'EDGE LEAD', 'SOLO BEAM', 'LASER BRASS', 'SYNTH FLARE'];
  } else {
    pool = ['VECTOR ORGAN', 'PRIME WAVE', 'COSMIC REED', 'PHASE TONE', 'MATRIX LEAD'];
  }

  for (const name of pool) {
    if (!usedNames.has(name)) {
      usedNames.add(name);
      return name;
    }
  }
  const fallback = `OPM TONE ${usedNames.size + 1}`;
  usedNames.add(fallback);
  return fallback;
}

/**
 * WAV 解析結果から YM2151 (OPM) 音色候補を3原則（発音中倍音・立ち上がり倍音と継続時間・音色不変リリース）に基づき推定する。
 */
export async function estimateFmToneFromAnalysis(
  analysis: WavAnalysisResult,
  options?: EstimateFmToneOptions
): Promise<FmToneEstimateResult> {
  const envelopeMode = options?.envelopeMode ?? 'auto';
  const usedEnvelopeKind: EnvelopeKind =
    envelopeMode === 'auto' ? analysis.detectedEnvelopeKind : envelopeMode;
  const fullDurationMs = options?.renderDurationMs ?? FULL_RENDER_MS;
  const usedKeyOffMs =
    usedEnvelopeKind === 'sustain'
      ? Math.max(60, Math.min(fullDurationMs - 20, options?.keyOffMs ?? analysis.suggestedKeyOffMs))
      : fullDurationMs + 40;

  const midiNote = analysis.detectedMidiNote;
  const targetHz = analysis.f0Hz;
  const ksr = computeKeyScaleRate(targetHz, 0);
  const yieldEvery = options?.yieldEveryEvaluations ?? 16;
  const signal = options?.signal;

  const isLowFreq = targetHz < 140;
  // DT2 (非整数デチューン) は真に非整数倍音成分が強い音色のみに限定し、ピアノ・オルガン等の音程崩壊を防ぐ
  const isMetallic =
    analysis.inharmonicity >= 0.18 ||
    (analysis.attackInharmonicity >= 0.24 && analysis.pitchConfidence < 0.72);
  const allowDt2 = isMetallic && !isLowFreq;
  const transientDurationMs = analysis.attackHarmonicDurationMs ?? 35;
  const transientStrength = analysis.attackTransientStrength ?? 0.2;
  const harmonicSwellMs = analysis.harmonicSwellMs ?? 0;

  const fullEvalSamples = Math.min(
    analysis.pcm.length,
    Math.floor((analysis.sampleRate * fullDurationMs) / 1000)
  );
  const transientDurationEvalMs = Math.min(TRANSIENT_RENDER_MS, fullDurationMs);
  const transientEvalSamples = Math.min(
    analysis.pcm.length,
    Math.floor((analysis.sampleRate * transientDurationEvalMs) / 1000)
  );

  let evalCounter = 0;
  const maybeYield = async () => {
    if (signal?.aborted) {
      throw new DOMException('Estimation aborted', 'AbortError');
    }
    evalCounter++;
    if (yieldEvery > 0 && evalCounter % yieldEvery === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  };

  // =========================================================================
  // Phase 1: キャリア音量エンベロープ (減衰・リリース) のフィッティング
  // =========================================================================
  options?.onProgress?.(6, 'Phase 1: 音量エンベロープとリリース減衰を解析中...');
  const carrierEg = fitCarrierEnvelope(analysis, usedEnvelopeKind, usedKeyOffMs, targetHz);

  const evaluateTransient = (tone: FmToneData): EvalMetrics => {
    enforceTimbrePreservingRelease(tone, carrierEg.rr);
    const pcm = renderCandidateOpm(
      tone,
      targetHz,
      analysis.sampleRate,
      transientDurationEvalMs,
      Math.min(usedKeyOffMs, transientDurationEvalMs + 40),
      true
    );
    return evaluateRenderedCandidate(pcm, analysis, transientEvalSamples, targetHz, true);
  };

  const evaluateFull = (tone: FmToneData): EvalMetrics => {
    enforceTimbrePreservingRelease(tone, carrierEg.rr);
    const pcm = renderCandidateOpm(
      tone,
      targetHz,
      analysis.sampleRate,
      fullDurationMs,
      usedKeyOffMs,
      true
    );
    return evaluateRenderedCandidate(pcm, analysis, fullEvalSamples, targetHz, false);
  };

  // =========================================================================
  // Phase 2: 「発音中の倍音 (Steady Body Harmonics)」の定常マッチング
  // =========================================================================
  options?.onProgress?.(15, 'Phase 2: 発音中の定常倍音骨格を探索中...');

  const maxModMul = isLowFreq ? 9 : 15;
  const mulGrid: number[] = [];
  for (let m = 1; m <= maxModMul; m++) mulGrid.push(m);
  // 127 (無変調 = 純粋な正弦波) から深い変調まで網羅
  const bodyTlGrid = [12, 16, 20, 24, 28, 33, 38, 44, 52, 64, 127];
  const fbGrid = [0, 1, 3, 5, 6];

  const steady2OpPool: { tone: FmToneData; bodyLoss: number }[] = [];

  for (const mul of mulGrid) {
    for (const tl of bodyTlGrid) {
      if (tl === 127 && mul > 1) continue;
      if (mul >= 6 && tl < 16) continue;
      const fbs = tl === 127 ? [0] : fbGrid;
      for (const fb of fbs) {
        if (fb >= 6 && tl < 16) continue;
        const cand = createEmptyTone(4, fb, 'BODY_2OP');
        cand.ops[1] = {
          ...createSilentOp(),
          ...carrierEg,
          tl: 0,
          mul: 1,
        };
        cand.ops[0] = {
          ...createSilentOp(),
          tl,
          mul,
          ar: 31,
          d1r: 0,
          d1l: 0,
          d2r: 0,
          rr: 0,
        };
        const bodyLoss = evaluateSteadyBodyCandidate(cand, analysis, targetHz);
        steady2OpPool.push({ tone: cand, bodyLoss });
        await maybeYield();
      }
    }
  }

  steady2OpPool.sort((a, b) => a.bodyLoss - b.bodyLoss);

  // MUL ごとに最良の候補を残しつつ上位 5 個の 2-OP 定常骨格を選出
  const top2OpBodies: { tone: FmToneData; bodyLoss: number }[] = [];
  const seen2OpMuls = new Set<number>();
  for (const item of steady2OpPool) {
    const key = item.tone.ops[0].tl >= 100 ? 0 : item.tone.ops[0].mul;
    if (!seen2OpMuls.has(key) || top2OpBodies.length < 2) {
      seen2OpMuls.add(key);
      top2OpBodies.push(item);
      if (top2OpBodies.length >= 5) break;
    }
  }

  // 非整数倍音が多い場合は DT2 (1..3) とキャリア MUL (1..3) を発音中スペクトルで探索
  if (allowDt2) {
    for (let i = 0; i < Math.min(3, top2OpBodies.length); i++) {
      let best = top2OpBodies[i];
      for (const dt2 of [1, 2, 3]) {
        for (const cMul of [1, 2, 3]) {
          const cand = cloneTone(best.tone);
          cand.ops[0].dt2 = dt2;
          cand.ops[1].mul = cMul;
          const loss = evaluateSteadyBodyCandidate(cand, analysis, targetHz);
          if (loss < best.bodyLoss) {
            best = { tone: cand, bodyLoss: loss };
          }
          await maybeYield();
        }
      }
      top2OpBodies[i] = best;
    }
    top2OpBodies.sort((a, b) => a.bodyLoss - b.bodyLoss);
  }

  // 発音中の4-OP拡張候補プール (2-OP基本 + 並列2ペア + 直列ALG2/3 + デチューンALG5/6 + 加算ALG7)
  options?.onProgress?.(35, 'Phase 2: 4-OP 発音中トポロジーを比較中...');
  const bodyCandidates: { tone: FmToneData; bodyLoss: number; tag: string }[] = [];

  for (let i = 0; i < Math.min(3, top2OpBodies.length); i++) {
    bodyCandidates.push({
      tone: cloneTone(top2OpBodies[i].tone),
      bodyLoss: top2OpBodies[i].bodyLoss,
      tag: `2OP_M${top2OpBodies[i].tone.ops[0].mul}`,
    });
  }

  // (A) 加算合成 / ドローバー (ALG 7): 発音中スペクトルのピーク倍音から直接逆算した候補群を評価
  const additiveSeeds = buildDirectAdditiveCandidates(analysis, carrierEg);
  for (const seed of additiveSeeds) {
    let bestAdd = seed;
    let bestLoss = evaluateSteadyBodyCandidate(bestAdd, analysis, targetHz);
    // 各キャリアの TL を軽く微調整
    for (let opIdx = 0; opIdx < 4; opIdx++) {
      if (bestAdd.ops[opIdx].tl >= 100) continue;
      const baseTl = bestAdd.ops[opIdx].tl;
      for (const delta of [-6, -3, 3, 6]) {
        const cand = cloneTone(bestAdd);
        cand.ops[opIdx].tl = clamp(baseTl + delta, 0, 56);
        const loss = evaluateSteadyBodyCandidate(cand, analysis, targetHz);
        if (loss < bestLoss) {
          bestAdd = cand;
          bestLoss = loss;
        }
        await maybeYield();
      }
    }
    bodyCandidates.push({ tone: bestAdd, bodyLoss: bestLoss, tag: 'ALG7_ADD' });
  }

  // (B) 最良の 2-OP 骨格をベースに、直列 (ALG 3 / ALG 2) および 並列デチューン (ALG 4 / ALG 6) の発音中倍音を構築
  const primary2Op = top2OpBodies[0].tone;
  {
    // ALG 3 / ALG 2: 複合変調による発音中倍音の厚み付け
    for (const alg of [3, 2] as const) {
      let bestSerial = cloneTone(primary2Op);
      bestSerial.alg = alg;
      bestSerial.ops[3] = { ...primary2Op.ops[1], tl: 0 };
      bestSerial.ops[1] = {
        ...primary2Op.ops[0],
        tl: clamp(primary2Op.ops[0].tl, 14, 60),
      };
      bestSerial.ops[2] = {
        ...createSilentOp(),
        tl: 28,
        mul: 2,
        ar: 31,
        d1r: 0,
        d1l: 0,
        d2r: 0,
        rr: 0,
      };
      let bestLoss = evaluateSteadyBodyCandidate(bestSerial, analysis, targetHz);

      const m2Muls = isLowFreq ? [1, 2, 3, 4] : [1, 2, 3, 4, 6, 8];
      for (const m2Mul of m2Muls) {
        for (const m2Tl of [18, 24, 32, 42]) {
          const cand = cloneTone(bestSerial);
          cand.ops[2].mul = m2Mul;
          cand.ops[2].tl = m2Tl;
          const loss = evaluateSteadyBodyCandidate(cand, analysis, targetHz);
          if (loss < bestLoss) {
            bestSerial = cand;
            bestLoss = loss;
          }
          await maybeYield();
        }
      }
      bodyCandidates.push({ tone: bestSerial, bodyLoss: bestLoss, tag: `ALG${alg}_SERIAL` });
    }

    // ALG 4 デチューン・コーラス積層 (ストリングス / ロックオルガン / シンセリード / ボイス向け)
    for (const [dtA, dtB, tlOff, detTag] of [
      [1, 5, 3, 'ALG4_DETUNE'],
      [2, 6, 2, 'ALG4_DETUNE_MID'],
      [3, 7, 2, 'ALG4_DETUNE_WIDE'],
    ] as const) {
      const detunedAlg4 = cloneTone(primary2Op);
      detunedAlg4.alg = 4;
      detunedAlg4.ops[0].dt1 = dtA;
      detunedAlg4.ops[1].dt1 = dtA;
      detunedAlg4.ops[2] = { ...primary2Op.ops[0], dt1: dtB };
      detunedAlg4.ops[3] = {
        ...primary2Op.ops[1],
        tl: clamp(primary2Op.ops[1].tl + tlOff, 0, 40),
        dt1: dtB,
      };
      const detuneLoss = evaluateSteadyBodyCandidate(detunedAlg4, analysis, targetHz);
      bodyCandidates.push({ tone: detunedAlg4, bodyLoss: detuneLoss, tag: detTag });
      await maybeYield();
    }

    // Horner 式フォルマント FM (ALG 4):
    // 2系統目キャリア OP4 を標的フォルマント倍音 (2..8x f0) に直接配置し、オーボエ/ファゴット/クラリネット/ビオラ/チェンバロ等を再現
    if (analysis.pitchConfidence >= 0.52) {
      const bHarm = analysis.harmonicSegments[1];
      const rankedFormants: { mul: number; val: number }[] = [];
      for (let h = 2; h <= 8; h++) {
        rankedFormants.push({ mul: h, val: bHarm[h - 1] ?? 0 });
      }
      rankedFormants.sort((a, b) => b.val - a.val);
      const formantMuls: number[] = [];
      for (const item of rankedFormants) {
        if (item.val >= 0.16 && !formantMuls.includes(item.mul)) {
          formantMuls.push(item.mul);
          if (formantMuls.length >= 2) break;
        }
      }
      if (analysis.oddEvenRatio >= 0.6 && !formantMuls.includes(3)) {
        formantMuls.push(3);
      }

      if (formantMuls.length > 0) {
        let bestFormant: FmToneData | null = null;
        let bestFormantLoss = Infinity;
        const m1MulPool = analysis.oddEvenRatio >= 0.6 ? [1, 2] : [1];
        for (const fMul of formantMuls) {
          for (const m1Mul of m1MulPool) {
            for (const c1Tl of [0, 6]) {
              for (const c2Tl of [2, 8]) {
                const fCand = createEmptyTone(4, analysis.oddEvenRatio >= 0.6 ? 0 : 1, 'FORMANT_FM');
                fCand.ops[0] = {
                  ...createSilentOp(),
                  tl: 28,
                  mul: m1Mul,
                  ar: 31,
                  d1r: 0,
                  d1l: 0,
                  d2r: 0,
                  rr: 0,
                };
                fCand.ops[1] = {
                  ...createSilentOp(),
                  ...carrierEg,
                  tl: c1Tl,
                  mul: 1,
                };
                fCand.ops[2] = {
                  ...createSilentOp(),
                  tl: 26,
                  mul: 1,
                  ar: 31,
                  d1r: 0,
                  d1l: 0,
                  d2r: 0,
                  rr: 0,
                };
                fCand.ops[3] = {
                  ...createSilentOp(),
                  ...carrierEg,
                  tl: c2Tl,
                  mul: fMul,
                };
                const loss = evaluateSteadyBodyCandidate(fCand, analysis, targetHz);
                if (loss < bestFormantLoss) {
                  bestFormantLoss = loss;
                  bestFormant = fCand;
                }
                await maybeYield();
              }
            }
          }
        }
        if (bestFormant) {
          bodyCandidates.push({
            tone: bestFormant,
            bodyLoss: bestFormantLoss,
            tag: 'ALG4_FORMANT',
          });
        }
      }
    }

    // チューブラーベル等の「基音＋非整数倍音チャイム共存」専用 2系統 ALG=4 候補 (C2: DT2>0 キャリアは TL>=10 で音程核を保護)
    if (
      allowDt2 &&
      usedEnvelopeKind === 'decay' &&
      (analysis.harmonicSegments[1][0] ?? 1) < 0.45 &&
      (analysis.attackInharmonicity >= 0.2 || analysis.inharmonicity >= 0.2)
    ) {
      let bestBell: FmToneData | null = null;
      let bestBellLoss = Infinity;
      for (const m2Dt2 of [1, 2]) {
        for (const c2Dt2 of [0, 1, 2]) {
          for (const c2Mul of [1, 2, 3]) {
            for (const m2Mul of [2, 3, 5]) {
              const bell = createEmptyTone(4, 1, 'BELL_CHIME');
              bell.ops[0] = {
                ...createSilentOp(),
                tl: 24,
                mul: 3,
                ar: 31,
                d1r: 19,
                d1l: 12,
                d2r: 12,
                rr: 10,
              };
              bell.ops[1] = {
                ...createSilentOp(),
                ...carrierEg,
                tl: 4,
                mul: 1,
                ar: 31,
              };
              bell.ops[2] = {
                ...createSilentOp(),
                tl: 18,
                mul: m2Mul,
                dt2: m2Dt2,
                ar: 31,
                d1r: 18,
                d1l: 14,
                d2r: 12,
                rr: 10,
              };
              bell.ops[3] = {
                ...createSilentOp(),
                ...carrierEg,
                tl: c2Dt2 > 0 ? 12 : 6,
                mul: c2Mul,
                dt2: c2Dt2,
                ar: 31,
                d1r: Math.min(28, carrierEg.d1r + 2),
              };
              const loss = evaluateSteadyBodyCandidate(bell, analysis, targetHz);
              if (loss < bestBellLoss) {
                bestBellLoss = loss;
                bestBell = bell;
              }
              await maybeYield();
            }
          }
        }
      }
      if (bestBell) {
        bodyCandidates.push({
          tone: bestBell,
          bodyLoss: bestBellLoss * 0.92,
          tag: 'ALG4_BELL_CHIME',
        });
      }
    }
  }

  // (C) 非整数倍音・金属ノイズ打楽器 (スネアドラム / ハイハット / シンバル等) の専用候補群
  const isPercussionOrNoise =
    analysis.pitchConfidence < 0.72 &&
    (analysis.inharmonicity >= 0.2 || analysis.attackInharmonicity >= 0.24);
  if (isPercussionOrNoise) {
    const percSeeds = buildPercussionNoiseCandidates(analysis, carrierEg, ksr);
    let bestSnare: { tone: FmToneData; bodyLoss: number } | null = null;
    let bestCymbal: { tone: FmToneData; bodyLoss: number } | null = null;
    for (const seed of percSeeds) {
      const m = evaluateTransient(seed);
      const loss = m.totalLoss;
      if (seed.name === 'PERC_SNARE') {
        if (!bestSnare || loss < bestSnare.bodyLoss) {
          bestSnare = { tone: seed, bodyLoss: loss };
        }
      } else {
        if (!bestCymbal || loss < bestCymbal.bodyLoss) {
          bestCymbal = { tone: seed, bodyLoss: loss };
        }
      }
      await maybeYield();
    }
    if (bestSnare) {
      bodyCandidates.push({ tone: bestSnare.tone, bodyLoss: bestSnare.bodyLoss * 0.85, tag: 'PERC_SNARE' });
    }
    if (bestCymbal) {
      bodyCandidates.push({ tone: bestCymbal.tone, bodyLoss: bestCymbal.bodyLoss * 0.85, tag: 'PERC_CYMBAL' });
    }
  }

  bodyCandidates.sort((a, b) => a.bodyLoss - b.bodyLoss);

  // =========================================================================
  // Phase 3: 「立ち上がりの倍音と継続時間 (Attack Harmonics & Duration)」の構築
  // =========================================================================
  options?.onProgress?.(55, 'Phase 3: 立ち上がりの倍音と継続時間を構築中...');

  // 発音中骨格から構造が異なる上位 4 候補を選び、それぞれに立ち上がりの倍音と継続時間を付与する
  const selectedBodies: typeof bodyCandidates = [];
  const usedTags = new Set<string>();
  for (const item of bodyCandidates) {
    if (!usedTags.has(item.tag) || selectedBodies.length < 2) {
      usedTags.add(item.tag);
      selectedBodies.push(item);
      if (selectedBodies.length >= 4) break;
    }
  }
  // 高速打鍵アタックを持つ減衰音では、Phase 3-B (並列打撃ペア) の起点として 2OP_M* が必ず残るようにする
  if (
    usedEnvelopeKind === 'decay' &&
    transientStrength >= 0.12 &&
    !selectedBodies.some((b) => b.tone.alg === 4 && b.tone.ops[3].tl >= 100)
  ) {
    const first2Op = bodyCandidates.find((b) => b.tone.alg === 4 && b.tone.ops[3].tl >= 100);
    if (first2Op) {
      selectedBodies.push(first2Op);
    }
  }

  const stage3Results: { tone: FmToneData; metrics: EvalMetrics; tag: string }[] = [];

  for (const bodyItem of selectedBodies) {
    let bestTone = cloneTone(bodyItem.tone);
    let bestMetrics = evaluateTransient(bestTone);

    // -----------------------------------------------------------------------
    // 3-A. メインモジュレータの立ち上がりブースト減衰 (TL_attack -> D1R -> D1L = TL_body)
    //      ※ TL + 4 * D1L = TL_body の不変式を守るため、発音中の倍音は崩れない。
    //      ※ 低音スラップ等で発音中をさらに引き締めたい場合は bodyTighten (+0/+4/+8) も同時に検証。
    // -----------------------------------------------------------------------
    const mainModIndices = [0, 1, 2, 3].filter(
      (idx) => !isOpCarrier(bestTone.alg, idx) && bestTone.ops[idx].tl < 127
    );

    if (mainModIndices.length > 0 && !bodyItem.tag.startsWith('PERC_')) {
      const mIdx = mainModIndices[0];
      const tlBody = bestTone.ops[mIdx].tl;
      const boostLevels =
        transientStrength >= 0.06 ? [0, 1, 2, 3, 4, 5, 6, 8, 10, 12] : [0, 1, 2, 3];
      const tightenOffsets =
        isLowFreq && transientStrength >= 0.12
          ? [0, 4, 8]
          : usedEnvelopeKind === 'decay' && transientStrength >= 0.25
            ? [0, 6]
            : [0];
      // 定常モジュレータへの高 FB 強制上書きは発音中がノコギリ波（ブラス）化するため廃止
      const initialFbBoostCands =
        isLowFreq && mIdx === 0
          ? Array.from(new Set([Math.min(bestTone.fb, 2), bestTone.fb]))
          : [bestTone.fb];

      for (const tighten of tightenOffsets) {
        const effectiveTlBody = clamp(tlBody + tighten, 12, 64);
        for (const d1l of boostLevels) {
          if (d1l === 0 && tighten === 0) continue;
          let tlAttack = effectiveTlBody - 4 * d1l;
          if (tlAttack < 6) {
            if (usedEnvelopeKind === 'decay' && !isLowFreq && (d1l === 10 || d1l === 12)) {
              tlAttack = Math.max(8, effectiveTlBody - 14);
            } else {
              continue;
            }
          }

          const baseD1r =
            d1l === 0 ? 0 : findDecayRateForDbAndMs(d1l * 3.0, transientDurationMs, ksr, 6, 29);
          const d1rCandidates =
            d1l === 0
              ? [0]
              : Array.from(
                new Set([clamp(baseD1r - 2, 4, 30), baseD1r, clamp(baseD1r + 2, 4, 30)])
              );

          for (const d1r of d1rCandidates) {
            for (const fb of initialFbBoostCands) {
              const cand = cloneTone(bestTone);
              cand.fb = fb;
              cand.ops[mIdx].tl = tlAttack;
              cand.ops[mIdx].d1l = d1l;
              cand.ops[mIdx].d1r = d1r;
              cand.ops[mIdx].d2r = 0;
              cand.ops[mIdx].rr = 0;
              const m = evaluateTransient(cand);
              if (m.totalLoss < bestMetrics.totalLoss) {
                bestTone = cand;
                bestMetrics = m;
              }
              await maybeYield();
            }
          }
        }
      }

      if (usedEnvelopeKind === 'decay' && mIdx === 0) {
        const tryFb = Array.from(new Set([0, 1, 2, 3, bestTone.fb]));
        for (const fb of tryFb) {
          const cand = cloneTone(bestTone);
          cand.fb = fb;
          const m = evaluateTransient(cand);
          if (m.totalLoss < bestMetrics.totalLoss) {
            bestTone = cand;
            bestMetrics = m;
          }
          await maybeYield();
        }
        const tryD2r = clamp(carrierEg.d1r - 1, 8, 22);
        const candD2r = cloneTone(bestTone);
        candD2r.ops[mIdx].d2r = tryD2r;
        const mD2r = evaluateTransient(candD2r);
        if (mD2r.totalLoss < bestMetrics.totalLoss) {
          bestTone = candD2r;
          bestMetrics = mD2r;
        }
        await maybeYield();
      }
    } else if (bestTone.alg === 4 && bestTone.ops[0].tl >= 100 && transientStrength >= 0.08) {
      // 発音中が正弦波に近く、立ち上がりだけ倍音が鳴る音色 (FM PLUCK 等)
      const pluckD1r = findDecayRateForDbAndMs(24, transientDurationMs, ksr, 12, 29);
      for (const mul of [1, 2, 3, 4, 6]) {
        for (const tl of [16, 22, 28]) {
          const cand = cloneTone(bestTone);
          cand.ops[0].mul = mul;
          cand.ops[0].tl = tl;
          cand.ops[0].ar = 31;
          cand.ops[0].d1r = pluckD1r;
          cand.ops[0].d1l = 12;
          cand.ops[0].d2r = 0;
          cand.ops[0].rr = 0;
          const m = evaluateTransient(cand);
          if (m.totalLoss < bestMetrics.totalLoss) {
            bestTone = cand;
            bestMetrics = m;
          }
          await maybeYield();
        }
      }
    }

    // -----------------------------------------------------------------------
    // 3-B. 立ち上がり専用ペア (ALG 4 の OP3 -> OP4) によるアタック倍音と継続時間の付加
    //      エレピの Tine、ピアノの打鍵倍音、ベルの非整数金属アタック、スラップベースのプルを表現する
    // -----------------------------------------------------------------------
    const allowTransientPair =
      bestTone.alg === 4 &&
      bestTone.ops[3].tl >= 100 &&
      (usedEnvelopeKind === 'decay'
        ? transientStrength >= 0.04
        : transientStrength >= 0.26 && analysis.attackMs <= 12);

    if (allowTransientPair) {
      const transientD1r = findDecayRateForDbAndMs(16, transientDurationMs, ksr, 10, 30);
      const hasHighFreqSlap =
        isLowFreq && analysis.spectralCentroidsHz[0] >= Math.max(650, targetHz * 5.5);
      const transientMulPool =
        isLowFreq && !hasHighFreqSlap
          ? [2, 3, 4, 5, 6, 8]
          : [2, 3, 4, 6, 8, 11, 14];
      const c2MulPool =
        usedEnvelopeKind === 'decay' || hasHighFreqSlap || (analysis.harmonicSegments[1][3] ?? 0) >= 0.18
          ? [1, 2, 3, 4, 6]
          : [1, 2, 3];
      const needsInharmonicBellAttack =
        !isLowFreq &&
        usedEnvelopeKind === 'decay' &&
        (analysis.attackInharmonicity >= 0.42 ||
          (analysis.inharmonicity >= 0.25 && analysis.pitchConfidence < 0.85));
      const needsBreathAttack =
        usedEnvelopeKind === 'sustain' && analysis.attackInharmonicity >= 0.18;
      const dt2Pool = needsInharmonicBellAttack || needsBreathAttack ? [0, 1, 2] : [0];
      const pair2Ar =
        usedEnvelopeKind === 'sustain'
          ? carrierEg.ar
          : analysis.attackMs >= 15 && transientStrength < 0.35
            ? findAttackRateForMs(analysis.attackMs, ksr)
            : 31;
      const mod2Ar = usedEnvelopeKind === 'sustain' ? Math.min(31, carrierEg.ar + 4) : 31;

      let bestWithPair2 = cloneTone(bestTone);
      let bestPair2Metrics = bestMetrics;

      for (const m2Mul of transientMulPool) {
        for (const c2Tl of [2, 10, 18, 26]) {
          for (const m2Tl of [8, 16, 24]) {
            for (const m2Dt2 of dt2Pool) {
              if (m2Dt2 > 0 && m2Mul < 3) continue;
              const cand = cloneTone(bestTone);
              const useC2Dt2 =
                m2Dt2 > 0 &&
                needsInharmonicBellAttack &&
                analysis.inharmonicity >= 0.25 &&
                (analysis.harmonicSegments[1][0] ?? 1) < 0.35;
              // OP4 (アタックペアのキャリア): アタック完了とともに速やかに減衰させて発音中の濁りを防ぐ (C2: DT2>0時はTL>=10)
              cand.ops[3] = {
                ...createSilentOp(),
                ...carrierEg,
                tl: useC2Dt2 ? Math.max(12, c2Tl) : c2Tl,
                mul: hasHighFreqSlap && m2Mul >= 6 ? 2 : 1,
                dt2: useC2Dt2 ? 1 : 0,
                ar: pair2Ar,
                d1r: Math.max(carrierEg.d1r, clamp(transientD1r - 2, 10, 29)),
                d1l: Math.max(carrierEg.d1l, 12),
              };
              // OP3 (アタックペアのモジュレータ): transientD1r で D1L=15 (完全消滅) へ減衰
              cand.ops[2] = {
                ...createSilentOp(),
                tl: Math.max(12, m2Tl),
                mul: m2Mul,
                dt2: m2Dt2,
                ar: mod2Ar,
                d1r: transientD1r,
                d1l: 15,
                d2r: 18,
                rr: 12,
              };
              const m = evaluateTransient(cand);
              if (m.totalLoss < bestPair2Metrics.totalLoss) {
                bestWithPair2 = cand;
                bestPair2Metrics = m;
              }
              await maybeYield();
            }
          }
        }
      }

      // C2 (OP4) の MUL、極短パルス D1R、および主基音バランス OP2.tl (Recipe B) の微調整
      if (bestPair2Metrics.totalLoss < bestMetrics.totalLoss) {
        for (const c2Mul of c2MulPool) {
          const cand = cloneTone(bestWithPair2);
          cand.ops[3].mul = c2Mul;
          const m = evaluateTransient(cand);
          if (m.totalLoss < bestPair2Metrics.totalLoss) {
            bestWithPair2 = cand;
            bestPair2Metrics = m;
          }
          await maybeYield();
        }

        const d1rBase = [
          clamp(transientD1r - 4, 8, 30),
          clamp(transientD1r - 2, 8, 30),
          transientD1r,
          clamp(transientD1r + 2, 8, 30),
          clamp(transientD1r + 4, 8, 30),
        ];
        if (usedEnvelopeKind === 'decay') {
          d1rBase.push(28, 30);
        }
        const d1rRefine = Array.from(new Set(d1rBase));
        for (const d1r of d1rRefine) {
          // 低音スラップ等ではアタックモジュレータ (OP3) を必ず D1L=15 で完全消滅させ、発音中に倍音を残さない
          const d1lPool = isLowFreq ? [15] : [15, 8];
          for (const d1l of d1lPool) {
            const cand = cloneTone(bestWithPair2);
            cand.ops[2].d1r = d1r;
            cand.ops[2].d1l = d1l;
            cand.ops[2].d2r = d1l === 15 ? 18 : 0;
            cand.ops[2].rr = d1l === 15 ? 12 : 0;
            if (d1l === 15) {
              cand.ops[3].d1r = Math.max(carrierEg.d1r, clamp(d1r - 2, 10, 29));
              cand.ops[3].d1l = Math.max(carrierEg.d1l, 12);
            }
            const m = evaluateTransient(cand);
            if (m.totalLoss < bestPair2Metrics.totalLoss) {
              bestWithPair2 = cand;
              bestPair2Metrics = m;
            }
            await maybeYield();
          }
        }

        // Recipe B: チェンバロ / 高倍音ピアノ等向けに主キャリア OP2.tl を少し下げて高次打撃倍音を際立たせる
        if (usedEnvelopeKind === 'decay' && !isLowFreq) {
          for (const op2Tl of [0, 4, 8]) {
            if (op2Tl === bestWithPair2.ops[1].tl) continue;
            const cand = cloneTone(bestWithPair2);
            cand.ops[1].tl = op2Tl;
            const m = evaluateTransient(cand);
            if (m.totalLoss < bestPair2Metrics.totalLoss) {
              bestWithPair2 = cand;
              bestPair2Metrics = m;
            }
            await maybeYield();
          }
        }

        bestTone = bestWithPair2;
        bestMetrics = bestPair2Metrics;
      }
    }

    // -----------------------------------------------------------------------
    // 3-C. 直列アタックカスケード (ALG 2: (OP1[FB] + (OP2 -> OP3)) -> OP4)
    //      スラップベース等の「バチッ / ギャン！」という硬い金属アタックを直列変調鎖 (OP2 -> OP3 -> OP4) で生成し、
    //      出だし後の発音中は引き締まった低倍音ベース (OP1 -> OP4, 低FB) に収束させる
    // -----------------------------------------------------------------------
    if (
      !bodyItem.tag.startsWith('PERC_') &&
      (bodyItem.tone.alg === 4 || bestTone.alg === 2 || bestTone.alg === 3) &&
      (usedEnvelopeKind === 'decay' ? transientStrength >= 0.05 : transientStrength >= 0.2)
    ) {
      const transientD1r = findDecayRateForDbAndMs(16, transientDurationMs, ksr, 12, 29);
      const baseSrc = bodyItem.tone.alg === 4 ? bodyItem.tone : bestTone;
      // 出だし後の発音中がブラスっぽくならないよう、低音では定常 OP1 の FB を低く抑える
      const steadyFb = isLowFreq ? Math.min(baseSrc.fb, 2) : baseSrc.fb;
      const serialBase = createEmptyTone(2, steadyFb, 'ALG2_SLAP');
      // OP1: 発音中の定常倍音を保持 (ALG 2 では OP1 は直接 OP4 キャリアを変調する)
      serialBase.ops[0] = {
        ...baseSrc.ops[0],
        ar: usedEnvelopeKind === 'sustain' ? Math.min(31, carrierEg.ar + 4) : 31,
        d1r: 0,
        d1l: 0,
        d2r: 0,
        rr: 0,
      };
      // OP4: メインキャリア
      serialBase.ops[3] = {
        ...(baseSrc.alg === 4 ? baseSrc.ops[1] : baseSrc.ops[3]),
        ...carrierEg,
        tl: 0,
        mul: 1,
        ar: carrierEg.ar,
      };

      let bestSerialSlap = cloneTone(serialBase);
      let bestSerialMetrics = bestMetrics;
      let foundBetterSerial = false;

      const op2Muls = isLowFreq ? [1, 2, 3, 5, 8] : [1, 2, 4, 7];
      const op3Muls = isLowFreq ? [1, 2, 3, 4] : [1, 2, 3, 6];

      for (const m2Mul of op2Muls) {
        for (const m3Mul of op3Muls) {
          for (const m3Tl of [10, 15, 22]) {
            for (const m2Tl of [12, 20, 30]) {
              const cand = cloneTone(serialBase);
              // OP2 -> OP3 の直列アタック鎖 (transientD1r で減衰し D1L=15 で発音中には完全消滅)
              cand.ops[1] = {
                ...createSilentOp(),
                tl: m2Tl,
                mul: m2Mul,
                ar: 31,
                d1r: Math.max(10, transientD1r - 2),
                d1l: 15,
                d2r: 18,
                rr: 12,
              };
              cand.ops[2] = {
                ...createSilentOp(),
                tl: m3Tl,
                mul: m3Mul,
                ar: 31,
                d1r: transientD1r,
                d1l: 15,
                d2r: 18,
                rr: 12,
              };
              const m = evaluateTransient(cand);
              if (m.totalLoss < bestSerialMetrics.totalLoss) {
                bestSerialSlap = cand;
                bestSerialMetrics = m;
                foundBetterSerial = true;
              }
              await maybeYield();
            }
          }
        }
      }

      if (foundBetterSerial) {
        // アタック減衰速度 (OP3 D1R) と、出だし後の定常倍音引き締め量 (OP1 TL & FB) を微調整
        const baseOp1Tl = serialBase.ops[0].tl;
        const op1TightenDeltas = isLowFreq ? [0, 4, 8, 12] : [0, 4];
        const fbCands = isLowFreq
          ? Array.from(new Set([0, 1, 2, steadyFb]))
          : [steadyFb];

        for (const d1rDelta of [-3, 0, 3]) {
          for (const op1Delta of op1TightenDeltas) {
            for (const fb of fbCands) {
              const cand = cloneTone(bestSerialSlap);
              cand.fb = fb;
              cand.ops[0].tl =
                baseOp1Tl >= 100 ? 127 : clamp(baseOp1Tl + op1Delta, 16, 60);
              cand.ops[2].d1r = clamp(transientD1r + d1rDelta, 8, 30);
              cand.ops[2].d1l = 15;
              cand.ops[2].d2r = 18;
              cand.ops[2].rr = 12;
              const m = evaluateTransient(cand);
              if (m.totalLoss < bestSerialMetrics.totalLoss) {
                bestSerialSlap = cand;
                bestSerialMetrics = m;
              }
              await maybeYield();
            }
          }
        }
        bestTone = bestSerialSlap;
        bestMetrics = bestSerialMetrics;
      }
    }

    // -----------------------------------------------------------------------
    // 3-D. ブラス・ストリングス等の立ち上がり倍音スウェル (harmonicSwellMs / 緩やかな AR)
    //      ※ 立ち上がりの方が明るい打鍵音・スラップ音や decay 音色には絶対に適用しない（丸まり防止）
    // -----------------------------------------------------------------------
    const isGenuineSwell =
      usedEnvelopeKind === 'sustain' &&
      analysis.spectralCentroids[0] < analysis.spectralCentroids[1] * 0.92 &&
      (harmonicSwellMs >= 20 || analysis.attackMs >= 25);

    if (isGenuineSwell) {
      const swellAr = findAttackRateForMs(Math.max(analysis.attackMs, harmonicSwellMs), ksr);
      const arCands = Array.from(new Set([31, 26, 22, 19, 16, 14, swellAr]));
      for (const modAr of arCands) {
        const cand = cloneTone(bestTone);
        for (let i = 0; i < 4; i++) {
          if (!isOpCarrier(cand.alg, i) && cand.ops[i].tl < 100 && cand.ops[i].d1l < 15) {
            cand.ops[i].ar = modAr;
          }
        }
        const m = evaluateTransient(cand);
        if (m.totalLoss < bestMetrics.totalLoss) {
          bestTone = cand;
          bestMetrics = m;
        }
        await maybeYield();
      }
    }

    stage3Results.push({ tone: bestTone, metrics: bestMetrics, tag: bodyItem.tag });
  }

  // フル区間評価で並べ替え、重複を除いて上位3候補を選出
  const fullScoredStage3: { tone: FmToneData; metrics: EvalMetrics; tag: string }[] = [];
  for (const item of stage3Results) {
    const fullM = evaluateFull(item.tone);
    fullScoredStage3.push({ tone: item.tone, metrics: fullM, tag: item.tag });
    await maybeYield();
  }
  fullScoredStage3.sort((a, b) => a.metrics.totalLoss - b.metrics.totalLoss);

  const topStage3 = fullScoredStage3.slice(0, 3);

  // =========================================================================
  // Phase 4: フルレンダリングによる全体精密微調整 (音色不変リリース制約付き)
  // =========================================================================
  const refinedResults: FmToneCandidate[] = [];
  const usedNames = new Set<string>();

  for (let sIdx = 0; sIdx < topStage3.length; sIdx++) {
    let current = cloneTone(topStage3[sIdx].tone);
    let bestRes = topStage3[sIdx].metrics;

    const carrierIndices: number[] = [];
    const modIndices: number[] = [];
    for (let op = 0; op < 4; op++) {
      if (isOpCarrier(current.alg, op)) carrierIndices.push(op);
      else modIndices.push(op);
    }

    const pct = 72 + Math.round(((sIdx + 1) / Math.max(1, topStage3.length)) * 24);
    options?.onProgress?.(pct, `Phase 4: 全体精密微調整 (${sIdx + 1}/${topStage3.length})...`);

    // 1. モジュレータ群の TL と D1R (立ち上がり継続時間) の微調整
    for (const mIdx of modIndices) {
      if (current.ops[mIdx].tl >= 100) continue;

      const baseTl = current.ops[mIdx].tl;
      const minTl = current.ops[mIdx].mul >= 5 ? 14 : current.name.startsWith('PERC') ? 10 : 12;
      for (const delta of [-6, -3, -1, 1, 3, 6]) {
        const cand = cloneTone(current);
        cand.ops[mIdx].tl = clamp(baseTl + delta, minTl, 85);
        const res = evaluateFull(cand);
        if (res.totalLoss < bestRes.totalLoss) {
          current = cand;
          bestRes = res;
        }
        await maybeYield();
      }

      if (current.ops[mIdx].d1r > 0) {
        const baseD1r = current.ops[mIdx].d1r;
        for (const delta of [-3, -1, 1, 3]) {
          const cand = cloneTone(current);
          cand.ops[mIdx].d1r = clamp(baseD1r + delta, 2, 31);
          const res = evaluateFull(cand);
          if (res.totalLoss < bestRes.totalLoss) {
            current = cand;
            bestRes = res;
          }
          await maybeYield();
        }
      } else if (usedEnvelopeKind === 'decay') {
        for (const tryD1r of [10, 14, 18]) {
          const cand = cloneTone(current);
          cand.ops[mIdx].d1r = tryD1r;
          cand.ops[mIdx].d1l = 12;
          cand.ops[mIdx].d2r = Math.max(8, carrierEg.d1r - 2);
          const res = evaluateFull(cand);
          if (res.totalLoss < bestRes.totalLoss) {
            current = cand;
            bestRes = res;
          }
          await maybeYield();
        }
      }
    }

    // 2. キャリア群の音量エンベロープ (AR, D1R, D1L, D2R, RR) 微調整
    const tryMainCarrierParam = async (
      key: 'ar' | 'd1r' | 'd1l' | 'd2r' | 'rr',
      values: number[]
    ) => {
      for (const val of values) {
        const cand = cloneTone(current);
        for (const cIdx of carrierIndices) {
          // アタック専用に減衰消滅させているサブキャリア以外は共通の音量エンベロープを適用
          if (cand.ops[cIdx].tl < 100 && cand.ops[cIdx].d1l < 12) {
            cand.ops[cIdx][key] = val;
          }
        }
        const effectiveRr = key === 'rr' ? val : carrierEg.rr;
        enforceTimbrePreservingRelease(cand, effectiveRr);
        const res = evaluateFull(cand);
        if (res.totalLoss < bestRes.totalLoss) {
          current = cand;
          bestRes = res;
        }
        await maybeYield();
      }
    };

    const baseCarIdx = carrierIndices.find((c) => current.ops[c].tl < 100) ?? carrierIndices[0];
    const curCar = current.ops[baseCarIdx];

    if (
      usedEnvelopeKind === 'sustain' &&
      (analysis.attackMs >= 16 ||
        (analysis.attackMs > 12 && analysis.spectralCentroids[0] < analysis.spectralCentroids[1]))
    ) {
      const arValues =
        analysis.attackMs < 14
          ? [clamp(curCar.ar - 2, 10, 31), curCar.ar, clamp(curCar.ar + 2, 10, 31), 31]
          : [clamp(curCar.ar - 3, 8, 28), curCar.ar, clamp(curCar.ar + 2, 8, 28)];
      await tryMainCarrierParam('ar', Array.from(new Set(arValues)));
    }
    await tryMainCarrierParam(
      'd1r',
      Array.from(new Set([0, clamp(curCar.d1r - 3, 0, 31), curCar.d1r, clamp(curCar.d1r + 3, 0, 31)]))
    );
    await tryMainCarrierParam(
      'd1l',
      Array.from(new Set([0, clamp(curCar.d1l - 2, 0, 14), curCar.d1l, clamp(curCar.d1l + 2, 0, 14)]))
    );

    if (usedEnvelopeKind === 'decay') {
      await tryMainCarrierParam(
        'd2r',
        Array.from(new Set([clamp(curCar.d2r - 2, 1, 24), curCar.d2r, clamp(curCar.d2r + 2, 1, 24)]))
      );
    } else {
      await tryMainCarrierParam(
        'rr',
        Array.from(new Set([clamp(curCar.rr - 2, 2, 14), curCar.rr, clamp(curCar.rr + 2, 2, 14)]))
      );
    }

    // 3. 最終的なキャリア最小 TL の正規化シフト (最大音量を TL=0 に揃える)
    const activeCarriers = carrierIndices.filter((cIdx) => current.ops[cIdx].tl < 100);
    if (activeCarriers.length > 0) {
      let minCarrierTl = 127;
      for (const cIdx of activeCarriers) {
        if (current.ops[cIdx].tl < minCarrierTl) {
          minCarrierTl = current.ops[cIdx].tl;
        }
      }
      if (minCarrierTl > 0) {
        for (const cIdx of activeCarriers) {
          current.ops[cIdx].tl = clamp(current.ops[cIdx].tl - minCarrierTl, 0, 127);
        }
      }
    }

    // リリース中に音色が変化しない制約を最終確定
    const finalCarrierRr = current.ops[baseCarIdx]?.rr ?? carrierEg.rr;
    enforceTimbrePreservingRelease(current, finalCarrierRr);
    bestRes = evaluateFull(current);

    const toneLabel = generateRetroToneName(current, analysis, usedEnvelopeKind, usedNames);
    current.name = toneLabel;

    const similarity = Math.max(
      0,
      Math.min(100, Math.round(Math.exp(-bestRes.totalLoss * 1.6) * 100))
    );

    refinedResults.push({
      tone: current,
      similarity,
      envelopeError: bestRes.envelopeError,
      spectralError: bestRes.spectralError,
      label: toneLabel,
    });
  }

  refinedResults.sort((a, b) => b.similarity - a.similarity);
  options?.onProgress?.(100, '推定完了');

  return {
    candidates: refinedResults,
    usedMidiNote: midiNote,
    usedEnvelopeKind,
    usedKeyOffMs,
  };
}
