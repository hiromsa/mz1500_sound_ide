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
  options?: {
    highBoost?: number;
    bodyExcessPenalty?: number;
    earlyBoost?: number;
    attackShortfallPenalty?: number;
  }
): number {
  if (frameCount <= 0) return 0;

  const highBoost = options?.highBoost ?? 1.0;
  const bodyExcessPenalty = options?.bodyExcessPenalty ?? 1.0;
  const earlyBoost = options?.earlyBoost ?? 1.0;
  const attackShortfallPenalty = options?.attackShortfallPenalty ?? 1.0;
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
    const frameEarlyBoost = f < 4 ? earlyBoost : 1.0;
    const isBodyFrame = f >= bodyStartFrame;

    for (let b = 0; b < MR_BAND_COUNT; b++) {
      const bandBoost = b >= 12 ? highBoost : 1.0;
      const tv = tMat[off + b];
      const cv = cMat[off + b];
      const d = tv - cv;
      // ボディ区間で高域倍音がターゲットより過剰に出る（ブラス化）場合に感度を高める
      const excessScale = isBodyFrame && b >= 10 && cv > tv ? bodyExcessPenalty : 1.0;
      // 立ち上がり先頭で高域倍音が不足する場合に感度を高める
      const shortfallScale = f < 5 && b >= 10 && cv < tv - 0.03 ? attackShortfallPenalty : 1.0;
      const w =
        bandWeights[b] * frameActivity * frameEarlyBoost * bandBoost * excessScale * shortfallScale;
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
    { highBoost: 1.3, earlyBoost: 1.45, attackShortfallPenalty: 1.45 }
  );

  // 先頭 0..16ms (attackFrames 0..4) とボディ中盤 (tfFrame 中央) の高域落差比較
  // 低音ベースでは 300Hz 付近 (バンド 6) からアタック倍音が始まるため開始バンドを適応させる
  const highStart = target.isLowBass ? 6 : 10;
  const computeHighContrast = (sig: MultiResStftSignature): number => {
    const aCount = Math.min(4, sig.attackFrameCount);
    const bodyFrame = Math.min(sig.timeFreqFrameCount - 1, Math.max(0, Math.floor(sig.timeFreqFrameCount * 0.55)));
    let atkHigh = 0;
    let bodyHigh = 0;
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
  const contrastShortfall = tContrast > 0.05 ? Math.max(0, tContrast - cContrast) : 0;
  const contrastDiff = Math.abs(tContrast - cContrast) + contrastShortfall * 1.1;
  const attackSpectralError = rawAttackStftError * 0.76 + contrastDiff * 0.24;

  // 2. 中窓時間-周波数マップ距離 (0..evalMs, 16ms刻み, 最大30フレーム)
  const tfFrames = Math.min(tSig.timeFreqFrameCount, cSig.timeFreqFrameCount);
  const timeFreqError = computeStftMatrixDistance(
    tSig.timeFreqBands,
    cSig.timeFreqBands,
    tfFrames,
    target.bandWeights,
    { bodyExcessPenalty: target.isPercussive ? 1.0 : 1.3 }
  );

  // 3. 長窓ボディ精密倍音 (2048点, 中盤 + 後半の2点, 1..16倍音 dB) + 基音保護 + 非整数倍音 + ブレスノイズ + 局所平坦度
  const computeHarmonicVecDist = (tVec: Float32Array, cVec: Float32Array): number => {
    let absSum = 0;
    let sqSum = 0;
    let wSum = 0;
    for (let h = 0; h < MR_HARMONIC_COUNT; h++) {
      // 基音・第2倍音を重視しつつ、高次倍音 (h>=3: 4倍音以降) の過剰発生（ブラス化）を強く罰する
      const baseW = h === 0 ? 2.0 : h === 1 ? 1.5 : 1 / Math.pow(h + 1, 0.3);
      const tv = tVec[h];
      const cv = cVec[h];
      const d = tv - cv;
      let asymScale = 1.0;
      if (h >= 3 && cv > tv + 0.04) {
        // ターゲット自体が静かな帯域で 4倍音以降が過剰発生＝ブラス・ノコギリ波化を強く罰する
        asymScale = tv < 0.55 ? 2.1 : 1.25;
      } else if (h >= 2 && h <= 8 && tv >= 0.5 && cv < tv - 0.06) {
        // アコーディオン・ハーモニカ・シンセブラス等の強い高次倍音不足を抑制
        asymScale = 1.45;
      } else if (h === 0 && cv < tv - 0.03) {
        // 基音がターゲットより抜ける＝ボディ低音細りを強く抑制
        asymScale = 2.0;
      } else if (h === 1 && cv < tv - 0.03) {
        // 第2倍音がターゲットより抜ける＝ベッセルゼロ点落ち・細り
        asymScale = 1.65;
      }
      const w = baseW * asymScale;
      absSum += Math.abs(d) * w;
      sqSum += d * d * w;
      wSum += w;
    }
    return (absSum / Math.max(1, wSum)) * 0.55 + Math.sqrt(sqSum / Math.max(1, wSum)) * 0.45;
  };
  const midHarmDist = computeHarmonicVecDist(tSig.bodyHarmonicsDb, cSig.bodyHarmonicsDb);
  const tailHarmDist = computeHarmonicVecDist(tSig.tailHarmonicsDb, cSig.tailHarmonicsDb);
  const harmDist = midHarmDist * 0.44 + tailHarmDist * 0.56;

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

  // ターゲットが純粋な金属離散ピーク (高クレスト/低平坦度) か、シンバル/ハイハットの高密度ノイズ (低クレスト/高平坦度) かを明確に区別
  // 特にノイズ寄りシンバル・ハイハット (「シャーン」) が突出単音ピーク (「チーン」) になるのを強く罰し、
  // 逆に十分なノイズ密度 (cFlat > tFlat) がある場合は過剰に罰しない
  const isNoisyPerc = target.isPercussive && tSig.highSpectralFlatness >= 0.14;
  const flatnessShortfall = Math.max(0, tSig.highSpectralFlatness - cSig.highSpectralFlatness);
  const flatnessExcess = Math.max(0, cSig.highSpectralFlatness - tSig.highSpectralFlatness);
  const crestExcess = Math.max(0, cSig.highSpectralCrest - tSig.highSpectralCrest);
  const crestDiff = Math.abs(tSig.highSpectralCrest - cSig.highSpectralCrest);

  const textureLoss = isNoisyPerc
    ? inharmDiff * 0.2 +
    flatnessShortfall * 1.25 +
    flatnessExcess * 0.08 +
    crestExcess * 1.5 +
    crestDiff * 0.15 +
    breathDiff * 0.12
    : target.isPercussive
      ? inharmDiff * 0.3 + flatnessDiff * 0.35 + crestDiff * 0.35 + breathDiff * 0.15
      : inharmDiff * 0.4 + breathDiff * 0.4 + flatnessDiff * 0.2;

  const bodySpectralError = target.isPercussive
    ? timeFreqError * 0.34 + textureLoss * 0.66
    : harmDist * 0.6 + timeFreqError * 0.24 + textureLoss * 0.16 + fundPenalty;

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
