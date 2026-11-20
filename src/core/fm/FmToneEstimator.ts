/**
 * WAV 解析結果から YM2151 (OPM) の FmToneData を推定するエンジン。
 *
 * マルチ解像度 STFT 聴感損失 (FmPerceptualLoss) と YM2151 厳密 EG モデル (Ym2151EgModel) に基づき、
 * 1. 全時間軸のキャリア EG フィッティング
 * 2. YM2151 の全表現力（並列2ペア、逆配置ブレス/打撃ノイズ、Horner フォルマント、
 *    対称デチューン・コーラス、加算ドローバー、直列複合変調、基音保護ベル、金属シマー）を網羅する物理シード生成
 * 3. 多段階の結合座標降下最適化 (Coupled Coordinate Descent)
 * によって高精度に音色を推定する。
 */

import { ReferenceClockHz, Ym2151 } from '../chips/fm/Ym2151';
import {
  FM_PITCH_UNIT,
  fmKcKfForPitch,
  fmToneDataToParameters,
  writeFmToneRegisters,
} from '../player/FmToneRegisters';
import {
  type PerceptualLossMetrics,
  type TargetPerceptualProfile,
  buildTargetPerceptualProfile,
  evaluatePerceptualLoss,
} from './FmPerceptualLoss';
import { type FmToneData, type OperatorParams, isOpCarrier } from './FmTone';
import { MR_HARMONIC_COUNT } from './SpectralFeatures';
import type { EnvelopeKind, WavAnalysisResult } from './WavToneAnalyzer';
import {
  type CarrierEgParams,
  computeKeyScaleRate,
  findAttackRateForMs,
  findDecayRateForDbAndMs,
  findReleaseRateForDbPerSec,
  fitCarrierEnvelopeModel,
  pitchValueForTargetHz,
} from './Ym2151EgModel';

export { findAttackRateForMs, findDecayRateForDbAndMs, findReleaseRateForDbPerSec };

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

const SCREEN_RENDER_MS = 260;
const FULL_RENDER_MS = 480;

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
 * 候補評価で Ym2151 インスタンスと作業バッファを再利用するための高速レンダラー。
 */
class ReusableOpmRenderer {
  private readonly ym: Ym2151;
  private readonly sampleRate: number;
  private readonly stereoBuf = new Int32Array(128 * 2);
  private outBuf = new Float32Array(0);

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.ym = new Ym2151(3_580_000);
    this.ym.setChipClock(ReferenceClockHz);
    this.ym.initialize(sampleRate);
  }

  render(
    tone: FmToneData,
    midiNoteOrHz: number,
    durationMs: number,
    keyOffMs: number,
    isTargetHz: boolean = true
  ): Float32Array {
    this.ym.reset();
    const ch = 0;
    const params = fmToneDataToParameters(tone);
    writeFmToneRegisters(params, ch, (reg, val) => this.ym.setReg(reg, val));

    const pitch = isTargetHz
      ? pitchValueForTargetHz(midiNoteOrHz)
      : (midiNoteOrHz - 60) * FM_PITCH_UNIT;
    const { kc, kf } = fmKcKfForPitch(pitch);
    this.ym.setReg(0x28 + ch, kc);
    this.ym.setReg(0x30 + ch, kf << 2);
    this.ym.setReg(0x08, 0x78 | ch);

    const totalSamples = Math.max(1, Math.floor((this.sampleRate * durationMs) / 1000));
    if (this.outBuf.length < totalSamples) {
      this.outBuf = new Float32Array(totalSamples);
    }
    const out = this.outBuf.subarray(0, totalSamples);
    const keyOffSample =
      keyOffMs > 0 && keyOffMs < durationMs
        ? Math.floor((this.sampleRate * keyOffMs) / 1000)
        : totalSamples + 1;

    const blockSize = 128;
    let keyOffSent = false;
    let pos = 0;

    while (pos < totalSamples) {
      if (!keyOffSent && pos >= keyOffSample) {
        this.ym.setReg(0x08, ch);
        keyOffSent = true;
      }
      const nextLimit = !keyOffSent && keyOffSample < totalSamples ? keyOffSample : totalSamples;
      const chunk = Math.min(blockSize, nextLimit - pos);
      if (chunk <= 0) {
        this.ym.setReg(0x08, ch);
        keyOffSent = true;
        continue;
      }
      this.stereoBuf.fill(0, 0, chunk * 2);
      this.ym.mix(this.stereoBuf, chunk);
      for (let i = 0; i < chunk; i++) {
        out[pos + i] = ((this.stereoBuf[i * 2] + this.stereoBuf[i * 2 + 1]) * 0.5) / 16384;
      }
      pos += chunk;
    }

    let peak = 0;
    for (let i = 0; i < totalSamples; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) peak = a;
    }
    if (peak > 1e-6) {
      const inv = 1 / peak;
      for (let i = 0; i < totalSamples; i++) out[i] *= inv;
    }
    return out;
  }
}

/**
 * 候補音色を Ym2151 でモノラル PCM としてレンダリングする（外部公開API）。
 */
export function renderCandidateOpm(
  tone: FmToneData,
  midiNoteOrHz: number,
  sampleRate: number,
  durationMs: number,
  keyOffMs: number,
  isTargetHz: boolean = false
): Float32Array {
  const renderer = new ReusableOpmRenderer(sampleRate);
  return new Float32Array(renderer.render(tone, midiNoteOrHz, durationMs, keyOffMs, isTargetHz));
}

/**
 * エンベロープ種別に応じたリリース・減衰制約を適用する。
 * - sustain モード: 発音中モジュレータ (d1l < 15) は D2R = 0 かつ RR <= 3 に固定し、
 *   キーオフ後のリリース中に音色が正弦波へ変化してしまう現象を防ぐ。
 * - decay モード: 減衰音は時間経過とともに倍音も自然に減衰する物理特性を持つため、
 *   モジュレータの D2R >= 0 を許容し、ブラス化（倍音の鳴りっぱなし）を防ぐ。
 */
function enforceReleaseConstraints(
  tone: FmToneData,
  carrierRr: number,
  envKind: EnvelopeKind
): void {
  for (let i = 0; i < 4; i++) {
    const op = tone.ops[i];
    if (isOpCarrier(tone.alg, i)) {
      if (op.tl < 120 && op.rr <= 0) {
        op.rr = clamp(carrierRr, 3, 14);
      }
      continue;
    }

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
      op.d1l = 15;
      op.d1r = Math.max(18, op.d1r);
      op.d2r = Math.max(18, op.d1r);
      op.rr = 12;
    } else if (envKind === 'sustain') {
      if (op.d1r === 0) {
        op.d1l = 0;
      }
      op.d2r = 0;
      op.rr = op.ar >= 28 ? 0 : clamp(Math.floor(carrierRr / 2) - 1, 1, 3);
    } else {
      // decay モード: 自然な倍音減衰 (D2R >= 0) を維持しつつ、リリース時の急変は抑える
      if (op.d1r === 0) {
        op.d1l = 0;
      }
      op.d2r = clamp(op.d2r, 0, 26);
      op.rr = clamp(op.rr, 0, Math.min(8, carrierRr));
    }
  }
}

/**
 * 2048点長窓倍音 dB プロファイルから ALG 7 (4キャリア加算合成) / ALG 6 候補群を生成する。
 */
function buildAdditiveAndOrganSeeds(
  analysis: WavAnalysisResult,
  carrierEg: CarrierEgParams,
  envKind: EnvelopeKind
): FmToneData[] {
  const harmDb = analysis.bodyHarmonicsDb ?? analysis.harmonicSegments[1];
  const peaks: { mul: number; val: number }[] = [];
  const count = Math.min(15, harmDb.length);
  for (let h = 1; h <= count; h++) {
    peaks.push({ mul: h, val: harmDb[h - 1] ?? 0 });
  }
  peaks.sort((a, b) => b.val - a.val);

  const topMuls = peaks
    .slice(0, 4)
    .filter((p, idx) => idx === 0 || p.val >= peaks[0].val * 0.25)
    .map((p) => p.mul);
  if (analysis.pitchConfidence >= 0.45 && !topMuls.includes(1)) {
    if (topMuls.length >= 4) topMuls[topMuls.length - 1] = 1;
    else topMuls.push(1);
  }
  while (topMuls.length < 4) {
    const nextMul = [1, 2, 3, 4].find((m) => !topMuls.includes(m)) ?? 1;
    topMuls.push(nextMul);
  }
  topMuls.sort((a, b) => a - b);

  const maxVal = Math.max(1e-5, ...topMuls.map((m) => harmDb[m - 1] ?? 0));
  const directTone = createEmptyTone(7, 0, 'ADDITIVE_DIRECT');
  for (let i = 0; i < 4; i++) {
    const mul = topMuls[i];
    const v = harmDb[mul - 1] ?? 0;
    // harmDb は 50dB スパン (0..1) なので dB 差から直接 TL (0.75dB/step) を逆算
    const dbBelowPeak = (maxVal - v) * 50;
    const isFund = mul === 1 && analysis.pitchConfidence >= 0.45;
    const tl =
      v < 0.08 && !isFund
        ? 127
        : clamp(Math.round(dbBelowPeak / 0.75), 0, isFund ? 20 : 48);
    directTone.ops[i] = { ...createSilentOp(), ...carrierEg, mul, tl };
  }

  const results: FmToneData[] = [directTone];

  const drawbarMuls: [number, number, number, number][] = analysis.hasSubHarmonic
    ? [
      [0, 1, 2, 4],
      [0, 1, 2, 3],
      [0, 1, 3, 6],
      [0, 1, 4, 8],
    ]
    : [
      [1, 2, 3, 4],
      [1, 2, 4, 8],
      [1, 2, 4, 6],
      [1, 3, 5, 7],
    ];

  for (const muls of drawbarMuls) {
    const cand = createEmptyTone(7, 0, 'ADDITIVE_DRAWBAR');
    const tls = analysis.hasSubHarmonic ? [6, 0, 8, 12] : [0, 8, 12, 16];
    for (let i = 0; i < 4; i++) {
      cand.ops[i] = { ...createSilentOp(), ...carrierEg, mul: muls[i], tl: tls[i] };
    }
    results.push(cand);
  }

  if (envKind === 'sustain') {
    const modAr = Math.min(31, carrierEg.ar + 2);
    const alg6Configs: {
      muls: [number, number, number, number];
      tls: [number, number, number, number];
      fb: number;
      modDecay: boolean;
    }[] = [
        { muls: [1, 1, 2, 4], tls: [28, 0, 8, 12], fb: 1, modDecay: false },
        { muls: [3, 1, 2, 4], tls: [24, 2, 8, 14], fb: 0, modDecay: true },
        { muls: [2, 1, 4, 8], tls: [26, 0, 10, 14], fb: 1, modDecay: false },
        { muls: [1, 1, 0, 4], tls: [30, 0, 8, 12], fb: 1, modDecay: false },
      ];
    for (const cfg of alg6Configs) {
      const cand = createEmptyTone(6, cfg.fb, 'ORGAN_ALG6');
      for (let i = 0; i < 4; i++) {
        cand.ops[i] =
          i === 0
            ? {
              ...createSilentOp(),
              ar: cfg.modDecay ? 31 : modAr,
              d1r: cfg.modDecay ? 18 : 0,
              d1l: cfg.modDecay ? 14 : 0,
              d2r: 0,
              rr: 0,
              mul: cfg.muls[0],
              tl: cfg.tls[0],
            }
            : { ...createSilentOp(), ...carrierEg, mul: cfg.muls[i], tl: cfg.tls[i] };
      }
      results.push(cand);
    }
  } else if ((harmDb[3] ?? 0) >= 0.25 && (harmDb[0] ?? 0) >= 0.45) {
    // マリンバ / ビブラフォン等の 1f + 4f バー共鳴 + 短い木質アタック
    for (const [m1Mul, m1Tl, m1D1r, c3Tl] of [
      [3, 24, 24, 12],
      [4, 28, 26, 10],
      [2, 26, 22, 14],
    ]) {
      const cand = createEmptyTone(6, 0, 'MALLET_BAR');
      cand.ops[0] = {
        ...createSilentOp(),
        tl: m1Tl,
        mul: m1Mul,
        ar: 31,
        d1r: m1D1r,
        d1l: 15,
        d2r: 22,
        rr: 12,
      };
      cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
      cand.ops[2] = {
        ...createSilentOp(),
        ...carrierEg,
        tl: c3Tl,
        mul: 4,
        d1r: Math.min(28, carrierEg.d1r + 3),
      };
      cand.ops[3] = { ...createSilentOp(), ...carrierEg, tl: 22, mul: 2, d1r: 24, d1l: 15 };
      results.push(cand);
    }
  }

  return results;
}

/**
 * エレピ・クラビ・チェレスタ向け ALG 6 金属 Tine シードを独立ファミリーとして生成する。
 * OP1(高MUL, 高速減衰) -> OP2(MUL=1 基音) + OP3(MUL=2) + OP4(MUL=3)
 */
function buildElectricPianoTineSeeds(
  analysis: WavAnalysisResult,
  carrierEg: CarrierEgParams
): FmToneData[] {
  const harmDb = analysis.bodyHarmonicsDb ?? analysis.harmonicSegments[1];
  const h1 = Math.max(1e-4, harmDb[0] ?? 1);
  const h2Tl = clamp(Math.round(((h1 - (harmDb[1] ?? 0)) * 50) / 0.75), 6, 48);
  const hasStrongH5 = (harmDb[4] ?? 0) >= 0.45 && (harmDb[4] ?? 0) > (harmDb[2] ?? 0);
  const upperCarMuls = hasStrongH5 ? [3, 5] : [3];
  const results: FmToneData[] = [];

  for (const upperMul of upperCarMuls) {
    const upperTl = clamp(Math.round(((h1 - (harmDb[upperMul - 1] ?? 0)) * 50) / 0.75), 10, 56);

    // (A) Rhodes / 暖色打鍵アタック系 (控えめ TL で基音凹みや折り返しを防止)
    for (const tineMul of [3, 4, 5, 7]) {
      for (const tineTl of [28, 36, 44]) {
        for (const tineD1r of [22, 26]) {
          const cand = createEmptyTone(6, 0, 'EP_TINE_ALG6');
          cand.ops[0] = {
            ...createSilentOp(),
            tl: tineTl,
            mul: tineMul,
            ar: 31,
            d1r: tineD1r,
            d1l: 15,
            d2r: 24,
            rr: 12,
          };
          cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
          cand.ops[2] = {
            ...createSilentOp(),
            ...carrierEg,
            tl: h2Tl,
            mul: 2,
            d1r: clamp(carrierEg.d1r + 4, 6, 28),
          };
          cand.ops[3] = {
            ...createSilentOp(),
            ...carrierEg,
            tl: upperTl,
            mul: upperMul,
            d1r: clamp(carrierEg.d1r + 6, 8, 28),
          };
          results.push(cand);
        }
      }
    }

    // (B) DX7 金属ティネ系 (ALG 6)
    for (const fb of [0, 1, 2]) {
      for (const tineMul of [11, 12, 14]) {
        for (const tineTl of [26, 34, 42]) {
          for (const tineD1r of [18, 22]) {
            const cand = createEmptyTone(6, fb, 'EP_TINE_ALG6');
            cand.ops[0] = {
              ...createSilentOp(),
              tl: tineTl,
              mul: tineMul,
              ar: 31,
              d1r: tineD1r,
              d1l: 15,
              d2r: 24,
              rr: 12,
            };
            cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
            cand.ops[2] = { ...createSilentOp(), ...carrierEg, tl: h2Tl, mul: 2 };
            cand.ops[3] = {
              ...createSilentOp(),
              ...carrierEg,
              tl: upperTl,
              mul: upperMul,
              d1r: clamp(carrierEg.d1r + 3, 6, 28),
            };
            results.push(cand);
          }
        }
      }
    }
  }

  // (C) DX7 / エレグラ 2-Pair 金属ティネ系 (ALG 4: OP1->OP2 ティネ+基音, OP3->OP4 温かみボディ倍音)
  for (const fb of [0, 1, 2]) {
    for (const tineMul of [7, 11, 12, 14]) {
      for (const tineTl of [26, 34]) {
        for (const bodyModMul of [1, 2]) {
          for (const bodyCarMul of [2, 3]) {
            const cand = createEmptyTone(4, fb, 'EP_TINE_ALG4');
            cand.ops[0] = {
              ...createSilentOp(),
              tl: tineTl,
              mul: tineMul,
              ar: 31,
              d1r: 20,
              d1l: 15,
              d2r: 24,
              rr: 12,
            };
            cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
            cand.ops[2] = {
              ...createSilentOp(),
              tl: 22,
              mul: bodyModMul,
              ar: 31,
              d1r: 12,
              d1l: 8,
              d2r: 16,
              rr: 6,
            };
            cand.ops[3] = {
              ...createSilentOp(),
              ...carrierEg,
              tl: 3,
              mul: bodyCarMul,
              d1r: clamp(carrierEg.d1r + 2, 6, 28),
            };
            results.push(cand);
          }
        }
      }
    }
  }

  return results;
}

/**
 * 息の漏れノイズ (Pan Flute / Shakuhachi / Blown Bottle / Flute) や
 * 硬い打撃クリック (Piano / Marimba) を本体を一切ブラス化させずに合成するための
 * 逆配置 ALG 4 候補群:
 *   OP1[FB=6..7] -> OP2 = ノイズ / ブレス / 打撃専用系統 (控えめ TL)
 *   OP3 -> OP4          = FB=0 の澄んだ主音系統
 */
function buildNoisePlusToneSeeds(
  analysis: WavAnalysisResult,
  carrierEg: CarrierEgParams,
  envKind: EnvelopeKind,
  ksr: number
): FmToneData[] {
  const results: FmToneData[] = [];
  const modAr = envKind === 'sustain' ? clamp(carrierEg.ar, 10, 31) : 31;
  const transientD1r = findDecayRateForDbAndMs(
    18,
    Math.max(10, analysis.attackHarmonicDurationMs ?? 30),
    ksr,
    14,
    31
  );

  // (1) ブレスノイズ (持続音・木管・尺八・ボトル): 息漏れノイズを OP1[FB=7]->OP2 で生成
  if (envKind === 'sustain' && analysis.pitchConfidence >= 0.4) {
    const breathConfigs: {
      nMul1: number;
      nMul2: number;
      nTl: number;
      nDecay: boolean;
      bodyModMul: number;
      bodyModTl: number;
    }[] = [
        { nMul1: 13, nMul2: 9, nTl: 28, nDecay: false, bodyModMul: 1, bodyModTl: 46 },
        { nMul1: 15, nMul2: 11, nTl: 22, nDecay: false, bodyModMul: 1, bodyModTl: 38 },
        { nMul1: 11, nMul2: 7, nTl: 34, nDecay: false, bodyModMul: 2, bodyModTl: 42 },
        { nMul1: 14, nMul2: 10, nTl: 18, nDecay: true, bodyModMul: 1, bodyModTl: 48 },
        { nMul1: 13, nMul2: 8, nTl: 20, nDecay: true, bodyModMul: 2, bodyModTl: 36 },
        { nMul1: 15, nMul2: 13, nTl: 24, nDecay: false, bodyModMul: 1, bodyModTl: 127 },
        { nMul1: 11, nMul2: 5, nTl: 30, nDecay: true, bodyModMul: 1, bodyModTl: 127 },
      ];
    for (const cfg of breathConfigs) {
      const cand = createEmptyTone(4, 7, 'BREATH_TONE');
      cand.ops[0] = {
        ...createSilentOp(),
        tl: 4,
        mul: cfg.nMul1,
        dt1: 3,
        dt2: 2,
        ar: modAr,
        d1r: cfg.nDecay ? transientD1r : 0,
        d1l: cfg.nDecay ? 10 : 0,
        d2r: 0,
        rr: 0,
      };
      cand.ops[1] = {
        ...createSilentOp(),
        ...carrierEg,
        tl: cfg.nTl,
        mul: cfg.nMul2,
        dt1: 5,
        dt2: 1,
        d1r: cfg.nDecay ? transientD1r : carrierEg.d1r,
        d1l: cfg.nDecay ? 12 : carrierEg.d1l,
      };
      cand.ops[2] = {
        ...createSilentOp(),
        tl: cfg.bodyModTl,
        mul: cfg.bodyModMul,
        ar: modAr,
        d1r: 0,
        d1l: 0,
        d2r: 0,
        rr: 0,
      };
      cand.ops[3] = {
        ...createSilentOp(),
        ...carrierEg,
        tl: 0,
        mul: 1,
      };
      results.push(cand);
    }
  }

  // (2) 打撃クリック (減衰音: ピアノ・マリンバ・ビブラフォン・撥弦):
  //     OP1[FB=5..7]->OP2 で 0..12ms の硬い打撃インパルスを作り、OP3->OP4 を澄んだ本体にする
  if (envKind === 'decay') {
    const clickConfigs: {
      fb: number;
      nMul1: number;
      nMul2: number;
      nTl: number;
      nD1r: number;
      bodyModMul: number;
      bodyModTl: number;
      bodyModD1r: number;
      bodyModD2r: number;
    }[] = [
        { fb: 6, nMul1: 5, nMul2: 3, nTl: 14, nD1r: 28, bodyModMul: 1, bodyModTl: 26, bodyModD1r: 14, bodyModD2r: 10 },
        { fb: 7, nMul1: 9, nMul2: 4, nTl: 18, nD1r: 30, bodyModMul: 1, bodyModTl: 28, bodyModD1r: 12, bodyModD2r: 8 },
        { fb: 5, nMul1: 4, nMul2: 2, nTl: 12, nD1r: 26, bodyModMul: 2, bodyModTl: 28, bodyModD1r: 15, bodyModD2r: 10 },
        { fb: 6, nMul1: 7, nMul2: 3, nTl: 16, nD1r: 29, bodyModMul: 3, bodyModTl: 34, bodyModD1r: 18, bodyModD2r: 12 },
        { fb: 5, nMul1: 3, nMul2: 1, nTl: 10, nD1r: 25, bodyModMul: 1, bodyModTl: 32, bodyModD1r: 12, bodyModD2r: 8 },
      ];
    const isCleanPitchedDecay =
      analysis.pitchConfidence >= 0.65 && (analysis.breathNoiseRatio ?? 0) < 0.25;
    for (const cfg of clickConfigs) {
      const cand = createEmptyTone(
        4,
        isCleanPitchedDecay ? Math.min(cfg.fb, 5) : cfg.fb,
        'CLICK_BODY'
      );
      cand.ops[0] = {
        ...createSilentOp(),
        tl: 12,
        mul: cfg.nMul1,
        ar: 31,
        d1r: cfg.nD1r,
        d1l: 15,
        d2r: 24,
        rr: 12,
      };
      cand.ops[1] = {
        ...createSilentOp(),
        ...carrierEg,
        tl: isCleanPitchedDecay ? Math.max(18, cfg.nTl) : cfg.nTl,
        mul: cfg.nMul2,
        ar: 31,
        d1r: Math.max(carrierEg.d1r, cfg.nD1r - 2),
        d1l: isCleanPitchedDecay ? 15 : 14,
        d2r: isCleanPitchedDecay ? 24 : carrierEg.d2r,
      };
      cand.ops[2] = {
        ...createSilentOp(),
        tl: cfg.bodyModTl,
        mul: cfg.bodyModMul,
        ar: 31,
        d1r: cfg.bodyModD1r,
        d1l: 6,
        d2r: cfg.bodyModD2r,
        rr: 4,
      };
      cand.ops[3] = {
        ...createSilentOp(),
        ...carrierEg,
        tl: 0,
        mul: 1,
      };
      results.push(cand);
    }
  }

  return results;
}

/**
 * スネアドラム・ハイハット・金属シンバル (Crash / Splash) 向けの非整数倍音・金属シマー候補群。
 * 金属シンバル向けに FB=2..5 + 互いに素な高 MUL + DT2 の離散金属シマーを充実させる。
 */
function buildPercussionAndMetalSeeds(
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

  // 1. スネア (OP1[FB=7]->OP2 ワイヤーノイズ + OP3->OP4 胴鳴り)
  for (const [m1, m2, m3, m4] of [
    [13, 9, 2, 1],
    [15, 11, 1, 1],
    [14, 7, 3, 1],
  ] as const) {
    for (const [wireTl, headTl] of [
      [0, 6],
      [6, 0],
      [4, 12],
    ]) {
      const cand = createEmptyTone(4, 7, 'PERC_SNARE');
      cand.ops[0] = { ...createSilentOp(), tl: 0, mul: m1, dt1: 5, dt2: 3, ar: 31, d1r: 0, d1l: 0, d2r: 0, rr: 0 };
      cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: wireTl, mul: m2, dt1: 3, dt2: 2, ar: 31 };
      cand.ops[2] = { ...createSilentOp(), tl: 14, mul: m3, ar: 31, d1r: transientD1r, d1l: 15, d2r: 18, rr: 12 };
      cand.ops[3] = { ...createSilentOp(), ...carrierEg, tl: headTl, mul: m4, ar: 31 };
      results.push(cand);
    }
  }

  // 2. ハイハット・シンバル:
  //    「チン」という単音ベル化を防ぎ、YM2151 特有の「シャン／シャーン」高密度ノイズ寄り金属音を作るため、
  //    ALG 0 / 1 / 2 のフルドライブ多段カスケード変調 (FB=7, OP1.TL=0..2, 深いモジュレータ TL=0..6, DT2=1..3) と
  //    OP1[FB=7, TL=0]->OP2[TL=0] を主役にした高域重視 ALG 4 をピッチ適応 MUL で網羅する
  const isHighBase = analysis.f0Hz >= 280;
  const cymbalPresets: {
    alg: number;
    fb: number;
    muls: [number, number, number, number];
    dt2s: [number, number, number, number];
    tls: [number, number, number, number];
    name: string;
  }[] = isHighBase
      ? [
        // 高域キャリア集中 ALG 5 / ALG 0 フルドライブカオス (低中域へノイズが漏れず極上の高域「シャーン！」)
        { alg: 5, fb: 7, muls: [13, 9, 11, 15], dt2s: [3, 2, 1, 3], tls: [0, 4, 0, 2], name: 'PERC_CYMBAL' },
        { alg: 5, fb: 7, muls: [14, 7, 11, 15], dt2s: [3, 2, 1, 3], tls: [4, 4, 0, 2], name: 'PERC_CYMBAL' },
        { alg: 5, fb: 7, muls: [11, 5, 9, 13], dt2s: [3, 2, 1, 3], tls: [2, 2, 0, 4], name: 'PERC_CYMBAL' },
        { alg: 0, fb: 7, muls: [15, 13, 11, 14], dt2s: [3, 2, 1, 3], tls: [0, 4, 6, 0], name: 'PERC_CYMBAL' },
        { alg: 0, fb: 7, muls: [13, 9, 7, 11], dt2s: [3, 2, 1, 3], tls: [0, 2, 4, 0], name: 'PERC_CYMBAL' },
        { alg: 1, fb: 7, muls: [13, 9, 11, 7], dt2s: [3, 2, 3, 1], tls: [0, 4, 4, 0], name: 'PERC_CYMBAL' },
        { alg: 2, fb: 7, muls: [13, 9, 11, 7], dt2s: [3, 2, 1, 3], tls: [0, 4, 6, 0], name: 'PERC_CYMBAL' },
        { alg: 4, fb: 7, muls: [13, 9, 11, 7], dt2s: [3, 2, 3, 1], tls: [0, 0, 4, 8], name: 'PERC_CYMBAL' },
        // 離散金属シマー (Ride Bell / トライアングル寄り)
        { alg: 4, fb: 4, muls: [11, 5, 7, 3], dt2s: [3, 2, 1, 3], tls: [12, 0, 12, 4], name: 'PERC_METAL' },
        { alg: 5, fb: 5, muls: [5, 3, 7, 11], dt2s: [3, 2, 1, 3], tls: [10, 2, 0, 4], name: 'PERC_METAL' },
      ]
      : [
        // 高域キャリア集中 ALG 5 / ALG 0 フルドライブカオス (Closed / Pedal Hi-Hat の「シャン！」)
        { alg: 5, fb: 7, muls: [15, 9, 11, 13], dt2s: [3, 2, 1, 3], tls: [0, 4, 0, 2], name: 'PERC_CYMBAL' },
        { alg: 5, fb: 7, muls: [14, 11, 13, 15], dt2s: [3, 2, 1, 3], tls: [2, 2, 0, 4], name: 'PERC_CYMBAL' },
        { alg: 0, fb: 7, muls: [15, 13, 11, 14], dt2s: [3, 2, 3, 2], tls: [0, 2, 4, 0], name: 'PERC_CYMBAL' },
        { alg: 0, fb: 7, muls: [14, 11, 9, 13], dt2s: [2, 3, 1, 3], tls: [0, 4, 6, 0], name: 'PERC_CYMBAL' },
        { alg: 1, fb: 7, muls: [15, 11, 13, 9], dt2s: [3, 2, 1, 3], tls: [0, 4, 4, 0], name: 'PERC_CYMBAL' },
        { alg: 2, fb: 7, muls: [15, 11, 13, 9], dt2s: [3, 2, 3, 1], tls: [0, 4, 6, 0], name: 'PERC_CYMBAL' },
        { alg: 4, fb: 7, muls: [15, 11, 14, 9], dt2s: [3, 2, 3, 1], tls: [0, 0, 4, 8], name: 'PERC_CYMBAL' },
        // 離散金属シマー
        { alg: 4, fb: 4, muls: [15, 11, 13, 7], dt2s: [3, 2, 1, 3], tls: [12, 0, 12, 4], name: 'PERC_METAL' },
        { alg: 5, fb: 5, muls: [13, 9, 11, 15], dt2s: [3, 2, 1, 3], tls: [10, 2, 0, 4], name: 'PERC_METAL' },
      ];

  for (const p of cymbalPresets) {
    const cand = createEmptyTone(p.alg, p.fb, p.name);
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
    tone.fb >= 5 &&
    tone.ops.some((op) => op.dt2 >= 2 && op.mul >= 7) &&
    (analysis.inharmonicity >= 0.25 || analysis.pitchConfidence < 0.55);

  let pool: string[];
  if (isNoisePerc) {
    pool = ['METAL CLASH', 'SNAP SNARE', 'CHROME HAT', 'CYBER PERC', 'NOISE BURST'];
  } else if (isLow) {
    pool = ['SOLID PULSE', 'DEEP DRIVE', 'SUB PLUCK', 'IRON BASS', 'HEAVY THUMP'];
  } else if (
    analysis.inharmonicity > 0.2 ||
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
 * 2つの音色がほぼ同じ構造（アルゴリズム・アクティブオペレータ構成）か判定するためのシグネチャ。
 */
function topologySignature(tone: FmToneData): string {
  const activeOps = tone.ops
    .map((o, i) => (o.tl < 105 ? `${i}:${o.mul}:${o.dt2 > 0 ? 1 : 0}` : `${i}:off`))
    .join(',');
  return `A${tone.alg}|${activeOps}`;
}

/**
 * WAV 解析結果から YM2151 (OPM) 音色候補を高精度に推定する。
 */
export async function estimateFmToneFromAnalysis(
  analysis: WavAnalysisResult,
  options?: EstimateFmToneOptions
): Promise<FmToneEstimateResult> {
  const envelopeMode = options?.envelopeMode ?? 'auto';
  const usedEnvelopeKind: EnvelopeKind =
    envelopeMode === 'auto' ? analysis.detectedEnvelopeKind : envelopeMode;
  const fullDurationMs = options?.renderDurationMs ?? FULL_RENDER_MS;
  const screenDurationMs = Math.min(SCREEN_RENDER_MS, fullDurationMs);
  const usedKeyOffMs =
    usedEnvelopeKind === 'sustain'
      ? Math.max(60, Math.min(fullDurationMs - 20, options?.keyOffMs ?? analysis.suggestedKeyOffMs))
      : fullDurationMs + 40;
  const screenKeyOffMs =
    usedEnvelopeKind === 'sustain'
      ? Math.min(usedKeyOffMs, screenDurationMs + 20)
      : screenDurationMs + 40;

  const midiNote = analysis.detectedMidiNote;
  const targetHz = analysis.f0Hz;
  const ksr = computeKeyScaleRate(targetHz, 0);
  const yieldEvery = options?.yieldEveryEvaluations ?? 16;
  const signal = options?.signal;

  const isLowFreq = targetHz < 145;
  const transientDurationMs = analysis.attackHarmonicDurationMs ?? 35;
  const chorusDepth = analysis.chorusModulationDepth ?? 0;

  // ターゲットのマルチ解像度 STFT プロファイルを事前構築
  const screenProfile: TargetPerceptualProfile = buildTargetPerceptualProfile(
    analysis,
    screenDurationMs
  );
  const fullProfile: TargetPerceptualProfile = buildTargetPerceptualProfile(
    analysis,
    fullDurationMs
  );
  // 整数倍音ボディのピアノ・エレグラへの DT2 誤爆を防止しつつ、ベル・金属打楽器のみ許可
  const allowDt2 =
    !isLowFreq &&
    (fullProfile.signature.bodyInharmonicity >= 0.22 ||
      (analysis.pitchConfidence < 0.65 && analysis.inharmonicity >= 0.16));
  // チェンバロ等の高倍音リッチ減衰音 (4..10倍音平均 >= 0.56) は並列 ALG4 に限り FB<=5 を解放する
  let upperBodyHarmSum = 0;
  for (let i = 3; i < 10; i++) {
    upperBodyHarmSum += fullProfile.signature.bodyHarmonicsDb[i] ?? 0;
  }
  const upperBodyHarmMean = upperBodyHarmSum / 7;
  const isRichHarmonicDecay =
    usedEnvelopeKind === 'decay' && !fullProfile.isPercussive && upperBodyHarmMean >= 0.56;
  const renderer = new ReusableOpmRenderer(analysis.sampleRate);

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
  // Phase 1: YM2151 厳密 EG モデルによるキャリア音量エンベロープフィッティング
  // =========================================================================
  options?.onProgress?.(6, 'Phase 1: YM2151 厳密 EG モデルで音量エンベロープを解析中...');
  const isBrightAttackDecay =
    usedEnvelopeKind === 'decay' &&
    analysis.spectralCentroidsHz[0] > analysis.spectralCentroidsHz[1] * 1.15;
  const isGenuineBrassSwell =
    usedEnvelopeKind === 'sustain' &&
    (analysis.harmonicSwellMs ?? 0) >= 25 &&
    analysis.spectralCentroidsHz[0] < analysis.spectralCentroidsHz[1] * 0.85;
  const carrierEg = fitCarrierEnvelopeModel(
    analysis.envelope,
    analysis.frameDurationMs,
    analysis.attackMs,
    analysis.releaseDecayDbPerSec ?? 30,
    usedEnvelopeKind,
    usedKeyOffMs,
    targetHz,
    analysis.attackTransientStrength ?? 0.2,
    isBrightAttackDecay
  );

  const evaluateScreen = (tone: FmToneData): PerceptualLossMetrics => {
    enforceReleaseConstraints(tone, carrierEg.rr, usedEnvelopeKind);
    const pcm = renderer.render(tone, targetHz, screenDurationMs, screenKeyOffMs, true);
    return evaluatePerceptualLoss(pcm, screenProfile);
  };

  const evaluateFull = (tone: FmToneData): PerceptualLossMetrics => {
    enforceReleaseConstraints(tone, carrierEg.rr, usedEnvelopeKind);
    const pcm = renderer.render(tone, targetHz, fullDurationMs, usedKeyOffMs, true);
    return evaluatePerceptualLoss(pcm, fullProfile);
  };

  // =========================================================================
  // Phase 2: 2-OP 基本骨格のマルチ解像度 STFT スクリーニング
  // =========================================================================
  options?.onProgress?.(16, 'Phase 2: 基本倍音骨格をマルチ解像度 STFT で探索中...');

  const maxModMul = isLowFreq ? 8 : 14;
  const mulGrid: number[] = [];
  for (let m = 1; m <= maxModMul; m++) mulGrid.push(m);
  const tlGrid = [14, 20, 26, 33, 42, 54, 127];
  // 減衰音 (ピアノ・鍵盤・撥弦等) の本体では FB=0..3 に抑えてブラス化を構造的に防止する
  const fbGrid = usedEnvelopeKind === 'decay' ? [0, 1, 2, 3] : [0, 2, 4, 5];
  // ソフトアタック・スウェル音色（真のブラススウェルのみ）ではモジュレータ AR を遅らせて開く。
  // リード・オルガン・アコーディオン等ではモジュレータ AR >= carrier.ar + 2 を保ちブラス化を防ぐ。
  const baseModAr =
    usedEnvelopeKind === 'sustain'
      ? isGenuineBrassSwell
        ? clamp(carrierEg.ar, 8, 26)
        : Math.min(31, Math.max(22, carrierEg.ar + 4))
      : 31;
  // 減衰音ではモジュレータにも初期から自然な倍音減衰を付ける候補と打鍵減衰候補を比較
  const baseModD2r = usedEnvelopeKind === 'decay' ? clamp(Math.round(carrierEg.d2r * 1.1), 4, 18) : 0;

  const base2OpPool: { tone: FmToneData; loss: number }[] = [];

  for (const mul of mulGrid) {
    for (const tl of tlGrid) {
      if (tl === 127 && mul > 1) continue;
      if (mul >= 6 && tl < 18) continue;
      const fbs = tl === 127 ? [0] : fbGrid;
      for (const fb of fbs) {
        if (fb >= 5 && tl < 20) continue;
        const cand = createEmptyTone(4, fb, 'BODY_2OP');
        cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
        cand.ops[0] = {
          ...createSilentOp(),
          tl,
          mul,
          ar: baseModAr,
          d1r: 0,
          d1l: 0,
          d2r: baseModD2r,
          rr: 0,
        };
        const m = evaluateScreen(cand);
        base2OpPool.push({ tone: cand, loss: m.totalLoss });
        await maybeYield();

        // 減衰音 (ピアノ・ハープシコード等) 向けに打鍵直後に倍音がスッと引っ込む鍵盤型モジュレータも直接探索
        if (usedEnvelopeKind === 'decay' && mul <= 3 && tl <= 33 && fb <= 3) {
          const keyCand = cloneTone(cand, 'BODY_2OP_KEY');
          keyCand.ops[0].d1r = 18;
          keyCand.ops[0].d1l = 6;
          keyCand.ops[0].d2r = Math.max(10, baseModD2r);
          const km = evaluateScreen(keyCand);
          base2OpPool.push({ tone: keyCand, loss: km.totalLoss });
          await maybeYield();
        }
      }
    }
  }

  base2OpPool.sort((a, b) => a.loss - b.loss);

  // MUL の多様性を保ちつつ上位 4 骨格を選出
  const top2OpBodies: { tone: FmToneData; loss: number }[] = [];
  const seenMuls = new Set<number>();
  for (const item of base2OpPool) {
    const key = item.tone.ops[0].tl >= 100 ? 0 : item.tone.ops[0].mul;
    if (!seenMuls.has(key) || top2OpBodies.length < 2) {
      seenMuls.add(key);
      top2OpBodies.push(item);
      if (top2OpBodies.length >= 4) break;
    }
  }

  // =========================================================================
  // Phase 3: 多様な YM2151 物理トポロジー群の展開とスクリーニング
  // =========================================================================
  options?.onProgress?.(36, 'Phase 3: 4-OP 物理トポロジー候補を展開・評価中...');

  const candidatePool: { tone: FmToneData; metrics: PerceptualLossMetrics; family: string }[] = [];
  const pushCandidate = (tone: FmToneData, metrics: PerceptualLossMetrics, family: string) => {
    candidatePool.push({ tone, metrics, family });
  };

  for (const item of top2OpBodies.slice(0, 3)) {
    pushCandidate(cloneTone(item.tone), evaluateScreen(item.tone), '2OP');
  }

  const primary2Op = top2OpBodies[0].tone;

  // --- Family B: ALG 4 並列 2ペア (本体 + アタック専用 / 高次倍音ペア) ---
  {
    const transientD1r = findDecayRateForDbAndMs(18, Math.max(10, transientDurationMs), ksr, 18, 31);
    const atkModMuls = isLowFreq ? [2, 3, 4, 6] : [2, 3, 4, 7, 11, 14];
    const atkCarMuls = usedEnvelopeKind === 'decay' ? [1, 2, 3, 4] : [1, 2, 3];
    const atkD1rCands = usedEnvelopeKind === 'decay' ? [transientD1r, 27] : [transientD1r];

    let bestPair2: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const m2Mul of atkModMuls) {
      for (const c2Mul of atkCarMuls) {
        if (c2Mul > 1 && m2Mul > 6) continue;
        const c2Tls = c2Mul >= 2 ? [6, 12, 20] : [4, 12, 20];
        for (const c2Tl of c2Tls) {
          for (const m2Tl of [12, 22]) {
            for (const d1r of atkD1rCands) {
              const cand = cloneTone(primary2Op, 'ALG4_PAIR2');
              cand.alg = 4;
              // 減衰音で本体がブラス化しないよう、ペア2追加時は本体 FB を穏やかにする候補も評価
              if (usedEnvelopeKind === 'decay' && cand.fb >= 5) {
                cand.fb = 2;
              }
              cand.ops[2] = {
                ...createSilentOp(),
                tl: m2Tl,
                mul: m2Mul,
                ar: usedEnvelopeKind === 'sustain' ? baseModAr : 31,
                d1r: Math.max(18, d1r),
                d1l: 15,
                d2r: 20,
                rr: 12,
              };
              cand.ops[3] = {
                ...createSilentOp(),
                ...carrierEg,
                tl: c2Tl,
                mul: c2Mul,
                d1r: c2Mul >= 2 ? Math.max(carrierEg.d1r + 2, clamp(d1r - 2, 18, 30)) : Math.max(carrierEg.d1r, clamp(d1r - 2, 10, 30)),
                d1l: Math.max(carrierEg.d1l, 12),
              };
              const m = evaluateScreen(cand);
              if (!bestPair2 || m.totalLoss < bestPair2.metrics.totalLoss) {
                bestPair2 = { tone: cand, metrics: m };
              }
              await maybeYield();
            }
          }
        }
      }
    }
    if (bestPair2) {
      pushCandidate(bestPair2.tone, bestPair2.metrics, 'ALG4_ATTACK');
    }

    // 鍵盤楽器・撥弦ギター王道シード (ピアノ / エレグラ / ホンキートンク / チェンバロ / ナイロンギター):
    // ペア1 (OP1->OP2) は穏やかな変調指数 (TL=26..36, FB=0..2, 速い倍音減衰) で太い低音ボディを作り、
    // ペア2 (OP3->OP4) でハンマー打撃・スチール弦・高次倍音を加える
    if (usedEnvelopeKind === 'decay' && !isLowFreq && !fullProfile.isPercussive) {
      const kbD2r = clamp(carrierEg.d2r + 5, 12, 22);
      const kbConfigs: {
        fb: number;
        m1Tl: number;
        m1D1r: number;
        m1D1l: number;
        m2Mul: number;
        m2Tl: number;
        m2D1r: number;
        m2D1l: number;
        c2Mul: number;
        c2Tl: number;
        c2D1r: number;
        c2D1l: number;
        dt: boolean;
      }[] = [
        // アコースティックピアノ (太い 1:1 ボディ + 明確な硬質ハンマーアタック)
        { fb: 1, m1Tl: 28, m1D1r: 16, m1D1l: 5, m2Mul: 4, m2Tl: 16, m2D1r: 27, m2D1l: 15, c2Mul: 2, c2Tl: 8, c2D1r: 24, c2D1l: 13, dt: true },
        { fb: 2, m1Tl: 30, m1D1r: 14, m1D1l: 4, m2Mul: 5, m2Tl: 14, m2D1r: 28, m2D1l: 15, c2Mul: 1, c2Tl: 6, c2D1r: 25, c2D1l: 13, dt: true },
        { fb: 0, m1Tl: 26, m1D1r: 18, m1D1l: 6, m2Mul: 6, m2Tl: 18, m2D1r: 29, m2D1l: 15, c2Mul: 3, c2Tl: 10, c2D1r: 24, c2D1l: 13, dt: true },
        { fb: 1, m1Tl: 34, m1D1r: 12, m1D1l: 4, m2Mul: 7, m2Tl: 14, m2D1r: 28, m2D1l: 15, c2Mul: 2, c2Tl: 6, c2D1r: 26, c2D1l: 14, dt: false },
        // ブライトピアノ / エレグラ (太い低音 1:1 ボディ + 2倍音/3倍音弦ブライトペア)
        { fb: 1, m1Tl: 28, m1D1r: 14, m1D1l: 5, m2Mul: 2, m2Tl: 22, m2D1r: 22, m2D1l: 15, c2Mul: 2, c2Tl: 8, c2D1r: 20, c2D1l: 12, dt: true },
        { fb: 2, m1Tl: 32, m1D1r: 16, m1D1l: 6, m2Mul: 3, m2Tl: 20, m2D1r: 22, m2D1l: 15, c2Mul: 3, c2Tl: 10, c2D1r: 22, c2D1l: 13, dt: true },
        // ナイロンギター / 撥弦 (クリーン 1:1 ボディ + 2..4x プラックペア)
        { fb: 0, m1Tl: 34, m1D1r: 18, m1D1l: 6, m2Mul: 2, m2Tl: 24, m2D1r: 24, m2D1l: 15, c2Mul: 1, c2Tl: 8, c2D1r: 20, c2D1l: 12, dt: false },
        { fb: 1, m1Tl: 34, m1D1r: 18, m1D1l: 6, m2Mul: 4, m2Tl: 24, m2D1r: 24, m2D1l: 15, c2Mul: 4, c2Tl: 12, c2D1r: 22, c2D1l: 13, dt: false },
        // チェンバロ / 撥弦 (1:1 + 3倍音キャリア控えめ変調で 1f..4f 充実・高次暴走なし)
        { fb: 1, m1Tl: 28, m1D1r: 12, m1D1l: 3, m2Mul: 1, m2Tl: 32, m2D1r: 14, m2D1l: 4, c2Mul: 3, c2Tl: 8, c2D1r: carrierEg.d1r, c2D1l: carrierEg.d1l, dt: false },
        { fb: 2, m1Tl: 30, m1D1r: 10, m1D1l: 3, m2Mul: 2, m2Tl: 34, m2D1r: 14, m2D1l: 5, c2Mul: 2, c2Tl: 6, c2D1r: carrierEg.d1r, c2D1l: carrierEg.d1l, dt: false },
        // ホンキートンク / ハードハンマーピアノ系 (瞬間高次ハンマー打撃 + 太い基音/2倍音ボディ)
        { fb: 1, m1Tl: 28, m1D1r: 18, m1D1l: 6, m2Mul: 8, m2Tl: 12, m2D1r: 28, m2D1l: 15, c2Mul: 1, c2Tl: 4, c2D1r: 26, c2D1l: 14, dt: true },
        { fb: 1, m1Tl: 30, m1D1r: 16, m1D1l: 6, m2Mul: 9, m2Tl: 14, m2D1r: 27, m2D1l: 15, c2Mul: 2, c2Tl: 6, c2D1r: 25, c2D1l: 14, dt: true },
        { fb: 2, m1Tl: 26, m1D1r: 16, m1D1l: 5, m2Mul: 12, m2Tl: 14, m2D1r: 24, m2D1l: 15, c2Mul: 1, c2Tl: 4, c2D1r: 24, c2D1l: 13, dt: true },
        // クリーンチェンバロ撥弦系 (FB=2..3 で歪み・ノイズなし)
        { fb: 2, m1Tl: 24, m1D1r: 14, m1D1l: 4, m2Mul: 3, m2Tl: 24, m2D1r: 20, m2D1l: 12, c2Mul: 2, c2Tl: 6, c2D1r: Math.min(31, carrierEg.d1r + 2), c2D1l: Math.max(carrierEg.d1l, 6), dt: false },
        { fb: 3, m1Tl: 24, m1D1r: 12, m1D1l: 3, m2Mul: 2, m2Tl: 24, m2D1r: 18, m2D1l: 10, c2Mul: 3, c2Tl: 6, c2D1r: Math.min(31, carrierEg.d1r + 2), c2D1l: Math.max(carrierEg.d1l, 6), dt: false },
      ];
      if (isRichHarmonicDecay) {
        kbConfigs.push(
          { fb: 5, m1Tl: 12, m1D1r: 10, m1D1l: 4, m2Mul: 1, m2Tl: 16, m2D1r: 14, m2D1l: 6, c2Mul: 2, c2Tl: 3, c2D1r: carrierEg.d1r, c2D1l: carrierEg.d1l, dt: false },
          { fb: 5, m1Tl: 14, m1D1r: 12, m1D1l: 4, m2Mul: 2, m2Tl: 16, m2D1r: 14, m2D1l: 6, c2Mul: 3, c2Tl: 4, c2D1r: carrierEg.d1r, c2D1l: carrierEg.d1l, dt: false },
          { fb: 4, m1Tl: 14, m1D1r: 10, m1D1l: 4, m2Mul: 2, m2Tl: 16, m2D1r: 14, m2D1l: 8, c2Mul: 1, c2Tl: 4, c2D1r: carrierEg.d1r, c2D1l: carrierEg.d1l, dt: false }
        );
      }
      let bestKb: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
      for (const cfg of kbConfigs) {
        const cand = createEmptyTone(4, cfg.fb, 'ALG4_KEYBOARD');
        cand.ops[0] = {
          ...createSilentOp(),
          tl: cfg.m1Tl,
          mul: 1,
          dt1: cfg.dt ? 1 : 0,
          ar: 31,
          d1r: cfg.m1D1r,
          d1l: cfg.m1D1l,
          d2r: kbD2r,
          rr: 4,
        };
        cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1, dt1: cfg.dt ? 1 : 0 };
        cand.ops[2] = {
          ...createSilentOp(),
          tl: cfg.m2Tl,
          mul: cfg.m2Mul,
          dt1: cfg.dt ? 5 : 0,
          ar: 31,
          d1r: cfg.m2D1r,
          d1l: cfg.m2D1l,
          d2r: cfg.m2D1l >= 15 ? 22 : kbD2r,
          rr: cfg.m2D1l >= 15 ? 12 : 4,
        };
        cand.ops[3] = {
          ...createSilentOp(),
          ...carrierEg,
          tl: cfg.c2Tl,
          mul: cfg.c2Mul,
          dt1: cfg.dt ? 5 : 0,
          d1r: Math.max(carrierEg.d1r, cfg.c2D1r),
          d1l: Math.max(carrierEg.d1l, cfg.c2D1l),
        };
        const m = evaluateScreen(cand);
        if (!bestKb || m.totalLoss < bestKb.metrics.totalLoss) {
          bestKb = { tone: cand, metrics: m };
        }
        await maybeYield();
      }
      if (bestKb) {
        pushCandidate(bestKb.tone, bestKb.metrics, 'ALG4_KEYBOARD');
      }
    }
  }

  // --- Family C: 逆配置 ALG 4 (OP1[FB=5..7]->OP2 ノイズ/ブレス/クリック + OP3->OP4 澄んだ本体) ---
  {
    const noiseToneSeeds = buildNoisePlusToneSeeds(analysis, carrierEg, usedEnvelopeKind, ksr);
    let bestNT: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const seed of noiseToneSeeds) {
      const m = evaluateScreen(seed);
      if (!bestNT || m.totalLoss < bestNT.metrics.totalLoss) {
        bestNT = { tone: seed, metrics: m };
      }
      await maybeYield();
    }
    if (bestNT) {
      pushCandidate(bestNT.tone, bestNT.metrics, 'ALG4_NOISE_TONE');
    }
  }

  // --- Family D: 対称デチューン・コーラス 2系統 (ALG 4) ---
  {
    const detunePairs: [number, number, number][] = [
      [1, 5, 2],
      [2, 6, 1],
      [3, 7, 1],
    ];
    let bestChorus: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const baseItem of top2OpBodies.slice(0, chorusDepth >= 0.08 ? 2 : 1)) {
      for (const [dtA, dtB, tlOff] of detunePairs) {
        const cand = cloneTone(baseItem.tone, 'ALG4_CHORUS');
        cand.alg = 4;
        // 減衰音で定常強変調 (ブラス化) が複製されないよう、ボディは穏やかな変調指数＋減衰にする
        if (usedEnvelopeKind === 'decay' && cand.ops[0].d1r === 0 && cand.ops[0].tl < 24) {
          cand.ops[0].d1r = 16;
          cand.ops[0].d1l = 6;
          cand.ops[0].d2r = Math.max(12, carrierEg.d2r + 3);
        }
        cand.ops[0].dt1 = dtA;
        cand.ops[1].dt1 = dtA;
        cand.ops[2] = { ...cand.ops[0], dt1: dtB };
        cand.ops[3] = {
          ...baseItem.tone.ops[1],
          tl: clamp(baseItem.tone.ops[1].tl + tlOff, 0, 24),
          dt1: dtB,
        };
        const m = evaluateScreen(cand);
        if (!bestChorus || m.totalLoss < bestChorus.metrics.totalLoss) {
          bestChorus = { tone: cand, metrics: m };
        }
        await maybeYield();
      }
    }
    if (bestChorus) {
      pushCandidate(bestChorus.tone, bestChorus.metrics, 'ALG4_CHORUS');
    }
  }

  // --- Family E: Horner フォルマント 2キャリア (ALG 4) ---
  const harmDbForFormant = analysis.bodyHarmonicsDb ?? analysis.harmonicSegments[1];
  let maxUpperHarmDb = 0;
  for (let h = 3; h <= 12; h++) {
    const v = harmDbForFormant[h - 1] ?? 0;
    if (v > maxUpperHarmDb) maxUpperHarmDb = v;
  }
  if (analysis.pitchConfidence >= 0.48) {
    const ranked: { mul: number; val: number }[] = [];
    for (let h = 2; h <= Math.min(12, MR_HARMONIC_COUNT); h++) {
      ranked.push({ mul: h, val: harmDbForFormant[h - 1] ?? 0 });
    }
    ranked.sort((a, b) => b.val - a.val);
    const formantMuls = ranked
      .slice(0, 3)
      .filter((r) => r.val >= 0.25)
      .map((r) => r.mul);
    if (analysis.oddEvenRatio >= 0.58 && !formantMuls.includes(3)) {
      formantMuls.push(3);
    }

    const fbPool =
      usedEnvelopeKind === 'sustain'
        ? [0, 2, 4]
        : [analysis.oddEvenRatio >= 0.58 ? 0 : 1];
    const tlPairs: [number, number][] =
      usedEnvelopeKind === 'sustain'
        ? [
          [0, 0],
          [0, 6],
          [6, 0],
          [12, 0],
        ]
        : [
          [0, 4],
          [0, 8],
          [0, 14],
        ];
    let bestFormant: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const fMul of formantMuls) {
      for (const m1Mul of analysis.oddEvenRatio >= 0.58 ? [1, 2] : [1]) {
        for (const fb of fbPool) {
          for (const [c1Tl, c2Tl] of tlPairs) {
            for (const m2Tl of [20, 30, 127]) {
              const cand = createEmptyTone(4, fb, 'ALG4_FORMANT');
              cand.ops[0] = {
                ...createSilentOp(),
                tl: 26,
                mul: m1Mul,
                ar: baseModAr,
                d1r: 0,
                d1l: 0,
                d2r: baseModD2r,
                rr: 0,
              };
              cand.ops[1] = { ...createSilentOp(), ...carrierEg, tl: c1Tl, mul: 1 };
              cand.ops[2] = {
                ...createSilentOp(),
                tl: m2Tl,
                mul: 1,
                ar: baseModAr,
                d1r: usedEnvelopeKind === 'decay' ? 16 : 0,
                d1l: usedEnvelopeKind === 'decay' ? 8 : 0,
                d2r: usedEnvelopeKind === 'decay' ? Math.max(12, baseModD2r) : baseModD2r,
                rr: usedEnvelopeKind === 'decay' ? 4 : 0,
              };
              cand.ops[3] = {
                ...createSilentOp(),
                ...carrierEg,
                tl: c2Tl,
                mul: fMul,
                d1r:
                  usedEnvelopeKind === 'decay' && fMul >= 3
                    ? Math.min(28, carrierEg.d1r + 4)
                    : carrierEg.d1r,
              };
              const m = evaluateScreen(cand);
              if (!bestFormant || m.totalLoss < bestFormant.metrics.totalLoss) {
                bestFormant = { tone: cand, metrics: m };
              }
              await maybeYield();
            }
          }
        }
      }
    }
    if (bestFormant) {
      pushCandidate(bestFormant.tone, bestFormant.metrics, 'ALG4_FORMANT');
    }
  }

  // --- Family F: 加算合成 / ドローバー / バー共鳴 (ALG 7 / ALG 6) ---
  {
    const addSeeds = buildAdditiveAndOrganSeeds(analysis, carrierEg, usedEnvelopeKind);
    let bestAdd: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const seed of addSeeds) {
      const m = evaluateScreen(seed);
      if (!bestAdd || m.totalLoss < bestAdd.metrics.totalLoss) {
        bestAdd = { tone: seed, metrics: m };
      }
      await maybeYield();
    }
    if (bestAdd) {
      pushCandidate(bestAdd.tone, bestAdd.metrics, 'ADDITIVE');
    }
  }

  // --- Family F-2: ALG 6 金属 Tine エレピ・鍵盤専用ファミリー ---
  if (usedEnvelopeKind === 'decay' && !isLowFreq && !fullProfile.isPercussive) {
    const tineSeeds = buildElectricPianoTineSeeds(analysis, carrierEg);
    let bestTine: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const seed of tineSeeds) {
      const m = evaluateScreen(seed);
      if (!bestTine || m.totalLoss < bestTine.metrics.totalLoss) {
        bestTine = { tone: seed, metrics: m };
      }
      await maybeYield();
    }
    if (bestTine) {
      pushCandidate(bestTine.tone, bestTine.metrics, 'ALG6_TINE');
    }
  }

  // --- Family G: 正しい結線の直列複合変調 (ALG 2 / ALG 3) ---
  // ALG 2: (OP1[FB] + (OP2 -> OP3)) -> OP4
  // ALG 3: ((OP1[FB] -> OP2) + OP3) -> OP4
  {
    const transientD1r = findDecayRateForDbAndMs(18, Math.max(12, transientDurationMs), ksr, 18, 30);
    let bestSerial: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;

    // ALG 2: OP1=定常/主変調, OP2->OP3=補助またはアタック変調鎖, OP4=キャリア
    const allowTransientChain =
      usedEnvelopeKind === 'decay' || (analysis.attackTransientStrength ?? 0) >= 0.15;
    for (const m2Mul of isLowFreq ? [1, 2, 4] : [1, 2, 3, 6]) {
      for (const m3Mul of [1, 2, 3]) {
        for (const isTransientChain of allowTransientChain ? [true, false] : [false]) {
          const cand = createEmptyTone(2, Math.min(primary2Op.fb, 3), 'ALG2_SERIAL');
          cand.ops[0] = {
            ...primary2Op.ops[0],
            tl: clamp(primary2Op.ops[0].tl, 20, 60),
          };
          cand.ops[1] = {
            ...createSilentOp(),
            tl: isTransientChain ? 18 : 26,
            mul: m2Mul,
            ar: isTransientChain ? 31 : baseModAr,
            d1r: isTransientChain ? Math.max(18, transientD1r - 2) : 0,
            d1l: isTransientChain ? 15 : 0,
            d2r: isTransientChain ? 18 : baseModD2r,
            rr: isTransientChain ? 12 : 0,
          };
          cand.ops[2] = {
            ...createSilentOp(),
            tl: isTransientChain ? 18 : 28,
            mul: m3Mul,
            ar: isTransientChain ? 31 : baseModAr,
            d1r: isTransientChain ? transientD1r : 0,
            d1l: isTransientChain ? 15 : 0,
            d2r: isTransientChain ? 18 : baseModD2r,
            rr: isTransientChain ? 12 : 0,
          };
          cand.ops[3] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
          const m = evaluateScreen(cand);
          if (!bestSerial || m.totalLoss < bestSerial.metrics.totalLoss) {
            bestSerial = { tone: cand, metrics: m };
          }
          await maybeYield();
        }
      }
    }

    // ALG 3: (OP1[FB]->OP2) + OP3 -> OP4
    for (const m1Mul of [1, 2, 3]) {
      for (const m3Mul of [1, 2, 3, 4]) {
        const cand = createEmptyTone(3, Math.min(primary2Op.fb, 3), 'ALG3_SERIAL');
        cand.ops[0] = {
          ...createSilentOp(),
          tl: 24,
          mul: m1Mul,
          ar: baseModAr,
          d1r: 0,
          d1l: 0,
          d2r: baseModD2r,
          rr: 0,
        };
        cand.ops[1] = {
          ...primary2Op.ops[0],
          tl: clamp(primary2Op.ops[0].tl, 20, 56),
        };
        cand.ops[2] = {
          ...createSilentOp(),
          tl: 24,
          mul: m3Mul,
          ar: baseModAr,
          d1r: usedEnvelopeKind === 'decay' ? transientD1r : 0,
          d1l: usedEnvelopeKind === 'decay' ? 12 : 0,
          d2r: baseModD2r,
          rr: 0,
        };
        cand.ops[3] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
        const m = evaluateScreen(cand);
        if (!bestSerial || m.totalLoss < bestSerial.metrics.totalLoss) {
          bestSerial = { tone: cand, metrics: m };
        }
        await maybeYield();
      }
    }

    if (bestSerial) {
      pushCandidate(bestSerial.tone, bestSerial.metrics, 'SERIAL');
    }
  }

  // --- Family H-1: 基音保護ベル・チャイム (ALG 4: 基音キャリア MUL=1,DT2=0,TL=0 + 非整数 DT2 系統) ---
  if (allowDt2 && usedEnvelopeKind === 'decay') {
    let bestBell: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const m2Dt2 of [1, 2, 3]) {
      for (const c2Dt2 of [0, 1, 2]) {
        for (const c2Mul of [1, 2, 3]) {
          for (const m2Mul of [2, 3, 5]) {
            const bell = createEmptyTone(4, 0, 'BELL_CHIME');
            bell.ops[0] = {
              ...createSilentOp(),
              tl: 26,
              mul: 3,
              ar: 31,
              d1r: 18,
              d1l: 12,
              d2r: 12,
              rr: 8,
            };
            // 基音キャリアは必ず MUL=1, DT2=0, TL=0 で音程核を保護
            bell.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
            bell.ops[2] = {
              ...createSilentOp(),
              tl: 16,
              mul: m2Mul,
              dt2: m2Dt2,
              ar: 31,
              d1r: 16,
              d1l: 10,
              d2r: 10,
              rr: 8,
            };
            // 非整数キャリア (DT2>0) は TL >= 10 で基音を消さない
            bell.ops[3] = {
              ...createSilentOp(),
              ...carrierEg,
              tl: c2Dt2 > 0 ? 10 : 6,
              mul: c2Mul,
              dt2: c2Dt2,
              d1r: Math.min(28, carrierEg.d1r + 2),
            };
            const m = evaluateScreen(bell);
            if (!bestBell || m.totalLoss < bestBell.metrics.totalLoss) {
              bestBell = { tone: bell, metrics: m };
            }
            await maybeYield();
          }
        }
      }
    }
    // グロッケン・鐘系向けに高次金属部分音 (5.20x〜8x) を直接狙う追加シード
    for (const [c2Mul, c2Dt2, m2Mul, m2Dt2] of [
      [3, 3, 5, 0],
      [5, 0, 3, 3],
      [8, 0, 5, 1],
    ] as const) {
      for (const c2Tl of [4, 10]) {
        const bell = createEmptyTone(4, 0, 'BELL_CHIME');
        bell.ops[0] = {
          ...createSilentOp(),
          tl: 28,
          mul: 2,
          ar: 31,
          d1r: 20,
          d1l: 12,
          d2r: 14,
          rr: 8,
        };
        bell.ops[1] = { ...createSilentOp(), ...carrierEg, tl: 0, mul: 1 };
        bell.ops[2] = {
          ...createSilentOp(),
          tl: 16,
          mul: m2Mul,
          dt2: m2Dt2,
          ar: 31,
          d1r: 18,
          d1l: 10,
          d2r: 12,
          rr: 8,
        };
        bell.ops[3] = {
          ...createSilentOp(),
          ...carrierEg,
          tl: c2Tl,
          mul: c2Mul,
          dt2: c2Dt2,
          d1r: Math.min(28, carrierEg.d1r + 2),
        };
        const m = evaluateScreen(bell);
        if (!bestBell || m.totalLoss < bestBell.metrics.totalLoss) {
          bestBell = { tone: bell, metrics: m };
        }
        await maybeYield();
      }
    }
    if (bestBell) {
      pushCandidate(bestBell.tone, bestBell.metrics, 'BELL_CHIME');
    }
  }

  // --- Family H-2: 金属シンバル・ハイハット・スネア・非調和打楽器 ---
  if (
    analysis.pitchConfidence < 0.78 &&
    (analysis.inharmonicity >= 0.18 || analysis.attackInharmonicity >= 0.22)
  ) {
    const percSeeds = buildPercussionAndMetalSeeds(analysis, carrierEg, ksr);
    let bestCymbal: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    let bestMetal: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    let bestSnare: { tone: FmToneData; metrics: PerceptualLossMetrics } | null = null;
    for (const seed of percSeeds) {
      const m = evaluateScreen(seed);
      if (seed.name === 'PERC_SNARE') {
        if (!bestSnare || m.totalLoss < bestSnare.metrics.totalLoss) {
          bestSnare = { tone: seed, metrics: m };
        }
      } else if (seed.name === 'PERC_CYMBAL') {
        if (!bestCymbal || m.totalLoss < bestCymbal.metrics.totalLoss) {
          bestCymbal = { tone: seed, metrics: m };
        }
      } else {
        if (!bestMetal || m.totalLoss < bestMetal.metrics.totalLoss) {
          bestMetal = { tone: seed, metrics: m };
        }
      }
      await maybeYield();
    }
    if (bestCymbal) pushCandidate(bestCymbal.tone, bestCymbal.metrics, 'PERC_CYMBAL');
    if (bestMetal) pushCandidate(bestMetal.tone, bestMetal.metrics, 'PERC_METAL');
    if (bestSnare) pushCandidate(bestSnare.tone, bestSnare.metrics, 'PERC_SNARE');
  }

  // =========================================================================
  // Phase 4: 上位 4 トポロジーのフル長 MR-STFT 結合座標降下最適化
  // =========================================================================
  options?.onProgress?.(60, 'Phase 4: 上位トポロジーの結合パラメータ精密最適化中...');

  candidatePool.sort((a, b) => a.metrics.totalLoss - b.metrics.totalLoss);

  const finalists: { tone: FmToneData; family: string }[] = [];
  const seenSigs = new Set<string>();
  const seenFamilies = new Set<string>();
  for (const item of candidatePool) {
    const sig = topologySignature(item.tone);
    if (seenSigs.has(sig)) continue;
    if (seenFamilies.has(item.family) && finalists.length >= 2) continue;
    seenSigs.add(sig);
    seenFamilies.add(item.family);
    finalists.push({ tone: cloneTone(item.tone), family: item.family });
    if (finalists.length >= 4) break;
  }

  // 音響特徴が明確に該当する専門ファミリーが粗いシードのまま落ちないよう、Phase 4 最適化枠へ昇格させる
  const priorityFamilies: string[] = [];
  if (usedEnvelopeKind === 'sustain' && (analysis.breathNoiseRatio ?? 0) >= 0.16) {
    priorityFamilies.push('ALG4_NOISE_TONE');
  }
  if (usedEnvelopeKind === 'sustain' && analysis.hasSubHarmonic) {
    priorityFamilies.push('ADDITIVE');
  }
  if (usedEnvelopeKind === 'decay' && allowDt2) {
    priorityFamilies.push('BELL_CHIME');
  }
  if (fullProfile.isPercussive) {
    priorityFamilies.push('PERC_CYMBAL', 'PERC_METAL');
  }
  if (usedEnvelopeKind === 'decay' && !fullProfile.isPercussive) {
    priorityFamilies.push('ALG4_KEYBOARD', 'ALG4_ATTACK');
    if (!isLowFreq) {
      priorityFamilies.push('ALG6_TINE');
    }
  }
  if (maxUpperHarmDb >= 0.72 && analysis.pitchConfidence >= 0.48) {
    priorityFamilies.push('ALG4_FORMANT');
  }
  for (const fam of priorityFamilies) {
    if (finalists.length >= 7 || seenFamilies.has(fam)) continue;
    const match = candidatePool.find((c) => c.family === fam);
    if (match) {
      seenFamilies.add(fam);
      finalists.push({ tone: cloneTone(match.tone), family: match.family });
    }
  }

  const refinedCandidates: { tone: FmToneData; metrics: PerceptualLossMetrics }[] = [];

  for (let fIdx = 0; fIdx < finalists.length; fIdx++) {
    let current = cloneTone(finalists[fIdx].tone);
    let bestRes = evaluateFull(current);

    const pct = 62 + Math.round(((fIdx + 1) / Math.max(1, finalists.length)) * 34);
    options?.onProgress?.(pct, `Phase 4: 精密結合最適化 (${fIdx + 1}/${finalists.length})...`);

    const carrierIndices: number[] = [];
    const modIndices: number[] = [];
    for (let op = 0; op < 4; op++) {
      if (isOpCarrier(current.alg, op)) carrierIndices.push(op);
      else modIndices.push(op);
    }

    const tryTone = async (cand: FmToneData): Promise<boolean> => {
      const res = evaluateFull(cand);
      await maybeYield();
      if (res.totalLoss < bestRes.totalLoss - 1e-5) {
        current = cand;
        bestRes = res;
        return true;
      }
      return false;
    };

    const isCymbalFamily = finalists[fIdx].family === 'PERC_CYMBAL';
    const isAlg4NoiseTone = finalists[fIdx].family === 'ALG4_NOISE_TONE';
    const isPercFamily =
      isCymbalFamily ||
      finalists[fIdx].family === 'PERC_METAL' ||
      finalists[fIdx].family === 'PERC_SNARE';
    const hasHighNoiseNeed =
      fullProfile.isPercussive || (analysis.breathNoiseRatio ?? 0) >= 0.25;
    // 非打楽器・低ブレスの ALG4_NOISE_TONE は FB<=5 に抑え、減衰音本体は通常 FB<=3（高倍音リッチ減衰音の ALG>=4 のみ FB<=5）
    const maxAllowedFb = isAlg4NoiseTone
      ? hasHighNoiseNeed
        ? 7
        : 5
      : isPercFamily
        ? 7
        : usedEnvelopeKind === 'decay'
          ? isRichHarmonicDecay && current.alg >= 4
            ? 5
            : 3
          : 5;
    // カオスシンバル (PERC_CYMBAL) は FB=6..7 のカオス帯域を維持して「チーン」への劣化を防ぐ
    const minAllowedFb = isCymbalFamily ? 6 : 0;
    const isHardAttack =
      usedEnvelopeKind === 'decay'
        ? analysis.attackMs <= 14 ||
        (analysis.attackTransientStrength ?? 0) >= 0.25 ||
        isBrightAttackDecay
        : analysis.attackMs <= 6 && (analysis.attackTransientStrength ?? 0) >= 0.25;

    // 2ラウンドの結合座標降下最適化
    for (let round = 0; round < 2; round++) {
      const tlSteps = round === 0 ? [-8, -4, -2, 2, 4, 8] : [-3, -1, 1, 3];
      const rateSteps = round === 0 ? [-4, -2, 2, 4] : [-2, -1, 1, 2];

      // (1) 結合ムーブ: (FB, OP1.TL) 連動探索 — ブラス度合いと変調総量を同時最適化
      if (current.ops[0].tl < 110) {
        const baseFb = current.fb;
        const baseTl0 = current.ops[0].tl;
        const fbCands = Array.from(
          new Set([
            clamp(baseFb - 2, minAllowedFb, maxAllowedFb),
            clamp(baseFb - 1, minAllowedFb, maxAllowedFb),
            clamp(baseFb + 1, minAllowedFb, maxAllowedFb),
            clamp(baseFb + 2, minAllowedFb, maxAllowedFb),
          ])
        );
        for (const fb of fbCands) {
          if (fb === baseFb) continue;
          const compDelta = (fb - baseFb) * 2;
          for (const extra of [0, compDelta]) {
            const cand = cloneTone(current);
            cand.fb = fb;
            const minOp0Tl =
              isOpCarrier(cand.alg, 0) || isPercFamily || (isAlg4NoiseTone && hasHighNoiseNeed)
                ? 0
                : cand.alg <= 3
                  ? cand.ops[0].d1l >= 12
                    ? 16
                    : 20
                  : isRichHarmonicDecay && cand.alg >= 4
                    ? cand.ops[0].d1l < 5
                      ? 14
                      : 12
                    : usedEnvelopeKind === 'decay' && cand.ops[0].d1l < 5
                      ? 24
                      : 12;
            const maxOp0Tl = isCymbalFamily ? 8 : 90;
            cand.ops[0].tl = clamp(baseTl0 + extra, minOp0Tl, maxOp0Tl);
            await tryTone(cand);
          }
        }
      }

      // (2) モジュレータ群の TL / D1L / D1R / D2R / AR / 結合ムーブ (TL + 4*D1L 一定)
      for (const mIdx of modIndices) {
        if (current.ops[mIdx].tl >= 115) {
          // ボディが無変調でもアタックに明確な高域トランジェントがある場合はアタック専用変調を復活検証
          if (round === 0 && analysis.spectralCentroidsHz[0] > analysis.spectralCentroidsHz[1] * 1.15) {
            const pluckD1r = findDecayRateForDbAndMs(20, Math.max(12, transientDurationMs), ksr, 12, 30);
            for (const mul of [1, 2, 3, 4]) {
              for (const tl of [14, 22]) {
                const cand = cloneTone(current);
                cand.ops[mIdx] = {
                  ...createSilentOp(),
                  tl,
                  mul,
                  ar: 31,
                  d1r: pluckD1r,
                  d1l: 15,
                  d2r: 20,
                  rr: 12,
                };
                await tryTone(cand);
              }
            }
          }
          if (current.ops[mIdx].tl >= 115) continue;
        }
        // ノイズ・シンバル系 (および ALG4_NOISE_TONE のノイズ側 OP1 のみ) では TL=0.. を維持し、
        // ALG4_NOISE_TONE の本体側 OP3 や通常減衰音では段階的 minTl を課して過変調・ボディ高倍音残りを防止
        const hasModNoisePrivilege = isPercFamily || (isAlg4NoiseTone && mIdx === 0);
        const isFastTransientMod =
          current.ops[mIdx].d1l >= 14 && current.ops[mIdx].d1r >= 20;
        const isMidDecayMod =
          current.ops[mIdx].d1l >= 8 && current.ops[mIdx].d1r >= 15;
        const minTl = hasModNoisePrivilege
          ? 0
          : current.alg <= 3
            ? current.ops[mIdx].d1l >= 12
              ? 16
              : 20
            : usedEnvelopeKind === 'decay'
              ? isRichHarmonicDecay
                ? isFastTransientMod
                  ? 10
                  : 14
                : isFastTransientMod
                  ? 12
                  : isMidDecayMod
                    ? 18
                    : current.ops[mIdx].mul <= 2
                      ? 24
                      : 22
              : current.ops[mIdx].mul >= 6
                ? 12
                : 10;
        const maxTl = isCymbalFamily && mIdx === 0 ? 8 : 90;

        // TL 微調整
        const baseTl = current.ops[mIdx].tl;
        for (const delta of tlSteps) {
          const cand = cloneTone(current);
          cand.ops[mIdx].tl = clamp(baseTl + delta, minTl, maxTl);
          await tryTone(cand);
        }

        // シンバルカオスモジュレータは発音末尾までノイズを維持するため D1L/D2R 減衰で切らない
        if (isCymbalFamily && mIdx === 0) {
          continue;
        }

        // 結合ムーブ: ボディ音色 (TL + 4*D1L) を保ちつつアタックの硬さだけ調整
        if (round === 0) {
          const tlBody = current.ops[mIdx].tl + 4 * current.ops[mIdx].d1l;
          const baseD1r =
            current.ops[mIdx].d1r > 0
              ? current.ops[mIdx].d1r
              : findDecayRateForDbAndMs(14, Math.max(12, transientDurationMs), ksr, 8, 29);
          for (const d1l of [0, 3, 6, 10, 15]) {
            const nextTl = clamp(tlBody - 4 * d1l, minTl, 88);
            const cand = cloneTone(current);
            cand.ops[mIdx].tl = nextTl;
            cand.ops[mIdx].d1l = d1l;
            cand.ops[mIdx].d1r = d1l === 0 ? 0 : baseD1r;
            await tryTone(cand);
          }
        }

        // D1R 微調整 (アタック専用 d1l >= 15 または TL<18 の強変調 decay は minD1r = 18 でボディへの漏れを防止)
        if (current.ops[mIdx].d1r > 0 || current.ops[mIdx].d1l > 0) {
          const baseD1r = current.ops[mIdx].d1r;
          const minD1r =
            current.ops[mIdx].d1l >= 15 ||
            (!hasModNoisePrivilege &&
              usedEnvelopeKind === 'decay' &&
              !isRichHarmonicDecay &&
              current.ops[mIdx].tl < 18)
              ? 18
              : 1;
          for (const delta of rateSteps) {
            const cand = cloneTone(current);
            cand.ops[mIdx].d1r = clamp(baseD1r + delta, minD1r, 31);
            await tryTone(cand);
          }
        }

        // decay モード: D2R（発音中の自然な倍音減衰）を最適化
        if (usedEnvelopeKind === 'decay' && current.ops[mIdx].d1l < 15) {
          const baseD2r = current.ops[mIdx].d2r;
          const d2rCands =
            round === 0
              ? Array.from(new Set([0, 4, 8, 12, 16, clamp(baseD2r - 3, 0, 24), clamp(baseD2r + 3, 0, 24)]))
              : [clamp(baseD2r - 2, 0, 24), clamp(baseD2r + 2, 0, 24)];
          for (const d2r of d2rCands) {
            const cand = cloneTone(current);
            cand.ops[mIdx].d2r = d2r;
            await tryTone(cand);
          }
        }

        // モジュレータ AR の最適化 (ハードアタック音色では AR=31 を維持、非スウェル持続音では AR >= carrierAr+2 を保持)
        if (round === 0 && !isHardAttack) {
          const mainCarIdx = carrierIndices.find((c) => current.ops[c].tl < 100) ?? carrierIndices[0];
          const minModAr =
            usedEnvelopeKind === 'sustain' && !isGenuineBrassSwell
              ? Math.min(31, current.ops[mainCarIdx].ar + 2)
              : 8;
          const baseAr = current.ops[mIdx].ar;
          const arCands = Array.from(
            new Set([
              clamp(baseAr - 4, minModAr, 31),
              clamp(baseAr - 2, minModAr, 31),
              clamp(baseAr + 3, minModAr, 31),
              31,
            ])
          );
          for (const ar of arCands) {
            const cand = cloneTone(current);
            cand.ops[mIdx].ar = ar;
            await tryTone(cand);
          }
        }
      }

      // (3) キャリア群の相対 TL バランス調整と高次キャリア個別 D1R 最適化 (複数キャリア時)
      const activeCarriers = carrierIndices.filter((c) => current.ops[c].tl < 105);
      if (activeCarriers.length >= 2) {
        for (const cIdx of activeCarriers) {
          const baseTl = current.ops[cIdx].tl;
          const minCarTl =
            current.ops[cIdx].dt2 > 0
              ? 10
              : isAlg4NoiseTone && !fullProfile.isPercussive && cIdx === 1
                ? 14
                : 0;
          for (const delta of tlSteps) {
            const cand = cloneTone(current);
            cand.ops[cIdx].tl = clamp(baseTl + delta, minCarTl, 52);
            await tryTone(cand);
          }
        }
        if (usedEnvelopeKind === 'decay') {
          const curBaseCarD1r = current.ops[activeCarriers[0]].d1r;
          for (const cIdx of activeCarriers) {
            if (cIdx === activeCarriers[0] || current.ops[cIdx].mul < 2) continue;
            const baseD1r = current.ops[cIdx].d1r;
            const d1rCands = Array.from(
              new Set([
                clamp(baseD1r - 3, curBaseCarD1r, 30),
                baseD1r,
                clamp(baseD1r + 3, curBaseCarD1r, 30),
                clamp(baseD1r + 6, curBaseCarD1r, 30),
                clamp(baseD1r + 10, curBaseCarD1r, 30),
                clamp(baseD1r + 14, curBaseCarD1r, 30),
              ])
            );
            for (const d1r of d1rCands) {
              if (d1r === current.ops[cIdx].d1r) continue;
              const cand = cloneTone(current);
              cand.ops[cIdx].d1r = d1r;
              await tryTone(cand);
            }
          }
        }
      }

      // (4) キャリア音量エンベロープ (AR, D1R, D1L, D2R, RR) と連動 (carrier.AR, mod.AR) の最適化
      const baseCarIdx = activeCarriers[0] ?? carrierIndices[0];
      const curCar = current.ops[baseCarIdx];

      const applyMainCarrierParam = (
        cand: FmToneData,
        key: 'ar' | 'd1r' | 'd1l' | 'd2r' | 'rr',
        val: number
      ) => {
        const prevBaseD1r = cand.ops[baseCarIdx].d1r;
        for (const cIdx of activeCarriers) {
          if (
            key === 'd1r' &&
            cIdx !== baseCarIdx &&
            cand.ops[cIdx].mul >= 2 &&
            cand.ops[cIdx].d1r > prevBaseD1r + 2
          ) {
            continue;
          }
          if (cand.ops[cIdx].d1l < 12 || cIdx === baseCarIdx) {
            cand.ops[cIdx][key] = val;
          }
        }
      };

      // (carrier.AR, mod.AR) 連動最適化 (ハードアタック音色では AR=31 を維持)
      if (!isHardAttack) {
        const extraReedArs =
          usedEnvelopeKind === 'sustain' && !isGenuineBrassSwell && analysis.attackMs <= 45
            ? [22, 25, 28]
            : [];
        const arCands = Array.from(
          new Set([
            clamp(curCar.ar - 3, 8, 31),
            clamp(curCar.ar - 1, 8, 31),
            clamp(curCar.ar + 2, 8, 31),
            ...extraReedArs,
            ...(analysis.attackMs <= 12 ? [31] : []),
          ])
        );
        for (const ar of arCands) {
          if (ar === curCar.ar) continue;
          const cand = cloneTone(current);
          applyMainCarrierParam(cand, 'ar', ar);
          // sustain かつ真のブラススウェル時のみ発音中モジュレータ AR を遅らせて開く。
          // リード/アコーディオン等では mod.ar >= min(31, ar + 2) を強制しアタックのブラス化を防止
          if (usedEnvelopeKind === 'sustain') {
            for (const mIdx of modIndices) {
              if (cand.ops[mIdx].tl < 105 && cand.ops[mIdx].d1l < 15) {
                if (isGenuineBrassSwell && ar <= 25) {
                  cand.ops[mIdx].ar = Math.min(cand.ops[mIdx].ar, clamp(ar + 2, 8, 26));
                } else if (!isGenuineBrassSwell) {
                  cand.ops[mIdx].ar = Math.max(cand.ops[mIdx].ar, Math.min(31, ar + 2));
                }
              }
            }
          }
          await tryTone(cand);
        }
      }

      for (const d1r of Array.from(new Set([0, clamp(curCar.d1r - 3, 0, 31), clamp(curCar.d1r + 3, 0, 31)]))) {
        const cand = cloneTone(current);
        applyMainCarrierParam(cand, 'd1r', d1r);
        await tryTone(cand);
      }
      for (const d1l of Array.from(new Set([0, clamp(curCar.d1l - 2, 0, 14), clamp(curCar.d1l + 2, 0, 14)]))) {
        const cand = cloneTone(current);
        applyMainCarrierParam(cand, 'd1l', d1l);
        await tryTone(cand);
      }
      if (usedEnvelopeKind === 'decay') {
        for (const d2r of [clamp(curCar.d2r - 2, 1, 24), clamp(curCar.d2r + 2, 1, 24)]) {
          const cand = cloneTone(current);
          applyMainCarrierParam(cand, 'd2r', d2r);
          await tryTone(cand);
        }
      } else {
        for (const rr of [clamp(curCar.rr - 2, 2, 14), clamp(curCar.rr + 2, 2, 14)]) {
          const cand = cloneTone(current);
          applyMainCarrierParam(cand, 'rr', rr);
          await tryTone(cand);
        }
      }

      // (5) 対称デチューン (DT1) 結合調整 (ALG 4 で両キャリアが鳴っている場合)
      if (round === 0 && current.alg === 4 && current.ops[1].tl < 60 && current.ops[3].tl < 60) {
        for (const [dtA, dtB] of [
          [0, 0],
          [1, 5],
          [2, 6],
          [3, 7],
        ]) {
          const cand = cloneTone(current);
          cand.ops[0].dt1 = dtA;
          cand.ops[1].dt1 = dtA;
          cand.ops[2].dt1 = dtB;
          cand.ops[3].dt1 = dtB;
          await tryTone(cand);
        }
      }
    }

    // キャリア最小 TL の正規化シフト (最大音量を TL=0 に揃える)
    const finalActiveCarriers = carrierIndices.filter((c) => current.ops[c].tl < 100);
    if (finalActiveCarriers.length > 0) {
      let minCarTl = 127;
      for (const c of finalActiveCarriers) {
        if (current.ops[c].tl < minCarTl) minCarTl = current.ops[c].tl;
      }
      if (minCarTl > 0) {
        for (const c of finalActiveCarriers) {
          current.ops[c].tl = clamp(current.ops[c].tl - minCarTl, 0, 127);
        }
      }
    }

    const baseCarIdx = finalActiveCarriers[0] ?? carrierIndices[0];
    const finalCarrierRr = current.ops[baseCarIdx]?.rr ?? carrierEg.rr;
    enforceReleaseConstraints(current, finalCarrierRr, usedEnvelopeKind);
    bestRes = evaluateFull(current);

    refinedCandidates.push({ tone: current, metrics: bestRes });
  }

  refinedCandidates.sort((a, b) => a.metrics.totalLoss - b.metrics.totalLoss);

  const usedNames = new Set<string>();
  const finalResults: FmToneCandidate[] = refinedCandidates.slice(0, 3).map((item) => {
    const label = generateRetroToneName(item.tone, analysis, usedEnvelopeKind, usedNames);
    item.tone.name = label;
    // dB スケール MR-STFT 損失 (典型範囲 0.04..0.35) を直感的な類似度 (0..100%) へ写像
    const similarity = Math.max(
      0,
      Math.min(100, Math.round(Math.exp(-item.metrics.totalLoss * 1.85) * 100))
    );
    return {
      tone: item.tone,
      similarity,
      envelopeError: item.metrics.envelopeError,
      spectralError: item.metrics.spectralError,
      label,
    };
  });

  options?.onProgress?.(100, '推定完了');

  return {
    candidates: finalResults,
    usedMidiNote: midiNote,
    usedEnvelopeKind,
    usedKeyOffMs,
  };
}
