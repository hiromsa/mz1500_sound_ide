import { describe, expect, it } from 'vitest';
import {
  buildTargetPerceptualProfile,
  evaluatePerceptualLoss,
} from '../FmPerceptualLoss';
import {
  computeChorusModulationDepth,
  computeLongWindowHarmonics,
} from '../SpectralFeatures';
import { analyzePcmForFm, estimatePitch } from '../WavToneAnalyzer';
import {
  findAttackRateForMs,
  findDecayRateForDbAndMs,
  findReleaseRateForDbPerSec,
  getAttackTimingMsForEffectiveRate,
} from '../Ym2151EgModel';

describe('Ym2151EgModel', () => {
  it('実効アタックレートが上がるほど立ち上がり時間が単調減少する', () => {
    const t20 = getAttackTimingMsForEffectiveRate(20).rise10To90Ms;
    const t32 = getAttackTimingMsForEffectiveRate(32).rise10To90Ms;
    const t48 = getAttackTimingMsForEffectiveRate(48).rise10To90Ms;
    const t62 = getAttackTimingMsForEffectiveRate(62).rise10To90Ms;

    expect(t20).toBeGreaterThan(t32);
    expect(t32).toBeGreaterThan(t48);
    expect(t48).toBeGreaterThan(t62);
    expect(t62).toBeLessThan(1);
  });

  it('目標アタック時間・減衰時間・リリース速度から妥当な YM2151 レートを逆算できる', () => {
    expect(findAttackRateForMs(1, 0)).toBe(31);
    const arFast = findAttackRateForMs(8, 0);
    const arSlow = findAttackRateForMs(80, 0);
    expect(arFast).toBeGreaterThan(arSlow);

    const dFast = findDecayRateForDbAndMs(18, 25, 0);
    const dSlow = findDecayRateForDbAndMs(18, 300, 0);
    expect(dFast).toBeGreaterThan(dSlow);

    const rFast = findReleaseRateForDbPerSec(120, 0);
    const rSlow = findReleaseRateForDbPerSec(15, 0);
    expect(rFast).toBeGreaterThan(rSlow);
  });
});

describe('SpectralFeatures & FmPerceptualLoss', () => {
  it('2048点長窓 FFT で低音 C2 (65.4Hz) の第1倍音と第2倍音を正確に分離できる', () => {
    const sampleRate = 22050;
    const len = 4096;
    const pcm = new Float32Array(len);
    const f0 = 65.41;
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      pcm[i] = Math.sin(2 * Math.PI * f0 * t) + 0.25 * Math.sin(2 * Math.PI * f0 * 2 * t);
    }

    const res = computeLongWindowHarmonics(pcm, 512, sampleRate, f0);
    expect(res.harmonicsDb[0]).toBeGreaterThan(0.95);
    expect(res.harmonicsDb[1]).toBeGreaterThan(0.65);
    expect(res.harmonicsDb[1]).toBeLessThan(0.85);
    expect(res.harmonicsDb[2]).toBeLessThan(0.2);
    expect(res.fundamentalRatio).toBeGreaterThan(0.75);
  });

  it('低音 C2 単音では偽のコーラス揺らぎを検出せず、デチューン2音では高いコーラス深さを検出する', () => {
    const sampleRate = 22050;
    const len = Math.floor(sampleRate * 0.5);
    const pureLow = new Float32Array(len);
    const chorused = new Float32Array(len);

    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      pureLow[i] = Math.sin(2 * Math.PI * 65.41 * t);
      chorused[i] =
        0.5 * Math.sin(2 * Math.PI * 261.63 * t) + 0.5 * Math.sin(2 * Math.PI * 266.2 * t);
    }

    const lowDepth = computeChorusModulationDepth(pureLow, sampleRate, 60, 420, 65.41);
    const chorusDepth = computeChorusModulationDepth(chorused, sampleRate, 60, 420, 261.63);
    expect(lowDepth).toBeLessThan(0.08);
    expect(chorusDepth).toBeGreaterThan(0.25);
  });

  it('高域ブレスノイズを含む波形と純粋サイン波を breathNoiseRatio で明確に区別できる', () => {
    const sampleRate = 22050;
    const len = 4096;
    const clean = new Float32Array(len);
    const breathy = new Float32Array(len);
    let seed = 12345;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff - 0.5;
    };

    let prev = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const tone = Math.sin(2 * Math.PI * 523.25 * t);
      const raw = nextRand();
      const hpNoise = (raw - prev) * 0.12;
      prev = raw;
      clean[i] = tone;
      breathy[i] = tone + hpNoise;
    }

    const resClean = computeLongWindowHarmonics(clean, 512, sampleRate, 523.25);
    const resBreathy = computeLongWindowHarmonics(breathy, 512, sampleRate, 523.25);
    expect(resBreathy.breathNoiseRatio).toBeGreaterThan(resClean.breathNoiseRatio + 0.2);
  });

  it('FmPerceptualLoss は同一波形でほぼ0、異なる倍音構成で明確な損失を返す', () => {
    const sampleRate = 22050;
    const len = Math.floor(sampleRate * 0.48);
    const sine = new Float32Array(len);
    const saw = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      sine[i] = Math.sin(2 * Math.PI * 261.63 * t);
      let s = 0;
      for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * 261.63 * h * t) / h;
      saw[i] = s * 0.6;
    }

    const analysis = analyzePcmForFm([sine], sampleRate);
    const profile = buildTargetPerceptualProfile(analysis, 480);
    const selfLoss = evaluatePerceptualLoss(analysis.pcm, profile);
    const diffLoss = evaluatePerceptualLoss(saw, profile);

    expect(selfLoss.totalLoss).toBeLessThan(0.01);
    expect(diffLoss.totalLoss).toBeGreaterThan(0.15);
  });

  it('locks onto true fundamental on over-harmonic signals (tuba/dulcimer/bagpipe)', () => {
    const sampleRate = 44100;
    const len = Math.floor(sampleRate * 0.5);
    // C2 (65.41Hz) where 2f/3f/4f/5f are significantly stronger than f0
    const f0Low = 65.41;
    const pcmLow = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      pcmLow[i] =
        0.18 * Math.sin(2 * Math.PI * f0Low * t) +
        0.55 * Math.sin(2 * Math.PI * f0Low * 2 * t) +
        0.48 * Math.sin(2 * Math.PI * f0Low * 3 * t) +
        0.35 * Math.sin(2 * Math.PI * f0Low * 4 * t) +
        0.28 * Math.sin(2 * Math.PI * f0Low * 5 * t);
    }
    const resLow = estimatePitch(pcmLow, sampleRate);
    expect(resLow.midiNote).toBe(36); // C2
    expect(Math.abs(resLow.f0Hz - f0Low)).toBeLessThan(2.5);

    // C4 (261.63Hz) where 2f/3f/5f exceed f0
    const f0Mid = 261.63;
    const pcmMid = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      pcmMid[i] =
        0.22 * Math.sin(2 * Math.PI * f0Mid * t) +
        0.60 * Math.sin(2 * Math.PI * f0Mid * 2 * t) +
        0.50 * Math.sin(2 * Math.PI * f0Mid * 3 * t) +
        0.40 * Math.sin(2 * Math.PI * f0Mid * 5 * t);
    }
    const resMid = estimatePitch(pcmMid, sampleRate);
    expect(resMid.midiNote).toBe(60); // C4
    expect(Math.abs(resMid.f0Hz - f0Mid)).toBeLessThan(4.0);
  });

  it('tracks high-frequency whistle pitch cleanly around 2900Hz', () => {
    const sampleRate = 44100;
    const len = Math.floor(sampleRate * 0.4);
    const freq = 2907;
    const pcm = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      pcm[i] = 0.7 * Math.sin(2 * Math.PI * freq * t);
    }
    const res = estimatePitch(pcm, sampleRate);
    expect(Math.abs(res.f0Hz - freq)).toBeLessThan(20);
    expect(Math.abs(res.midiNote - 102)).toBeLessThanOrEqual(1);
  });

  it('picks sustained C5 fundamental on glockenspiel with dominant high inharmonic partials', () => {
    const sampleRate = 44100;
    const len = Math.floor(sampleRate * 0.8);
    const pcm = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      pcm[i] =
        0.7 * Math.exp(-t / 0.12) * Math.sin(2 * Math.PI * 2778 * t) +
        0.3 * Math.exp(-t / 0.18) * Math.sin(2 * Math.PI * 4161 * t) +
        0.16 * Math.exp(-t / 0.65) * Math.sin(2 * Math.PI * 523.25 * t);
    }
    const res = estimatePitch(pcm, sampleRate);
    expect(res.midiNote).toBe(72);
    expect(Math.abs(res.f0Hz - 523.25)).toBeLessThan(6);
  });
});
