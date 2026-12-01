import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Library, Play, Search, Square, Star, X } from 'lucide-react';
import type { FmToneData } from '../../core/fm/FmTone';
import type { ReleasedFmPresetEntry } from '../../core/fm/GmWorkbench';
import { BASE_FM_PRESET_TONES } from '../../core/fm/FmPresets';
import { virtualSynth } from '../../utils/virtualSynth';

interface FmPresetPickerModalProps {
  /** 編集中 FM 音色スロット番号 (例: @1 の場合は 1) */
  targetToneId: number;
  /** 試聴に使う MIDI ノート番号 */
  testMidiNote: number;
  /** プリセット工房でリリースマークが付けられた音色一覧 */
  releasedPresets: readonly ReleasedFmPresetEntry[];
  onApplyPreset: (tone: FmToneData) => void;
  onClose: () => void;
}

type ScopeFilter = 'all' | 'released' | 'base';

interface PickerPresetRow {
  uid: string;
  scope: 'released' | 'base';
  badgeLabel: string;
  sourceLabel?: string;
  category: string;
  tone: FmToneData;
}

export const FmPresetPickerModal: React.FC<FmPresetPickerModalProps> = ({
  targetToneId,
  testMidiNote,
  releasedPresets,
  onApplyPreset,
  onClose,
}) => {
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [playingUid, setPlayingUid] = useState<string | null>(null);
  const activeNoteRef = useRef<number | null>(null);

  const stopPreview = useCallback(() => {
    if (activeNoteRef.current !== null) {
      virtualSynth.noteOff(activeNoteRef.current);
      activeNoteRef.current = null;
    }
    setPlayingUid(null);
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopPreview();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      stopPreview();
    };
  }, [onClose, stopPreview]);

  const allRows: PickerPresetRow[] = useMemo(() => {
    const releasedRows: PickerPresetRow[] = releasedPresets.map((entry) => ({
      uid: entry.uid,
      scope: 'released',
      badgeLabel:
        entry.kind === 'drum'
          ? `DRUM #${entry.program}`
          : `GM #${String(entry.program).padStart(3, '0')}`,
      sourceLabel: entry.sourceLabel,
      category: entry.category,
      tone: entry.tone,
    }));

    const baseRows: PickerPresetRow[] = BASE_FM_PRESET_TONES.map((tone) => ({
      uid: `base::${tone.id}`,
      scope: 'base',
      badgeLabel: '基本プリセット',
      category: 'Basic FM',
      tone,
    }));

    return [...releasedRows, ...baseRows];
  }, [releasedPresets]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const row of allRows) {
      if (scope !== 'all' && row.scope !== scope) continue;
      set.add(row.category);
    }
    return Array.from(set);
  }, [allRows, scope]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allRows.filter((row) => {
      if (scope !== 'all' && row.scope !== scope) return false;
      if (categoryFilter !== 'all' && row.category !== categoryFilter) return false;
      if (q) {
        const hit =
          row.tone.name.toLowerCase().includes(q) ||
          row.category.toLowerCase().includes(q) ||
          row.badgeLabel.toLowerCase().includes(q) ||
          (row.sourceLabel ?? '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [allRows, scope, categoryFilter, searchQuery]);

  const handleTogglePreview = (row: PickerPresetRow) => {
    if (playingUid === row.uid) {
      stopPreview();
      return;
    }
    stopPreview();
    const note = testMidiNote ?? 60;
    activeNoteRef.current = note;
    virtualSynth.noteOn(note, {
      engine: 'fm',
      volume: 15,
      fmTone: row.tone,
    });
    setPlayingUid(row.uid);
  };

  const handleSelectAndClose = (row: PickerPresetRow) => {
    stopPreview();
    onApplyPreset(row.tone);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={() => {
        stopPreview();
        onClose();
      }}
    >
      <div
        className="w-full max-w-[780px] max-h-[84vh] bg-[#12131a] border border-white/15 rounded-xl shadow-2xl flex flex-col overflow-hidden text-zinc-200 font-mono text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        {/* ヘッダー */}
        <div className="flex items-center justify-between gap-3 px-4 py-3 bg-[#181a24] border-b border-white/10 shrink-0">
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="flex items-center gap-2">
              <Library className="w-4 h-4 text-cyan-400 shrink-0" />
              <h2 className="text-sm font-bold text-zinc-100">FM 音色プリセットから選ぶ</h2>
              <span className="text-[11px] px-2 py-0.5 rounded bg-cyan-950/70 border border-cyan-500/40 text-cyan-300 font-semibold">
                反映先: @{targetToneId}
              </span>
            </div>
            <p className="text-[10px] text-zinc-400">
              ※ プリセットはエディタの現在スロット (@{targetToneId}) へ音色パラメータをコピーする専用機能です（MML で @preset として直接指定することはできません）。
            </p>
          </div>
          <button
            onClick={() => {
              stopPreview();
              onClose();
            }}
            className="h-7 w-7 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 flex items-center justify-center text-zinc-400 hover:text-white cursor-pointer shrink-0"
            title="閉じる"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* フィルタバー */}
        <div className="p-3 bg-[#0e1017] border-b border-white/10 flex flex-wrap items-center gap-2 shrink-0">
          <div className="flex items-center gap-1">
            <button
              onClick={() => {
                setScope('all');
                setCategoryFilter('all');
              }}
              className={`h-7 px-2.5 rounded text-[11px] font-medium border cursor-pointer ${
                scope === 'all'
                  ? 'bg-cyan-950/80 border-cyan-400 text-cyan-200'
                  : 'bg-zinc-900 border-white/10 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              すべて ({allRows.length})
            </button>
            <button
              onClick={() => {
                setScope('released');
                setCategoryFilter('all');
              }}
              className={`h-7 px-2.5 rounded text-[11px] font-medium border flex items-center gap-1 cursor-pointer ${
                scope === 'released'
                  ? 'bg-cyan-950/80 border-cyan-400 text-cyan-200'
                  : 'bg-zinc-900 border-white/10 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Star className="w-3 h-3 text-cyan-300" />
              <span>リリース済み ({releasedPresets.length})</span>
            </button>
            <button
              onClick={() => {
                setScope('base');
                setCategoryFilter('all');
              }}
              className={`h-7 px-2.5 rounded text-[11px] font-medium border cursor-pointer ${
                scope === 'base'
                  ? 'bg-cyan-950/80 border-cyan-400 text-cyan-200'
                  : 'bg-zinc-900 border-white/10 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              基本プリセット ({BASE_FM_PRESET_TONES.length})
            </button>
          </div>

          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1.5" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="音色名 / カテゴリ / 音源で検索..."
              className="w-full h-7 pl-8 pr-2 text-xs bg-zinc-900 border border-white/10 rounded text-zinc-200 focus:border-cyan-400 focus:outline-none"
            />
          </div>

          {categories.length > 1 && (
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="h-7 px-2 rounded bg-zinc-900 border border-white/10 text-zinc-300 text-[11px]"
            >
              <option value="all">カテゴリ: すべて</option>
              {categories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* プリセット一覧 */}
        <div className="flex-1 overflow-y-auto divide-y divide-white/[0.05] bg-[#090a0f]">
          {filteredRows.length === 0 ? (
            <div className="p-8 text-center text-zinc-500 text-xs leading-relaxed">
              {scope === 'released' && releasedPresets.length === 0 ? (
                <>
                  <p className="text-zinc-300 font-semibold mb-1">
                    リリース済みのプリセットがまだありません。
                  </p>
                  <p>
                    プリセット工房で音色を確認し、リリースマーク (★) を ON にしたものだけがここに表示されます。
                  </p>
                </>
              ) : (
                '条件に一致するプリセットはありません。'
              )}
            </div>
          ) : (
            filteredRows.map((row) => {
              const isPlaying = playingUid === row.uid;
              return (
                <div
                  key={row.uid}
                  onDoubleClick={() => handleSelectAndClose(row)}
                  className="px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-white/[0.03] transition-colors"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-zinc-100">{row.tone.name}</span>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded border ${
                          row.scope === 'released'
                            ? 'bg-cyan-950/70 text-cyan-300 border-cyan-500/40'
                            : 'bg-zinc-800 text-zinc-400 border-white/10'
                        }`}
                      >
                        {row.badgeLabel}
                      </span>
                      {row.sourceLabel && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-950/60 text-indigo-300 border border-indigo-500/30">
                          {row.sourceLabel}
                        </span>
                      )}
                      <span className="text-[10px] text-zinc-500">{row.category}</span>
                      <span className="text-[10px] text-zinc-400">
                        ALG {row.tone.alg} / FB {row.tone.fb}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => handleTogglePreview(row)}
                      className={`h-7 px-2.5 rounded text-[11px] font-medium border flex items-center gap-1 cursor-pointer transition-colors ${
                        isPlaying
                          ? 'bg-amber-600/30 border-amber-400 text-amber-200'
                          : 'bg-zinc-900 hover:bg-zinc-800 border-white/15 text-zinc-300'
                      }`}
                      title="エディタへ反映する前にプリセット音色を試聴します"
                    >
                      {isPlaying ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                      <span>{isPlaying ? '停止' : '試聴'}</span>
                    </button>

                    <button
                      onClick={() => handleSelectAndClose(row)}
                      className="h-7 px-3 rounded bg-emerald-900/50 hover:bg-emerald-800/70 border border-emerald-500/50 text-emerald-200 text-[11px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                      title={`この音色を編集中スロット @${targetToneId} へ反映します`}
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>@{targetToneId} へ反映</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
