/**
 * FM TONE EDITOR 用プリセット音色定義集。
 * 既存の標準 12 音色に加え、プリセット工房で開発者がリリースマークを付けた音色
 * (`releasedFmPresets.json`) のみをユーザー向けプリセットとして公開する。
 */
import type { FmToneData, OperatorParams } from './FmTone';
import {
  cloneFmToneData,
  getPublishedWorkbenchPresets,
  type GmWorkbenchCatalog,
  type GmWorkbenchItem,
  type ReleasedFmPresetCatalog,
  type ReleasedFmPresetEntry,
} from './GmWorkbench';
import gmWorkbenchCatalogJson from './gmWorkbenchCatalog.json';
import releasedFmPresetsJson from './releasedFmPresets.json';

function op(
  ar: number,
  d1r: number,
  d2r: number,
  rr: number,
  d1l: number,
  tl: number,
  ks: number,
  mul: number,
  dt1: number,
  dt2: number = 0,
  ame: boolean = false,
): OperatorParams {
  return { ar, d1r, d2r, rr, d1l, tl, ks, mul, dt1, dt2, ame };
}

export const BASE_FM_PRESET_TONES: FmToneData[] = [
  {
    id: 1,
    name: 'E.PIANO 1',
    alg: 4,
    fb: 6,
    ops: [
      op(31, 12, 4, 10, 3, 45, 1, 1, 0),
      op(31, 18, 2, 8, 6, 24, 1, 1, 3),
      op(31, 14, 3, 9, 4, 32, 2, 14, 0),
      op(31, 8, 1, 7, 2, 0, 1, 1, 0),
    ],
  },
  {
    id: 2,
    name: 'SLAP BASS',
    alg: 2,
    fb: 7,
    ops: [
      op(31, 22, 10, 12, 5, 28, 2, 1, 2),
      op(31, 18, 8, 10, 4, 40, 1, 2, 0),
      op(31, 25, 12, 14, 8, 15, 2, 1, 1),
      op(31, 12, 0, 8, 3, 0, 1, 1, 0),
    ],
  },
  {
    id: 3,
    name: 'BRASS ENSEMBLE',
    alg: 5,
    fb: 5,
    ops: [
      op(24, 10, 2, 8, 2, 38, 1, 1, 0),
      op(20, 8, 1, 6, 3, 8, 1, 1, 4),
      op(22, 9, 2, 7, 2, 12, 1, 1, 1),
      op(20, 6, 0, 6, 2, 0, 1, 1, 0),
    ],
  },
  {
    id: 4,
    name: 'CRYSTAL BELL',
    alg: 7,
    fb: 0,
    ops: [
      op(31, 10, 4, 8, 1, 10, 1, 1, 0),
      op(31, 14, 6, 10, 3, 18, 2, 3, 2),
      op(31, 18, 8, 12, 5, 22, 2, 7, 5),
      op(31, 8, 2, 6, 2, 0, 3, 11, 1),
    ],
  },
  // --- 以下、OPM 評価・プリセット拡充用の代表的なフリー音色 ---
  {
    id: 5,
    name: 'SINE WAVE',
    alg: 7,
    fb: 0,
    ops: [
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
      op(31, 0, 0, 15, 0, 2, 0, 1, 0),
    ],
  },
  {
    id: 6,
    name: 'FM BASS',
    alg: 4,
    fb: 3,
    ops: [
      op(31, 12, 5, 7, 5, 14, 0, 2, 0),
      op(31, 9, 3, 6, 4, 7, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
    ],
  },
  {
    id: 7,
    name: 'FM LEAD',
    alg: 3,
    fb: 4,
    ops: [
      op(30, 8, 3, 7, 4, 18, 0, 2, 1),
      op(31, 7, 2, 6, 3, 10, 0, 1, 0),
      op(28, 9, 4, 7, 5, 26, 0, 3, 1),
      op(31, 6, 2, 6, 3, 8, 0, 1, 0),
    ],
  },
  {
    id: 8,
    name: 'FM STRINGS',
    alg: 6,
    fb: 1,
    ops: [
      op(14, 5, 2, 5, 4, 25, 0, 1, 1),
      op(15, 5, 2, 5, 4, 24, 0, 1, 2),
      op(13, 6, 2, 5, 5, 28, 0, 2, 1),
      op(16, 5, 2, 5, 4, 8, 0, 1, 0),
    ],
  },
  {
    id: 9,
    name: '2OP ORGAN',
    alg: 4,
    fb: 0,
    ops: [
      op(31, 4, 2, 6, 2, 20, 0, 2, 0),
      op(31, 4, 2, 6, 2, 9, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
    ],
  },
  {
    id: 10,
    name: '4OP SOFT PAD',
    alg: 5,
    fb: 1,
    ops: [
      op(18, 5, 2, 5, 4, 28, 0, 1, 0),
      op(20, 6, 2, 5, 4, 18, 0, 1, 0),
      op(18, 6, 3, 5, 5, 24, 0, 2, 1),
      op(22, 6, 3, 5, 4, 10, 0, 1, 0),
    ],
  },
  {
    id: 11,
    name: 'FM PLUCK',
    alg: 4,
    fb: 2,
    ops: [
      op(31, 24, 16, 10, 11, 18, 0, 4, 0),
      op(31, 20, 12, 9, 9, 0, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
    ],
  },
  {
    id: 12,
    name: 'SFX COIN',
    alg: 4,
    fb: 1,
    ops: [
      op(31, 24, 14, 8, 9, 14, 0, 4, 0),
      op(31, 20, 8, 6, 6, 0, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
      op(31, 0, 0, 15, 0, 127, 0, 1, 0),
    ],
  },
];

const catalogItems = (gmWorkbenchCatalogJson as GmWorkbenchCatalog).items ?? [];

/** 開発者がリリースマークを付けた本番用プリセット一覧 */
export const BUNDLED_RELEASED_WORKBENCH_PRESETS: readonly ReleasedFmPresetEntry[] =
  (releasedFmPresetsJson as ReleasedFmPresetCatalog).presets ?? [];

/**
 * 標準プリセット + プリセット工房でリリースマークを付けた音色を返す。
 */
export function getEffectiveFmPresetTones(overrideItems?: readonly GmWorkbenchItem[]): FmToneData[] {
  if (overrideItems !== undefined) {
    return [...BASE_FM_PRESET_TONES, ...getPublishedWorkbenchPresets(overrideItems)];
  }
  if (BUNDLED_RELEASED_WORKBENCH_PRESETS.length > 0) {
    const releasedTones = BUNDLED_RELEASED_WORKBENCH_PRESETS.map((entry, idx) =>
      cloneFmToneData(entry.tone, { id: 100 + idx }),
    );
    return [...BASE_FM_PRESET_TONES, ...releasedTones];
  }
  return [...BASE_FM_PRESET_TONES, ...getPublishedWorkbenchPresets(catalogItems)];
}

export const FM_PRESET_TONES: FmToneData[] = getEffectiveFmPresetTones();
