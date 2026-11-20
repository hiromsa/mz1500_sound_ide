import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import {
  buildTargetPerceptualProfile,
  evaluatePerceptualLoss,
} from '../src/core/fm/FmPerceptualLoss';
import { estimateFmToneFromAnalysis, renderCandidateOpm } from '../src/core/fm/FmToneEstimator';
import type { GmWorkbenchCatalog } from '../src/core/fm/GmWorkbench';
import { analyzePcmForFm } from '../src/core/fm/WavToneAnalyzer';

function decodeMono16Wav(buf: Buffer): { pcm: Float32Array; sampleRate: number } {
  let offset = 12;
  let sampleRate = 44100;
  let dataStart = 44;
  let dataLen = buf.length - 44;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') sampleRate = buf.readUInt32LE(offset + 12);
    else if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, buf.length - dataStart);
      break;
    }
    offset += 8 + size + (size & 1);
  }
  const numSamples = Math.floor(dataLen / 2);
  const pcm = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) pcm[i] = buf.readInt16LE(dataStart + i * 2) / 32768;
  return { pcm, sampleRate };
}

describe('FM Estimator Benchmark (NG cases)', () => {
  it(
    'compares old catalog tones vs new estimator on representative NG WAVs',
    async () => {
      if (process.env.FM_BENCH !== '1') return;

      const rootDir = process.cwd();
      const wavDir = path.join(rootDir, '.workbench', 'gm_wavs');
      const catalog: GmWorkbenchCatalog = JSON.parse(
        fs.readFileSync(path.join(rootDir, 'src', 'core', 'fm', 'gmWorkbenchCatalog.json'), 'utf8')
      );

      const customKeys = process.env.FM_BENCH_KEYS
        ? process.env.FM_BENCH_KEYS.split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : null;
      const targetKeys =
        customKeys && customKeys.length > 0
          ? customKeys
          : process.env.FM_BENCH_NG === '1'
            ? catalog.items.filter((x) => x.review === 'ng').map((x) => x.key)
            : [
              'gm-001', // Bright Acoustic Piano
              'gm-006', // Harpsichord
              'gm-011', // Vibraphone
              'gm-012', // Marimba
              'gm-013', // Xylophone
              'gm-014', // Tubular Bells
              'gm-018', // Rock Organ
              'gm-019', // Church Organ
              'gm-032', // Acoustic Bass
              'gm-036', // Slap Bass 1
              'gm-041', // Viola
              'gm-045', // Pizzicato Strings
              'gm-048', // String Ensemble 1
              'gm-054', // Synth Voice
              'gm-058', // Tuba
              'gm-070', // Bassoon
              'gm-075', // Pan Flute
              'gm-076', // Blown Bottle
              'gm-077', // Shakuhachi
              'gm-080', // Lead 1 (square)
              'drum-049', // Crash Cymbal 1
            ];

      let oldLossSum = 0;
      let newLossSum = 0;
      let oldFb6Count = 0;
      let newFb6Count = 0;
      const applyToCatalog = process.env.FM_APPLY_NG === '1';
      let updatedCount = 0;

      for (const key of targetKeys) {
        const item = catalog.items.find((x) => x.key === key);
        if (!item) continue;
        const wavPath = path.join(wavDir, item.wavFile);
        if (!fs.existsSync(wavPath)) continue;

        const { pcm, sampleRate } = decodeMono16Wav(fs.readFileSync(wavPath));
        const analysis = analyzePcmForFm([pcm], sampleRate);
        const profile = buildTargetPerceptualProfile(analysis, 480);

        const oldPcm = renderCandidateOpm(
          item.estimatedTone,
          analysis.f0Hz,
          analysis.sampleRate,
          480,
          item.envelopeKind === 'sustain' ? item.keyOffMs : 520,
          true
        );
        const oldMetrics = evaluatePerceptualLoss(oldPcm, profile);

        const est = await estimateFmToneFromAnalysis(analysis, {
          envelopeMode: item.envelopeKind,
          keyOffMs: item.keyOffMs,
          yieldEveryEvaluations: 0,
        });
        const best = est.candidates[0];
        const newPcm = renderCandidateOpm(
          best.tone,
          analysis.f0Hz,
          analysis.sampleRate,
          480,
          item.envelopeKind === 'sustain' ? item.keyOffMs : 520,
          true
        );
        const newMetrics = evaluatePerceptualLoss(newPcm, profile);

        oldLossSum += oldMetrics.totalLoss;
        newLossSum += newMetrics.totalLoss;
        if (item.estimatedTone.fb >= 5) oldFb6Count++;
        if (best.tone.fb >= 5) newFb6Count++;

        if (applyToCatalog) {
          const clonedTone = {
            ...best.tone,
            name: item.name,
            ops: best.tone.ops.map((o) => ({ ...o })) as typeof item.estimatedTone.ops,
          };
          item.estimatedTone = clonedTone;
          item.editedTone = {
            ...clonedTone,
            ops: clonedTone.ops.map((o) => ({ ...o })) as typeof item.editedTone.ops,
          };
          item.similarity = best.similarity;
          item.targetHz = Number(analysis.f0Hz.toFixed(2));
          item.updatedAt = new Date().toISOString();
          updatedCount++;
        }

        const opsStr = best.tone.ops
          .map(
            (o, i) =>
              `O${i + 1}(M${o.mul},TL${o.tl},AR${o.ar},D1R${o.d1r},D1L${o.d1l},D2R${o.d2r},DT1:${o.dt1},DT2:${o.dt2})`
          )
          .join(' ');
        const deltaPct = (((oldMetrics.totalLoss - newMetrics.totalLoss) / oldMetrics.totalLoss) * 100).toFixed(1);
        console.log(
          `${key} ${item.name.padEnd(22)} | hz:${analysis.f0Hz.toFixed(1).padStart(6)} (was:${item.targetHz.toFixed(1)}, midi ${item.midiNote}) | ` +
            `atk:${analysis.attackMs.toFixed(1)}ms | ` +
            `OLD:${oldMetrics.totalLoss.toFixed(3)} -> NEW:${newMetrics.totalLoss.toFixed(3)} (${deltaPct}%) | ` +
            `ALG${best.tone.alg}/FB${best.tone.fb} | ch:${(analysis.chorusModulationDepth ?? 0).toFixed(2)} br:${(analysis.breathNoiseRatio ?? 0).toFixed(2)}`
        );
        console.log(`   ${opsStr}`);
      }

      console.log('--- SUMMARY ---');
      console.log(
        `Avg Loss: OLD=${(oldLossSum / targetKeys.length).toFixed(4)} -> NEW=${(newLossSum / targetKeys.length).toFixed(4)} | FB>=5 count: OLD=${oldFb6Count} -> NEW=${newFb6Count}`
      );
      if (applyToCatalog && updatedCount > 0) {
        catalog.generatedAt = new Date().toISOString();
        fs.writeFileSync(
          path.join(rootDir, 'src', 'core', 'fm', 'gmWorkbenchCatalog.json'),
          JSON.stringify(catalog, null, 2),
          'utf8'
        );
        console.log(`Updated ${updatedCount} NG items in gmWorkbenchCatalog.json`);
      }
    },
    300_000
  );
});
