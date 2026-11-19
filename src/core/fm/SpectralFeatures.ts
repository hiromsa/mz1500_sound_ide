/**
 * マルチサイズ高速 FFT (128 / 256 / 512 / 1024 / 2048) および
 * マルチ解像度 STFT (Multi-Resolution STFT) 聴感特徴抽出モジュール。
 *
 * 従来の「単一窓・L2正規化・過剰な高域ブースト」による FB=6 ブラス化や低音分解能不足を解消し、
 * 真の dB スケール時間-周波数表現と 2048点長窓による精密倍音・コーラス・ブレスノイズ解析を提供する。
 */

export const MR_BAND_COUNT = 28;
export const MR_HARMONIC_COUNT = 16;

interface FftPlan {
  readonly size: number;
  readonly half: number;
  readonly bitRev: Uint16Array;
  readonly cos: Float32Array;
  readonly sin: Float32Array;
  readonly hann: Float32Array;
  readonly re: Float32Array;
  readonly im: Float32Array;
  readonly power: Float32Array;
}

const fftPlanCache = new Map<number, FftPlan>();

export function getFftPlan(size: number): FftPlan {
  const existing = fftPlanCache.get(size);
  if (existing) return existing;

  const half = size >> 1;
  const logN = Math.round(Math.log2(size));
  const bitRev = new Uint16Array(size);
  const cos = new Float32Array(half);
  const sin = new Float32Array(half);
  const hann = new Float32Array(size);

  for (let i = 0; i < size; i++) {
    let rev = 0;
    let x = i;
    for (let b = 0; b < logN; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = rev;
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
  }

  for (let k = 0; k < half; k++) {
    const angle = (-2 * Math.PI * k) / size;
    cos[k] = Math.cos(angle);
    sin[k] = Math.sin(angle);
  }

  const plan: FftPlan = {
    size,
    half,
    bitRev,
    cos,
    sin,
    hann,
    re: new Float32Array(size),
    im: new Float32Array(size),
    power: new Float32Array(half + 1),
  };
  fftPlanCache.set(size, plan);
  return plan;
}

/**
 * 指定サイズの Hann 窓 + Cooley-Tukey radix-2 FFT を実行し、plan.power にパワースペクトルを格納する。
 * パワーは振幅^2 基準（1.0 正弦波のピークが約 0.25 になるよう copyLen^2 で正規化）。
 */
export function computeFftPowerSized(
  pcm: Float32Array,
  startSample: number,
  len: number,
  fftSize: number
): Float32Array {
  const plan = getFftPlan(fftSize);
  const { size, half, bitRev, cos, sin, hann, re, im, power } = plan;
  re.fill(0);
  im.fill(0);

  const copyLen = Math.min(size, Math.max(0, pcm.length - startSample), len);
  if (copyLen === size) {
    for (let i = 0; i < size; i++) {
      re[bitRev[i]] = pcm[startSample + i] * hann[i];
    }
  } else if (copyLen > 0) {
    const denom = Math.max(1, copyLen - 1);
    for (let i = 0; i < copyLen; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
      re[bitRev[i]] = pcm[startSample + i] * w;
    }
  }

  for (let s = 2; s <= size; s <<= 1) {
    const h = s >> 1;
    const step = size / s;
    for (let i = 0; i < size; i += s) {
      for (let j = 0; j < h; j++) {
        const k = j * step;
        const c = cos[k];
        const sn = sin[k];
        const idx1 = i + j;
        const idx2 = idx1 + h;
        const tRe = re[idx2] * c - im[idx2] * sn;
        const tIm = re[idx2] * sn + im[idx2] * c;
        re[idx2] = re[idx1] - tRe;
        im[idx2] = im[idx1] - tIm;
        re[idx1] += tRe;
        im[idx1] += tIm;
      }
    }
  }

  // Hann 窓のコヒーレントゲイン (0.5) を補正したパワースペクトル
  const normScale = 4 / Math.max(1, copyLen * copyLen);
  for (let k = 0; k <= half; k++) {
    const rv = re[k];
    const iv = im[k];
    power[k] = (rv * rv + iv * iv) * normScale;
  }
  return power;
}

export interface LogBandMapping {
  readonly bandCount: number;
  readonly kStart: Int32Array;
  readonly kEnd: Int32Array;
  readonly centerFreq: Float32Array;
  readonly perceptualWeight: Float32Array;
}

const bandMappingCache = new Map<string, LogBandMapping>();

/**
 * 対数周波数バンド (50Hz..9500Hz) の FFT ビン対応表と穏やかな聴感重みをキャッシュ生成する。
 */
export function getLogBandMapping(
  fftSize: number,
  sampleRate: number,
  bandCount: number = MR_BAND_COUNT
): LogBandMapping {
  const key = `${fftSize}_${sampleRate}_${bandCount}`;
  const cached = bandMappingCache.get(key);
  if (cached) return cached;

  const half = fftSize >> 1;
  const binHz = sampleRate / fftSize;
  const minFreq = 50;
  const maxFreq = Math.min(9500, sampleRate * 0.45);
  const logMin = Math.log(minFreq);
  const logSpan = Math.log(maxFreq) - logMin;

  const kStart = new Int32Array(bandCount);
  const kEnd = new Int32Array(bandCount);
  const centerFreq = new Float32Array(bandCount);
  const perceptualWeight = new Float32Array(bandCount);

  for (let b = 0; b < bandCount; b++) {
    const frac = b / (bandCount - 1);
    const fracLow = Math.max(0, (b - 0.5) / (bandCount - 1));
    const fracHigh = Math.min(1, (b + 0.5) / (bandCount - 1));
    const fLow = b === 0 ? minFreq * 0.75 : Math.exp(logMin + logSpan * fracLow);
    const fHigh = b === bandCount - 1 ? maxFreq * 1.05 : Math.exp(logMin + logSpan * fracHigh);
    const fc = Math.exp(logMin + logSpan * frac);

    centerFreq[b] = fc;
    const ks = Math.max(1, Math.min(half, Math.ceil(fLow / binHz)));
    const ke = Math.max(ks, Math.min(half, Math.floor(fHigh / binHz)));
    kStart[b] = ks;
    kEnd[b] = ke;

    // 過度な高域ブーストを避けた自然な等ラウドネス近似重み (基音〜中域 1.0, 超高域も 0.85..1.15)
    perceptualWeight[b] =
      fc < 150 ? 1.15 : fc < 1200 ? 1.05 : fc < 4000 ? 1.0 : 0.85;
  }

  const mapping: LogBandMapping = { bandCount, kStart, kEnd, centerFreq, perceptualWeight };
  bandMappingCache.set(key, mapping);
  return mapping;
}

const DB_FLOOR = -55;

/**
 * 現在の FFT パワースペクトルを dB スケール [0..1] (0 = -55dB以下, 1 = 0dB) の対数バンドへ集約する。
 */
function extractDbBandsFromPower(
  power: Float32Array,
  mapping: LogBandMapping,
  out: Float32Array,
  offset: number
): void {
  const { bandCount, kStart, kEnd } = mapping;
  const invSpan = 1 / -DB_FLOOR;
  for (let b = 0; b < bandCount; b++) {
    let sum = 0;
    const ks = kStart[b];
    const ke = kEnd[b];
    for (let k = ks; k <= ke; k++) {
      sum += power[k];
    }
    const db = 10 * Math.log10(Math.max(1e-10, sum));
    const norm = Math.max(0, Math.min(1, (db - DB_FLOOR) * invSpan));
    out[offset + b] = norm;
  }
}

export interface MultiResStftSignature {
  /** 短窓アタック (128点, 0..36ms, 4ms刻み, 10フレーム × MR_BAND_COUNT) */
  readonly attackBands: Float32Array;
  readonly attackFrameCount: number;
  /** 中窓時間-周波数マップ (512点, 0..evalMs, 16ms刻み, Mフレーム × MR_BAND_COUNT) */
  readonly timeFreqBands: Float32Array;
  readonly timeFreqFrameCount: number;
  /** 長窓ボディ倍音 dB プロファイル (2048点, 1..16倍音, 0..1正規化dB) */
  readonly bodyHarmonicsDb: Float32Array;
  /** 長窓ボディ後半倍音 dB プロファイル (2048点, 1..16倍音, 0..1正規化dB: 時間経過による倍音減衰検証用) */
  readonly tailHarmonicsDb: Float32Array;
  /** 長窓ボディ基音エネルギー比 (線形エネルギー全体に対する1倍音の比率) */
  readonly bodyFundamentalRatio: number;
  /** 長窓ボディ非整数倍音比率 (0..1) */
  readonly bodyInharmonicity: number;
  /** 長窓ボディ高域ノイズ床 (1.5kHz..8kHz の倍音間谷エネルギー / 全体エネルギー) */
  readonly breathNoiseRatio: number;
  /** 高域スペクトル平坦度 (2kHz..8.5kHz サブバンド局所 Wiener entropy, 0=離散金属ピーク, 1=ホワイトノイズ) */
  readonly highSpectralFlatness: number;
  /** 高域スペクトル・クレスト度 (2kHz..8.5kHz での突出単音ピークの強さ, 0=均一ノイズ「シャーン」, 1=単音突出「チーン」) */
  readonly highSpectralCrest: number;
  /** 定常部の振幅/倍音揺らぎ (コーラス・デチューンによるビート強度, 0..1) */
  readonly chorusModulationDepth: number;
  /** 先頭 80ms の 2ms 刻み高解像度立ち上がりエンベロープ (40フレーム, 0..1) */
  readonly fastAttackEnvelope: Float32Array;
  /** 全体 5ms 刻みエンベロープ (0..1) */
  readonly fullEnvelope: Float32Array;
}

/**
 * 2048点長窓 FFT を用いて、指定区間の精密な第 1..16 倍音 dB プロファイル・基音占有率・
 * インハーモニシティ・高域ブレスノイズ床・高域スペクトル平坦度を算出する。
 */
export function computeLongWindowHarmonics(
  pcm: Float32Array,
  startSample: number,
  sampleRate: number,
  f0Hz: number
): {
  harmonicsDb: Float32Array;
  fundamentalRatio: number;
  inharmonicity: number;
  breathNoiseRatio: number;
  highSpectralFlatness: number;
  highSpectralCrest: number;
} {
  const fftSize = 2048;
  const half = fftSize >> 1;
  const binHz = sampleRate / fftSize;
  const winLen = Math.min(fftSize, Math.max(256, pcm.length - startSample));
  const power = computeFftPowerSized(pcm, startSample, winLen, fftSize);

  const harmonicsDb = new Float32Array(MR_HARMONIC_COUNT);
  const nyquistLimit = sampleRate * 0.46;

  let maxHarmPow = 1e-10;
  const harmPows = new Float32Array(MR_HARMONIC_COUNT);
  let totalHarmPow = 0;

  if (f0Hz >= 25) {
    for (let h = 1; h <= MR_HARMONIC_COUNT; h++) {
      const freq = f0Hz * h;
      if (freq >= nyquistLimit) continue;
      // 隣接倍音に絶対重ならない許容幅
      const tolHz = Math.min(f0Hz * 0.32, Math.max(binHz * 1.4, freq * 0.025));
      const kMin = Math.max(1, Math.floor((freq - tolHz) / binHz));
      const kMax = Math.min(half, Math.ceil((freq + tolHz) / binHz));
      let pSum = 0;
      for (let k = kMin; k <= kMax; k++) {
        pSum += power[k];
      }
      harmPows[h - 1] = pSum;
      totalHarmPow += pSum;
      if (pSum > maxHarmPow) maxHarmPow = pSum;
    }

    const refDb = 10 * Math.log10(maxHarmPow);
    const spanDb = 50;
    for (let i = 0; i < MR_HARMONIC_COUNT; i++) {
      const db = 10 * Math.log10(Math.max(1e-12, harmPows[i]));
      harmonicsDb[i] = Math.max(0, Math.min(1, (db - (refDb - spanDb)) / spanDb));
    }
  }

  // 全体エネルギー・非整数倍音・高域ブレスノイズ床
  const minK = Math.max(1, Math.floor((Math.max(40, f0Hz * 0.7)) / binHz));
  const maxK = Math.min(half, Math.ceil(Math.min(8500, nyquistLimit) / binHz));
  const breathMinK = Math.max(minK, Math.floor(1500 / binHz));

  let totalPow = 0;
  let inharmPow = 0;
  let breathNoisePow = 0;

  for (let k = minK; k <= maxK; k++) {
    const freq = k * binHz;
    const p = power[k];
    totalPow += p;

    let isHarmonic = false;
    if (f0Hz >= 25) {
      const nearestH = Math.max(1, Math.round(freq / f0Hz));
      const hFreq = nearestH * f0Hz;
      const tolHz = Math.min(f0Hz * 0.28, Math.max(binHz * 1.3, hFreq * 0.028));
      const isSub = Math.abs(freq - f0Hz * 0.5) <= Math.min(f0Hz * 0.18, binHz * 1.5);
      if (Math.abs(freq - hFreq) <= tolHz || isSub) {
        isHarmonic = true;
      }
    }
    if (!isHarmonic) {
      inharmPow += p;
      if (k >= breathMinK) {
        breathNoisePow += p;
      }
    }
  }

  // サブバンド局所スペクトル平坦度 (2kHz..8.5kHz を 5 サブバンドに分割して Wiener entropy 平均):
  // 帯域の傾き (ハイパス形状) の影響を除去し、「シャーン (連続ノイズ)」と「チーン (離散ピーク)」を正確に分離する
  const subEdges = [2000, 3000, 4200, 5600, 7000, Math.min(8500, nyquistLimit)];
  let subFlatSum = 0;
  let subFlatWeight = 0;
  let subCrestSum = 0;
  for (let s = 0; s < subEdges.length - 1; s++) {
    const f0Sub = subEdges[s];
    const f1Sub = subEdges[s + 1];
    if (f1Sub <= f0Sub + binHz * 4) continue;
    const k0 = Math.max(1, Math.floor(f0Sub / binHz));
    const k1 = Math.min(half, Math.ceil(f1Sub / binHz));
    const cnt = k1 - k0 + 1;
    if (cnt < 4) continue;
    let logSum = 0;
    let linSum = 0;
    let peakPow = 0;
    for (let k = k0; k <= k1; k++) {
      const ps = Math.max(1e-12, power[k]);
      logSum += Math.log(ps);
      linSum += ps;
      if (ps > peakPow) peakPow = ps;
    }
    if (linSum > 1e-10) {
      const meanPow = linSum / cnt;
      const flat = Math.min(1, Math.exp(logSum / cnt) / meanPow);
      // 帯域内の最大ピーク÷平均パワー (dB): 均一ノイズなら 6..10dB、単音ピーク突出 (チーン) なら 18..28dB
      const crestDb = 10 * Math.log10(Math.max(1, peakPow / meanPow));
      const crestNorm = Math.max(0, Math.min(1, (crestDb - 7) / 18));
      const w = Math.sqrt(linSum);
      subFlatSum += flat * w;
      subCrestSum += crestNorm * w;
      subFlatWeight += w;
    }
  }

  const fundamentalRatio = totalPow > 1e-10 ? harmPows[0] / totalPow : 0;
  const inharmonicity = totalPow > 1e-10 ? Math.min(1, inharmPow / totalPow) : 0;
  // 高域 (1.5kHz..8kHz) 非倍音ノイズ床を dB スケール (-48dB..0dB -> 0..1) で計測し、
  // フルート・尺八・ボトルの微弱な息漏れノイズも聴感どおりに捉える
  const breathDb = totalPow > 1e-10 ? 10 * Math.log10(Math.max(1e-6, breathNoisePow / totalPow)) : -60;
  const breathNoiseRatio = Math.max(0, Math.min(1, (breathDb + 48) / 48));
  const highSpectralFlatness = subFlatWeight > 1e-10 ? Math.min(1, subFlatSum / subFlatWeight) : 0;
  const highSpectralCrest = subFlatWeight > 1e-10 ? Math.min(1, subCrestSum / subFlatWeight) : 0;

  return {
    harmonicsDb,
    fundamentalRatio,
    inharmonicity,
    breathNoiseRatio,
    highSpectralFlatness,
    highSpectralCrest,
  };
}

/**
 * 定常ボディ区間のエンベロープ変動（トレンド除去後の 1.5Hz〜16Hz 帯域の揺らぎ）から
 * コーラス / デチューン変調深さ (0..1) を計測する。
 */
export function computeChorusModulationDepth(
  pcm: Float32Array,
  sampleRate: number,
  bodyStartMs: number,
  bodyEndMs: number,
  f0Hz: number = 220
): number {
  const startMs = Math.max(40, bodyStartMs);
  const endMs = Math.min((pcm.length / sampleRate) * 1000 - 10, Math.max(startMs + 80, bodyEndMs));
  const spanMs = endMs - startMs;
  if (spanMs < 70) return 0;

  // 低音 (例: 65Hz = 15.3ms) の基本周期リップルが偽のコーラス揺らぎにならないよう、
  // 窓長は必ず基音 1.2 周期以上を確保し、ステップは 4ms に保つ
  const periodMs = 1000 / Math.max(45, f0Hz);
  const winMs = Math.max(6, Math.min(28, periodMs * 1.25));
  const winSamples = Math.max(32, Math.round((sampleRate * winMs) / 1000));
  const stepMs = 4;
  const stepSamples = Math.max(16, Math.round((sampleRate * stepMs) / 1000));
  const startSample = Math.floor((sampleRate * startMs) / 1000);
  const maxStart = Math.max(0, pcm.length - winSamples);
  const count = Math.min(80, Math.floor(Math.max(0, Math.min(maxStart, startSample + Math.floor((spanMs / 1000) * sampleRate)) - startSample) / stepSamples));
  if (count < 14) return 0;

  const envDb = new Float32Array(count);
  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < count; i++) {
    const s = startSample + i * stepSamples;
    const e = Math.min(pcm.length, s + winSamples);
    let sq = 0;
    for (let j = s; j < e; j++) {
      const v = pcm[j];
      sq += v * v;
    }
    const rms = Math.sqrt(sq / Math.max(1, e - s));
    const db = 20 * Math.log10(Math.max(1e-4, rms));
    envDb[i] = db;
    meanX += i;
    meanY += db;
  }
  meanX /= count;
  meanY /= count;

  // 線形トレンド（自然減衰スロープ）を除去し、純粋な揺らぎ成分（コーラスビート）の標準偏差を求める
  let num = 0;
  let den = 0;
  for (let i = 0; i < count; i++) {
    const dx = i - meanX;
    num += dx * (envDb[i] - meanY);
    den += dx * dx;
  }
  const slope = den > 1e-9 ? num / den : 0;

  // 3点移動平均で高周波リップル（低音f0周期の漏れ）を抑え、1.5〜16Hz のコーラス揺らぎだけ抽出
  const detrended = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    detrended[i] = envDb[i] - (meanY + slope * (i - meanX));
  }
  let varSum = 0;
  let zeroCrossings = 0;
  let prevSm = 0;
  for (let i = 1; i < count - 1; i++) {
    const sm = (detrended[i - 1] + detrended[i] * 2 + detrended[i + 1]) * 0.25;
    varSum += sm * sm;
    if (i > 1 && ((prevSm < 0 && sm >= 0) || (prevSm >= 0 && sm < 0))) {
      zeroCrossings++;
    }
    prevSm = sm;
  }
  const stdDb = Math.sqrt(varSum / Math.max(1, count - 2));
  // ゼロ交差が極端に少ない（単調なカーブ）場合はコーラスではなく減衰曲率なので割り引く
  const oscFactor = zeroCrossings >= 2 ? 1.0 : 0.35;
  return Math.max(0, Math.min(1, (stdDb * oscFactor) / 3.5));
}

/**
 * PCM 波形からマルチ解像度 STFT 特徴量セット (MultiResStftSignature) を高速抽出する。
 */
export function extractMultiResStftSignature(
  pcm: Float32Array,
  sampleRate: number,
  f0Hz: number,
  evalDurationMs: number,
  bodyWindowMs: [number, number]
): MultiResStftSignature {
  const maxSamples = Math.min(pcm.length, Math.floor((sampleRate * evalDurationMs) / 1000));
  const subPcm = maxSamples < pcm.length ? pcm.subarray(0, maxSamples) : pcm;

  // 1. 先頭 80ms の 2ms 刻み高解像度立ち上がりエンベロープ (40フレーム)
  const fastFrames = 40;
  const fastStepSamples = Math.max(8, Math.round((sampleRate * 2) / 1000));
  const fastAttackEnvelope = new Float32Array(fastFrames);
  let globalMaxRms = 1e-6;

  // 2. 全体 5ms 刻みエンベロープ
  const fullStepSamples = Math.max(16, Math.round((sampleRate * 5) / 1000));
  const fullFrames = Math.max(1, Math.ceil(subPcm.length / fullStepSamples));
  const fullEnvelope = new Float32Array(fullFrames);
  for (let f = 0; f < fullFrames; f++) {
    const s = f * fullStepSamples;
    const e = Math.min(subPcm.length, s + fullStepSamples);
    let sq = 0;
    for (let i = s; i < e; i++) sq += subPcm[i] * subPcm[i];
    const rms = Math.sqrt(sq / Math.max(1, e - s));
    fullEnvelope[f] = rms;
    if (rms > globalMaxRms) globalMaxRms = rms;
  }
  const invGlobalRms = 1 / globalMaxRms;
  for (let f = 0; f < fullFrames; f++) fullEnvelope[f] *= invGlobalRms;

  for (let f = 0; f < fastFrames; f++) {
    const s = f * fastStepSamples;
    if (s >= subPcm.length) break;
    const e = Math.min(subPcm.length, s + fastStepSamples);
    let sq = 0;
    for (let i = s; i < e; i++) sq += subPcm[i] * subPcm[i];
    fastAttackEnvelope[f] = Math.min(1, Math.sqrt(sq / Math.max(1, e - s)) * invGlobalRms);
  }

  // 3. 短窓アタック STFT (128点, 0..36ms, 4ms刻み = 10フレーム)
  const attackFrameCount = 10;
  const attackBands = new Float32Array(attackFrameCount * MR_BAND_COUNT);
  const atkMapping = getLogBandMapping(256, sampleRate, MR_BAND_COUNT);
  const atkStepSamples = Math.round((sampleRate * 4) / 1000);
  for (let f = 0; f < attackFrameCount; f++) {
    const s = Math.min(Math.max(0, subPcm.length - 128), f * atkStepSamples);
    const pow = computeFftPowerSized(subPcm, s, 128, 256);
    extractDbBandsFromPower(pow, atkMapping, attackBands, f * MR_BAND_COUNT);
  }

  // 4. 中窓時間-周波数マップ (512点, 0..evalDurationMs, 16ms刻み)
  const tfStepSamples = Math.round((sampleRate * 16) / 1000);
  const timeFreqFrameCount = Math.max(
    1,
    Math.min(30, Math.floor(Math.max(0, subPcm.length - 256) / Math.max(1, tfStepSamples)) + 1)
  );
  const timeFreqBands = new Float32Array(timeFreqFrameCount * MR_BAND_COUNT);
  const tfMapping = getLogBandMapping(512, sampleRate, MR_BAND_COUNT);
  for (let f = 0; f < timeFreqFrameCount; f++) {
    const s = Math.min(Math.max(0, subPcm.length - 512), f * tfStepSamples);
    const pow = computeFftPowerSized(subPcm, s, 512, 512);
    extractDbBandsFromPower(pow, tfMapping, timeFreqBands, f * MR_BAND_COUNT);
  }

  // 5. 長窓ボディ倍音 (2048点) — ボディ前半 (110ms付近) と後半 (260ms付近) の 2 点で計測
  const bodyCenterMs = Math.min(
    evalDurationMs - 50,
    Math.max(55, (bodyWindowMs[0] + bodyWindowMs[1]) * 0.42)
  );
  const bodyStartSample = Math.max(
    0,
    Math.min(Math.max(0, subPcm.length - 2048), Math.floor((sampleRate * bodyCenterMs) / 1000) - 512)
  );
  const longHarm = computeLongWindowHarmonics(subPcm, bodyStartSample, sampleRate, f0Hz);

  const tailCenterMs = Math.min(
    evalDurationMs - 45,
    Math.max(bodyCenterMs + 70, Math.min(300, bodyWindowMs[1] * 0.8))
  );
  const tailStartSample = Math.max(
    0,
    Math.min(Math.max(0, subPcm.length - 2048), Math.floor((sampleRate * tailCenterMs) / 1000) - 512)
  );
  const tailHarm =
    evalDurationMs >= 320 && tailStartSample > bodyStartSample + 256
      ? computeLongWindowHarmonics(subPcm, tailStartSample, sampleRate, f0Hz)
      : longHarm;

  // 6. 定常部のコーラス変調深さ
  const chorusModulationDepth = computeChorusModulationDepth(
    subPcm,
    sampleRate,
    bodyWindowMs[0],
    Math.min(evalDurationMs, bodyWindowMs[1]),
    f0Hz
  );

  return {
    attackBands,
    attackFrameCount,
    timeFreqBands,
    timeFreqFrameCount,
    bodyHarmonicsDb: longHarm.harmonicsDb,
    tailHarmonicsDb: tailHarm.harmonicsDb,
    bodyFundamentalRatio: longHarm.fundamentalRatio,
    bodyInharmonicity: longHarm.inharmonicity,
    breathNoiseRatio: longHarm.breathNoiseRatio,
    highSpectralFlatness: longHarm.highSpectralFlatness,
    highSpectralCrest: longHarm.highSpectralCrest,
    chorusModulationDepth,
    fastAttackEnvelope,
    fullEnvelope,
  };
}
