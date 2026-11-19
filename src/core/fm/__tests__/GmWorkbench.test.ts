import { describe, expect, it } from 'vitest';
import { getPublishedWorkbenchPresets, type GmWorkbenchItem } from '../GmWorkbench';
import { getEffectiveFmPresetTones, BASE_FM_PRESET_TONES } from '../FmPresets';

function makeDummyItem(
  key: string,
  status: 'todo' | 'done',
  presetEnabled: boolean
): GmWorkbenchItem {
  const op = {
    tl: 20,
    ar: 31,
    d1r: 10,
    d1l: 4,
    d2r: 0,
    rr: 7,
    mul: 1,
    dt1: 0,
    dt2: 0,
    ks: 0,
    ame: false,
  };
  return {
    key,
    kind: 'melodic',
    program: 0,
    midiNote: 60,
    name: `Tone ${key}`,
    category: 'Piano',
    wavFile: `${key}.wav`,
    envelopeKind: 'decay',
    keyOffMs: 850,
    targetHz: 261.63,
    status,
    presetEnabled,
    similarity: 85,
    estimatedTone: { id: 0, name: key, alg: 4, fb: 2, ops: [op, { ...op, tl: 0 }, op, op] },
    editedTone: { id: 0, name: key, alg: 4, fb: 2, ops: [op, { ...op, tl: 0 }, op, op] },
  };
}

describe('GmWorkbench preset filtering', () => {
  it('作業済み (done) かつ プリセットON (presetEnabled=true) の音色のみをプリセットとして公開する', () => {
    const items: GmWorkbenchItem[] = [
      makeDummyItem('a-todo-on', 'todo', true),
      makeDummyItem('b-done-on', 'done', true),
      makeDummyItem('c-done-off', 'done', false),
      makeDummyItem('d-todo-off', 'todo', false),
    ];

    const published = getPublishedWorkbenchPresets(items);
    expect(published).toHaveLength(1);
    expect(published[0].name).toBe('b-done-on');

    const allPresets = getEffectiveFmPresetTones(items);
    expect(allPresets).toHaveLength(BASE_FM_PRESET_TONES.length + 1);
  });
});
