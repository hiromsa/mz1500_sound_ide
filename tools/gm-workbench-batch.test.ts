import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { analyzePcmForFm } from '../src/core/fm/WavToneAnalyzer';
import { estimateFmToneFromAnalysis } from '../src/core/fm/FmToneEstimator';
import type { GmWorkbenchCatalog, GmWorkbenchItem } from '../src/core/fm/GmWorkbench';

interface ManifestEntry {
  key: string;
  kind: 'melodic' | 'drum';
  program: number;
  midiNote: number;
  name: string;
  category: string;
  wavFile: string;
  envelopeKind: 'decay' | 'sustain';
  keyOffMs: number;
}

function decodeMono16Wav(buf: Buffer): { pcm: Float32Array; sampleRate: number } {
  let offset = 12;
  let sampleRate = 44100;
  let dataStart = 44;
  let dataLen = buf.length - 44;

  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') {
      sampleRate = buf.readUInt32LE(offset + 12);
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, buf.length - dataStart);
      break;
    }
    offset += 8 + size + (size & 1);
  }

  const numSamples = Math.floor(dataLen / 2);
  const pcm = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    pcm[i] = buf.readInt16LE(dataStart + i * 2) / 32768;
  }
  return { pcm, sampleRate };
}

describe('GM Workbench Batch Estimator', () => {
  it(
    'estimates FM tones for GM 128 + Percussion 61 WAVs',
    async () => {
      if (process.env.GM_BATCH_ESTIMATE !== '1') {
        return;
      }

      const rootDir = process.cwd();
      const workbenchDir = path.join(rootDir, '.workbench');
      const wavDir = path.join(workbenchDir, 'gm_wavs');
      const manifestPath = path.join(workbenchDir, 'manifest.json');
      const catalogPath = path.join(rootDir, 'src', 'core', 'fm', 'gmWorkbenchCatalog.json');

      const manifest: ManifestEntry[] = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

      const sliceEnv = process.env.GM_SLICE ?? '0/1';
      const [sliceIdxStr, sliceTotalStr] = sliceEnv.split('/');
      const sliceIdx = Math.max(0, Number(sliceIdxStr) || 0);
      const sliceTotal = Math.max(1, Number(sliceTotalStr) || 1);

      const outPath =
        sliceTotal > 1
          ? path.join(workbenchDir, `slice_${sliceIdx}.json`)
          : catalogPath;

      const existingMap = new Map<string, GmWorkbenchItem>();
      const sourceForExisting =
        process.env.GM_INDEX_RANGE && fs.existsSync(catalogPath) ? catalogPath : outPath;
      if (fs.existsSync(sourceForExisting)) {
        try {
          const prev = JSON.parse(fs.readFileSync(sourceForExisting, 'utf8')) as GmWorkbenchCatalog;
          for (const item of prev.items ?? []) {
            existingMap.set(item.key, item);
          }
        } catch {
          // ignore
        }
      }

      const reestimateRange = process.env.GM_REESTIMATE_RANGE;
      let rangeStart = -1;
      let rangeEnd = -1;
      if (reestimateRange) {
        const [s, e] = reestimateRange.split('-').map((v) => Number(v));
        if (Number.isFinite(s) && Number.isFinite(e)) {
          rangeStart = s;
          rangeEnd = e;
        }
      }

      const indexRange = process.env.GM_INDEX_RANGE;
      let idxStart = -1;
      let idxEnd = -1;
      if (indexRange) {
        const [s, e] = indexRange.split('-').map((v) => Number(v));
        if (Number.isFinite(s) && Number.isFinite(e)) {
          idxStart = s;
          idxEnd = e;
        }
      }

      const targets = manifest
        .map((entry, idx) => ({ entry, idx }))
        .filter(({ idx }) => idx % sliceTotal === sliceIdx);
      const items: GmWorkbenchItem[] = [];

      for (let i = 0; i < targets.length; i++) {
        const { entry, idx } = targets[i];
        const prev = existingMap.get(entry.key);
        const inProgRange =
          rangeStart >= 0 &&
          entry.kind === 'melodic' &&
          entry.program >= rangeStart &&
          entry.program <= rangeEnd;
        const inIdxRange = idxStart >= 0 && idx >= idxStart && idx <= idxEnd;
        const shouldReestimate = (inProgRange || inIdxRange) && prev?.review !== 'ok';

        if (prev && !shouldReestimate) {
          items.push(prev);
          continue;
        }

        const wavBuf = fs.readFileSync(path.join(wavDir, entry.wavFile));
        const { pcm, sampleRate } = decodeMono16Wav(wavBuf);
        const analysis = analyzePcmForFm([pcm], sampleRate);
        const est = await estimateFmToneFromAnalysis(analysis, {
          envelopeMode: entry.envelopeKind,
          keyOffMs: entry.keyOffMs,
          yieldEveryEvaluations: 0,
        });

        const best = est.candidates[0];
        const tone = {
          ...best.tone,
          name: entry.name,
          ops: best.tone.ops.map((op) => ({ ...op })) as GmWorkbenchItem['estimatedTone']['ops'],
        };

        const item: GmWorkbenchItem = {
          key: entry.key,
          kind: entry.kind,
          program: entry.program,
          midiNote: entry.midiNote,
          name: entry.name,
          category: entry.category,
          wavFile: entry.wavFile,
          envelopeKind: est.usedEnvelopeKind,
          keyOffMs: est.usedKeyOffMs,
          targetHz: Number(analysis.f0Hz.toFixed(2)),
          status: prev?.status ?? 'todo',
          presetEnabled: prev?.presetEnabled ?? true,
          ...(prev?.review ? { review: prev.review } : {}),
          ...(prev?.notes !== undefined ? { notes: prev.notes } : {}),
          similarity: best.similarity,
          estimatedTone: tone,
          editedTone: {
            ...tone,
            ops: tone.ops.map((op) => ({ ...op })) as GmWorkbenchItem['editedTone']['ops'],
          },
        };
        items.push(item);

        if (shouldReestimate || (i + 1) % 10 === 0 || i === targets.length - 1) {
          console.log(`[slice ${sliceIdx}/${sliceTotal}] ${i + 1}/${targets.length}: ${entry.key} (${entry.name}) -> sim=${best.similarity}% hz=${item.targetHz}`);
        }
      }

      const snapshot: GmWorkbenchCatalog = {
        version: 1,
        generatedAt: new Date().toISOString(),
        items,
      };
      fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), 'utf8');
    },
    600_000
  );
});
