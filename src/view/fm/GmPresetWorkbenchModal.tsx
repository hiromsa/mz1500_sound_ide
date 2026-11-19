import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  Download,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  SkipForward,
  Square,
  ThumbsDown,
  ThumbsUp,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import type { FmToneData } from '../../core/fm/FmTone';
import { estimateFmToneFromAnalysis, renderCandidateOpm } from '../../core/fm/FmToneEstimator';
import { analyzePcmForFm, type EnvelopeKind } from '../../core/fm/WavToneAnalyzer';
import type {
  GmWorkbenchCatalog,
  GmWorkbenchItem,
  WorkbenchReview,
} from '../../core/fm/GmWorkbench';
import gmWorkbenchCatalogJson from '../../core/fm/gmWorkbenchCatalog.json';
import { FmToneEditor } from '../FmToneEditor';

const STORAGE_KEY = 'mz1500_gm_workbench_catalog_v1';

interface GmPresetWorkbenchModalProps {
  onClose: () => void;
  onCatalogUpdated?: (items: GmWorkbenchItem[]) => void;
  onLoadToEditor?: (tone: FmToneData) => void;
}

type ReviewFilter = 'all' | 'none' | 'ok' | 'ng';
type PresetFilter = 'all' | 'on' | 'off';

const QUICK_NG_TAGS = [
  '倍音多すぎ',
  'アタック丸い',
  'アタック弱い',
  '減衰が速すぎ',
  '減衰が遅すぎ',
  '音程が違う',
  'こもり・暗い',
  'ノイズ過多',
  '別物っぽい',
];

function cloneTone(tone: FmToneData): FmToneData {
  return {
    ...tone,
    ops: [
      { ...tone.ops[0] },
      { ...tone.ops[1] },
      { ...tone.ops[2] },
      { ...tone.ops[3] },
    ],
  };
}

export const GmPresetWorkbenchModal: React.FC<GmPresetWorkbenchModalProps> = ({
  onClose,
  onCatalogUpdated,
  onLoadToEditor,
}) => {
  const [items, setItems] = useState<GmWorkbenchItem[]>(() => {
    const base = ((gmWorkbenchCatalogJson as GmWorkbenchCatalog).items ?? []) as GmWorkbenchItem[];
    try {
      const savedRaw = localStorage.getItem(STORAGE_KEY);
      if (savedRaw) {
        const parsed = JSON.parse(savedRaw) as GmWorkbenchCatalog;
        if (Array.isArray(parsed.items) && parsed.items.length > 0) {
          const map = new Map(parsed.items.map((it) => [it.key, it]));
          if (base.length === 0) return parsed.items;
          return base.map((b) => map.get(b.key) ?? b);
        }
      }
    } catch {
      // ignore
    }
    return base;
  });

  const [selectedKey, setSelectedKey] = useState<string>(() => {
    const firstUnreviewed = items.find((it) => (it.review ?? 'none') === 'none');
    return firstUnreviewed?.key ?? items[0]?.key ?? '';
  });
  const [editorSyncVersion, setEditorSyncVersion] = useState(1);

  const [searchQuery, setSearchQuery] = useState('');
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [presetFilter, setPresetFilter] = useState<PresetFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  const [playingMode, setPlayingMode] = useState<'none' | 'wav' | 'fm' | 'ab'>('none');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [reestimating, setReestimating] = useState(false);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const abTimerRef = useRef<number | null>(null);
  const wavCacheRef = useRef<Map<string, AudioBuffer>>(new Map());
  const saveTimerRef = useRef<number | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const notesInputRef = useRef<HTMLInputElement | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    if (import.meta.env.DEV) {
      fetch('/__gm_workbench/catalog')
        .then((r) => (r.ok ? r.json() : null))
        .then((data: GmWorkbenchCatalog | null) => {
          if (!isMountedRef.current || !data || !Array.isArray(data.items) || data.items.length === 0) {
            return;
          }
          setItems(data.items);
          setSelectedKey((prev) => {
            if (prev && data.items.some((x) => x.key === prev)) return prev;
            return data.items.find((x) => (x.review ?? 'none') === 'none')?.key ?? data.items[0]?.key ?? '';
          });
          setEditorSyncVersion((v) => v + 1);
        })
        .catch(() => {
          // ignore
        });
    }
    return () => {
      isMountedRef.current = false;
      if (abTimerRef.current !== null) window.clearTimeout(abTimerRef.current);
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      try {
        activeSourceRef.current?.stop();
      } catch {
        // ignore
      }
      audioCtxRef.current?.close().catch(() => { });
    };
  }, []);

  const getAudioContext = useCallback(() => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtxRef.current = new Ctx();
    }
    if (audioCtxRef.current.state === 'suspended') {
      void audioCtxRef.current.resume();
    }
    return audioCtxRef.current;
  }, []);

  const stopPlayback = useCallback(() => {
    if (abTimerRef.current !== null) {
      window.clearTimeout(abTimerRef.current);
      abTimerRef.current = null;
    }
    if (activeSourceRef.current) {
      try {
        activeSourceRef.current.onended = null;
        activeSourceRef.current.stop();
        activeSourceRef.current.disconnect();
      } catch {
        // ignore
      }
      activeSourceRef.current = null;
    }
    setPlayingMode('none');
  }, []);

  const persistItems = useCallback(
    (nextItems: GmWorkbenchItem[]) => {
      const catalog: GmWorkbenchCatalog = {
        version: 1,
        generatedAt: new Date().toISOString(),
        items: nextItems,
      };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(catalog));
      } catch {
        // ignore
      }
      onCatalogUpdated?.(nextItems);

      if (import.meta.env.DEV) {
        if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
        setSaveState('saving');
        saveTimerRef.current = window.setTimeout(() => {
          fetch('/__gm_workbench/catalog', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(catalog),
          })
            .then((r) => {
              if (!isMountedRef.current) return;
              setSaveState(r.ok ? 'saved' : 'error');
            })
            .catch(() => {
              if (isMountedRef.current) setSaveState('error');
            });
        }, 250);
      }
    },
    [onCatalogUpdated]
  );

  const updateItem = useCallback(
    (key: string, updater: (prev: GmWorkbenchItem) => GmWorkbenchItem) => {
      setItems((prev) => {
        const next = prev.map((it) =>
          it.key === key ? { ...updater(it), updatedAt: new Date().toISOString() } : it
        );
        persistItems(next);
        return next;
      });
    },
    [persistItems]
  );

  const stats = useMemo(() => {
    let ok = 0;
    let ng = 0;
    let published = 0;
    for (const it of items) {
      const rev = it.review ?? 'none';
      if (rev === 'ok') ok++;
      if (rev === 'ng') ng++;
      if (it.status === 'done' && it.presetEnabled) published++;
    }
    return {
      total: items.length,
      ok,
      ng,
      unreviewed: items.length - ok - ng,
      published,
    };
  }, [items]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) set.add(it.category);
    return Array.from(set);
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((it) => {
      const rev = it.review ?? 'none';
      if (reviewFilter !== 'all' && rev !== reviewFilter) return false;
      if (presetFilter === 'on' && !it.presetEnabled) return false;
      if (presetFilter === 'off' && it.presetEnabled) return false;
      if (categoryFilter === 'melodic' && it.kind !== 'melodic') return false;
      if (categoryFilter === 'drum' && it.kind !== 'drum') return false;
      if (
        categoryFilter !== 'all' &&
        categoryFilter !== 'melodic' &&
        categoryFilter !== 'drum' &&
        it.category !== categoryFilter
      ) {
        return false;
      }
      if (q) {
        const numStr = String(it.program).padStart(3, '0');
        const hit =
          it.name.toLowerCase().includes(q) ||
          it.key.toLowerCase().includes(q) ||
          numStr.includes(q) ||
          it.category.toLowerCase().includes(q) ||
          (it.notes ?? '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [items, searchQuery, reviewFilter, presetFilter, categoryFilter]);

  const selectedItem = useMemo(
    () => items.find((it) => it.key === selectedKey) ?? filteredItems[0] ?? items[0] ?? null,
    [items, selectedKey, filteredItems]
  );

  const selectItemKey = useCallback((key: string) => {
    setSelectedKey(key);
    setEditorSyncVersion((v) => v + 1);
  }, []);

  const externalTonePayload = useMemo(() => {
    if (!selectedItem) return null;
    return {
      tone: selectedItem.editedTone,
      version: editorSyncVersion,
    };
  }, [selectedItem, editorSyncVersion]);

  const loadWavBuffer = useCallback(
    async (wavFile: string): Promise<AudioBuffer> => {
      const cached = wavCacheRef.current.get(wavFile);
      if (cached) return cached;
      const ctx = getAudioContext();
      const resp = await fetch(`/__gm_workbench/wav/${encodeURIComponent(wavFile)}`);
      if (!resp.ok) throw new Error(`WAV fetch failed: ${resp.status}`);
      const arr = await resp.arrayBuffer();
      const decoded = await ctx.decodeAudioData(arr);
      wavCacheRef.current.set(wavFile, decoded);
      return decoded;
    },
    [getAudioContext]
  );

  const playOriginalWav = useCallback(
    async (item: GmWorkbenchItem, onDone?: () => void) => {
      stopPlayback();
      try {
        const ctx = getAudioContext();
        const buf = await loadWavBuffer(item.wavFile);
        if (!isMountedRef.current) return;
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.onended = () => {
          if (!isMountedRef.current) return;
          setPlayingMode('none');
          onDone?.();
        };
        activeSourceRef.current = src;
        setPlayingMode(onDone ? 'ab' : 'wav');
        src.start();
      } catch {
        setPlayingMode('none');
      }
    },
    [getAudioContext, loadWavBuffer, stopPlayback]
  );

  const playEditedFm = useCallback(
    (item: GmWorkbenchItem) => {
      stopPlayback();
      const ctx = getAudioContext();
      const sampleRate = ctx.sampleRate;
      const keyOffMs = item.envelopeKind === 'sustain' ? item.keyOffMs : Math.max(400, item.keyOffMs);
      const totalMs = item.envelopeKind === 'sustain' ? Math.min(1600, keyOffMs + 500) : Math.max(600, keyOffMs + 150);
      const pcm = renderCandidateOpm(item.editedTone, item.targetHz, sampleRate, totalMs, keyOffMs, true);
      const buf = ctx.createBuffer(1, pcm.length, sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] * 0.72;

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => {
        if (isMountedRef.current) setPlayingMode('none');
      };
      activeSourceRef.current = src;
      setPlayingMode('fm');
      src.start();
    },
    [getAudioContext, stopPlayback]
  );

  const playAbCompare = useCallback(
    (item: GmWorkbenchItem) => {
      void playOriginalWav(item, () => {
        abTimerRef.current = window.setTimeout(() => {
          if (isMountedRef.current) playEditedFm(item);
        }, 160);
      });
    },
    [playOriginalWav, playEditedFm]
  );

  const advanceToNext = useCallback(
    (currentKey: string, snapshotItems?: GmWorkbenchItem[]) => {
      const list = snapshotItems ?? items;
      const curIdx = list.findIndex((it) => it.key === currentKey);
      for (let i = curIdx + 1; i < list.length; i++) {
        if ((list[i].review ?? 'none') === 'none') {
          selectItemKey(list[i].key);
          return;
        }
      }
      const anyUnreviewed = list.find((it) => it.key !== currentKey && (it.review ?? 'none') === 'none');
      if (anyUnreviewed) {
        selectItemKey(anyUnreviewed.key);
        return;
      }
      if (curIdx >= 0 && curIdx + 1 < list.length) {
        selectItemKey(list[curIdx + 1].key);
      }
    },
    [items, selectItemKey]
  );

  const handleMarkOkAndNext = useCallback(() => {
    if (!selectedItem) return;
    stopPlayback();
    setItems((prev) => {
      const next = prev.map((it) =>
        it.key === selectedItem.key
          ? {
            ...it,
            review: 'ok' as WorkbenchReview,
            status: 'done' as const,
            presetEnabled: true,
            updatedAt: new Date().toISOString(),
          }
          : it
      );
      persistItems(next);
      advanceToNext(selectedItem.key, next);
      return next;
    });
  }, [selectedItem, stopPlayback, persistItems, advanceToNext]);

  const handleMarkNg = useCallback(() => {
    if (!selectedItem) return;
    updateItem(selectedItem.key, (prev) => ({
      ...prev,
      review: 'ng' as WorkbenchReview,
    }));
    window.setTimeout(() => notesInputRef.current?.focus(), 0);
  }, [selectedItem, updateItem]);

  const handleDeferAndNext = useCallback(() => {
    if (!selectedItem) return;
    stopPlayback();
    advanceToNext(selectedItem.key);
  }, [selectedItem, stopPlayback, advanceToNext]);

  const handleDisablePresetAndNext = useCallback(() => {
    if (!selectedItem) return;
    stopPlayback();
    setItems((prev) => {
      const next = prev.map((it) =>
        it.key === selectedItem.key
          ? { ...it, presetEnabled: false, updatedAt: new Date().toISOString() }
          : it
      );
      persistItems(next);
      advanceToNext(selectedItem.key, next);
      return next;
    });
  }, [selectedItem, stopPlayback, persistItems, advanceToNext]);

  const handleAppendNgTag = useCallback(
    (tag: string) => {
      if (!selectedItem) return;
      updateItem(selectedItem.key, (prev) => {
        const cur = (prev.notes ?? '').trim();
        const nextNotes = cur ? (cur.includes(tag) ? cur : `${cur} / ${tag}`) : tag;
        return {
          ...prev,
          review: 'ng' as WorkbenchReview,
          notes: nextNotes,
        };
      });
    },
    [selectedItem, updateItem]
  );

  const handleReestimateSelected = useCallback(async () => {
    if (!selectedItem || reestimating) return;
    setReestimating(true);
    stopPlayback();
    try {
      const buf = await loadWavBuffer(selectedItem.wavFile);
      const channels: Float32Array[] = [];
      for (let c = 0; c < buf.numberOfChannels; c++) {
        channels.push(buf.getChannelData(c));
      }
      const analysis = analyzePcmForFm(channels, buf.sampleRate);
      const est = await estimateFmToneFromAnalysis(analysis, {
        envelopeMode: selectedItem.envelopeKind,
        keyOffMs: selectedItem.keyOffMs,
      });
      const best = est.candidates[0];
      const nextTone: FmToneData = {
        ...best.tone,
        name: selectedItem.name,
        ops: best.tone.ops.map((op) => ({ ...op })) as FmToneData['ops'],
      };
      updateItem(selectedItem.key, (prev) => ({
        ...prev,
        targetHz: Number(analysis.f0Hz.toFixed(2)),
        similarity: best.similarity,
        estimatedTone: cloneTone(nextTone),
        editedTone: cloneTone(nextTone),
      }));
      setEditorSyncVersion((v) => v + 1);
    } catch {
      // ignore
    } finally {
      if (isMountedRef.current) setReestimating(false);
    }
  }, [selectedItem, reestimating, stopPlayback, loadWavBuffer, updateItem]);

  const selectedKeyRef = useRef(selectedKey);
  useEffect(() => {
    selectedKeyRef.current = selectedKey;
  }, [selectedKey]);

  const handleEditorToneChange = useCallback(
    (nextTone: FmToneData) => {
      const targetKey = selectedKeyRef.current;
      if (!targetKey) return;
      setItems((prev) => {
        const curItem = prev.find((it) => it.key === targetKey);
        if (!curItem) return prev;
        if (JSON.stringify(curItem.editedTone) === JSON.stringify(nextTone)) {
          return prev;
        }
        const next = prev.map((it) =>
          it.key === targetKey
            ? { ...it, editedTone: cloneTone(nextTone), updatedAt: new Date().toISOString() }
            : it
        );
        persistItems(next);
        return next;
      });
    },
    [persistItems]
  );

  const handleExportJson = useCallback(() => {
    const catalog: GmWorkbenchCatalog = {
      version: 1,
      generatedAt: new Date().toISOString(),
      items,
    };
    const blob = new Blob([JSON.stringify(catalog, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gmWorkbenchCatalog.json';
    a.click();
    URL.revokeObjectURL(url);
  }, [items]);

  const handleImportJson = useCallback(
    (file: File | undefined) => {
      if (!file) return;
      file
        .text()
        .then((txt) => {
          const parsed = JSON.parse(txt) as GmWorkbenchCatalog;
          if (!Array.isArray(parsed.items)) return;
          setItems(parsed.items);
          persistItems(parsed.items);
          setEditorSyncVersion((v) => v + 1);
        })
        .catch(() => {
          // ignore
        });
    },
    [persistItems]
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-2.5">
      <div className="w-full max-w-[1520px] h-[94vh] bg-[#12131a] border border-white/15 rounded-xl shadow-2xl flex flex-col overflow-hidden text-zinc-200">
        {/* ヘッダー */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 bg-[#181a24] border-b border-white/10 shrink-0">
          <div className="flex items-center gap-3">
            <Volume2 className="w-4 h-4 text-cyan-400" />
            <h2 className="text-sm font-bold tracking-wide text-zinc-100">
              GM 128 + PERCUSSION 61 プリセット工房
            </h2>
            <div className="flex items-center gap-1.5 text-[11px] font-mono">
              <span className="px-2 py-0.5 rounded bg-zinc-800 border border-white/10 text-zinc-300">
                全 {stats.total}
              </span>
              <span className="px-2 py-0.5 rounded bg-emerald-950/70 border border-emerald-500/40 text-emerald-300">
                OK {stats.ok}
              </span>
              <span className="px-2 py-0.5 rounded bg-rose-950/70 border border-rose-500/40 text-rose-300">
                NG {stats.ng}
              </span>
              <span className="px-2 py-0.5 rounded bg-amber-950/70 border border-amber-500/40 text-amber-300">
                未 {stats.unreviewed}
              </span>
              <span className="px-2 py-0.5 rounded bg-cyan-950/70 border border-cyan-500/40 text-cyan-300 font-semibold">
                確定プリセット(済&amp;ON): {stats.published}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {saveState === 'saving' && (
              <span className="text-[11px] text-amber-300">保存中...</span>
            )}
            {saveState === 'saved' && (
              <span className="text-[11px] text-emerald-400">JSON保存済</span>
            )}
            {saveState === 'error' && (
              <span className="text-[11px] text-rose-400">サーバー保存失敗(LocalStorage済)</span>
            )}
            <button
              onClick={handleExportJson}
              className="h-7 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-[11px] flex items-center gap-1 cursor-pointer"
              title="カタログJSONをダウンロード"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export JSON</span>
            </button>
            <button
              onClick={() => importInputRef.current?.click()}
              className="h-7 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-[11px] flex items-center gap-1 cursor-pointer"
              title="カタログJSONを読み込み"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Import</span>
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                handleImportJson(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button
              onClick={() => {
                stopPlayback();
                onClose();
              }}
              className="h-7 w-7 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 flex items-center justify-center text-zinc-400 hover:text-white cursor-pointer"
              title="閉じる"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* メイン2ペイン */}
        <div className="flex-1 min-h-0 flex">
          {/* 左ペイン: 189音色リスト */}
          <div className="w-[370px] shrink-0 border-r border-white/10 flex flex-col bg-[#0e1017]">
            {/* 検索・フィルタバー */}
            <div className="p-2 border-b border-white/10 flex flex-col gap-1.5 shrink-0">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="音色名 / 番号 / NGコメント検索..."
                  className="w-full h-7 pl-8 pr-2 text-xs bg-zinc-900 border border-white/10 rounded text-zinc-200 focus:border-cyan-400 focus:outline-none"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <select
                  value={reviewFilter}
                  onChange={(e) => setReviewFilter(e.target.value as ReviewFilter)}
                  className="h-6 px-1.5 rounded bg-zinc-900 border border-white/10 text-zinc-300"
                >
                  <option value="all">評価: すべて</option>
                  <option value="none">未評価のみ</option>
                  <option value="ok">OKのみ</option>
                  <option value="ng">NGのみ</option>
                </select>

                <select
                  value={presetFilter}
                  onChange={(e) => setPresetFilter(e.target.value as PresetFilter)}
                  className="h-6 px-1.5 rounded bg-zinc-900 border border-white/10 text-zinc-300"
                >
                  <option value="all">プリセット: 全て</option>
                  <option value="on">ON</option>
                  <option value="off">OFF</option>
                </select>

                <select
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  className="h-6 px-1.5 rounded bg-zinc-900 border border-white/10 text-zinc-300 flex-1 min-w-[100px]"
                >
                  <option value="all">カテゴリ: すべて</option>
                  <option value="melodic">GMメロディ (128)</option>
                  <option value="drum">パーカッション (61)</option>
                  {categories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 音色一覧 */}
            <div className="flex-1 overflow-y-auto divide-y divide-white/[0.04]">
              {filteredItems.length === 0 ? (
                <div className="p-6 text-center text-xs text-zinc-500">
                  該当する音色がありません。
                </div>
              ) : (
                filteredItems.map((it) => {
                  const isSelected = selectedItem?.key === it.key;
                  const rev = it.review ?? 'none';
                  return (
                    <div
                      key={it.key}
                      onClick={() => selectItemKey(it.key)}
                      className={`px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer transition-colors ${isSelected
                          ? 'bg-cyan-950/50 border-l-2 border-l-cyan-400'
                          : 'hover:bg-white/[0.03]'
                        }`}
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.5 rounded shrink-0 ${it.kind === 'drum'
                              ? 'bg-amber-950/60 text-amber-300 border border-amber-500/30'
                              : 'bg-zinc-800 text-zinc-400 border border-white/10'
                            }`}
                        >
                          {it.kind === 'drum' ? `D${it.program}` : `#${String(it.program).padStart(3, '0')}`}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-zinc-200 truncate">
                            {it.name}
                          </div>
                          <div className="text-[10px] text-zinc-500 flex items-center gap-1.5 truncate">
                            <span>{it.category}</span>
                            <span>{it.similarity}%</span>
                            {it.notes?.trim() && (
                              <span className="text-amber-300/90 truncate">• {it.notes}</span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {/* OK / NG / 未 バッジ */}
                        <span
                          className={`h-5 px-1.5 rounded text-[10px] font-bold border inline-flex items-center ${rev === 'ok'
                              ? 'bg-emerald-950/80 text-emerald-300 border-emerald-500/50'
                              : rev === 'ng'
                                ? 'bg-rose-950/80 text-rose-300 border-rose-500/50'
                                : 'bg-zinc-900 text-zinc-500 border-white/10'
                            }`}
                        >
                          {rev === 'ok' ? 'OK' : rev === 'ng' ? 'NG' : '未'}
                        </span>

                        {/* プリセット採用スイッチ */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            updateItem(it.key, (prev) => ({
                              ...prev,
                              presetEnabled: !prev.presetEnabled,
                            }));
                          }}
                          className={`h-5 px-1.5 rounded text-[10px] font-bold border cursor-pointer ${it.presetEnabled
                              ? 'bg-cyan-950/70 text-cyan-300 border-cyan-500/50'
                              : 'bg-zinc-900 text-zinc-500 border-white/10'
                            }`}
                          title="プリセットにするかどうかスイッチ (ON/OFF)"
                        >
                          {it.presetEnabled ? 'ON' : 'OFF'}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 右ペイン: 聞き比べ ＆ 評価コメント ＆ メイン同一 FM TONE EDITOR */}
          <div className="flex-1 min-w-0 overflow-y-auto p-3.5 flex flex-col gap-2.5 bg-[#090a0f]">
            {!selectedItem ? (
              <div className="flex-1 flex items-center justify-center text-sm text-zinc-500">
                音色がありません。一括取り込みデータを確認してください。
              </div>
            ) : (
              <>
                {/* 1. 選択中音色タイトル & トランスポート & OK / NG 評価バー */}
                <div className="bg-[#12131a] p-3 rounded-lg border border-white/[0.08] flex flex-col gap-2.5 shrink-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs font-mono px-2 py-0.5 rounded bg-zinc-800 border border-white/10 text-cyan-300">
                        {selectedItem.kind === 'drum'
                          ? `DRUM #${selectedItem.program}`
                          : `GM #${String(selectedItem.program).padStart(3, '0')}`}
                      </span>
                      <span className="text-sm font-bold text-white truncate">
                        {selectedItem.name}
                      </span>
                      <span className="text-[11px] text-zinc-400">
                        ({selectedItem.category} / {selectedItem.targetHz}Hz / 類似度 {selectedItem.similarity}%)
                      </span>
                    </div>

                    {/* プリセットスイッチ & 作業状態 */}
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() =>
                          updateItem(selectedItem.key, (prev) => ({
                            ...prev,
                            presetEnabled: !prev.presetEnabled,
                          }))
                        }
                        className={`h-6 px-2.5 rounded text-[11px] font-semibold border cursor-pointer ${selectedItem.presetEnabled
                            ? 'bg-cyan-950/70 text-cyan-300 border-cyan-500/50'
                            : 'bg-rose-950/50 text-rose-300 border-rose-500/40'
                          }`}
                      >
                        プリセット: {selectedItem.presetEnabled ? 'ON (採用)' : 'OFF (除外)'}
                      </button>

                      <button
                        onClick={() =>
                          updateItem(selectedItem.key, (prev) => ({
                            ...prev,
                            status: prev.status === 'done' ? 'todo' : 'done',
                          }))
                        }
                        className={`h-6 px-2.5 rounded text-[11px] font-semibold border cursor-pointer ${selectedItem.status === 'done'
                            ? 'bg-emerald-950/70 text-emerald-300 border-emerald-500/50'
                            : 'bg-zinc-900 text-zinc-400 border-white/10'
                          }`}
                      >
                        状態: {selectedItem.status === 'done' ? '作業済' : '未'}
                      </button>
                    </div>
                  </div>

                  {/* 試聴ボタン & 評価ボタン */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => void playOriginalWav(selectedItem)}
                        className={`h-8 px-3 rounded text-xs font-semibold border flex items-center gap-1.5 cursor-pointer ${playingMode === 'wav'
                            ? 'bg-amber-600/30 border-amber-400 text-amber-200'
                            : 'bg-zinc-900 hover:bg-zinc-800 border-white/15 text-zinc-200'
                          }`}
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>オリジナルWAV</span>
                      </button>

                      <button
                        onClick={() => playEditedFm(selectedItem)}
                        className={`h-8 px-3 rounded text-xs font-semibold border flex items-center gap-1.5 cursor-pointer ${playingMode === 'fm'
                            ? 'bg-cyan-600/30 border-cyan-400 text-cyan-200'
                            : 'bg-cyan-950/50 hover:bg-cyan-900/60 border-cyan-500/40 text-cyan-300'
                          }`}
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>FM音色再生</span>
                      </button>

                      <button
                        onClick={() => playAbCompare(selectedItem)}
                        className={`h-8 px-3 rounded text-xs font-semibold border flex items-center gap-1.5 cursor-pointer ${playingMode === 'ab'
                            ? 'bg-indigo-600/30 border-indigo-400 text-indigo-200'
                            : 'bg-indigo-950/50 hover:bg-indigo-900/60 border-indigo-500/40 text-indigo-300'
                          }`}
                        title="オリジナルWAVに続いてFM音色を連続再生して聞き比べます"
                      >
                        <ArrowLeftRight className="w-3.5 h-3.5" />
                        <span>WAV → FM 連続比較</span>
                      </button>

                      {playingMode !== 'none' && (
                        <button
                          onClick={stopPlayback}
                          className="h-8 px-2.5 rounded bg-rose-950/60 hover:bg-rose-900/70 border border-rose-500/40 text-rose-300 text-xs flex items-center gap-1 cursor-pointer"
                        >
                          <Square className="w-3 h-3" />
                          <span>停止</span>
                        </button>
                      )}
                    </div>

                    {/* OK / NG / 次へ アクション */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        onClick={handleMarkOkAndNext}
                        className={`h-8 px-3 rounded text-xs font-bold border flex items-center gap-1 cursor-pointer ${(selectedItem.review ?? 'none') === 'ok'
                            ? 'bg-emerald-600/80 border-emerald-300 text-white'
                            : 'bg-emerald-700/70 hover:bg-emerald-600/80 border-emerald-400/60 text-white'
                          }`}
                        title="良い音色としてOKマーク＆作業済にして次へ進みます"
                      >
                        <ThumbsUp className="w-3.5 h-3.5" />
                        <span>OK (良・次へ)</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>

                      <button
                        onClick={handleMarkNg}
                        className={`h-8 px-3 rounded text-xs font-bold border flex items-center gap-1 cursor-pointer ${(selectedItem.review ?? 'none') === 'ng'
                            ? 'bg-rose-600/80 border-rose-300 text-white'
                            : 'bg-rose-950/80 hover:bg-rose-800/80 border-rose-500/60 text-rose-200'
                          }`}
                        title="NGマークを付けて改善コメント入力欄にフォーカスします"
                      >
                        <ThumbsDown className="w-3.5 h-3.5" />
                        <span>NG (コメント)</span>
                      </button>

                      <button
                        onClick={handleDeferAndNext}
                        className="h-8 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-zinc-300 text-xs flex items-center gap-1 cursor-pointer"
                      >
                        <SkipForward className="w-3.5 h-3.5" />
                        <span>次へ</span>
                      </button>

                      <button
                        onClick={handleDisablePresetAndNext}
                        className="h-8 px-2.5 rounded bg-zinc-900 hover:bg-zinc-800 border border-white/10 text-zinc-400 text-xs flex items-center gap-1 cursor-pointer"
                        title="プリセットOFFにして次の未評価へ"
                      >
                        <Check className="w-3 h-3 hidden" />
                        <X className="w-3.5 h-3.5" />
                        <span>OFFで次へ</span>
                      </button>
                    </div>
                  </div>

                  {/* コメント入力 & クイックNGタグ & 再推定ツール */}
                  <div className="flex flex-col gap-1.5 pt-2 border-t border-white/[0.06]">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-zinc-400 shrink-0 font-semibold">評価コメント:</span>
                      <input
                        ref={notesInputRef}
                        type="text"
                        value={selectedItem.notes ?? ''}
                        onChange={(e) =>
                          updateItem(selectedItem.key, (prev) => ({
                            ...prev,
                            notes: e.target.value,
                          }))
                        }
                        placeholder="NGの場合、何が良くないか（例: 倍音多すぎ、アタックが丸い、減衰が速い等）を記入..."
                        className="flex-1 min-w-[260px] h-7 px-2.5 rounded bg-zinc-900 border border-white/15 text-zinc-100 focus:border-rose-400 focus:outline-none"
                      />

                      <label className="flex items-center gap-1 text-zinc-400">
                        <span>ENV:</span>
                        <select
                          value={selectedItem.envelopeKind}
                          onChange={(e) =>
                            updateItem(selectedItem.key, (prev) => ({
                              ...prev,
                              envelopeKind: e.target.value as EnvelopeKind,
                            }))
                          }
                          className="h-7 px-1.5 rounded bg-zinc-900 border border-white/10 text-zinc-200"
                        >
                          <option value="decay">decay</option>
                          <option value="sustain">sustain</option>
                        </select>
                      </label>

                      <button
                        onClick={() => void handleReestimateSelected()}
                        disabled={reestimating}
                        className="h-7 px-2.5 rounded bg-cyan-950/60 hover:bg-cyan-900/70 border border-cyan-500/40 text-cyan-300 text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${reestimating ? 'animate-spin' : ''}`} />
                        <span>{reestimating ? '再推定中...' : '再推定'}</span>
                      </button>

                      <button
                        onClick={() => {
                          updateItem(selectedItem.key, (prev) => ({
                            ...prev,
                            editedTone: cloneTone(prev.estimatedTone),
                          }));
                          setEditorSyncVersion((v) => v + 1);
                        }}
                        className="h-7 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-zinc-300 text-[11px] flex items-center gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>初期推定に戻す</span>
                      </button>

                      {onLoadToEditor && (
                        <button
                          onClick={() => {
                            onLoadToEditor(cloneTone(selectedItem.editedTone));
                            onClose();
                          }}
                          className="h-7 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-zinc-200 text-[11px] cursor-pointer"
                        >
                          本体へ読込
                        </button>
                      )}
                    </div>

                    {/* クイックNG理由タグ */}
                    <div className="flex flex-wrap items-center gap-1 text-[10px]">
                      <span className="text-zinc-500 mr-1">よく使うNG理由:</span>
                      {QUICK_NG_TAGS.map((tag) => (
                        <button
                          key={tag}
                          onClick={() => handleAppendNgTag(tag)}
                          className="h-5 px-2 rounded bg-zinc-900 hover:bg-rose-950/60 border border-white/10 hover:border-rose-500/40 text-zinc-300 hover:text-rose-200 transition-colors cursor-pointer"
                        >
                          + {tag}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* 2. メイン画面と完全に同一の FM TONE EDITOR UI (ALG図 + SIGNAL ROUTE + 2x2 OPパネル/EG波形SVG) */}
                {externalTonePayload && (
                  <FmToneEditor
                    embedded
                    externalTone={externalTonePayload}
                    onChangeToneData={handleEditorToneChange}
                    testMidiNote={selectedItem.midiNote}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
