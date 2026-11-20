/**
 * WAV / PCM 音声から FM 音色推定に必要な音響特徴量を抽出する純粋解析モジュール。
 * UI や Web Audio API に依存せず、Float32Array のモノラル PCM を扱う。
 *
 * 楽器音のライフサイクルを以下の3フェーズに分解して特徴量を抽出する:
 * 1. 立ち上がり (Attack Transient): 立ち上がりの倍音プロフィールと、それが発音中の倍音へ収束するまでの継続時間 (ms)
 * 2. 発音中 (Steady Body): 立ち上がり収束後からリリース開始前までの安定した定常倍音プロフィール
 * 3. リリース / 減衰 (Volume Decay & Release): 音色を変化させずに音量のみが減衰するエンベロープ減衰特性 (dB/sec)
 */

import {
  computeChorusModulationDepth,
  computeFftPowerSized,
  computeLongWindowHarmonics,
} from './SpectralFeatures';

export type EnvelopeKind = 'decay' | 'sustain';

export interface WavAnalysisResult {
  /** 解析用にリサンプリング・トリム・正規化済みのモノラル PCM */
  pcm: Float32Array;
  /** 解析サンプルレート (Hz) */
  sampleRate: number;
  /** トリム後の有効長 (ms) */
  durationMs: number;
  /** 推定基本周波数 (Hz) */
  f0Hz: number;
  /** 最も近い MIDI ノート番号 (24..108) */
  detectedMidiNote: number;
  /** ピッチ推定の信頼度 (0..1) */
  pitchConfidence: number;
  /** 1オクターブ下のサブハーモニクス (0.5 * f0) 成分を強く含むか */
  hasSubHarmonic?: boolean;
  /** 音量アタック時間 (10% -> 90% ピーク, ms) */
  attackMs: number;
  /** 立ち上がり倍音の継続時間 (ms): 立ち上がり特有の倍音が発音中の定常倍音へ収束するまでの時間 */
  attackHarmonicDurationMs: number;
  /** 立ち上がり倍音の発音中倍音に対する突出度 (0..1, 0なら立ち上がりと発音中で倍音変化なし) */
  attackTransientStrength: number;
  /** 立ち上がりで倍音が徐々に増加するスウェル時間 (ms, ブラス等。通常は 0) */
  harmonicSwellMs: number;
  /** エンベロープ種別の自動判定 */
  detectedEnvelopeKind: EnvelopeKind;
  /** 持続音とみなした場合の推奨 Key Off 時刻 (ms) */
  suggestedKeyOffMs: number;
  /** 初期音量減衰のドロップ量 (dB, 打鍵直後の速い減衰段差) */
  initialDecayDb: number;
  /** 初期音量減衰の所要時間 (ms) */
  initialDecayMs: number;
  /** 発音中 (Body) 区間の音量減衰スロープ (dB/sec, 0 以上) */
  bodyDecayDbPerSec: number;
  /** リリース (KeyOff後または減衰終盤) の音量減衰スロープ (dB/sec, 0 以上) */
  releaseDecayDbPerSec: number;
  /** 発音中 (定常) 区間の開始・終了時刻 [startMs, endMs] */
  bodyWindowMs: [number, number];
  /** フレームごとの正規化 RMS エンベロープ (0..1) */
  envelope: Float32Array;
  /** 1フレームあたりの時間 (ms) */
  frameDurationMs: number;
  /**
   * 3フェーズの対数スペクトル特徴 (各 NBANDS):
   * [0]=立ち上がり (Attack), [1]=発音中 (Steady Body 平均), [2]=発音中後半 (Steady Tail)
   */
  spectralSegments: [Float32Array, Float32Array, Float32Array];
  /**
   * 3フェーズの 1〜12 倍音プロフィール:
   * [0]=立ち上がり (Attack), [1]=発音中 (Steady Body 平均), [2]=発音中後半 (Steady Tail)
   */
  harmonicSegments: [Float32Array, Float32Array, Float32Array];
  /** 各フェーズのスペクトル重心 (正規化周波数 0..1) */
  spectralCentroids: [number, number, number];
  /** 各フェーズのスペクトル重心 (Hz) */
  spectralCentroidsHz: [number, number, number];
  /** 立ち上がり観測窓の開始サンプル位置 */
  attackSampleStart: number;
  /** 立ち上がり区間の非整数倍音比率 (0..1) */
  attackInharmonicity: number;
  /** 立ち上がり区間の奇数倍音比率 (0..1) */
  attackOddEvenRatio: number;
  /** 発音中 (Body) の非整数倍音 (インハーモニシティ) 比率 (0..1) */
  inharmonicity: number;
  /** 発音中 (Body) の高次倍音における奇数倍音比率 (0..1, 0.5超で奇数倍音優位) */
  oddEvenRatio: number;
  /** 0〜10ms 立ち上がり極短窓 (128サンプル) の開始位置と対数スペクトル帯域 */
  shortAttackSampleStart?: number;
  shortAttackBands?: Float32Array;
  /** 2048点長窓による定常部 第1..16倍音 dB プロファイル (0..1) */
  bodyHarmonicsDb?: Float32Array;
  /** 2048点長窓による定常部 基音エネルギー占有率 (0..1) */
  bodyFundamentalRatio?: number;
  /** 定常部の振幅揺らぎ・コーラス変調深さ (0..1) */
  chorusModulationDepth?: number;
  /** 高域 (1.5kHz..8kHz) の非倍音ブレスノイズ床比率 (0..1) */
  breathNoiseRatio?: number;
  /** 高域 (2kHz..8.5kHz) のスペクトル平坦度 (0=離散金属ピーク, 1=ホワイトノイズ) */
  highSpectralFlatness?: number;
}

export interface AnalyzeWavOptions {
  /** 解析用のターゲットサンプルレート (既定: 22050 Hz) */
  targetSampleRate?: number;
  /** 解析に使う最大長 (ms, 既定: 1400 ms) */
  maxDurationMs?: number;
}

export const ANALYSIS_BAND_COUNT = 24;
export const HARMONIC_COUNT = 12;
export const ATTACK_WINDOW_SAMPLES = 512;
/** 後方互換用の基準観測時刻 (秒) */
export const SEGMENT_START_SEC: readonly [number, number, number] = [0.012, 0.1, 0.24];

const DEFAULT_TARGET_SAMPLE_RATE = 22050;
const DEFAULT_MAX_DURATION_MS = 1400;
const FRAME_MS = 5;

function computeRms(samples: Float32Array, length: number): number {
  if (length <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < length; i++) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / length);
}

/**
 * 3ms〜30ms の範囲でアタック短窓のトランジェント（高域差分エネルギー＋振幅エネルギー）が最大になる開始位置を検出する。
 */
export function detectAttackWindowStart(
  pcm: Float32Array,
  sampleRate: number,
  winLen: number = ATTACK_WINDOW_SAMPLES
): number {
  const maxStart = Math.max(0, pcm.length - winLen);
  if (maxStart === 0) return 0;

  const minSample = 0;
  const maxScanSample = Math.min(maxStart, Math.floor(sampleRate * 0.025));
  const step = 16;

  let bestStart = minSample;
  let bestScore = -1;

  for (let s = minSample; s <= maxScanSample; s += step) {
    let sumSq = 0;
    let diffSq = 0;
    for (let i = 0; i < winLen; i++) {
      const idx = s + i;
      const v = pcm[idx];
      const prev = idx > 0 ? pcm[idx - 1] : v;
      const d = (v - prev) * 3.5;
      sumSq += v * v;
      diffSq += d * d;
    }
    const score = sumSq * 0.45 + diffSq * 0.55;
    if (score > bestScore) {
      bestScore = score;
      bestStart = s;
    }
  }
  return bestStart;
}

/**
 * 複数チャンネルの PCM データをモノラル化し、ターゲットサンプルレートへ線形補間リサンプリングする。
 * ステレオ逆相干渉による倍音消失を防ぐため、平均化後の RMS が単一チャンネルの 75% 未満なら
 * エネルギーが大きい方の単一チャンネルを採用する。
 */
export function downmixAndResample(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  targetSampleRate: number = DEFAULT_TARGET_SAMPLE_RATE
): Float32Array {
  if (channels.length === 0 || channels[0].length === 0) {
    return new Float32Array(0);
  }
  const srcLen = channels[0].length;
  const chCount = channels.length;
  let mono: Float32Array;

  if (chCount === 1) {
    mono = new Float32Array(channels[0]);
  } else {
    const mixed = new Float32Array(srcLen);
    for (let i = 0; i < srcLen; i++) {
      let sum = 0;
      for (let c = 0; c < chCount; c++) {
        sum += channels[c][i] ?? 0;
      }
      mixed[i] = sum / chCount;
    }

    let bestChIdx = 0;
    let maxChRms = computeRms(channels[0], srcLen);
    for (let c = 1; c < chCount; c++) {
      const chRms = computeRms(channels[c], srcLen);
      if (chRms > maxChRms) {
        maxChRms = chRms;
        bestChIdx = c;
      }
    }

    const mixedRms = computeRms(mixed, srcLen);
    if (maxChRms > 1e-8 && mixedRms < maxChRms * 0.75) {
      mono = new Float32Array(channels[bestChIdx]);
    } else {
      mono = mixed;
    }
  }

  if (sourceSampleRate === targetSampleRate) {
    return mono;
  }

  const ratio = sourceSampleRate / targetSampleRate;
  const dstLen = Math.max(1, Math.floor(srcLen / ratio));
  const out = new Float32Array(dstLen);
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = mono[idx] ?? 0;
    const s1 = mono[Math.min(idx + 1, srcLen - 1)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/**
 * 先頭・末尾の無音をトリムし、ピークを 1.0 に正規化する。
 */
export function trimAndNormalize(
  pcm: Float32Array,
  sampleRate: number,
  maxDurationMs: number = DEFAULT_MAX_DURATION_MS
): Float32Array {
  if (pcm.length === 0) return new Float32Array(0);

  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const abs = Math.abs(pcm[i]);
    if (abs > peak) peak = abs;
  }
  if (peak < 1e-6) {
    return new Float32Array(Math.min(pcm.length, Math.floor((sampleRate * maxDurationMs) / 1000)));
  }

  const startThreshold = peak * 0.015;
  const endThreshold = peak * 0.004;

  let startIdx = 0;
  while (startIdx < pcm.length && Math.abs(pcm[startIdx]) < startThreshold) {
    startIdx++;
  }
  startIdx = Math.max(0, startIdx - Math.floor(sampleRate * 0.002));

  let endIdx = pcm.length - 1;
  while (endIdx > startIdx && Math.abs(pcm[endIdx]) < endThreshold) {
    endIdx--;
  }
  endIdx = Math.min(pcm.length - 1, endIdx + Math.floor(sampleRate * 0.01));

  const maxSamples = Math.floor((sampleRate * maxDurationMs) / 1000);
  const length = Math.min(maxSamples, Math.max(1, endIdx - startIdx + 1));

  const out = new Float32Array(length);
  let mean = 0;
  for (let i = 0; i < length; i++) {
    mean += pcm[startIdx + i];
  }
  mean /= length;

  let normPeak = 0;
  for (let i = 0; i < length; i++) {
    const v = pcm[startIdx + i] - mean;
    out[i] = v;
    if (Math.abs(v) > normPeak) normPeak = Math.abs(v);
  }
  if (normPeak > 1e-6) {
    const inv = 1 / normPeak;
    for (let i = 0; i < length; i++) {
      out[i] *= inv;
    }
  }
  return out;
}

const FFT_SIZE = 1024;
const FFT_HALF = FFT_SIZE >> 1;
const FFT_BITREV = new Uint16Array(FFT_SIZE);
const FFT_COS = new Float32Array(FFT_HALF);
const FFT_SIN = new Float32Array(FFT_HALF);
const HANN_1024 = new Float32Array(FFT_SIZE);

{
  const logN = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let rev = 0;
    let x = i;
    for (let b = 0; b < logN; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    FFT_BITREV[i] = rev;
    HANN_1024[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
  }
  for (let k = 0; k < FFT_HALF; k++) {
    const angle = (-2 * Math.PI * k) / FFT_SIZE;
    FFT_COS[k] = Math.cos(angle);
    FFT_SIN[k] = Math.sin(angle);
  }
}

const fftReBuf = new Float32Array(FFT_SIZE);
const fftImBuf = new Float32Array(FFT_SIZE);
const fftPowerBuf = new Float32Array(FFT_HALF + 1);

/**
 * 1024点 Hann 窓 + Cooley-Tukey radix-2 FFT を実行し、パワースペクトルを fftPowerBuf に格納する。
 */
function computeFftPower(pcm: Float32Array, startSample: number, len: number): void {
  fftReBuf.fill(0);
  fftImBuf.fill(0);
  const copyLen = Math.min(FFT_SIZE, Math.max(0, pcm.length - startSample), len);
  if (copyLen === FFT_SIZE) {
    for (let i = 0; i < FFT_SIZE; i++) {
      fftReBuf[FFT_BITREV[i]] = pcm[startSample + i] * HANN_1024[i];
    }
  } else if (copyLen > 0) {
    const denom = Math.max(1, copyLen - 1);
    for (let i = 0; i < copyLen; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
      fftReBuf[FFT_BITREV[i]] = pcm[startSample + i] * w;
    }
  }

  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let i = 0; i < FFT_SIZE; i += size) {
      for (let j = 0; j < half; j++) {
        const k = j * step;
        const cos = FFT_COS[k];
        const sin = FFT_SIN[k];
        const idx1 = i + j;
        const idx2 = idx1 + half;
        const tRe = fftReBuf[idx2] * cos - fftImBuf[idx2] * sin;
        const tIm = fftReBuf[idx2] * sin + fftImBuf[idx2] * cos;
        fftReBuf[idx2] = fftReBuf[idx1] - tRe;
        fftImBuf[idx2] = fftImBuf[idx1] - tIm;
        fftReBuf[idx1] += tRe;
        fftImBuf[idx1] += tIm;
      }
    }
  }

  const normScale = 1 / Math.max(1, copyLen * copyLen);
  for (let k = 0; k <= FFT_HALF; k++) {
    const re = fftReBuf[k];
    const im = fftImBuf[k];
    fftPowerBuf[k] = (re * re + im * im) * normScale;
  }
}

/**
 * YIN の差分関数と 2048 点長窓 FFT の統一 Harmonic Comb スコアリングを使って
 * 基本周波数 (f0) と信頼度を推定する。
 */
export function estimatePitch(
  pcm: Float32Array,
  sampleRate: number
): { f0Hz: number; midiNote: number; confidence: number; hasSubHarmonic: boolean } {
  const minFreq = 42; // E1 (バスドラム・低音ベース対応)
  const maxYinFreq = 1760; // A6
  const maxAbsFreq = 3800; // ホイッスル等の超高音パーカッション対応
  const minLag = Math.max(2, Math.floor(sampleRate / maxYinFreq));
  const maxLag = Math.min(Math.floor(sampleRate / minFreq), Math.floor(pcm.length / 2));

  if (maxLag <= minLag + 2 || pcm.length < maxLag * 2) {
    return { f0Hz: 261.63, midiNote: 60, confidence: 0, hasSubHarmonic: false };
  }

  // 15ms〜160ms 付近でエネルギーが最大の区間を選ぶ (木琴等の速減衰音でも十分なS/Nを確保)
  const windowSize = Math.min(maxLag, Math.floor(pcm.length / 2));
  const maxStart = Math.max(0, pcm.length - windowSize - maxLag);
  const scanStart = Math.min(maxStart, Math.floor(sampleRate * 0.015));
  const scanEnd = Math.min(maxStart, Math.floor(sampleRate * 0.16));
  let startOffset = scanStart;
  let bestWinEnergy = -1;
  const scanStep = Math.max(1, Math.floor(sampleRate * 0.015));
  for (let s = scanStart; s <= scanEnd; s += scanStep) {
    let e = 0;
    for (let i = 0; i < windowSize; i += 2) {
      const v = pcm[s + i];
      e += v * v;
    }
    if (e > bestWinEnergy) {
      bestWinEnergy = e;
      startOffset = s;
    }
  }

  const diff = new Float32Array(maxLag + 1);
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0;
    for (let j = 0; j < windowSize; j++) {
      const d = pcm[startOffset + j] - pcm[startOffset + j + tau];
      sum += d * d;
    }
    diff[tau] = sum;
  }

  const cmndf = new Float32Array(maxLag + 1);
  cmndf[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    runningSum += diff[tau];
    cmndf[tau] = runningSum > 1e-9 ? (diff[tau] * tau) / runningSum : 1;
  }

  const threshold = 0.2;
  let primaryYinTau = -1;
  for (let tau = minLag; tau < maxLag; tau++) {
    if (cmndf[tau] < threshold) {
      while (tau + 1 <= maxLag && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      primaryYinTau = tau;
      break;
    }
  }
  if (primaryYinTau === -1) {
    let minVal = Infinity;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndf[tau] < minVal) {
        minVal = cmndf[tau];
        primaryYinTau = tau;
      }
    }
  }
  if (primaryYinTau <= 0) {
    return { f0Hz: 261.63, midiNote: 60, confidence: 0, hasSubHarmonic: false };
  }

  const parabolicYinHz = (tau: number): number => {
    let refined = tau;
    if (tau > minLag && tau < maxLag) {
      const s0 = cmndf[tau - 1];
      const s1 = cmndf[tau];
      const s2 = cmndf[tau + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-9) {
        refined = tau + Math.max(-0.5, Math.min(0.5, (s2 - s0) / denom));
      }
    }
    return sampleRate / Math.max(1, refined);
  };

  // 高精細長窓 FFT によるスペクトル解析 (44.1kHz -> 8192pt, 22.05kHz -> 4096pt で約 5.4Hz/bin)
  const hssFftSize = sampleRate >= 32000 ? 8192 : 4096;
  const hssHalf = hssFftSize >> 1;
  const hssBinHz = sampleRate / hssFftSize;
  const hssWinLen = Math.min(4096, pcm.length);
  const fftStart = Math.max(
    0,
    Math.min(pcm.length - hssWinLen, startOffset - Math.floor(hssWinLen * 0.25))
  );
  const hssPower = computeFftPowerSized(pcm, fftStart, hssWinLen, hssFftSize);

  const parabolicLongPeakHz = (k: number): number => {
    const pL = hssPower[Math.max(0, k - 1)];
    const pC = hssPower[k];
    const pR = hssPower[Math.min(hssHalf, k + 1)];
    const denomP = pL - 2 * pC + pR;
    const shift = Math.abs(denomP) > 1e-12 ? (0.5 * (pL - pR)) / denomP : 0;
    return (k + Math.max(-0.5, Math.min(0.5, shift))) * hssBinHz;
  };

  // 42..8500Hz の最大ピークパワー (dB 正規化の基準) と帯域別エネルギーを計算
  const minPeakK = Math.max(2, Math.floor(minFreq / hssBinHz));
  const maxLowPeakK = Math.min(hssHalf - 2, Math.ceil(maxYinFreq / hssBinHz));
  const maxAbsPeakK = Math.min(hssHalf - 2, Math.ceil(3600 / hssBinHz));
  const maxSpectrumK = Math.min(hssHalf - 1, Math.ceil(Math.min(8500, sampleRate * 0.45) / hssBinHz));

  let globalMaxPow = 1e-12;
  let lowBandPow = 0;
  let highBandPow = 0;
  const lowPeaks: { hz: number; pow: number }[] = [];
  let strongestHighPeak: { hz: number; pow: number } | null = null;

  for (let k = minPeakK; k <= maxSpectrumK; k++) {
    const p = hssPower[k];
    if (p > globalMaxPow) globalMaxPow = p;
    if (k <= maxLowPeakK) {
      lowBandPow += p;
    } else if (k <= maxAbsPeakK) {
      highBandPow += p;
    }
    if (p > hssPower[k - 1] && p >= hssPower[k + 1]) {
      if (k <= maxLowPeakK) {
        lowPeaks.push({ hz: parabolicLongPeakHz(k), pow: p });
      } else if (k <= maxAbsPeakK) {
        if (!strongestHighPeak || p > strongestHighPeak.pow) {
          strongestHighPeak = { hz: parabolicLongPeakHz(k), pow: p };
        }
      }
    }
  }
  lowPeaks.sort((a, b) => b.pow - a.pow);

  // 高域金属部分音が序盤支配的だがボディ後半に真の低音基音が鳴り残る場合 (Glockenspiel 等) を救済
  let lateSustainedFundHz: number | null = null;
  if (
    strongestHighPeak &&
    lowBandPow < highBandPow * 0.15 &&
    pcm.length >= Math.floor(sampleRate * 0.3)
  ) {
    const lateStart = Math.max(
      0,
      Math.min(pcm.length - hssWinLen, Math.floor(sampleRate * 0.25))
    );
    const latePower = computeFftPowerSized(pcm, lateStart, hssWinLen, hssFftSize);
    let lateMaxPow = 1e-12;
    for (let k = minPeakK; k <= maxSpectrumK; k++) {
      if (latePower[k] > lateMaxPow) lateMaxPow = latePower[k];
    }
    let bestLateLowK = -1;
    let bestLateLowPow = 0;
    for (let k = minPeakK; k <= maxLowPeakK; k++) {
      const p = latePower[k];
      if (p > latePower[k - 1] && p >= latePower[k + 1] && p > bestLateLowPow) {
        bestLateLowPow = p;
        bestLateLowK = k;
      }
    }
    if (bestLateLowK >= 0 && bestLateLowPow >= lateMaxPow * 0.016) {
      let sumAround = 0;
      let cntAround = 0;
      for (
        let k = Math.max(minPeakK, bestLateLowK - 6);
        k <= Math.min(maxLowPeakK, bestLateLowK + 6);
        k++
      ) {
        if (Math.abs(k - bestLateLowK) <= 1) continue;
        sumAround += latePower[k];
        cntAround++;
      }
      const meanAround = cntAround > 0 ? sumAround / cntAround : 0;
      if (bestLateLowPow >= meanAround * 4) {
        const pL = latePower[Math.max(0, bestLateLowK - 1)];
        const pC = latePower[bestLateLowK];
        const pR = latePower[Math.min(hssHalf, bestLateLowK + 1)];
        const denomP = pL - 2 * pC + pR;
        const shift = Math.abs(denomP) > 1e-12 ? (0.5 * (pL - pR)) / denomP : 0;
        lateSustainedFundHz =
          (bestLateLowK + Math.max(-0.5, Math.min(0.5, shift))) * hssBinHz;
      }
    }
  }

  // YIN の上位 3 局所極小 (cmndf < 0.35) を収集
  const yinValleys: { tau: number; cmndf: number; hz: number }[] = [
    { tau: primaryYinTau, cmndf: cmndf[primaryYinTau], hz: parabolicYinHz(primaryYinTau) },
  ];
  const localValleys: { tau: number; cmndf: number }[] = [];
  for (let tau = minLag + 1; tau < maxLag; tau++) {
    if (cmndf[tau] < 0.35 && cmndf[tau] <= cmndf[tau - 1] && cmndf[tau] < cmndf[tau + 1]) {
      localValleys.push({ tau, cmndf: cmndf[tau] });
    }
  }
  localValleys.sort((a, b) => a.cmndf - b.cmndf);
  for (const v of localValleys.slice(0, 3)) {
    yinValleys.push({ tau: v.tau, cmndf: v.cmndf, hz: parabolicYinHz(v.tau) });
  }

  // マルチ候補周波数を構築 (YIN 候補とそのオクターブ・1/3倍、および FFT 上位ピークの約数 1..5)
  const rawCandidates: number[] = [];
  const pushCandidateFreq = (f: number) => {
    if (f < minFreq || f > maxAbsFreq) return;
    for (const existing of rawCandidates) {
      if (Math.abs(existing - f) / existing < 0.015) return;
    }
    rawCandidates.push(f);
  };

  for (const yv of yinValleys) {
    pushCandidateFreq(yv.hz);
    pushCandidateFreq(yv.hz * 0.5);
    pushCandidateFreq(yv.hz / 3);
    pushCandidateFreq(yv.hz * 2);
  }
  for (const pk of lowPeaks.slice(0, 6)) {
    for (let m = 1; m <= 5; m++) {
      pushCandidateFreq(pk.hz / m);
    }
  }
  if (lateSustainedFundHz !== null) {
    pushCandidateFreq(lateSustainedFundHz);
  } else if (strongestHighPeak && lowBandPow < highBandPow * 0.15) {
    pushCandidateFreq(strongestHighPeak.hz);
  }

  const measureHarmStrengthDbNorm = (freq: number, f0Candidate: number): number => {
    if (freq < 25 || freq >= sampleRate * 0.45) return 0;
    const tolHz = Math.min(f0Candidate * 0.22, Math.max(hssBinHz * 1.15, freq * 0.028));
    const k0 = Math.max(1, Math.round((freq - tolHz) / hssBinHz));
    const k1 = Math.min(hssHalf - 1, Math.round((freq + tolHz) / hssBinHz));
    let pMax = 0;
    let bestK = -1;
    for (let k = k0; k <= k1; k++) {
      if (hssPower[k] > pMax) {
        pMax = hssPower[k];
        bestK = k;
      }
    }
    if (bestK < 0 || pMax <= 1e-12) return 0;
    // 探索範囲の端ビンで外側のより高いピークに向かって上昇しているだけ（隣接倍音のスロープ漏れ）なら無効
    if (bestK === k0 && k0 > 1 && hssPower[k0 - 1] > pMax * 1.05) return 0;
    if (bestK === k1 && k1 < hssHalf - 1 && hssPower[k1 + 1] > pMax * 1.05) return 0;
    // 局所エネルギーを周辺 3 bin (±1 bin) の合算で見積もる（ゼロパディング FFT の漏洩分を拾う）
    const pSum =
      hssPower[bestK] +
      (bestK > 0 ? hssPower[bestK - 1] : 0) +
      (bestK < hssHalf ? hssPower[bestK + 1] : 0);
    const dbRel = 10 * Math.log10(pSum / globalMaxPow);
    return Math.max(0, Math.min(1, (dbRel + 38) / 38));
  };

  const combWeights = [1.35, 1.15, 1.05, 0.85, 0.72, 0.62, 0.54, 0.48, 0.44, 0.4];

  let bestFreq = rawCandidates[0] ?? parabolicYinHz(primaryYinTau);
  let bestScore = -Infinity;
  let bestHasSub = false;

  for (const f of rawCandidates) {
    const s = new Float32Array(11);
    let harmScore = 0;
    for (let h = 1; h <= 10; h++) {
      const sh = measureHarmStrengthDbNorm(f * h, f);
      s[h] = sh;
      harmScore += sh * combWeights[h - 1];
    }

    let strongHarmCount = 0;
    for (let h = 1; h <= 10; h++) {
      if (s[h] >= 0.35) strongHarmCount++;
    }

    let penalty = 0;
    // 基音不在ペナルティ: 第1・第2倍音ともに空、または基音が空で高域 2〜3 本だけ一致する幽霊候補を強く抑制
    if (s[1] < 0.08 && s[2] < 0.15) {
      penalty += 2.6;
    } else if (s[1] < 0.12 && strongHarmCount <= 3) {
      penalty += 3.0;
    } else if (s[1] < 0.12) {
      penalty += 0.9;
    }

    // オクターブ上誤ロック防止: f/2 に真の奇数倍音 (0.5f, 1.5f, 2.5f) が揃っていれば f は 2*f0 の誤ロック
    if (f >= 90) {
      const sHalf1 = measureHarmStrengthDbNorm(f * 0.5, f * 0.5);
      const sHalf3 = measureHarmStrengthDbNorm(f * 1.5, f * 0.5);
      const sHalf5 = measureHarmStrengthDbNorm(f * 2.5, f * 0.5);
      if (sHalf3 > 0.25 && (sHalf1 > 0.2 || sHalf5 > 0.25)) {
        penalty += 1.45 + sHalf1 * 0.75 + sHalf3 * 0.45;
      }
    }

    // オクターブ下・2/3倍音下誤ロック防止: 奇数倍音 (1,3,5) が弱い or 1.5*f 側に明確な基音+倍音列がある場合
    const oddSum = s[1] + s[3] + s[5];
    const evenSum = s[2] + s[4] + s[6];
    const isSubHarmonicFalse = s[1] < 0.48 && oddSum < evenSum * 0.38 && s[2] > s[1] + 0.22;
    if (isSubHarmonicFalse) {
      penalty += 1.85;
    }
    if (s[1] < 0.25 && s[2] < 0.25 && s[3] > 0.45) {
      const fOneHalf = f * 1.5;
      const s15_1 = measureHarmStrengthDbNorm(fOneHalf, fOneHalf);
      const s15_3 = measureHarmStrengthDbNorm(fOneHalf * 3, fOneHalf);
      if (s15_1 > 0.3 && s15_3 > 0.25) {
        penalty += 1.9;
      }
    }

    // YIN 整合ボーナス (cmndf が低いほど高スコア)
    let yinBonus = 0;
    const candLag = Math.round(sampleRate / f);
    if (candLag >= minLag && candLag <= maxLag) {
      let localMinCmndf = cmndf[candLag];
      for (let t = Math.max(minLag, candLag - 1); t <= Math.min(maxLag, candLag + 1); t++) {
        if (cmndf[t] < localMinCmndf) localMinCmndf = cmndf[t];
      }
      yinBonus = Math.max(0, 1 - localMinCmndf) * 0.65;
    }

    const lateFundBonus =
      lateSustainedFundHz !== null && Math.abs(f - lateSustainedFundHz) / lateSustainedFundHz < 0.03
        ? 1.35
        : 0;
    const totalScore = harmScore + yinBonus + lateFundBonus - penalty;
    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestFreq = f;
      bestHasSub = false;
      // 真の f が選ばれた上で 0.5*f に 16' サブハーモニック成分が有意に残っている場合
      if (f >= 110) {
        const sSub = measureHarmStrengthDbNorm(f * 0.5, f * 0.5);
        const sSub3 = measureHarmStrengthDbNorm(f * 1.5, f * 0.5);
        if (sSub >= 0.35 && sSub3 < 0.25) {
          bestHasSub = true;
        }
      }
    }
  }

  // 精密周波数リファイン: h=1..4 倍音近傍 (±4%) の 2048 点 FFT 実ピークのパワー加重平均 + YIN ブレンド
  let refinedWeightedFreq = 0;
  let refinedWeightSum = 0;
  for (let h = 1; h <= 4; h++) {
    const targetH = bestFreq * h;
    if (targetH >= sampleRate * 0.45) break;
    const kMin = Math.max(2, Math.floor((targetH * 0.96) / hssBinHz));
    const kMax = Math.min(hssHalf - 1, Math.ceil((targetH * 1.04) / hssBinHz));
    let localPeakK = -1;
    let localPeakPow = 0;
    for (let k = kMin; k <= kMax; k++) {
      const p = hssPower[k];
      if (p >= hssPower[k - 1] && p >= hssPower[k + 1] && p > localPeakPow) {
        localPeakPow = p;
        localPeakK = k;
      }
    }
    if (localPeakK > 0 && localPeakPow > globalMaxPow * 0.005) {
      const estF0 = parabolicLongPeakHz(localPeakK) / h;
      if (Math.abs(estF0 - bestFreq) <= bestFreq * 0.045) {
        const w = localPeakPow / h;
        refinedWeightedFreq += estF0 * w;
        refinedWeightSum += w;
      }
    }
  }

  let f0Hz = refinedWeightSum > 0 ? refinedWeightedFreq / refinedWeightSum : bestFreq;
  const bestLag = Math.round(sampleRate / f0Hz);
  if (bestLag >= minLag + 1 && bestLag < maxLag) {
    let minNearTau = bestLag;
    for (let t = Math.max(minLag, bestLag - 2); t <= Math.min(maxLag, bestLag + 2); t++) {
      if (cmndf[t] < cmndf[minNearTau]) minNearTau = t;
    }
    if (cmndf[minNearTau] < 0.15) {
      const yinRefined = parabolicYinHz(minNearTau);
      if (Math.abs(yinRefined - f0Hz) <= f0Hz * 0.025) {
        f0Hz = f0Hz * 0.65 + yinRefined * 0.35;
      }
    }
  }

  f0Hz = Math.max(minFreq, Math.min(maxAbsFreq, f0Hz));

  const rawMidi = Math.round(69 + 12 * Math.log2(f0Hz / 440));
  const midiNote = Math.max(24, Math.min(108, rawMidi));

  let totalPow = 0;
  let harmPow = 0;
  const maxBin = Math.min(hssHalf, Math.ceil(Math.min(8000, sampleRate * 0.45) / hssBinHz));
  for (let k = 1; k <= maxBin; k++) {
    const freq = k * hssBinHz;
    if (freq < f0Hz * 0.4) continue;
    const p = hssPower[k];
    totalPow += p;
    const ratio = freq / f0Hz;
    const nearest = Math.max(0.5, Math.round(ratio * 2) / 2);
    const isIntegerOrHalf = nearest === 0.5 || Math.abs(nearest - Math.round(nearest)) < 1e-3;
    if (isIntegerOrHalf && Math.abs(freq - nearest * f0Hz) <= Math.max(hssBinHz * 1.6, f0Hz * 0.035)) {
      harmPow += p;
    }
  }
  const spectralHarmonicRatio = totalPow > 1e-10 ? harmPow / totalPow : 0;
  const matchedLag = Math.round(sampleRate / f0Hz);
  const cmndfAtF0 =
    matchedLag >= minLag && matchedLag <= maxLag ? cmndf[matchedLag] : cmndf[primaryYinTau];
  const cmndfConf = Math.max(0, Math.min(1, 1 - cmndfAtF0));
  const confidence = Math.max(cmndfConf, spectralHarmonicRatio * 0.95);

  return { f0Hz, midiNote, confidence, hasSubHarmonic: bestHasSub };
}

/**
 * 5ms フレームごとの正規化 RMS エンベロープを抽出する。
 */
export function extractEnvelope(
  pcm: Float32Array,
  sampleRate: number,
  frameMs: number = FRAME_MS
): Float32Array {
  const frameSamples = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const frameCount = Math.max(1, Math.ceil(pcm.length / frameSamples));
  const env = new Float32Array(frameCount);

  let maxRms = 0;
  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSamples;
    const end = Math.min(pcm.length, start + frameSamples);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      sumSq += pcm[i] * pcm[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    env[f] = rms;
    if (rms > maxRms) maxRms = rms;
  }

  if (maxRms > 1e-6) {
    const inv = 1 / maxRms;
    for (let f = 0; f < frameCount; f++) {
      env[f] *= inv;
    }
  }
  return env;
}

/**
 * 指定されたフレーム区間 [startIdx .. endIdx] の dB 減衰率 (dB/sec, 減衰方向が正) を線形回帰で求める。
 */
function computeDecaySlopeDbPerSec(
  envDb: Float32Array,
  startIdx: number,
  endIdx: number,
  frameDurationMs: number
): number {
  const s = Math.max(0, Math.min(envDb.length - 1, startIdx));
  const e = Math.max(s, Math.min(envDb.length - 1, endIdx));
  const n = e - s + 1;
  if (n < 2) return 0;

  const dtSec = frameDurationMs / 1000;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = s; i <= e; i++) {
    const x = (i - s) * dtSec;
    const y = envDb[i];
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumXX += x * x;
  }
  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-12) return 0;
  const slope = (n * sumXY - sumX * sumY) / denom;
  return Math.max(0, -slope);
}

/**
 * 音量エンベロープ (dB 曲線) から、アタック時間・持続/減衰種別・初期減衰段差・
 * 発音中減衰スロープ・リリース減衰スロープ・推奨 KeyOff 時刻を解析する。
 */
function analyzeEnvelopeTrajectory(
  envelope: Float32Array,
  frameDurationMs: number
): {
  attackMs: number;
  peakIdx: number;
  detectedEnvelopeKind: EnvelopeKind;
  suggestedKeyOffMs: number;
  initialDecayDb: number;
  initialDecayMs: number;
  bodyDecayDbPerSec: number;
  releaseDecayDbPerSec: number;
} {
  const n = envelope.length;
  const envDb = new Float32Array(n);
  let globalPeakIdx = 0;
  let globalPeakVal = 0;
  for (let i = 0; i < n; i++) {
    const v = envelope[i];
    if (v > globalPeakVal) {
      globalPeakVal = v;
      globalPeakIdx = i;
    }
    envDb[i] = 20 * Math.log10(Math.max(1e-4, v));
  }

  // 最初の主要ピーク (-0.8dB = 91% 以上に到達した最初の極大点、または globalPeakIdx)
  let peakIdx = globalPeakIdx;
  for (let i = 1; i < globalPeakIdx; i++) {
    if (envelope[i] >= 0.91 && envelope[i] >= envelope[i - 1] && envelope[i] >= (envelope[i + 1] ?? 0)) {
      peakIdx = i;
      break;
    }
  }

  let t10 = 0;
  let t90 = peakIdx;
  let t55 = peakIdx;
  for (let i = 0; i <= peakIdx; i++) {
    if (envelope[i] >= 0.1) {
      t10 = i;
      break;
    }
  }
  for (let i = t10; i <= peakIdx; i++) {
    if (envelope[i] >= 0.55) {
      t55 = i;
      break;
    }
  }
  for (let i = t10; i <= peakIdx; i++) {
    if (envelope[i] >= 0.9) {
      t90 = i;
      break;
    }
  }
  // スラップベースや撥弦・ピアノ等では、先頭15msで55%以上に急峻に立ち上がった後、
  // 低域基音の周期やボディ共鳴が遅れて膨らむため、初期急峻立ち上がり(onset55Ms <= 15ms)なら高速アタックとして扱う
  const onset55Ms = Math.max(1, (t55 - t10) * frameDurationMs);
  const fullRiseMs = Math.max(1, (t90 - t10) * frameDurationMs);
  const attackMs = onset55Ms <= 15 && fullRiseMs <= 105 ? onset55Ms : fullRiseMs;
  const totalMs = n * frameDurationMs;

  if (n < 10) {
    return {
      attackMs,
      peakIdx,
      detectedEnvelopeKind: 'decay',
      suggestedKeyOffMs: Math.round(totalMs * 0.75),
      initialDecayDb: 6,
      initialDecayMs: 40,
      bodyDecayDbPerSec: 25,
      releaseDecayDbPerSec: 35,
    };
  }

  // 有効終端 (-35dB 以上の最後のフレーム)
  let activeEndIdx = n - 1;
  while (activeEndIdx > peakIdx + 4 && envDb[activeEndIdx] < -35) {
    activeEndIdx--;
  }

  const postPeakFrames = Math.max(1, activeEndIdx - peakIdx);

  // 初期減衰の屈折点 (ピーク後 15ms〜140ms の間で減衰率が緩やかになる折れ点) を探す
  const maxKneeSearch = Math.min(
    activeEndIdx - 2,
    peakIdx + Math.max(4, Math.round(140 / frameDurationMs))
  );
  let bodyStartIdx = Math.min(activeEndIdx, peakIdx + Math.max(2, Math.round(35 / frameDurationMs)));
  let bestKneeScore = -Infinity;
  for (let k = peakIdx + 2; k <= maxKneeSearch; k++) {
    const s1 = computeDecaySlopeDbPerSec(envDb, peakIdx, k, frameDurationMs);
    const s2 = computeDecaySlopeDbPerSec(
      envDb,
      k,
      Math.min(activeEndIdx, k + Math.round(200 / frameDurationMs)),
      frameDurationMs
    );
    const score = (s1 - s2) * Math.sqrt((k - peakIdx) * frameDurationMs);
    if (score > bestKneeScore && s1 > s2 + 8) {
      bestKneeScore = score;
      bodyStartIdx = k;
    }
  }

  const initialDecayMs = Math.max(10, (bodyStartIdx - peakIdx) * frameDurationMs);
  const initialDecayDb = Math.max(0, Math.min(36, -envDb[bodyStartIdx]));

  // KeyOff によるリリース折れ曲がり点 (発音中は水平に近いが、ある時点から急減衰に転じる点) を検出
  let detectedKeyOffIdx = -1;
  let bestKeyOffRatio = 0;
  const minKeyOffIdx = Math.max(bodyStartIdx + 6, peakIdx + Math.round(80 / frameDurationMs));
  const maxKeyOffIdx = Math.max(minKeyOffIdx, activeEndIdx - 5);

  for (let k = minKeyOffIdx; k <= maxKeyOffIdx; k++) {
    // KeyOff 直前のレベルが -8.5dB (約38%) 以上残っていることが持続音の条件
    if (envDb[k] < -8.5) break;
    const beforeSlope = computeDecaySlopeDbPerSec(envDb, bodyStartIdx, k, frameDurationMs);
    const afterEnd = Math.min(n - 1, k + Math.max(6, Math.round(150 / frameDurationMs)));
    const afterSlope = computeDecaySlopeDbPerSec(envDb, k, afterEnd, frameDurationMs);
    const afterDropDb = envDb[k] - envDb[afterEnd];

    if (beforeSlope <= 11 && afterSlope >= 26 && afterDropDb >= 5 && afterSlope >= beforeSlope * 2.4) {
      const ratio = afterSlope / Math.max(3, beforeSlope);
      if (ratio > bestKeyOffRatio) {
        bestKeyOffRatio = ratio;
        detectedKeyOffIdx = k;
      }
    }
  }

  // 全体を通じた中盤〜終盤の持続性チェック
  const midStart = peakIdx + Math.floor(postPeakFrames * 0.2);
  const midEnd = Math.max(midStart + 2, peakIdx + Math.floor(postPeakFrames * 0.7));
  const tailStart = peakIdx + Math.floor(postPeakFrames * 0.75);
  let midDbSum = 0;
  for (let i = midStart; i <= midEnd; i++) midDbSum += envDb[i];
  const midDbAvg = midDbSum / Math.max(1, midEnd - midStart + 1);

  let tailDbSum = 0;
  for (let i = tailStart; i <= activeEndIdx; i++) tailDbSum += envDb[i];
  const tailDbAvg = tailDbSum / Math.max(1, activeEndIdx - tailStart + 1);

  const midSlope = computeDecaySlopeDbPerSec(envDb, midStart, midEnd, frameDurationMs);

  // sustain 判定:
  // (A) 明確な水平持続 + KeyOff 急減衰折れ点がある、または
  // (B) 終盤まで -4.5dB (約60%) 以上を維持し、かつ中盤の減衰スロープが非常に緩やか (< 6.5 dB/sec)
  // ※エレピ・ベル・FMベースのように 8〜15 dB/sec で連続減衰する音色は確実に decay と判定する
  const isFlatUntilEnd =
    midDbAvg > -3.5 &&
    tailDbAvg > -4.8 &&
    midSlope < 6.5 &&
    !(attackMs <= 15 && initialDecayDb >= 2.2 && midSlope >= 3.5);

  const isSustained = detectedKeyOffIdx !== -1 || isFlatUntilEnd;
  const detectedEnvelopeKind: EnvelopeKind = isSustained ? 'sustain' : 'decay';

  let keyOffIdx: number;
  if (detectedKeyOffIdx !== -1) {
    keyOffIdx = detectedKeyOffIdx;
  } else if (isSustained) {
    keyOffIdx = Math.floor(n * 0.72);
  } else {
    keyOffIdx = Math.floor(activeEndIdx * 0.8);
  }

  const bodyEndIdx = Math.max(bodyStartIdx + 2, detectedKeyOffIdx !== -1 ? detectedKeyOffIdx : midEnd);
  const bodyDecayDbPerSec = computeDecaySlopeDbPerSec(
    envDb,
    bodyStartIdx,
    bodyEndIdx,
    frameDurationMs
  );

  const relStartIdx = detectedKeyOffIdx !== -1 ? detectedKeyOffIdx : Math.max(bodyStartIdx, tailStart);
  const relEndIdx = Math.max(relStartIdx + 2, activeEndIdx);
  const releaseDecayDbPerSec = Math.max(
    bodyDecayDbPerSec,
    computeDecaySlopeDbPerSec(envDb, relStartIdx, relEndIdx, frameDurationMs)
  );

  return {
    attackMs,
    peakIdx,
    detectedEnvelopeKind,
    suggestedKeyOffMs: Math.round(keyOffIdx * frameDurationMs),
    initialDecayDb,
    initialDecayMs,
    bodyDecayDbPerSec,
    releaseDecayDbPerSec,
  };
}

/**
 * FFT パワースペクトル全体のうち、整数倍音 h*f0 (h=1..12) の周囲を除いた
 * 非整数倍音エネルギーの比率 (0..1) を算出する。
 */
function computeSpectralInharmonicityFromCurrentFft(
  sampleRate: number,
  f0Hz: number
): number {
  if (f0Hz < 20) return 0;

  const binHz = sampleRate / FFT_SIZE;
  const minK = Math.max(1, Math.floor((f0Hz * 0.7) / binHz));
  const maxFreq = Math.min(9000, sampleRate * 0.45);
  const maxK = Math.min(FFT_HALF, Math.ceil(maxFreq / binHz));

  let totalPower = 0;
  let inharmPower = 0;

  for (let k = minK; k <= maxK; k++) {
    const freq = k * binHz;
    const weight = 1 + Math.pow(freq / 1400, 0.55);
    const p = fftPowerBuf[k] * weight;
    totalPower += p;

    const nearestHarm = Math.max(1, Math.round(freq / f0Hz));
    const harmFreq = nearestHarm * f0Hz;
    // 低音域 (f0=65Hz等) で隣接倍音との中間まで許容幅が広がらないよう f0Hz * 0.26 を上限とする
    const tolHz = Math.min(f0Hz * 0.26, Math.max(binHz * 1.15, harmFreq * 0.035));

    const subDiff = Math.abs(freq - f0Hz * 0.5);
    const isSubHarm = subDiff <= Math.min(f0Hz * 0.18, Math.max(binHz * 1.2, f0Hz * 0.03));

    if (Math.abs(freq - harmFreq) > tolHz && !isSubHarm) {
      inharmPower += p;
    }
  }

  return totalPower > 1e-10 ? Math.min(1, inharmPower / totalPower) : 0;
}

/**
 * 1024点 Hann 窓実数 FFT のパワースペクトルを対数周波数バンドへバケット集計し、スペクトルと重心を計算する。
 */
export function computeLogSpectrum(
  pcm: Float32Array,
  startSample: number,
  lengthSamples: number,
  sampleRate: number,
  bandCount: number = ANALYSIS_BAND_COUNT
): { bands: Float32Array; centroid: number; centroidHz: number } {
  const bands = new Float32Array(bandCount);
  const len = Math.min(lengthSamples, pcm.length - startSample);
  if (len < 32) {
    return { bands, centroid: 0.25, centroidHz: 400 };
  }

  computeFftPower(pcm, startSample, len);

  const minFreq = 60;
  const maxFreq = Math.min(10000, sampleRate * 0.45);
  const logMin = Math.log(minFreq);
  const logMax = Math.log(maxFreq);
  const logSpan = logMax - logMin;
  const binHz = sampleRate / FFT_SIZE;

  let totalEnergy = 0;
  let weightedSum = 0;

  for (let b = 0; b < bandCount; b++) {
    const frac = b / (bandCount - 1);
    const fracLow = Math.max(0, (b - 0.5) / (bandCount - 1));
    const fracHigh = Math.min(1, (b + 0.5) / (bandCount - 1));
    const freqLow = b === 0 ? minFreq * 0.8 : Math.exp(logMin + logSpan * fracLow);
    const freqHigh = b === bandCount - 1 ? maxFreq * 1.05 : Math.exp(logMin + logSpan * fracHigh);

    const kStart = Math.max(1, Math.ceil(freqLow / binHz));
    const kEnd = Math.min(FFT_HALF, Math.floor(freqHigh / binHz));

    let powerSum = 0;
    if (kEnd >= kStart) {
      for (let k = kStart; k <= kEnd; k++) {
        powerSum += fftPowerBuf[k];
      }
    } else {
      const centerFreq = Math.exp(logMin + logSpan * frac);
      const nearestK = Math.max(1, Math.min(FFT_HALF, Math.round(centerFreq / binHz)));
      powerSum = fftPowerBuf[nearestK];
    }

    const centerFreq = Math.exp(logMin + logSpan * frac);
    const mag = Math.sqrt(powerSum);
    // 基音と中高域のバランスを自然に保つ穏やかな聴感重み
    const preEmphasis = 1 + Math.pow(centerFreq / 1500, 0.65);
    const compressed = Math.log1p(mag * preEmphasis * 24);
    bands[b] = compressed;

    const linearWeightedAmp = mag * preEmphasis;
    totalEnergy += linearWeightedAmp;
    weightedSum += linearWeightedAmp * frac;
  }

  let normSq = 0;
  for (let b = 0; b < bandCount; b++) normSq += bands[b] * bands[b];
  const norm = Math.sqrt(normSq);
  if (norm > 1e-8) {
    const inv = 1 / norm;
    for (let b = 0; b < bandCount; b++) bands[b] *= inv;
  }

  const centroid = totalEnergy > 1e-8 ? weightedSum / totalEnergy : 0.25;
  const centroidHz = Math.exp(logMin + logSpan * centroid);
  return { bands, centroid, centroidHz };
}

/**
 * 指定区間の第 1〜N 倍音 (1*f0 .. N*f0) の正規化エネルギー分布とインハーモニシティを計測する。
 * FFT の倍音近傍ビン積分を用いることで、デチューン (DT1) や微小なピッチ揺れがあっても倍音エネルギーを取りこぼさない。
 */
export function computeHarmonicProfile(
  pcm: Float32Array,
  startSample: number,
  lengthSamples: number,
  sampleRate: number,
  f0Hz: number,
  harmonicCount: number = HARMONIC_COUNT
): { harmonics: Float32Array; inharmonicity: number; oddEvenRatio: number } {
  const harmonics = new Float32Array(harmonicCount);
  const len = Math.min(lengthSamples, pcm.length - startSample);
  if (len < 64 || f0Hz < 20) {
    return { harmonics, inharmonicity: 0, oddEvenRatio: 0.5 };
  }

  computeFftPower(pcm, startSample, len);
  const binHz = sampleRate / FFT_SIZE;
  const nyquistLimit = sampleRate * 0.46;

  const rawWeightedMags = new Float32Array(harmonicCount);
  let oddEnergy = 0;
  let evenEnergy = 0;
  let weightedSqSum = 0;

  for (let h = 1; h <= harmonicCount; h++) {
    const freq = f0Hz * h;
    if (freq >= nyquistLimit) {
      rawWeightedMags[h - 1] = 0;
      continue;
    }
    const tolHz = Math.max(binHz * 1.5, freq * 0.032);
    const kMin = Math.max(1, Math.floor((freq - tolHz) / binHz));
    const kMax = Math.min(FFT_HALF, Math.ceil((freq + tolHz) / binHz));
    let powSum = 0;
    for (let k = kMin; k <= kMax; k++) {
      powSum += fftPowerBuf[k];
    }
    const mag = Math.sqrt(powSum);
    // 低次倍音 (h=1..4) の存在感を潰さず高次倍音も適切に捉える対数重み
    const weight = 1 + 0.35 * Math.log2(h);
    const weightedMag = mag * weight;
    rawWeightedMags[h - 1] = weightedMag;
    weightedSqSum += weightedMag * weightedMag;

    if (h >= 2) {
      if (h % 2 === 1) {
        oddEnergy += mag;
      } else {
        evenEnergy += mag;
      }
    }
  }

  const totalWeightedRms = Math.sqrt(weightedSqSum);
  if (totalWeightedRms > 1e-8) {
    for (let i = 0; i < harmonicCount; i++) {
      const rel = rawWeightedMags[i] / totalWeightedRms;
      harmonics[i] = Math.log1p(rel * 14);
    }
  }

  let normSq = 0;
  for (let i = 0; i < harmonicCount; i++) normSq += harmonics[i] * harmonics[i];
  const norm = Math.sqrt(normSq);
  if (norm > 1e-8) {
    const inv = 1 / norm;
    for (let i = 0; i < harmonicCount; i++) harmonics[i] *= inv;
  }

  const inharmonicity = computeSpectralInharmonicityFromCurrentFft(sampleRate, f0Hz);
  const oddEvenTotal = oddEnergy + evenEnergy;
  const oddEvenRatio = oddEvenTotal > 1e-8 ? oddEnergy / oddEvenTotal : 0.5;
  return { harmonics, inharmonicity, oddEvenRatio };
}

/**
 * 複数フレームのベクトル群を平均し、L2 正規化して返す。
 */
function averageNormalizedVectors(vectors: readonly Float32Array[], dim: number): Float32Array {
  const out = new Float32Array(dim);
  if (vectors.length === 0) return out;
  for (const v of vectors) {
    for (let i = 0; i < dim; i++) {
      out[i] += v[i] ?? 0;
    }
  }
  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    out[i] /= vectors.length;
    normSq += out[i] * out[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 1e-8) {
    const inv = 1 / norm;
    for (let i = 0; i < dim; i++) out[i] *= inv;
  }
  return out;
}

/**
 * モノラル PCM から FM 音色推定用の全特徴量（立ち上がり倍音と継続時間・発音中倍音・減衰/リリース特性）を抽出する。
 */
export function analyzePcmForFm(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  options?: AnalyzeWavOptions
): WavAnalysisResult {
  const targetSampleRate = options?.targetSampleRate ?? DEFAULT_TARGET_SAMPLE_RATE;
  const maxDurationMs = options?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;

  const resampled = downmixAndResample(channels, sourceSampleRate, targetSampleRate);
  const pcm = trimAndNormalize(resampled, targetSampleRate, maxDurationMs);
  const durationMs = (pcm.length / targetSampleRate) * 1000;

  const pitch = estimatePitch(pcm, targetSampleRate);
  const envelope = extractEnvelope(pcm, targetSampleRate, FRAME_MS);
  const envTraj = analyzeEnvelopeTrajectory(envelope, FRAME_MS);

  // 短時間フレーム (10ms 刻み, 窓長 512 サンプル) でスペクトル軌跡を走査し、
  // 「発音中の定常倍音」と「立ち上がりの倍音と継続時間」を分離抽出する
  const specWinLen = Math.min(512, Math.max(128, Math.floor(pcm.length / 3)));
  const stepMs = 10;
  const stepSamples = Math.max(64, Math.round((targetSampleRate * stepMs) / 1000));
  const maxScanMs =
    envTraj.detectedEnvelopeKind === 'sustain'
      ? Math.max(80, envTraj.suggestedKeyOffMs - 10)
      : Math.max(80, durationMs * 0.85);
  const maxScanSample = Math.min(
    Math.max(0, pcm.length - specWinLen),
    Math.floor((targetSampleRate * maxScanMs) / 1000)
  );

  interface FrameSpec {
    timeMs: number;
    sampleStart: number;
    envLevel: number;
    bands: Float32Array;
    centroid: number;
    centroidHz: number;
    harmonics: Float32Array;
    inharmonicity: number;
    oddEvenRatio: number;
  }

  const frames: FrameSpec[] = [];
  for (let s = 0; s <= maxScanSample; s += stepSamples) {
    const timeMs = (s / targetSampleRate) * 1000;
    const envIdx = Math.min(envelope.length - 1, Math.floor(timeMs / FRAME_MS));
    const envLevel = envelope[envIdx] ?? 0;
    if (frames.length > 3 && envLevel < 0.04) continue;

    const spec = computeLogSpectrum(pcm, s, specWinLen, targetSampleRate);
    const harm = computeHarmonicProfile(pcm, s, specWinLen, targetSampleRate, pitch.f0Hz);
    frames.push({
      timeMs,
      sampleStart: s,
      envLevel,
      bands: spec.bands,
      centroid: spec.centroid,
      centroidHz: spec.centroidHz,
      harmonics: harm.harmonics,
      inharmonicity: harm.inharmonicity,
      oddEvenRatio: harm.oddEvenRatio,
    });
  }

  if (frames.length === 0) {
    const spec0 = computeLogSpectrum(pcm, 0, specWinLen, targetSampleRate);
    const harm0 = computeHarmonicProfile(pcm, 0, specWinLen, targetSampleRate, pitch.f0Hz);
    frames.push({
      timeMs: 0,
      sampleStart: 0,
      envLevel: 1,
      bands: spec0.bands,
      centroid: spec0.centroid,
      centroidHz: spec0.centroidHz,
      harmonics: harm0.harmonics,
      inharmonicity: harm0.inharmonicity,
      oddEvenRatio: harm0.oddEvenRatio,
    });
  }

  // 1. まず後半の安定領域から定常倍音基準を作る
  //    スラップベースのように冒頭〜中盤(0〜200ms)までスラップ倍音が減衰し続け、後半で引き締まった定常ループに入る音色では、
  //    過渡期の倍音が発音中(Body)に混入しないよう、スペクトル重心が落ち着いた後半領域を定常基準として選ぶ
  const peakTimeMs = envTraj.peakIdx * FRAME_MS;
  const lateStartIdx = Math.min(
    frames.length - 1,
    Math.max(1, frames.findIndex((f) => f.timeMs >= Math.max(peakTimeMs + 50, maxScanMs * 0.35)))
  );
  const candidateRefFrames = frames
    .slice(lateStartIdx >= 0 ? lateStartIdx : Math.floor(frames.length * 0.4))
    .filter((f) => f.envLevel >= 0.07);
  const baseRefPool =
    candidateRefFrames.length > 0
      ? candidateRefFrames
      : frames.slice(-Math.max(1, Math.floor(frames.length / 2)));

  // 後半プール内の最小重心付近 (下位40%平均) を求め、重心がまだ大きく下がり続けている前半過渡フレームを除外する
  const sortedByCentroid = [...baseRefPool].sort((a, b) => a.centroidHz - b.centroidHz);
  const lowCentroidCount = Math.max(1, Math.ceil(sortedByCentroid.length * 0.4));
  const settledCentroidHz =
    sortedByCentroid.slice(0, lowCentroidCount).reduce((acc, f) => acc + f.centroidHz, 0) /
    lowCentroidCount;
  const settledRefFrames = baseRefPool.filter((f) => f.centroidHz <= settledCentroidHz * 1.22);
  const chosenRefFrames = settledRefFrames.length > 0 ? settledRefFrames : baseRefPool;

  const refHarm = averageNormalizedVectors(
    chosenRefFrames.map((f) => f.harmonics),
    HARMONIC_COUNT
  );
  const refBands = averageNormalizedVectors(
    chosenRefFrames.map((f) => f.bands),
    ANALYSIS_BAND_COUNT
  );
  const refCentroidHz =
    chosenRefFrames.reduce((acc, f) => acc + f.centroidHz, 0) / chosenRefFrames.length;

  // 2. 各フレームの「定常倍音からの立ち上がり倍音超過度 (transientExcess)」を計算し、
  //    立ち上がりの倍音ピークと、それが定常倍音へ収束するまでの継続時間 (attackHarmonicDurationMs) を求める
  const excessPerFrame = frames.map((f) => {
    let harmExcessSq = 0;
    for (let h = 1; h < HARMONIC_COUNT; h++) {
      const diff = Math.max(0, f.harmonics[h] - refHarm[h]);
      harmExcessSq += diff * diff;
    }
    let highBandExcessSq = 0;
    for (let b = 6; b < ANALYSIS_BAND_COUNT; b++) {
      const diff = Math.max(0, f.bands[b] - refBands[b]);
      highBandExcessSq += diff * diff;
    }
    const centroidBoost = Math.max(0, (f.centroidHz - refCentroidHz) / (refCentroidHz + 250));
    const inharmBoost = Math.max(0, f.inharmonicity - (chosenRefFrames[0]?.inharmonicity ?? 0));
    return (
      Math.sqrt(harmExcessSq) * 0.55 +
      Math.sqrt(highBandExcessSq) * 0.3 +
      centroidBoost * 0.25 +
      inharmBoost * 0.35
    );
  });

  // 立ち上がり区間 (0 .. max(55ms, peakTimeMs + 25ms)) で最も倍音超過が大きいフレームを特定
  const maxAttackSearchMs = Math.max(55, peakTimeMs + 25);
  let bestAtkFrameIdx = 0;
  let maxExcess = -1;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].timeMs > maxAttackSearchMs && i > 1) break;
    if (frames[i].envLevel < 0.15) continue;
    const score = excessPerFrame[i] * (0.7 + 0.3 * frames[i].envLevel);
    if (score > maxExcess) {
      maxExcess = score;
      bestAtkFrameIdx = i;
    }
  }

  const peakExcess = Math.max(0, excessPerFrame[bestAtkFrameIdx] ?? 0);
  const attackTransientStrength = Math.max(0, Math.min(1, peakExcess * 2.2));

  // 立ち上がり倍音の継続時間: peakExcess から 22% (またはノイズ床 0.035) 以下に落ち着くまでの時間 (ms)
  let settleFrameIdx = bestAtkFrameIdx + 1;
  if (attackTransientStrength >= 0.06) {
    const settleThreshold = Math.max(0.035, peakExcess * 0.24);
    settleFrameIdx = frames.length - 1;
    for (let i = bestAtkFrameIdx + 1; i < frames.length; i++) {
      if (excessPerFrame[i] <= settleThreshold) {
        settleFrameIdx = i;
        break;
      }
    }
  }
  const rawHarmDurationMs =
    attackTransientStrength >= 0.06
      ? Math.max(12, frames[settleFrameIdx].timeMs - frames[bestAtkFrameIdx].timeMs + stepMs)
      : Math.max(12, envTraj.initialDecayMs * 0.5);
  const attackHarmonicDurationMs = Math.max(12, Math.min(240, Math.round(rawHarmDurationMs)));

  // ブラス等のように立ち上がりで倍音重心が低く、徐々に倍音が開くスウェル時間 (harmonicSwellMs) の検出
  let harmonicSwellMs = 0;
  if (frames.length >= 4 && frames[0].centroidHz < refCentroidHz * 0.78) {
    for (let i = 1; i < frames.length; i++) {
      if (frames[i].centroidHz >= refCentroidHz * 0.9) {
        harmonicSwellMs = Math.min(220, Math.round(frames[i].timeMs));
        break;
      }
    }
  }

  // 3. 立ち上がり倍音が収束した後の「発音中 (Body) 区間」のフレーム群を平均して、
  //    純粋な「発音中の倍音」を確定する
  //    立ち上がりトランジェントが強い音色では、重心が定常値 (refCentroidHz * 1.22) 以下に引き締まったフレームのみを採用する
  const bodyStartFrameIdx = Math.min(frames.length - 1, Math.max(1, settleFrameIdx));
  let bodyFrames = frames
    .slice(bodyStartFrameIdx)
    .filter(
      (f) =>
        f.envLevel >= 0.08 &&
        (attackTransientStrength < 0.12 || f.centroidHz <= refCentroidHz * 1.22)
    );
  if (bodyFrames.length === 0) {
    bodyFrames = chosenRefFrames;
  }

  const bodyStartMs = Math.round(bodyFrames[0].timeMs);
  const bodyEndMs = Math.round(bodyFrames[bodyFrames.length - 1].timeMs + stepMs);

  const bodyHarmonics = averageNormalizedVectors(
    bodyFrames.map((f) => f.harmonics),
    HARMONIC_COUNT
  );
  const bodyBands = averageNormalizedVectors(
    bodyFrames.map((f) => f.bands),
    ANALYSIS_BAND_COUNT
  );
  const bodyCentroid =
    bodyFrames.reduce((acc, f) => acc + f.centroid, 0) / bodyFrames.length;
  const bodyCentroidHz =
    bodyFrames.reduce((acc, f) => acc + f.centroidHz, 0) / bodyFrames.length;
  const bodyInharmonicity =
    bodyFrames.reduce((acc, f) => acc + f.inharmonicity, 0) / bodyFrames.length;
  const bodyOddEvenRatio =
    bodyFrames.reduce((acc, f) => acc + f.oddEvenRatio, 0) / bodyFrames.length;

  // 立ち上がり (Attack) のスペクトル確定:
  // スラップベースのプル音や打鍵トランジェントが平均化で丸まらないよう、
  // トランジェントピーク位置と高域差分ピーク位置のうちスペクトル重心が高い方を採用する
  const candidateStartA = frames[bestAtkFrameIdx]?.sampleStart ?? 0;
  const candidateStartB = detectAttackWindowStart(pcm, targetSampleRate, Math.min(256, specWinLen));
  const specA = computeLogSpectrum(pcm, candidateStartA, specWinLen, targetSampleRate);
  const specB = computeLogSpectrum(pcm, candidateStartB, specWinLen, targetSampleRate);
  const useB = specB.centroidHz > specA.centroidHz * 1.08;
  const s0Start = useB ? candidateStartB : candidateStartA;
  const spec0 = useB ? specB : specA;
  const harm0 = computeHarmonicProfile(pcm, s0Start, specWinLen, targetSampleRate, pitch.f0Hz);

  // 極短アタック窓 (128サンプル ~ 5.8ms) による打鍵クリック / マレット硬度の捕捉 (Multi-Scale Spectral Loss)
  const shortWinLen = Math.min(128, Math.max(64, Math.floor(pcm.length / 4)));
  const shortAttackSampleStart = detectAttackWindowStart(pcm, targetSampleRate, shortWinLen);
  const shortAttackBands = computeLogSpectrum(pcm, shortAttackSampleStart, shortWinLen, targetSampleRate).bands;

  // サブハーモニクス (0.5 * f0) の確認 (オルガン等の16'フィート検出)
  let hasSubHarmonic = pitch.hasSubHarmonic;
  if (!hasSubHarmonic && pitch.f0Hz >= 110) {
    const bodyMidSample = bodyFrames[Math.floor(bodyFrames.length / 2)]?.sampleStart ?? 0;
    computeFftPower(pcm, bodyMidSample, Math.min(1024, pcm.length - bodyMidSample));
    const binHz = targetSampleRate / FFT_SIZE;
    const subK = Math.max(1, Math.round((pitch.f0Hz * 0.5) / binHz));
    const fundK = Math.max(1, Math.round(pitch.f0Hz / binHz));
    const subPower =
      (fftPowerBuf[Math.max(1, subK - 1)] ?? 0) +
      (fftPowerBuf[subK] ?? 0) +
      (fftPowerBuf[Math.min(FFT_HALF, subK + 1)] ?? 0);
    const fundPower =
      (fftPowerBuf[Math.max(1, fundK - 1)] ?? 0) +
      (fftPowerBuf[fundK] ?? 0) +
      (fftPowerBuf[Math.min(FFT_HALF, fundK + 1)] ?? 0);
    if (fundPower > 1e-10 && subPower >= fundPower * 0.12) {
      hasSubHarmonic = true;
    }
  }

  // 2048点長窓による精密倍音 dB・基音占有率・ブレスノイズ床・高域平坦度・コーラス揺らぎ
  const bodyCenterMs = (bodyStartMs + bodyEndMs) * 0.5;
  const longStartSample = Math.max(
    0,
    Math.min(Math.max(0, pcm.length - 2048), Math.floor((targetSampleRate * bodyCenterMs) / 1000) - 512)
  );
  const longHarm = computeLongWindowHarmonics(pcm, longStartSample, targetSampleRate, pitch.f0Hz);
  const chorusModulationDepth = computeChorusModulationDepth(
    pcm,
    targetSampleRate,
    bodyStartMs,
    bodyEndMs,
    pitch.f0Hz
  );

  // 第3セグメント (Steady Tail) は「リリース・減衰中は音色を変化させず発音中の倍音を維持する」原則に基づき、
  // 発音中倍音 (body) と同じ定常ターゲットを保持する
  return {
    pcm,
    sampleRate: targetSampleRate,
    durationMs,
    f0Hz: pitch.f0Hz,
    detectedMidiNote: pitch.midiNote,
    pitchConfidence: pitch.confidence,
    hasSubHarmonic,
    attackMs: envTraj.attackMs,
    attackHarmonicDurationMs,
    attackTransientStrength,
    harmonicSwellMs,
    detectedEnvelopeKind: envTraj.detectedEnvelopeKind,
    suggestedKeyOffMs: envTraj.suggestedKeyOffMs,
    initialDecayDb: envTraj.initialDecayDb,
    initialDecayMs: envTraj.initialDecayMs,
    bodyDecayDbPerSec: envTraj.bodyDecayDbPerSec,
    releaseDecayDbPerSec: envTraj.releaseDecayDbPerSec,
    bodyWindowMs: [bodyStartMs, bodyEndMs],
    envelope,
    frameDurationMs: FRAME_MS,
    spectralSegments: [spec0.bands, bodyBands, new Float32Array(bodyBands)],
    harmonicSegments: [harm0.harmonics, bodyHarmonics, new Float32Array(bodyHarmonics)],
    spectralCentroids: [spec0.centroid, bodyCentroid, bodyCentroid],
    spectralCentroidsHz: [spec0.centroidHz, bodyCentroidHz, bodyCentroidHz],
    attackSampleStart: s0Start,
    attackInharmonicity: harm0.inharmonicity,
    attackOddEvenRatio: harm0.oddEvenRatio,
    inharmonicity: bodyInharmonicity,
    oddEvenRatio: bodyOddEvenRatio,
    shortAttackSampleStart,
    shortAttackBands,
    bodyHarmonicsDb: longHarm.harmonicsDb,
    bodyFundamentalRatio: longHarm.fundamentalRatio,
    chorusModulationDepth,
    breathNoiseRatio: longHarm.breathNoiseRatio,
    highSpectralFlatness: longHarm.highSpectralFlatness,
  };
}
