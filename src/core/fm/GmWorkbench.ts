import type { FmToneData, OperatorParams } from './FmTone';
import type { EnvelopeKind } from './WavToneAnalyzer';

export type WorkbenchStatus = 'todo' | 'done';
export type WorkbenchReview = 'none' | 'ok' | 'ng';

export interface GmWorkbenchItem {
  key: string;
  kind: 'melodic' | 'drum';
  program: number;
  midiNote: number;
  name: string;
  category: string;
  wavFile: string;
  envelopeKind: EnvelopeKind;
  keyOffMs: number;
  targetHz: number;
  status: WorkbenchStatus;
  review?: WorkbenchReview;
  presetEnabled: boolean;
  /** 明示的なリリースマーク (true の音色のみ本番プリセットとして採用)。未定義時はレガシー互換判定 */
  released?: boolean;
  similarity: number;
  estimatedTone: FmToneData;
  editedTone: FmToneData;
  notes?: string;
  updatedAt?: string;
}

export interface GmWorkbenchCatalog {
  version: number;
  generatedAt: string;
  sourceId?: string;
  items: GmWorkbenchItem[];
}

/** プリセット工房で利用可能な WAV 音源ソース定義 */
export interface WorkbenchWavSourceInfo {
  id: string;
  label: string;
  wavDirName: string;
  wavCount: number;
  hasCatalog: boolean;
  releasedCount?: number;
  okCount?: number;
  itemCount?: number;
}

/** 開発者がリリースマークを付けた本番用 FM プリセット定義 */
export interface ReleasedFmPresetEntry {
  uid: string;
  sourceId: string;
  sourceLabel: string;
  itemKey: string;
  kind: 'melodic' | 'drum';
  program: number;
  category: string;
  tone: FmToneData;
  releasedAt: string;
}

export interface ReleasedFmPresetCatalog {
  version: number;
  updatedAt: string;
  presets: ReleasedFmPresetEntry[];
}

/** FmToneData をディープクローンする (必要に応じて ID / 音色名を差し替え) */
export function cloneFmToneData(
  tone: FmToneData,
  overrides?: Partial<Pick<FmToneData, 'id' | 'name'>>,
): FmToneData {
  return {
    ...tone,
    id: overrides?.id ?? tone.id,
    name: overrides?.name ?? tone.name,
    ops: tone.ops.map((op): OperatorParams => ({ ...op })) as [
      OperatorParams,
      OperatorParams,
      OperatorParams,
      OperatorParams,
    ],
  };
}

/**
 * ワークベンチ項目にリリースマークが付いているかを判定する。
 * - 新形式: `released === true` のみ有効
 * - 旧カタログ互換: `released === undefined` の場合は `status === 'done' && presetEnabled`
 */
export function isWorkbenchItemReleased(item: Pick<GmWorkbenchItem, 'released' | 'status' | 'presetEnabled'>): boolean {
  if (typeof item.released === 'boolean') {
    return item.released;
  }
  return item.status === 'done' && Boolean(item.presetEnabled);
}

/** プリセット表示用の音色名を解決する */
export function formatWorkbenchPresetDisplayName(item: GmWorkbenchItem): string {
  const srcName = item.editedTone.name?.trim();
  if (srcName) return srcName;
  const prefix =
    item.kind === 'drum' ? `DRUM ${item.program}` : `GM ${String(item.program).padStart(3, '0')}`;
  return `${prefix} ${item.name}`;
}

/**
 * リリースマークが付いた音色だけを抽出してプリセット用の FmToneData 配列に変換する。
 */
export function getPublishedWorkbenchPresets(
  items: readonly GmWorkbenchItem[],
  baseIdStart: number = 100,
): FmToneData[] {
  const published: FmToneData[] = [];
  let nextId = baseIdStart;

  for (const item of items) {
    if (!isWorkbenchItemReleased(item)) continue;
    published.push(
      cloneFmToneData(item.editedTone, {
        id: nextId++,
        name: formatWorkbenchPresetDisplayName(item),
      }),
    );
  }

  return published;
}

/**
 * 指定音源ソースのカタログからリリース済み音色を抽出し、全音源統合リリースリストへ同期する。
 * 他音源のリリース項目はそのまま維持される。
 */
export function syncReleasedPresetsForSource(
  currentReleased: readonly ReleasedFmPresetEntry[],
  sourceId: string,
  sourceLabel: string,
  items: readonly GmWorkbenchItem[],
  nowIso: string = new Date().toISOString(),
): ReleasedFmPresetEntry[] {
  const existingTimestampByUid = new Map<string, string>();
  const retained: ReleasedFmPresetEntry[] = [];

  for (const entry of currentReleased) {
    existingTimestampByUid.set(entry.uid, entry.releasedAt);
    if (entry.sourceId !== sourceId) {
      retained.push(entry);
    }
  }

  const nextForSource: ReleasedFmPresetEntry[] = [];
  for (const item of items) {
    if (!isWorkbenchItemReleased(item)) continue;
    const uid = `${sourceId}::${item.key}`;
    const displayName = formatWorkbenchPresetDisplayName(item);
    nextForSource.push({
      uid,
      sourceId,
      sourceLabel,
      itemKey: item.key,
      kind: item.kind,
      program: item.program,
      category: item.category,
      tone: cloneFmToneData(item.editedTone, { id: 0, name: displayName }),
      releasedAt: existingTimestampByUid.get(uid) ?? nowIso,
    });
  }

  return [...retained, ...nextForSource].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'melodic' ? -1 : 1;
    if (a.program !== b.program) return a.program - b.program;
    const labelCmp = a.sourceLabel.localeCompare(b.sourceLabel);
    if (labelCmp !== 0) return labelCmp;
    return a.tone.name.localeCompare(b.tone.name);
  });
}

/**
 * プリセットを FM 音色エディタの現在編集中の音色スロットへ反映する。
 * プリセットは MML 上で @1 等として直接使うものではなく、エディタ内の音色パラメータにコピーして利用するため、
 * 編集中音色の `id` は必ず維持し、上書きしない。
 */
export function applyPresetToEditorTone(
  currentTone: FmToneData,
  presetTone: FmToneData,
  knownPresetNames?: ReadonlySet<string>,
): FmToneData {
  const trimmedCurrentName = currentTone.name.trim();
  const shouldAdoptPresetName =
    trimmedCurrentName.length === 0 ||
    trimmedCurrentName.toUpperCase() === 'UNNAMED' ||
    Boolean(knownPresetNames?.has(trimmedCurrentName));

  return cloneFmToneData(presetTone, {
    id: currentTone.id,
    name: shouldAdoptPresetName ? presetTone.name : currentTone.name,
  });
}
