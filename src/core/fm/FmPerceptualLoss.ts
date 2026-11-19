/**
 * WAV ターゲットと YM2151 レンダリング候補の聴感距離を計算する
 * マルチ解像度 STFT 損失関数 (Multi-Resolution STFT + Harmonic + Envelope + Chorus Loss)。
 *
 * 従来の「L2正規化単一窓 + 過剰な高域ブースト」による FB=6 ブラス化を根絶するため、
 * すべてのスペクトル比較をグローバルピーク基準の dB スケールと 2048点長窓精密倍音で行う。
 */

import {
  MR_BAND_COUNT,
  MR_HARMONIC_COUNT,
  type MultiResStftSignature,
  extractMultiResStftSignature,
  getLogBandMapping,
} from './SpectralFeatures';
import type { WavAnalysisResult } from './WavToneAnalyzer';

export interface PerceptualLossMetrics {
  readonly totalLoss: number;
  readonly envelopeError: number;
  readonly spectralError: number;
  readonly attackSpectralError: number;
  readonly bodySpectralError: number;
  readonly chorusError: number;
}

export interface TargetPerceptualProfile {
  readonly sampleRate: number;
  readonly f0Hz: number;
  readonly evalDurationMs: number;
  readonly bodyWindowMs: [number, number];
  readonly pitchConfidence: number;
  readonly signature: MultiResStftSignature;
  readonly bandWeights: Float32Array;
  readonly isPercussive: boolean;
  readonly isLowBass: boolean;
}

/**
 * ターゲット WAV 解析結果から、候補評価で再利用するマルチ解像度 STFT ターゲットプロファイルを構築する。
 */
export function buildTargetPerceptualProfile(
  analysis: WavAnalysisResult,
  evalDurationMs: number
): TargetPerceptualProfile {
  const signature = extractMultiResStftSignature(
    analysis.pcm,
    analysis.sampleRate,
    analysis.f0Hz,
    evalDurationMs,
    analysis.bodyWindowMs
  );
  const mapping = getLogBandMapping(512, analysis.sampleRate, MR_BAND_COUNT);
  const isPercussive =
    analysis.pitchConfidence < 0.5 ||
    (signature.bodyInharmonicity >= 0.52 && signature.bodyFundamentalRatio < 0.14);
  const isLowBass = !isPercussive && analysis.f0Hz < 145;

  return {
    sampleRate: analysis.sampleRate,
    f0Hz: analysis.f0Hz,
    evalDurationMs,
    bodyWindowMs: analysis.bodyWindowMs,
    pitchConfidence: analysis.pitchConfidence,
    signature,
    bandWeights: mapping.perceptualWeight,
    isPercussive,
    isLowBass,
  };
}

/**
 * 2つの時間-周波数 dB バンド行列 (frames × MR_BAND_COUNT) の聴感距離を計算する。
 * グローバル dB 一致度 (L1/L2) と、フレーム内相対スペクトル形状一致度の両方を評価する。
 */
function computeStftMatrixDistance(
  tMat: Float32Array,
  cMat: Float32Array,
  frameCount: number,
  bandWeights: Float32Array,
  options?: { highBoost?: number; bodyExcessPenalty?: number }
): number {
  if (frameCount <= 0) return 0;

  const highBoost = options?.highBoost ?? 1.0;
  const bodyExcessPenalty = options?.bodyExcessPenalty ?? 1.0;
  const bodyStartFrame = Math.floor(frameCount * 0.35);

  let absSum = 0;
  let sqSum = 0;
  let shapeAbsSum = 0;
  let weightTotal = 0;

  for (let f = 0; f < frameCount; f++) {
    const off = f * MR_BAND_COUNT;
    let tMean = 0;
    let cMean = 0;
    for (let b = 0; b < MR_BAND_COUNT; b++) {
      tMean += tMat[off + b];
      cMean += cMat[off + b];
    }
    tMean /= MR_BAND_COUNT;
    cMean /= MR_BAND_COUNT;

    // 無音に近いフレームは重みを下げてノイズ床の影響を軽減
    const frameActivity = Math.max(0.15, Math.min(1.0, (tMean + cMean) * 2.5));
    const isBodyFrame = f >= bodyStartFrame;

    for (let b = 0; b < MR_BAND_COUNT; b++) {
      const bandBoost = b >= 12 ? highBoost : 1.0;
      const tv = tMat[off + b];
      const cv = cMat[off + b];
      const d = tv - cv;
      // ボディ区間で高域倍音がターゲットより過剰に出る（ブラス化）場合に感度を高める
      const excessScale = isBodyFrame && b >= 10 && cv > tv ? bodyExcessPenalty : 1.0;
      const w = bandWeights[b] * frameActivity * bandBoost * excessScale;
      absSum += Math.abs(d) * w;
      sqSum += d * d * w;

      const dShape = (tv - tMean) - (cv - cMean);
      shapeAbsSum += Math.abs(dShape) * w;
      weightTotal += w;
    }
  }

  if (weightTotal <= 1e-8) return 0;
  const l1 = absSum / weightTotal;
  const rmse = Math.sqrt(sqSum / weightTotal);
  const shapeL1 = shapeAbsSum / weightTotal;
  return l1 * 0.45 + rmse * 0.35 + shapeL1 * 0.2;
}

/**
 * レンダリングされた候補 PCM とターゲットプロファイルの聴感損失を計算する。
 */
export function evaluatePerceptualLoss(
  renderedPcm: Float32Array,
  target: TargetPerceptualProfile
): PerceptualLossMetrics {
  const cSig = extractMultiResStftSignature(
    renderedPcm,
    target.sampleRate,
    target.f0Hz,
    target.evalDurationMs,
    target.bodyWindowMs
  );
  const tSig = target.signature;

  // 無音チェック
  let envEnergy = 0;
  for (let i = 0; i < cSig.fullEnvelope.length; i++) envEnergy += cSig.fullEnvelope[i];
  const silencePenalty = envEnergy < 0.25 ? 2.5 : 0;

  // 1. 短窓アタック STFT 距離 (0..36ms, 4ms刻み, 10フレーム) + アタック/ボディ高域コントラスト一致度
  const atkFrames = Math.min(tSig.attackFrameCount, cSig.attackFrameCount);
  const rawAttackStftError = computeStftMatrixDistance(
    tSig.attackBands,
    cSig.attackBands,
    atkFrames,
    target.bandWeights,
    { highBoost: 1.25 }
  );

  // 先頭 0..16ms (attackFrames 0..4) とボディ中盤 (tfFrame 中央) の高域 (バンド 10..27) 落差比較
  const computeHighContrast = (sig: MultiResStftSignature): number => {
    const aCount = Math.min(4, sig.attackFrameCount);
    const bodyFrame = Math.min(sig.timeFreqFrameCount - 1, Math.max(0, Math.floor(sig.timeFreqFrameCount * 0.55)));
    let atkHigh = 0;
    let bodyHigh = 0;
    const highStart = 10;
    const highN = MR_BAND_COUNT - highStart;
    for (let f = 0; f < aCount; f++) {
      const off = f * MR_BAND_COUNT;
      for (let b = highStart; b < MR_BAND_COUNT; b++) atkHigh += sig.attackBands[off + b];
    }
    atkHigh /= Math.max(1, aCount * highN);
    const bOff = bodyFrame * MR_BAND_COUNT;
    for (let b = highStart; b < MR_BAND_COUNT; b++) bodyHigh += sig.timeFreqBands[bOff + b];
    bodyHigh /= Math.max(1, highN);
    return atkHigh - bodyHigh;
  };
  const tContrast = computeHighContrast(tSig);
  const cContrast = computeHighContrast(cSig);
  const contrastDiff = Math.abs(tContrast - cContrast);
  const attackSpectralError = rawAttackStftError * 0.82 + contrastDiff * 0.18;

  // 2. 中窓時間-周波数マップ距離 (0..evalMs, 16ms刻み, 最大30フレーム)
  const tfFrames = Math.min(tSig.timeFreqFrameCount, cSig.timeFreqFrameCount);
  const timeFreqError = computeStftMatrixDistance(
    tSig.timeFreqBands,
    cSig.timeFreqBands,
    tfFrames,
    target.bandWeights,
    { bodyExcessPenalty: target.isPercussive ? 1.0 : 1.3 }
  );

  // 3. 長窓ボディ精密倍音 (2048点, 1..16倍音 dB) + 基音保護 + 非整数倍音 + ブレスノイズ + 高域平坦度
  let harmAbs = 0;
  let harmSq = 0;
  let harmWSum = 0;
  for (let h = 0; h < MR_HARMONIC_COUNT; h++) {
    // 基音と低次倍音 (1..6) を重視しつつ 16倍音まで自然にカバー
    const w = h === 0 ? 1.8 : 1 / Math.pow(h + 1, 0.3);
    const d = tSig.bodyHarmonicsDb[h] - cSig.bodyHarmonicsDb[h];
    harmAbs += Math.abs(d) * w;
    harmSq += d * d * w;
    harmWSum += w;
  }
  const harmDist =
    (harmAbs / Math.max(1, harmWSum)) * 0.55 + Math.sqrt(harmSq / Math.max(1, harmWSum)) * 0.45;

  // 基音占有率の不足ペナルティ (ベース低音抜け・木琴/ベルの音程崩壊を防止)
  let fundPenalty = 0;
  if (!target.isPercussive && target.pitchConfidence >= 0.45 && tSig.bodyFundamentalRatio >= 0.08) {
    const shortfall = Math.max(0, tSig.bodyFundamentalRatio * 0.72 - cSig.bodyFundamentalRatio);
    const weight = target.isLowBass ? 1.8 : 1.25;
    fundPenalty = shortfall * weight;
  }

  // 非整数倍音比・高域ブレスノイズ床・高域スペクトル平坦度の一致度
  const inharmDiff = Math.abs(tSig.bodyInharmonicity - cSig.bodyInharmonicity);
  const breathDiff = Math.abs(tSig.breathNoiseRatio - cSig.breathNoiseRatio);
  const flatnessDiff = Math.abs(tSig.highSpectralFlatness - cSig.highSpectralFlatness);

  // ターゲットが純粋な金属離散ピーク (平坦度が低い) か、シンバル/ハイハットの高密度金属ノイズ (平坦度が高い) かを明確に区別
  // 特にシンバル・ハイハット (高平坦度「シャン」) が離散ピーク (低平坦度「チン」) になる不足誤差を強く罰する
  const flatnessShortfall = Math.max(0, tSig.highSpectralFlatness - cSig.highSpectralFlatness);
  const textureLoss = target.isPercussive
    ? inharmDiff * 0.3 + flatnessDiff * 0.45 + flatnessShortfall * 0.75 + breathDiff * 0.2
    : inharmDiff * 0.4 + breathDiff * 0.4 + flatnessDiff * 0.2;

  const bodySpectralError = target.isPercussive
    ? timeFreqError * 0.42 + textureLoss * 0.58
    : harmDist * 0.5 + timeFreqError * 0.28 + textureLoss * 0.22 + fundPenalty;

  // 4. 高解像度立ち上がりエンベロープ (0..80ms, 2ms刻み) + 全体エンベロープ (5ms刻み)
  const fastLen = Math.min(tSig.fastAttackEnvelope.length, cSig.fastAttackEnvelope.length);
  let fastSq = 0;
  for (let i = 0; i < fastLen; i++) {
    const tl = tSig.fastAttackEnvelope[i];
    const cl = cSig.fastAttackEnvelope[i];
    const dLin = tl - cl;
    const dDb = (20 * Math.log10(Math.max(1e-3, tl)) - 20 * Math.log10(Math.max(1e-3, cl))) / 60;
    const d = dLin * 0.6 + dDb * 0.4;
    fastSq += d * d;
  }
  const fastEnvErr = Math.sqrt(fastSq / Math.max(1, fastLen));

  const fullLen = Math.min(tSig.fullEnvelope.length, cSig.fullEnvelope.length);
  let fullSq = 0;
  for (let i = 0; i < fullLen; i++) {
    const tl = tSig.fullEnvelope[i];
    const cl = cSig.fullEnvelope[i];
    const dLin = tl - cl;
    const dDb = (20 * Math.log10(Math.max(1e-3, tl)) - 20 * Math.log10(Math.max(1e-3, cl))) / 60;
    const d = dLin * 0.5 + dDb * 0.5;
    fullSq += d * d;
  }
  const fullEnvErr = Math.sqrt(fullSq / Math.max(1, fullLen));
  const envelopeError = fastEnvErr * 0.45 + fullEnvErr * 0.55;

  // 5. コーラス・デチューン揺らぎ一致度
  const chorusError =
    tSig.chorusModulationDepth >= 0.06
      ? Math.abs(tSig.chorusModulationDepth - cSig.chorusModulationDepth)
      : Math.max(0, cSig.chorusModulationDepth - tSig.chorusModulationDepth - 0.1) * 0.5;

  const spectralError = timeFreqError * 0.45 + bodySpectralError * 0.35 + attackSpectralError * 0.2;
  const totalLoss =
    timeFreqError * 0.31 +
    bodySpectralError * 0.24 +
    attackSpectralError * 0.21 +
    envelopeError * 0.155 +
    chorusError * 0.085 +
    silencePenalty;

  return {
    totalLoss,
    envelopeError,
    spectralError,
    attackSpectralError,
    bodySpectralError,
    chorusError,
  };
}
