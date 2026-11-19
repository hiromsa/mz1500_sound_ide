import type { FmToneData } from './FmTone';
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
  similarity: number;
  estimatedTone: FmToneData;
  editedTone: FmToneData;
  notes?: string;
  updatedAt?: string;
}

export interface GmWorkbenchCatalog {
  version: number;
  generatedAt: string;
  items: GmWorkbenchItem[];
}

/**
 * 「作業済み (done)」かつ「プリセットON (presetEnabled)」の音色だけを抽出して
 * プリセット用の FmToneData 配列に変換する。
 */
export function getPublishedWorkbenchPresets(
  items: readonly GmWorkbenchItem[],
  baseIdStart: number = 100
): FmToneData[] {
  const published: FmToneData[] = [];
  let nextId = baseIdStart;

  for (const item of items) {
    if (item.status !== 'done' || !item.presetEnabled) continue;
    const src = item.editedTone;
    const prefix = item.kind === 'drum' ? `DRUM ${item.program}` : `GM ${String(item.program).padStart(3, '0')}`;
    const displayName = src.name?.trim() ? src.name.trim() : `${prefix} ${item.name}`;
    published.push({
      ...src,
      id: nextId++,
      name: displayName,
      ops: [
        { ...src.ops[0] },
        { ...src.ops[1] },
        { ...src.ops[2] },
        { ...src.ops[3] },
      ],
    });
  }

  return published;
}
