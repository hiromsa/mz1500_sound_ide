import { describe, expect, it } from 'vitest';
import {
  applyPresetToEditorTone,
  getPublishedWorkbenchPresets,
  isWorkbenchItemReleased,
  syncReleasedPresetsForSource,
  type GmWorkbenchItem,
  type ReleasedFmPresetEntry,
} from '../GmWorkbench';
import { getEffectiveFmPresetTones, BASE_FM_PRESET_TONES } from '../FmPresets';

function makeDummyItem(
  key: string,
  status: 'todo' | 'done',
  presetEnabled: boolean,
  released?: boolean,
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
    ...(released !== undefined ? { released } : {}),
    similarity: 85,
    estimatedTone: { id: 0, name: key, alg: 4, fb: 2, ops: [op, { ...op, tl: 0 }, op, op] },
    editedTone: { id: 0, name: key, alg: 4, fb: 2, ops: [op, { ...op, tl: 0 }, op, op] },
  };
}

describe('GmWorkbench preset filtering & multi-source release management', () => {
  it('作業済み (done) かつ プリセットON (presetEnabled=true) の音色のみをプリセットとして公開する (レガシー互換)', () => {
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

  it('明示的な released フラグがある場合は released === true のみリリース対象とする', () => {
    const unreviewedTodoWithLegacyFlag = makeDummyItem('legacy-todo', 'todo', true, false);
    const doneButNotReleased = makeDummyItem('ok-but-not-released', 'done', true, false);
    const explicitlyReleased = makeDummyItem('released-piano', 'done', true, true);
    const releasedFromTodo = makeDummyItem('released-pad', 'todo', false, true);

    expect(isWorkbenchItemReleased(unreviewedTodoWithLegacyFlag)).toBe(false);
    expect(isWorkbenchItemReleased(doneButNotReleased)).toBe(false);
    expect(isWorkbenchItemReleased(explicitlyReleased)).toBe(true);
    expect(isWorkbenchItemReleased(releasedFromTodo)).toBe(true);

    const published = getPublishedWorkbenchPresets([
      unreviewedTodoWithLegacyFlag,
      doneButNotReleased,
      explicitlyReleased,
      releasedFromTodo,
    ]);
    expect(published.map((p) => p.name)).toEqual(['released-piano', 'released-pad']);
  });

  it('syncReleasedPresetsForSource は他音源のリリース済み音色を保持したまま対象音源のみ同期する', () => {
    const existingOther: ReleasedFmPresetEntry = {
      uid: 'gm_wavs_windows::gm-004',
      sourceId: 'gm_wavs_windows',
      sourceLabel: 'Windows GS Synth',
      itemKey: 'gm-004',
      kind: 'melodic',
      program: 4,
      category: 'Piano',
      tone: makeDummyItem('win-ep', 'done', true, true).editedTone,
      releasedAt: '2026-12-01T00:00:00.000Z',
    };

    const staleMuseScore: ReleasedFmPresetEntry = {
      uid: 'gm_wavs::gm-001',
      sourceId: 'gm_wavs',
      sourceLabel: 'MuseScore General',
      itemKey: 'gm-001',
      kind: 'melodic',
      program: 1,
      category: 'Piano',
      tone: makeDummyItem('old-bright', 'done', true, true).editedTone,
      releasedAt: '2026-12-01T00:00:00.000Z',
    };

    const nextMuseScoreItems = [
      makeDummyItem('gm-000', 'done', true, true),
      makeDummyItem('gm-001', 'done', false, false),
    ];

    const synced = syncReleasedPresetsForSource(
      [existingOther, staleMuseScore],
      'gm_wavs',
      'MuseScore General',
      nextMuseScoreItems,
      '2026-12-01T12:00:00.000Z',
    );

    expect(synced.map((e) => e.uid)).toEqual(['gm_wavs::gm-000', 'gm_wavs_windows::gm-004']);
    expect(synced[0].sourceLabel).toBe('MuseScore General');
    expect(synced[1].releasedAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('applyPresetToEditorTone は編集中の @ID を維持し、パラメータのみをエディタへ反映する', () => {
    const presetTone = makeDummyItem('gm-000', 'done', true, true).editedTone;
    presetTone.id = 123;
    presetTone.name = 'Acoustic Grand Piano';

    const emptyNamedSlot = makeDummyItem('cur', 'todo', false).editedTone;
    emptyNamedSlot.id = 3;
    emptyNamedSlot.name = '';

    const appliedToBlank = applyPresetToEditorTone(emptyNamedSlot, presetTone);
    expect(appliedToBlank.id).toBe(3);
    expect(appliedToBlank.name).toBe('Acoustic Grand Piano');
    expect(appliedToBlank.alg).toBe(presetTone.alg);

    const customNamedSlot = makeDummyItem('cur2', 'todo', false).editedTone;
    customNamedSlot.id = 5;
    customNamedSlot.name = 'MY CUSTOM PIANO';

    const appliedToCustom = applyPresetToEditorTone(customNamedSlot, presetTone);
    expect(appliedToCustom.id).toBe(5);
    expect(appliedToCustom.name).toBe('MY CUSTOM PIANO');
  });
});
