import { describe, expect, it } from 'vitest';
import {
  buildPianoRollTimelineFromMml,
  PIANO_ROLL_WAVEFORM_SAMPLES,
} from '../PianoRollTimelineBuilder';
import { DefaultSampleRate } from '../../player/AudioFrameMixer';

describe('PianoRollTimelineBuilder', () => {
  it(' extracts PSG/Noise/BEEP/FM notes, VU levels, waveform, and synced 48kHz PCM for a non-loop song', () => {
    const mml = `
#TITLE "Studio Test"
#COMPOSER "Antigravity"
#OPM ON
@1 = {
  7, 0,
  31, 0, 0, 8, 0, 12, 0, 1, 0, 0, 0,
  31, 0, 0, 8, 0, 12, 0, 1, 0, 0, 0,
  31, 0, 0, 8, 0, 12, 0, 1, 0, 0, 0,
  31, 0, 0, 8, 0, 0, 0, 1, 0, 0, 0
}

P1 t120 l8 q8 v12 o4 c c d e
N1 t120 l8 v12 c r c r
B1 t120 l8 c d
F1 @1 @v110 o3 c4 d4
`;

    const timeline = buildPianoRollTimelineFromMml(mml, 'fallback.mml', {
      leadInSeconds: 0.25,
      outroSeconds: 0.5,
    });

    expect(timeline.title).toBe('Studio Test');
    expect(timeline.composer).toBe('Antigravity');
    expect(timeline.hasWholeLoop).toBe(false);
    expect(timeline.sampleRate).toBe(DefaultSampleRate);
    expect(timeline.frameRate).toBe(60);
    expect(timeline.leadInFrames).toBe(15);

    const expectedSamplesPerFrame = timeline.sampleRate / timeline.frameRate;
    expect(timeline.audioPcm.length).toBe(timeline.totalFrames * expectedSamplesPerFrame * 2);

    // リードインは完全無音
    const leadEndSample = timeline.leadInFrames * expectedSamplesPerFrame * 2;
    let maxLeadSample = 0;
    for (let i = 0; i < leadEndSample; i++) {
      maxLeadSample = Math.max(maxLeadSample, Math.abs(timeline.audioPcm[i]));
    }
    expect(maxLeadSample).toBe(0);

    // 連続同音 (P1: q8 c8 c8) が2音符として分離抽出される
    const p1Notes = timeline.notes.filter((n) => n.trackIndex === 0);
    expect(p1Notes.length).toBe(4);
    expect(p1Notes[0].midiNote).toBe(60);
    expect(p1Notes[1].midiNote).toBe(60);
    expect(p1Notes[2].midiNote).toBe(62);
    expect(p1Notes[3].midiNote).toBe(64);
    expect(p1Notes[0].chipKind).toBe('psg1');

    // Noise / BEEP / FM チップ分類の確認
    expect(timeline.notes.some((n) => n.trackIndex === 3 && n.chipKind === 'noise')).toBe(true);
    expect(timeline.notes.some((n) => n.trackIndex === 8 && n.chipKind === 'beep')).toBe(true);
    expect(timeline.notes.some((n) => n.trackIndex === 9 && n.chipKind === 'fm')).toBe(true);

    // アクティブ区間で VU メーターとオシロ波形が非ゼロになる
    const activeSnapshot = timeline.frames[timeline.leadInFrames + 5];
    expect(activeSnapshot.waveform.length).toBe(PIANO_ROLL_WAVEFORM_SAMPLES);
    expect(activeSnapshot.trackLevels[0]).toBeGreaterThan(0);
    expect(activeSnapshot.masterLevel).toBeGreaterThan(0);
  });

  it('loops L songs for the configured loopCount and fades out smoothly to silence', () => {
    const mml = `
#TITLE "Looping Song"
P1 L t150 l8 v12 o4 c d e g
`;

    const oneLoop = buildPianoRollTimelineFromMml(mml, 'loop', {
      loopCount: 1,
      fadeOutSeconds: 1.0,
      leadInSeconds: 0.2,
    });
    const twoLoops = buildPianoRollTimelineFromMml(mml, 'loop', {
      loopCount: 2,
      fadeOutSeconds: 1.0,
      leadInSeconds: 0.2,
    });

    expect(oneLoop.hasWholeLoop).toBe(true);
    expect(twoLoops.totalFrames).toBeGreaterThan(oneLoop.totalFrames);

    // 末尾フレームのフェードゲインと PCM 振幅がゼロへ収束する
    const lastSnapshot = oneLoop.frames[oneLoop.frames.length - 1];
    expect(lastSnapshot.fadeGain).toBe(0);
    const tailSampleStart = (oneLoop.totalFrames - 5) * 800 * 2;
    let tailPeak = 0;
    for (let i = tailSampleStart; i < oneLoop.audioPcm.length; i++) {
      tailPeak = Math.max(tailPeak, Math.abs(oneLoop.audioPcm[i]));
    }
    expect(tailPeak).toBe(0);
  });

  it('throws a descriptive error when MML compilation fails', () => {
    expect(() => buildPianoRollTimelineFromMml('INVALID_TOKEN $$$', 'broken.mml')).toThrow(
      /MML コンパイルエラー/,
    );
  });
});
