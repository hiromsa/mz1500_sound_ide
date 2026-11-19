import { describe, expect, it } from 'vitest';
import { FM_PRESET_TONES } from '../FmPresets';
import { isOpCarrier } from '../FmTone';
import { estimateFmToneFromAnalysis, renderCandidateOpm } from '../FmToneEstimator';
import { analyzePcmForFm, computeHarmonicProfile } from '../WavToneAnalyzer';

describe('WavToneAnalyzer & FmToneEstimator', () => {
  it('正弦波テスト音のピッチ (A4 = 440Hz / MIDI 69) と持続エンベロープを正確に推定できる', () => {
    const sampleRate = 22050;
    const durationSec = 0.5;
    const length = Math.floor(sampleRate * durationSec);
    const pcm = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const env = i < 200 ? i / 200 : i > length - 1500 ? (length - i) / 1500 : 1;
      pcm[i] = Math.sin(2 * Math.PI * 440 * t) * env;
    }

    const analysis = analyzePcmForFm([pcm], sampleRate);
    expect(analysis.detectedMidiNote).toBe(69);
    expect(analysis.pitchConfidence).toBeGreaterThan(0.7);
    expect(analysis.detectedEnvelopeKind).toBe('sustain');
    expect(analysis.envelope.length).toBeGreaterThan(20);
  });

  it('減衰音 (Decay) エンベロープを正しく判定できる', () => {
    const sampleRate = 22050;
    const length = Math.floor(sampleRate * 0.5);
    const pcm = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 10);
      pcm[i] = Math.sin(2 * Math.PI * 261.63 * t) * env;
    }

    const analysis = analyzePcmForFm([pcm], sampleRate);
    expect(analysis.detectedMidiNote).toBeGreaterThanOrEqual(58);
    expect(analysis.detectedMidiNote).toBeLessThanOrEqual(66);
    expect(analysis.detectedEnvelopeKind).toBe('decay');
  });

  it('立ち上がりの倍音と継続時間 (attackHarmonicDurationMs) を合成波形から正しく検出できる', () => {
    const sampleRate = 22050;
    const length = Math.floor(sampleRate * 0.5);
    const pcm = new Float32Array(length);
    const f0 = 261.63;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      // 立ち上がり 60ms で減衰する高次倍音 (h=5, 7) + 定常倍音 (h=1, 2)
      const transientEnv = Math.exp(-t / 0.035);
      const bodyWave = Math.sin(2 * Math.PI * f0 * t) + 0.35 * Math.sin(2 * Math.PI * f0 * 2 * t);
      const atkWave =
        0.8 * Math.sin(2 * Math.PI * f0 * 5 * t) + 0.6 * Math.sin(2 * Math.PI * f0 * 7 * t);
      pcm[i] = (bodyWave + atkWave * transientEnv) * Math.exp(-t * 1.5);
    }

    const analysis = analyzePcmForFm([pcm], sampleRate);
    expect(analysis.attackTransientStrength).toBeGreaterThan(0.15);
    expect(analysis.attackHarmonicDurationMs).toBeGreaterThanOrEqual(25);
    expect(analysis.attackHarmonicDurationMs).toBeLessThanOrEqual(110);
  });

  it('YM2151 で合成したプリセット音色 (E.PIANO 1) から高い類似度の FM 音色を推定できる', async () => {
    const sampleRate = 22050;
    const epiano = FM_PRESET_TONES.find((t) => t.name === 'E.PIANO 1') ?? FM_PRESET_TONES[0];
    const pcm = renderCandidateOpm(epiano, 60, sampleRate, 600, 560);

    const analysis = analyzePcmForFm([pcm], sampleRate);
    expect(analysis.detectedMidiNote).toBeGreaterThanOrEqual(58);
    expect(analysis.detectedMidiNote).toBeLessThanOrEqual(66);

    const result = await estimateFmToneFromAnalysis(analysis, {
      yieldEveryEvaluations: 0,
    });
    expect(result.candidates.length).toBeGreaterThanOrEqual(1);
    expect(result.candidates[0].similarity).toBeGreaterThanOrEqual(75);
  }, 15000);

  it('低音スラップベース (SLAP BASS, C2) の冒頭ハードアタックが丸まらず AR=31 と高域トランジェントを維持できる', async () => {
    const sampleRate = 22050;
    const slapBass = FM_PRESET_TONES.find((t) => t.name === 'SLAP BASS') ?? FM_PRESET_TONES[1];
    const pcm = renderCandidateOpm(slapBass, 65.41, sampleRate, 550, 500, true);

    const analysis = analyzePcmForFm([pcm], sampleRate);
    expect(analysis.detectedMidiNote).toBeGreaterThanOrEqual(35);
    expect(analysis.detectedMidiNote).toBeLessThanOrEqual(37);
    expect(analysis.spectralCentroidsHz[0]).toBeGreaterThan(analysis.spectralCentroidsHz[1] * 1.3);

    const result = await estimateFmToneFromAnalysis(analysis, {
      yieldEveryEvaluations: 0,
    });
    const best = result.candidates[0];
    expect(best.similarity).toBeGreaterThanOrEqual(72);

    // キャリアも有効モジュレータも AR=31 (即時アタック) でブラスのような遅い立ち上がりに丸まっていないことを確認
    for (const op of best.tone.ops) {
      if (op.tl < 100) {
        expect(op.ar).toBe(31);
      }
    }

    // 再合成した波形でも冒頭アタックの重心が発音中より明確に高く「硬さ」が再現されていることを確認
    const rendered = renderCandidateOpm(best.tone, analysis.f0Hz, sampleRate, 450, 420, true);
    const renderedAnalysis = analyzePcmForFm([rendered], sampleRate);
    expect(renderedAnalysis.spectralCentroidsHz[0]).toBeGreaterThan(
      renderedAnalysis.spectralCentroidsHz[1] * 1.25
    );
  }, 15000);

  it('YM2151 で合成した SINE WAVE に対して無変調に近い高純度サイン波 (類似度85%以上) を推定できる', async () => {
    const sampleRate = 22050;
    const sine = FM_PRESET_TONES.find((t) => t.name === 'SINE WAVE') ?? FM_PRESET_TONES[0];
    const pcm = renderCandidateOpm(sine, 60, sampleRate, 450, 440);

    const analysis = analyzePcmForFm([pcm], sampleRate);
    const result = await estimateFmToneFromAnalysis(analysis, {
      yieldEveryEvaluations: 0,
    });
    expect(result.candidates[0].similarity).toBeGreaterThanOrEqual(85);
  }, 15000);

  it('sustain モードと keyOffMs オプションを指定して再推定でき、リリース中も音色(倍音構成)が変化しない', async () => {
    const sampleRate = 22050;
    const organ = FM_PRESET_TONES.find((t) => t.name === '2OP ORGAN') ?? FM_PRESET_TONES[0];
    const pcm = renderCandidateOpm(organ, 64, sampleRate, 500, 260);

    const analysis = analyzePcmForFm([pcm], sampleRate);
    const result = await estimateFmToneFromAnalysis(analysis, {
      envelopeMode: 'sustain',
      keyOffMs: 260,
      yieldEveryEvaluations: 0,
    });

    expect(result.usedEnvelopeKind).toBe('sustain');
    expect(result.usedKeyOffMs).toBe(260);
    const best = result.candidates[0];
    expect(best.similarity).toBeGreaterThanOrEqual(75);
    expect(best.label).not.toMatch(/^Preset\s*\(/);

    // 発音中モジュレータは D2R = 0 かつ低い RR であり、リリース後も倍音構成が維持されることを確認
    for (let i = 0; i < 4; i++) {
      const op = best.tone.ops[i];
      if (!isOpCarrier(best.tone.alg, i) && op.tl < 100 && op.d1l < 15) {
        expect(op.d2r).toBe(0);
        expect(op.rr).toBeLessThanOrEqual(3);
      }
    }

    // 実際に KeyOff (260ms) 前後の倍音プロフィールを比較し、リリース中に正弦波化せず音色が保たれていることを検証
    const rendered = renderCandidateOpm(best.tone, analysis.f0Hz, sampleRate, 450, 260, true);
    const beforeKeyOffSample = Math.floor(sampleRate * 0.18);
    const afterKeyOffSample = Math.floor(sampleRate * 0.30);
    const harmBefore = computeHarmonicProfile(rendered, beforeKeyOffSample, 512, sampleRate, analysis.f0Hz);
    const harmAfter = computeHarmonicProfile(rendered, afterKeyOffSample, 512, sampleRate, analysis.f0Hz);

    let dot = 0;
    for (let h = 0; h < harmBefore.harmonics.length; h++) {
      dot += harmBefore.harmonics[h] * harmAfter.harmonics[h];
    }
    expect(dot).toBeGreaterThan(0.95);
  }, 15000);

  it('ステレオ逆相ぎみの WAV でも倍音エネルギーが消失せず解析できる', () => {
    const sampleRate = 22050;
    const length = Math.floor(sampleRate * 0.4);
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const fundamental = Math.sin(2 * Math.PI * 220 * t);
      const harmonic3 = 0.6 * Math.sin(2 * Math.PI * 660 * t);
      left[i] = fundamental + harmonic3;
      right[i] = -(fundamental + harmonic3) * 0.92;
    }

    const analysis = analyzePcmForFm([left, right], sampleRate);
    expect(analysis.detectedMidiNote).toBe(57); // A3
    expect(analysis.pitchConfidence).toBeGreaterThan(0.7);
    expect(analysis.oddEvenRatio).toBeGreaterThan(0.6);
  });
});
