/**
 * YM2151 (OPM) エンベロープジェネレータ (EG) の厳密物理モデル。
 * FmOperator.ts / FmTables.ts のハードウェア更新テーブル (AttackTable / DecayTable1 / DecayTable2)
 * を用いて、AR / D1R / D1L / D2R / RR の実時間遷移 (ms) と振幅軌跡を正確に計算・フィッティングする。
 */

import { AttackTable, DecayTable1, DecayTable2, EgBottom } from '../chips/fm/FmTables';
import { ReferenceClockHz, StandardClockHz } from '../chips/fm/Ym2151';
import { FM_PITCH_UNIT, fmKcKfForPitch } from '../player/FmToneRegisters';
import type { OperatorParams } from './FmTone';

export type CarrierEgParams = Pick<OperatorParams, 'ar' | 'd1r' | 'd1l' | 'd2r' | 'rr'>;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(v)));
}

/**
 * 4MHz YM2151 で目標周波数 f0Hz を発音するための内部ピッチ値 (KC=0x40 が C#4 基準, 64/semitone) を算出する。
 */
export function pitchValueForTargetHz(f0Hz: number): number {
  const baseAtPitchZero = 277.182631 * (ReferenceClockHz / StandardClockHz);
  const semitones = 12 * Math.log2(Math.max(20, f0Hz) / baseAtPitchZero);
  return Math.round(semitones * FM_PITCH_UNIT);
}

/**
 * 目標周波数 f0Hz と KS (0..3) から YM2151 内部の Key Scale Rate (0..31) を算出する。
 */
export function computeKeyScaleRate(f0Hz: number, ks: number = 0): number {
  const pitch = pitchValueForTargetHz(f0Hz);
  const { kc } = fmKcKfForPitch(pitch);
  const bn = (kc >> 2) & 31;
  return bn >> (3 - (ks & 3));
}

/**
 * YM2151 の実効レート (0..63) に対する 1ms あたりの減衰量 (dB/ms) を厳密計算する。
 */
export function getDecayDbPerMsForEffectiveRate(effRate: number): number {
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
 * YM2151 の実効アタックレート (0..63) に対する EG 立ち上がり時間 (ms) を
 * ハードウェアの AttackTable 更新式で厳密シミュレーションして求める。
 * 10% (-20dB, egLevel≈213) から 90% (-0.9dB, egLevel≈10) および 0%→100% の所要時間 (ms) を返す。
 */
const attackDurationCache = new Map<number, { rise10To90Ms: number; fullAttackMs: number }>();

export function getAttackTimingMsForEffectiveRate(effRate: number): {
  rise10To90Ms: number;
  fullAttackMs: number;
} {
  const r = clamp(effRate, 0, 63);
  const cached = attackDurationCache.get(r);
  if (cached) return cached;

  if (r >= 62) {
    const res = { rise10To90Ms: 0.2, fullAttackMs: 0.2 };
    attackDurationCache.set(r, res);
    return res;
  }
  if (r <= 1) {
    const res = { rise10To90Ms: 5000, fullAttackMs: 10000 };
    attackDurationCache.set(r, res);
    return res;
  }

  const stepFreqPerMs =
    ((ReferenceClockHz / 64 / (2047 * 3)) * DecayTable2[Math.min(15, Math.floor(r / 4))]) / 1000;
  const msPerStep = 1 / Math.max(1e-9, stepFreqPerMs);

  // FmOperator: egLevel = 0x3ff (無音) -> 0 (最大), 1ステップ = 3/32 dB ≈ 0.09375 dB
  // 10% (-20dB) ≒ egLevel 213, 90% (-0.915dB) ≒ egLevel 10
  let egLevel = EgBottom;
  let steps = 0;
  let step10 = -1;
  let step90 = -1;
  const row = AttackTable[r];
  const maxSteps = 50000;

  while (egLevel > 0 && steps < maxSteps) {
    const c = row[steps & 7];
    if (c >= 0) {
      egLevel -= 1 + (egLevel >> c);
      if (egLevel < 0) egLevel = 0;
    }
    steps++;
    if (step10 === -1 && egLevel <= 213) step10 = steps;
    if (step90 === -1 && egLevel <= 10) step90 = steps;
  }

  const fullAttackMs = steps * msPerStep;
  const rise10To90Ms =
    step10 >= 0 && step90 >= step10 ? Math.max(0.2, (step90 - step10) * msPerStep) : fullAttackMs * 0.4;
  const res = { rise10To90Ms, fullAttackMs };
  attackDurationCache.set(r, res);
  return res;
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
 * アタック時間 attackMs (10% -> 90%) から YM2151 の Attack Rate (AR: 6..31) を厳密テーブルで逆算する。
 */
export function findAttackRateForMs(attackMs: number, ksr: number = 0): number {
  if (attackMs <= 2.5) return 31;
  const targetMs = Math.max(1, attackMs);
  let bestAr = 31;
  let bestErr = Infinity;
  for (let ar = 6; ar <= 31; ar++) {
    const eff = Math.min(63, ar * 2 + ksr);
    const { rise10To90Ms } = getAttackTimingMsForEffectiveRate(eff);
    const err = Math.abs(Math.log((rise10To90Ms + 0.5) / (targetMs + 0.5)));
    if (err < bestErr) {
      bestErr = err;
      bestAr = ar;
    }
  }
  return clamp(bestAr, 6, 31);
}

/**
 * YM2151 EG の (ar, d1r, d1l, d2r, rr) による正規化振幅軌跡 (0..1) を
 * 指定フレーム間隔 frameMs で length フレーム分シミュレーションする。
 */
export function simulateYm2151Envelope(
  params: CarrierEgParams,
  ksr: number,
  frameMs: number,
  length: number,
  keyOffFrame: number
): Float32Array {
  const out = new Float32Array(length);
  const arEff = params.ar > 0 ? Math.min(63, params.ar * 2 + ksr) : 0;
  const d1Speed =
    params.d1r > 0 ? getDecayDbPerMsForEffectiveRate(Math.min(63, params.d1r * 2 + ksr)) : 0;
  const d2Speed =
    params.d2r > 0 ? getDecayDbPerMsForEffectiveRate(Math.min(63, params.d2r * 2 + ksr)) : 0;
  const rrSpeed = getDecayDbPerMsForEffectiveRate(Math.min(63, params.rr * 4 + 2 + ksr));
  const slDb = params.d1l * 3.0;

  const { fullAttackMs } = getAttackTimingMsForEffectiveRate(arEff);
  let curDb = arEff >= 62 ? 0 : 48;
  let phase: 'attack' | 'decay1' | 'decay2' | 'release' = arEff >= 62 ? 'decay1' : 'attack';
  let elapsedAttackMs = 0;

  for (let f = 0; f < length; f++) {
    if (f >= keyOffFrame) {
      phase = 'release';
    }

    if (phase === 'attack') {
      elapsedAttackMs += frameMs;
      const frac = Math.min(1, elapsedAttackMs / Math.max(0.5, fullAttackMs));
      // YM2151 の指数アタックカーブは egLevel が指数関数的に 0 へ収束するため、
      // dB スケールではほぼ指数減衰 (48 * (1 - frac)^2.2) で 0dB に近づく
      curDb = frac >= 1 ? 0 : 48 * Math.pow(1 - frac, 2.2);
      if (frac >= 1) {
        curDb = 0;
        phase = params.d1l > 0 ? 'decay1' : 'decay2';
      }
    } else if (phase === 'decay1') {
      if (curDb < slDb && d1Speed > 0) {
        curDb = Math.min(slDb, curDb + d1Speed * frameMs);
        if (curDb >= slDb) phase = 'decay2';
      } else {
        phase = 'decay2';
      }
    } else if (phase === 'decay2') {
      curDb += d2Speed * frameMs;
    } else {
      curDb += rrSpeed * frameMs;
    }

    out[f] = Math.pow(10, -Math.min(96, curDb) / 20);
  }

  return out;
}

/**
 * WAV の音量エンベロープ軌跡（アタック区間を含む全時間軸）に対して、
 * YM2151 の EG 物理モデルでキャリアの (AR, D1R, D1L, D2R, RR) を最小二乗フィッティングする。
 */
export function fitCarrierEnvelopeModel(
  envelope: Float32Array,
  frameMs: number,
  attackMs: number,
  releaseDecayDbPerSec: number,
  envKind: 'decay' | 'sustain',
  keyOffMs: number,
  targetHz: number,
  attackTransientStrength: number,
  isBrightAttackDecay: boolean = false
): CarrierEgParams {
  const ksr = computeKeyScaleRate(targetHz, 0);
  const rr = findReleaseRateForDbPerSec(releaseDecayDbPerSec || 30, ksr, 3, 14);
  const keyOffFrame =
    envKind === 'sustain'
      ? Math.min(envelope.length - 1, Math.max(6, Math.floor(keyOffMs / frameMs)))
      : envelope.length + 4;

  // 1. アタック区間 (0 .. peakIdx + 4) を含む AR の厳密フィット
  const estAr = findAttackRateForMs(attackMs, ksr);
  const isInstantAttack =
    envKind === 'decay'
      ? attackMs <= 14 || attackTransientStrength >= 0.25 || isBrightAttackDecay
      : attackMs <= 6 && attackTransientStrength >= 0.25;
  const arCandidates = isInstantAttack
    ? [31]
    : Array.from(
        new Set([
          clamp(estAr - 4, 8, 31),
          clamp(estAr - 2, 8, 31),
          estAr,
          clamp(estAr + 2, 8, 31),
          clamp(estAr + 4, 8, 31),
          ...(attackMs <= 12 ? [31] : []),
        ])
      );

  const d1lGrid = envKind === 'sustain' ? [0, 1, 2, 3, 4] : [0, 2, 4, 6, 8, 10, 12, 14];
  const d1rGrid = envKind === 'sustain' ? [0, 4, 8, 12, 16] : [4, 7, 10, 13, 16, 19, 22, 25];
  const d2rGrid = envKind === 'sustain' ? [0, 1, 2] : [2, 4, 6, 8, 10, 12, 15, 18];

  let bestParams: CarrierEgParams = {
    ar: isInstantAttack ? 31 : estAr,
    d1r: envKind === 'sustain' ? 4 : 12,
    d1l: envKind === 'sustain' ? 2 : 6,
    d2r: envKind === 'sustain' ? 0 : 6,
    rr,
  };
  let bestErr = Infinity;

  // まず暫定の AR で減衰パラメータ (D1L, D1R, D2R) を最適化し、次に AR と同時再調整
  const evalCandidate = (p: CarrierEgParams): number => {
    const sim = simulateYm2151Envelope(p, ksr, frameMs, envelope.length, keyOffFrame);
    let errSq = 0;
    let wSum = 0;
    for (let f = 0; f < envelope.length; f++) {
      const tLin = envelope[f];
      const cLin = sim[f];
      const tDb = 20 * Math.log10(Math.max(1e-3, tLin));
      const cDb = 20 * Math.log10(Math.max(1e-3, cLin));
      const dLin = tLin - cLin;
      const dDb = (tDb - cDb) / 60;
      // 立ち上がり先頭 60ms の重みを高くして、アタックの強弱ズレを防ぐ
      const w = f * frameMs <= 60 ? 2.0 : 1.0;
      const d = dLin * 0.55 + dDb * 0.45;
      errSq += d * d * w;
      wSum += w;
    }
    return Math.sqrt(errSq / Math.max(1, wSum));
  };

  for (const d1l of d1lGrid) {
    for (const d1r of d1rGrid) {
      if (d1l === 0 && d1r > 0) continue;
      if (d1l > 0 && d1r === 0) continue;
      for (const d2r of d2rGrid) {
        const cand: CarrierEgParams = { ar: bestParams.ar, d1r, d1l, d2r, rr };
        const err = evalCandidate(cand);
        if (err < bestErr) {
          bestErr = err;
          bestParams = cand;
        }
      }
    }
  }

  for (const ar of arCandidates) {
    const cand: CarrierEgParams = { ...bestParams, ar };
    const err = evalCandidate(cand);
    if (err < bestErr) {
      bestErr = err;
      bestParams = cand;
    }
  }

  return bestParams;
}
