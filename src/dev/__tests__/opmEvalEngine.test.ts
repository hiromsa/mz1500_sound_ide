import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FM_PRESET_TONES } from '../../core/fm/FmPresets';
import { parseOpmPatches } from '../../core/fm/OpmPatchParser';
import { renderOpmComparison } from '../opmEvalEngine';

function computeWindowCorrelation(
  aLeft: Float32Array,
  aRight: Float32Array,
  bLeft: Float32Array,
  bRight: Float32Array,
  frames: number,
): number {
  const len = Math.min(frames, aLeft.length, bLeft.length);
  if (len === 0) return 0;
  let sumA2 = 0;
  let sumB2 = 0;
  let dot = 0;
  for (let i = 0; i < len; i++) {
    const a = (aLeft[i] + aRight[i]) * 0.5;
    const b = (bLeft[i] + bRight[i]) * 0.5;
    sumA2 += a * a;
    sumB2 += b * b;
    dot += a * b;
  }
  const denom = Math.sqrt(sumA2 * sumB2);
  return denom > 0 ? dot / denom : 0;
}

describe('opmEvalEngine', () => {
  it('本アプリ YM2151 と ymfm YM2151 の双方で発音レンダリング・比較できる', async () => {
    const sine = FM_PRESET_TONES.find(t => t.name === 'SINE WAVE')!;
    const result = await renderOpmComparison({
      tone: sine,
      midiNote: 69, // A4 = 440Hz
      noteOnDurationSec: 0.2,
      releaseDurationSec: 0.1,
    });

    expect(result.sampleRate).toBe(62500);
    expect(result.app.peak).toBeGreaterThan(0.05);
    expect(result.ymfm.peak).toBeGreaterThan(0.05);
    expect(result.correlation).toBeGreaterThan(0.9);
  });

  it('全プリセット音色で本アプリと ymfm の双方が正しく発音し、RMS 比率が一致する', async () => {
    for (const tone of FM_PRESET_TONES) {
      const result = await renderOpmComparison({
        tone,
        midiNote: 60,
        noteOnDurationSec: 0.15,
        releaseDurationSec: 0.05,
      });
      expect(result.app.rms, `${tone.name} app rms`).toBeGreaterThan(0.001);
      expect(result.ymfm.rms, `${tone.name} ymfm rms`).toBeGreaterThan(0.001);

      // フィードバックやデチューンを含む音色は位相がずれるため、RMS 比率が近しいことを確認する
      const rmsRatio = result.app.rms / result.ymfm.rms;
      expect(rmsRatio, `${tone.name} rmsRatio`).toBeGreaterThan(0.5);
      expect(rmsRatio, `${tone.name} rmsRatio`).toBeLessThan(2.0);
    }
  });

  it('ymulator-synth-preset-collection.opm の全 64 音色で本アプリと ymfm の波形を比較検証する', async () => {
    const opmPath = resolve(process.cwd(), 'samples/opm/ymulator-synth-preset-collection.opm');
    if (!existsSync(opmPath)) return;

    const patches = parseOpmPatches(readFileSync(opmPath, 'utf-8'));
    expect(patches.length).toBe(64);

    const summaries: Array<{
      id: number;
      name: string;
      alg: number;
      appRms: number;
      ymfmRms: number;
      rmsRatio: number;
      attackCorr: number;
      fullCorr: number;
    }> = [];

    for (const patch of patches) {
      const result = await renderOpmComparison({
        tone: patch,
        midiNote: 60,
        noteOnDurationSec: 0.2,
        releaseDurationSec: 0.05,
      });

      const appAudible = result.app.rms > 0.0005;
      const ymfmAudible = result.ymfm.rms > 0.0005;
      expect(appAudible, `${patch.name} audibility match`).toBe(ymfmAudible);

      const rmsRatio = result.ymfm.rms > 0 ? result.app.rms / result.ymfm.rms : 1;
      const attackFrames = Math.round(result.sampleRate * 0.03);
      const attackCorr = computeWindowCorrelation(
        result.app.left,
        result.app.right,
        result.ymfm.left,
        result.ymfm.right,
        attackFrames,
      );

      summaries.push({
        id: patch.id,
        name: patch.name,
        alg: patch.alg,
        appRms: result.app.rms,
        ymfmRms: result.ymfm.rms,
        rmsRatio,
        attackCorr,
        fullCorr: result.correlation,
      });

      if (appAudible && ymfmAudible) {
        expect(rmsRatio, `${patch.name} rmsRatio`).toBeGreaterThan(0.5);
        expect(rmsRatio, `${patch.name} rmsRatio`).toBeLessThan(2.0);
      }
    }

    const avgRatio = summaries.reduce((acc, s) => acc + s.rmsRatio, 0) / summaries.length;
    const minRatio = Math.min(...summaries.map(s => s.rmsRatio));
    const maxRatio = Math.max(...summaries.map(s => s.rmsRatio));
    const highAttackCorrCount = summaries.filter(s => s.attackCorr >= 0.8).length;
    const outliers = summaries.filter(s => s.rmsRatio < 0.85 || s.rmsRatio > 1.15 || s.attackCorr < 0.7);

    console.info(
      `[OPM 64-Patch Eval] avgRmsRatio=${avgRatio.toFixed(3)} (min=${minRatio.toFixed(3)}, max=${maxRatio.toFixed(3)}), attackCorr>=0.8: ${highAttackCorrCount}/${summaries.length}`,
    );
    if (outliers.length > 0) {
      console.info(
        '[OPM 64-Patch Outliers]',
        outliers.map(o => `${o.name}(alg=${o.alg}, ratio=${o.rmsRatio.toFixed(3)}, atkCorr=${o.attackCorr.toFixed(3)}, fullCorr=${o.fullCorr.toFixed(3)})`),
      );
    }
  });

  it('Furnace OPM バンク (samples/opm/furnace/*.opm) の全音色で本アプリと ymfm の波形を比較検証する', async () => {
    const furnaceFiles = [
      'Basses.opm',
      'Organ_Test.opm',
      'Piano_Test.opm',
      'Guitar_Test.opm',
      'Chromatic_Percussion.opm',
    ];
    let totalPatches = 0;
    let audibleMatches = 0;
    let ratioSum = 0;
    let highCorrCount = 0;
    const outliers: string[] = [];

    for (const fileName of furnaceFiles) {
      const filePath = resolve(process.cwd(), 'samples/opm/furnace', fileName);
      if (!existsSync(filePath)) continue;
      const patches = parseOpmPatches(readFileSync(filePath, 'utf-8'));

      for (const patch of patches) {
        totalPatches++;
        const result = await renderOpmComparison({
          tone: patch,
          midiNote: 60,
          noteOnDurationSec: 0.15,
          releaseDurationSec: 0.05,
        });
        const appAudible = result.app.rms > 0.0005;
        const ymfmAudible = result.ymfm.rms > 0.0005;
        expect(appAudible, `${fileName}:${patch.name} audibility`).toBe(ymfmAudible);
        if (appAudible === ymfmAudible) audibleMatches++;

        const rmsRatio = result.ymfm.rms > 0 ? result.app.rms / result.ymfm.rms : 1;
        ratioSum += rmsRatio;
        const attackCorr = computeWindowCorrelation(
          result.app.left,
          result.app.right,
          result.ymfm.left,
          result.ymfm.right,
          Math.round(result.sampleRate * 0.03),
        );
        if (attackCorr >= 0.8) highCorrCount++;
        if (rmsRatio < 0.85 || rmsRatio > 1.15) {
          outliers.push(`${fileName}:${patch.name}(ratio=${rmsRatio.toFixed(3)}, atkCorr=${attackCorr.toFixed(3)})`);
        }
        if (appAudible && ymfmAudible) {
          expect(rmsRatio, `${fileName}:${patch.name} rmsRatio`).toBeGreaterThan(0.5);
          expect(rmsRatio, `${fileName}:${patch.name} rmsRatio`).toBeLessThan(2.0);
        }
      }
    }

    if (totalPatches > 0) {
      console.info(
        `[Furnace OPM Eval] total=${totalPatches}, audibleMatch=${audibleMatches}/${totalPatches}, avgRmsRatio=${(ratioSum / totalPatches).toFixed(3)}, attackCorr>=0.8: ${highCorrCount}/${totalPatches}`,
      );
      if (outliers.length > 0) {
        console.info('[Furnace OPM Outliers]', outliers);
      }
    }
  });
});
