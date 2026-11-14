/**
 * 開発時専用の YM2151 (OPM) 発音評価・比較エンジン。
 * 本アプリの YM2151 (fmgen 移植版) と実績ある基準 OPM 実装 (ymfm / tetorica-fm2612 WASM) へ
 * 同一のレジスタ書き込み列を送り、ネイティブサンプルレートでオフラインレンダリングして
 * 波形メトリクス比較および Web Audio API による A/B 聴き比べを提供する。
 *
 * ※ import.meta.env.DEV 配下からのみ読み込む想定のため、本番バンドルには含まれない。
 */
import { createYm2151, type Ym2151 as YmfmYm2151 } from 'tetorica-fm2612/ym2151.js';
import ym2151WasmFactory from 'tetorica-fm2612/generated/ym2151_wasm.js';
import ym2151WasmAsset from 'tetorica-fm2612/generated/ym2151_wasm.wasm?inline';
import type { FmToneData } from '../core/fm/FmTone';
import { Ym2151 as AppYm2151, ReferenceClockHz } from '../core/chips/fm/Ym2151';
import {
  FM_PITCH_UNIT,
  fmKcKfForPitch,
  fmToneDataToParameters,
  writeFmToneRegisters,
} from '../core/player/FmToneRegisters';

export interface OpmEvalOptions {
  tone: FmToneData;
  midiNote: number;
  clockHz?: number;
  noteOnDurationSec?: number;
  releaseDurationSec?: number;
}

export interface RenderedPcm {
  left: Float32Array;
  right: Float32Array;
  peak: number;
  rms: number;
}

export interface OpmComparisonResult {
  sampleRate: number;
  clockHz: number;
  totalFrames: number;
  noteOnFrames: number;
  app: RenderedPcm;
  ymfm: RenderedPcm;
  /** 正規化後のピアソン相関係数 (-1.0 〜 +1.0) */
  correlation: number;
  /** 正規化後の波形差分 RMS */
  normalizedRmsDiff: number;
}

let cachedYmfmChipPromise: Promise<YmfmYm2151> | null = null;

function decodeBase64DataUrl(dataUrl: string): Uint8Array {
  const commaIndex = dataUrl.indexOf(',');
  const base64 = commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getSharedYmfmChip(): Promise<YmfmYm2151> {
  if (!cachedYmfmChipPromise) {
    const isBrowser = typeof window !== 'undefined';
    const moduleOptions = isBrowser
      ? ym2151WasmAsset.startsWith('data:')
        ? { wasmBinary: decodeBase64DataUrl(ym2151WasmAsset) }
        : { locateFile: () => ym2151WasmAsset }
      : undefined;
    cachedYmfmChipPromise = createYm2151(ym2151WasmFactory, moduleOptions);
  }
  return cachedYmfmChipPromise;
}

function computePeakAndRms(left: Float32Array, right: Float32Array): { peak: number; rms: number } {
  let peak = 0;
  let sumSq = 0;
  const len = left.length;
  for (let i = 0; i < len; i++) {
    const mono = (left[i] + right[i]) * 0.5;
    const abs = Math.abs(mono);
    if (abs > peak) peak = abs;
    sumSq += mono * mono;
  }
  return {
    peak,
    rms: len > 0 ? Math.sqrt(sumSq / len) : 0,
  };
}

function computeSimilarity(app: RenderedPcm, ymfm: RenderedPcm): { correlation: number; normalizedRmsDiff: number } {
  const len = Math.min(app.left.length, ymfm.left.length);
  if (len === 0 || app.rms === 0 || ymfm.rms === 0) {
    return { correlation: 0, normalizedRmsDiff: 1 };
  }

  let dot = 0;
  let diffSq = 0;
  for (let i = 0; i < len; i++) {
    const a = ((app.left[i] + app.right[i]) * 0.5) / app.rms;
    const b = ((ymfm.left[i] + ymfm.right[i]) * 0.5) / ymfm.rms;
    dot += a * b;
    const d = a - b;
    diffSq += d * d;
  }

  return {
    correlation: dot / len,
    normalizedRmsDiff: Math.sqrt(diffSq / len),
  };
}

/**
 * 本アプリ YM2151 と ymfm YM2151 へ同一レジスタ列を書き込み、
 * ネイティブサンプルレートで PCM をレンダリングして比較結果を返す。
 */
export async function renderOpmComparison(options: OpmEvalOptions): Promise<OpmComparisonResult> {
  const clockHz = options.clockHz ?? ReferenceClockHz;
  const noteOnDurationSec = options.noteOnDurationSec ?? 0.8;
  const releaseDurationSec = options.releaseDurationSec ?? 0.4;

  const ymfmChip = await getSharedYmfmChip();
  const sampleRate = ymfmChip.sampleRate(clockHz);
  const noteOnFrames = Math.max(1, Math.round(sampleRate * noteOnDurationSec));
  const releaseFrames = Math.max(1, Math.round(sampleRate * releaseDurationSec));
  const totalFrames = noteOnFrames + releaseFrames;

  // 共通のレジスタシーケンスを組み立てる
  const params = fmToneDataToParameters(options.tone);
  const pitch = (options.midiNote - 60) * FM_PITCH_UNIT;
  const { kc, kf } = fmKcKfForPitch(pitch);

  const setupRegs: Array<[number, number]> = [];
  writeFmToneRegisters(params, 0, (reg, val) => {
    setupRegs.push([reg, val]);
  }, 3);
  setupRegs.push([0x28, kc]);
  setupRegs.push([0x30, kf << 2]);

  // 1) 本アプリ YM2151 (fmgen 移植版) レンダリング
  const appChip = new AppYm2151(clockHz);
  appChip.setChipClock(clockHz);
  appChip.initialize(sampleRate);
  appChip.reset();
  for (const [reg, val] of setupRegs) {
    appChip.setReg(reg, val);
  }
  appChip.setReg(0x08, 0x78); // Key On (4OP, ch0)

  const appIntBuf = new Int32Array(totalFrames * 2);
  appChip.mix(appIntBuf.subarray(0, noteOnFrames * 2), noteOnFrames);
  appChip.setReg(0x08, 0x00); // Key Off (ch0)
  appChip.mix(appIntBuf.subarray(noteOnFrames * 2), releaseFrames);

  const appLeft = new Float32Array(totalFrames);
  const appRight = new Float32Array(totalFrames);
  for (let i = 0; i < totalFrames; i++) {
    appLeft[i] = appIntBuf[i * 2] / 32768.0;
    appRight[i] = appIntBuf[i * 2 + 1] / 32768.0;
  }
  const appMetrics = computePeakAndRms(appLeft, appRight);
  const appRendered: RenderedPcm = { left: appLeft, right: appRight, ...appMetrics };

  // 2) 基準 YM2151 (ymfm WASM) レンダリング
  const writeYmfmReg = (reg: number, val: number) => {
    ymfmChip.write(0, reg & 0xff);
    ymfmChip.write(1, val & 0xff);
  };
  ymfmChip.reset();
  for (const [reg, val] of setupRegs) {
    writeYmfmReg(reg, val);
  }
  writeYmfmReg(0x08, 0x78); // Key On (4OP, ch0)
  const ymfmOn = ymfmChip.generateStereo(noteOnFrames);
  writeYmfmReg(0x08, 0x00); // Key Off (ch0)
  const ymfmOff = ymfmChip.generateStereo(releaseFrames);

  const ymfmLeft = new Float32Array(totalFrames);
  const ymfmRight = new Float32Array(totalFrames);
  ymfmLeft.set(ymfmOn.left, 0);
  ymfmLeft.set(ymfmOff.left, noteOnFrames);
  ymfmRight.set(ymfmOn.right, 0);
  ymfmRight.set(ymfmOff.right, noteOnFrames);

  const ymfmMetrics = computePeakAndRms(ymfmLeft, ymfmRight);
  const ymfmRendered: RenderedPcm = { left: ymfmLeft, right: ymfmRight, ...ymfmMetrics };

  const { correlation, normalizedRmsDiff } = computeSimilarity(appRendered, ymfmRendered);

  return {
    sampleRate,
    clockHz,
    totalFrames,
    noteOnFrames,
    app: appRendered,
    ymfm: ymfmRendered,
    correlation,
    normalizedRmsDiff,
  };
}
