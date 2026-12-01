import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ChevronRight,
  Download,
  FolderPlus,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  SkipForward,
  Sparkles,
  Square,
  Star,
  ThumbsDown,
  ThumbsUp,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import type { FmToneData } from '../../core/fm/FmTone';
import { estimateFmToneFromAnalysis, renderCandidateOpm } from '../../core/fm/FmToneEstimator';
import { analyzePcmForFm, type EnvelopeKind } from '../../core/fm/WavToneAnalyzer';
import {
  cloneFmToneData,
  isWorkbenchItemReleased,
  syncReleasedPresetsForSource,
  type GmWorkbenchCatalog,
  type GmWorkbenchItem,
  type ReleasedFmPresetCatalog,
  type ReleasedFmPresetEntry,
  type WorkbenchReview,
  type WorkbenchWavSourceInfo,
} from '../../core/fm/GmWorkbench';
import { BUNDLED_RELEASED_WORKBENCH_PRESETS } from '../../core/fm/FmPresets';
import gmWorkbenchCatalogJson from '../../core/fm/gmWorkbenchCatalog.json';
import { FmToneEditor } from '../FmToneEditor';

const STORAGE_KEY_PREFIX = 'mz1500_gm_workbench_catalog_v2_';
const DEFAULT_SOURCE_ID = 'gm_wavs';

interface GmPresetWorkbenchModalProps {
  onClose: () => void;
  onCatalogUpdated?: (items: GmWorkbenchItem[]) => void;
  onReleasedPresetsUpdated?: (presets: ReleasedFmPresetEntry[]) => void;
  onLoadToEditor?: (tone: FmToneData) => void;
}

type ReviewFilter = 'all' | 'none' | 'ok' | 'ng';
type ReleaseFilter = 'all' | 'released' | 'unreleased';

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

function createFallbackTone(name: string): FmToneData {
  return {
    id: 0,
    name,
    alg: 4,
    fb: 2,
    ops: [
      { tl: 24, ar: 31, d1r: 10, d1l: 4, d2r: 2, rr: 7, mul: 2, dt1: 0, dt2: 0, ks: 0, ame: false },
      { tl: 0, ar: 31, d1r: 8, d1l: 3, d2r: 2, rr: 7, mul: 1, dt1: 0, dt2: 0, ks: 0, ame: false },
      { tl: 127, ar: 31, d1r: 0, d1l: 0, d2r: 0, rr: 15, mul: 1, dt1: 0, dt2: 0, ks: 0, ame: false },
      { tl: 127, ar: 31, d1r: 0, d1l: 0, d2r: 0, rr: 15, mul: 1, dt1: 0, dt2: 0, ks: 0, ame: false },
    ],
  };
}

function loadLocalCatalogFallback(sourceId: string): GmWorkbenchItem[] | null {
  try {
    const raw = localStorage.getItem(`${STORAGE_KEY_PREFIX}${sourceId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GmWorkbenchCatalog;
    if (Array.isArray(parsed.items)) return parsed.items;
  } catch {
    // ignore
  }
  return null;
}

export const GmPresetWorkbenchModal: React.FC<GmPresetWorkbenchModalProps> = ({
  onClose,
  onCatalogUpdated,
  onReleasedPresetsUpdated,
  onLoadToEditor,
}) => {
  const defaultBaseItems = useMemo(
    () => ((gmWorkbenchCatalogJson as GmWorkbenchCatalog).items ?? []) as GmWorkbenchItem[],
    [],
  );

  const [sources, setSources] = useState<WorkbenchWavSourceInfo[]>(() => [
    {
      id: DEFAULT_SOURCE_ID,
      label: 'MuseScore General',
      wavDirName: DEFAULT_SOURCE_ID,
      wavCount: defaultBaseItems.length,
      hasCatalog: true,
      itemCount: defaultBaseItems.length,
      releasedCount: defaultBaseItems.filter((it) => isWorkbenchItemReleased(it)).length,
      okCount: defaultBaseItems.filter((it) => it.review === 'ok').length,
    },
  ]);
  const [activeSourceId, setActiveSourceId] = useState<string>(DEFAULT_SOURCE_ID);

  const [items, setItems] = useState<GmWorkbenchItem[]>(
    () => loadLocalCatalogFallback(DEFAULT_SOURCE_ID) ?? defaultBaseItems,
  );
  const [releasedPresets, setReleasedPresets] = useState<ReleasedFmPresetEntry[]>(() => [
    ...BUNDLED_RELEASED_WORKBENCH_PRESETS,
  ]);
  const releasedPresetsRef = useRef<ReleasedFmPresetEntry[]>(releasedPresets);
  useEffect(() => {
    releasedPresetsRef.current = releasedPresets;
  }, [releasedPresets]);

  const [selectedKey, setSelectedKey] = useState<string>(() => {
    const firstUnreviewed = items.find((it) => (it.review ?? 'none') === 'none');
    return firstUnreviewed?.key ?? items[0]?.key ?? '';
  });
  const selectedKeyRef = useRef(selectedKey);
  useEffect(() => {
    selectedKeyRef.current = selectedKey;
  }, [selectedKey]);

  const activeSourceIdRef = useRef(activeSourceId);
  useEffect(() => {
    activeSourceIdRef.current = activeSourceId;
  }, [activeSourceId]);

  const activeSourceLabel = useMemo(
    () => sources.find((s) => s.id === activeSourceId)?.label ?? activeSourceId,
    [sources, activeSourceId],
  );
  const activeSourceLabelRef = useRef(activeSourceLabel);
  useEffect(() => {
    activeSourceLabelRef.current = activeSourceLabel;
  }, [activeSourceLabel]);

  const [editorSyncVersion, setEditorSyncVersion] = useState(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [releaseFilter, setReleaseFilter] = useState<ReleaseFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  const [playingMode, setPlayingMode] = useState<'none' | 'wav' | 'fm' | 'ab'>('none');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [reestimating, setReestimating] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeSourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const abTimerRef = useRef<number | null>(null);
  const wavCacheRef = useRef<Map<string, AudioBuffer>>(new Map());
  const localWavFilesRef = useRef<Map<string, File>>(new Map());
  const customCatalogsRef = useRef<Map<string, GmWorkbenchItem[]>>(new Map());
  const saveTimerRef = useRef<number | null>(null);
  const releasedSaveTimerRef = useRef<number | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const localWavInputRef = useRef<HTMLInputElement | null>(null);
  const notesInputRef = useRef<HTMLInputElement | null>(null);
  const isMountedRef = useRef(true);

  const getAudioContext = useCallback(() => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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
    if (activeSourceNodeRef.current) {
      try {
        activeSourceNodeRef.current.onended = null;
        activeSourceNodeRef.current.stop();
        activeSourceNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      activeSourceNodeRef.current = null;
    }
    setPlayingMode('none');
  }, []);

  // 初回マウント: 利用可能な WAV 音源ソース一覧 + 初期カタログ + リリース済み統合JSONを読込
  useEffect(() => {
    isMountedRef.current = true;
    if (import.meta.env.DEV) {
      Promise.all([
        fetch('/__gm_workbench/sources').then((r) => (r.ok ? r.json() : null)),
        fetch(`/__gm_workbench/catalog?source=${encodeURIComponent(DEFAULT_SOURCE_ID)}`).then((r) =>
          r.ok ? r.json() : null,
        ),
        fetch('/__gm_workbench/released').then((r) => (r.ok ? r.json() : null)),
      ])
        .then(([srcData, catData, relData]) => {
          if (!isMountedRef.current) return;
          if (srcData && Array.isArray(srcData.sources) && srcData.sources.length > 0) {
            setSources(srcData.sources as WorkbenchWavSourceInfo[]);
          }
          if (catData && Array.isArray(catData.items) && catData.items.length > 0) {
            const loaded = catData.items as GmWorkbenchItem[];
            setItems(loaded);
            setSelectedKey((prev) => {
              if (prev && loaded.some((x) => x.key === prev)) return prev;
              return loaded.find((x) => (x.review ?? 'none') === 'none')?.key ?? loaded[0]?.key ?? '';
            });
            setEditorSyncVersion((v) => v + 1);
          }
          if (relData && Array.isArray((relData as ReleasedFmPresetCatalog).presets)) {
            const nextRel = (relData as ReleasedFmPresetCatalog).presets;
            setReleasedPresets(nextRel);
            releasedPresetsRef.current = nextRel;
            onReleasedPresetsUpdated?.(nextRel);
          }
        })
        .catch(() => {
          // ignore
        });
    }
    return () => {
      isMountedRef.current = false;
      if (abTimerRef.current !== null) window.clearTimeout(abTimerRef.current);
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (releasedSaveTimerRef.current !== null) window.clearTimeout(releasedSaveTimerRef.current);
      try {
        activeSourceNodeRef.current?.stop();
      } catch {
        // ignore
      }
      audioCtxRef.current?.close().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const persistReleasedCatalog = useCallback(
    (nextReleased: ReleasedFmPresetEntry[]) => {
      releasedPresetsRef.current = nextReleased;
      setReleasedPresets(nextReleased);
      onReleasedPresetsUpdated?.(nextReleased);

      if (import.meta.env.DEV) {
        if (releasedSaveTimerRef.current !== null) {
          window.clearTimeout(releasedSaveTimerRef.current);
        }
        const payload: ReleasedFmPresetCatalog = {
          version: 1,
          updatedAt: new Date().toISOString(),
          presets: nextReleased,
        };
        releasedSaveTimerRef.current = window.setTimeout(() => {
          fetch('/__gm_workbench/released', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }).catch(() => {
            // ignore
          });
        }, 250);
      }
    },
    [onReleasedPresetsUpdated],
  );

  const persistItems = useCallback(
    (nextItems: GmWorkbenchItem[], targetSourceId?: string, targetSourceLabel?: string) => {
      const srcId = targetSourceId ?? activeSourceIdRef.current;
      const srcLabel = targetSourceLabel ?? activeSourceLabelRef.current;
      const isCustomLocal = srcId.startsWith('local:');

      const catalog: GmWorkbenchCatalog = {
        version: 1,
        generatedAt: new Date().toISOString(),
        sourceId: srcId,
        items: nextItems,
      };

      if (isCustomLocal) {
        customCatalogsRef.current.set(srcId, nextItems);
      } else {
        try {
          localStorage.setItem(`${STORAGE_KEY_PREFIX}${srcId}`, JSON.stringify(catalog));
        } catch {
          // ignore
        }
      }

      if (srcId === DEFAULT_SOURCE_ID) {
        onCatalogUpdated?.(nextItems);
      }

      // ソース別の集計バッジを即時更新
      let relCount = 0;
      let okCount = 0;
      for (const it of nextItems) {
        if (isWorkbenchItemReleased(it)) relCount++;
        if (it.review === 'ok') okCount++;
      }
      setSources((prev) =>
        prev.map((s) =>
          s.id === srcId
            ? { ...s, itemCount: nextItems.length, releasedCount: relCount, okCount }
            : s,
        ),
      );

      // リリース済み統合リストへ同期
      const nextReleased = syncReleasedPresetsForSource(
        releasedPresetsRef.current,
        srcId,
        srcLabel,
        nextItems,
      );
      if (JSON.stringify(nextReleased) !== JSON.stringify(releasedPresetsRef.current)) {
        persistReleasedCatalog(nextReleased);
      }

      if (import.meta.env.DEV && !isCustomLocal) {
        if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
        setSaveState('saving');
        saveTimerRef.current = window.setTimeout(() => {
          fetch(`/__gm_workbench/catalog?source=${encodeURIComponent(srcId)}`, {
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
    [onCatalogUpdated, persistReleasedCatalog],
  );

  // 音源ソース切替 (現在のキーと同じキーが新音源にあれば維持して聞き比べやすくする)
  const handleSelectSource = useCallback(
    async (nextSourceId: string) => {
      if (nextSourceId === activeSourceIdRef.current) return;
      stopPlayback();
      const prevKey = selectedKeyRef.current;

      setActiveSourceId(nextSourceId);
      activeSourceIdRef.current = nextSourceId;

      if (nextSourceId.startsWith('local:')) {
        const localItems = customCatalogsRef.current.get(nextSourceId) ?? [];
        setItems(localItems);
        const keepKey = prevKey && localItems.some((it) => it.key === prevKey);
        setSelectedKey(keepKey ? prevKey : (localItems[0]?.key ?? ''));
        setEditorSyncVersion((v) => v + 1);
        return;
      }

      try {
        const resp = await fetch(
          `/__gm_workbench/catalog?source=${encodeURIComponent(nextSourceId)}`,
        );
        if (!isMountedRef.current || activeSourceIdRef.current !== nextSourceId) return;
        if (resp.ok) {
          const data = (await resp.json()) as GmWorkbenchCatalog;
          if (Array.isArray(data.items)) {
            setItems(data.items);
            const keepKey = prevKey && data.items.some((it) => it.key === prevKey);
            const fallbackKey =
              data.items.find((x) => (x.review ?? 'none') === 'none')?.key ??
              data.items[0]?.key ??
              '';
            setSelectedKey(keepKey ? prevKey : fallbackKey);
            setEditorSyncVersion((v) => v + 1);
            return;
          }
        }
      } catch {
        // fallback below
      }

      const cachedLocal = loadLocalCatalogFallback(nextSourceId);
      if (cachedLocal && isMountedRef.current && activeSourceIdRef.current === nextSourceId) {
        setItems(cachedLocal);
        const keepKey = prevKey && cachedLocal.some((it) => it.key === prevKey);
        setSelectedKey(keepKey ? prevKey : (cachedLocal[0]?.key ?? ''));
        setEditorSyncVersion((v) => v + 1);
      }
    },
    [stopPlayback],
  );

  // ローカルWAVファイル群を追加音源として読み込む
  const handleImportLocalWavs = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      const wavFiles = Array.from(fileList)
        .filter((f) => f.name.toLowerCase().endsWith('.wav'))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (wavFiles.length === 0) return;

      const sourceId = `local:${Date.now()}`;
      const label =
        wavFiles.length === 1
          ? `ローカル: ${wavFiles[0].name}`
          : `ローカルWAV (${wavFiles.length}件)`;

      const newItems: GmWorkbenchItem[] = wavFiles.map((file, idx) => {
        const baseName = file.name.replace(/\.wav$/i, '').replace(/[_-]+/g, ' ').trim();
        const cacheKey = `${sourceId}::${file.name}`;
        localWavFilesRef.current.set(cacheKey, file);
        const fallbackTone = createFallbackTone(baseName);
        return {
          key: `local-${idx}-${file.name}`,
          kind: 'melodic',
          program: idx,
          midiNote: 60,
          name: baseName,
          category: 'Custom WAV',
          wavFile: file.name,
          envelopeKind: 'decay',
          keyOffMs: 850,
          targetHz: 261.63,
          status: 'todo',
          review: 'none',
          presetEnabled: false,
          released: false,
          similarity: 0,
          estimatedTone: fallbackTone,
          editedTone: cloneFmToneData(fallbackTone),
        };
      });

      customCatalogsRef.current.set(sourceId, newItems);
      setSources((prev) => [
        ...prev,
        {
          id: sourceId,
          label,
          wavDirName: sourceId,
          wavCount: newItems.length,
          hasCatalog: true,
          itemCount: newItems.length,
          okCount: 0,
          releasedCount: 0,
        },
      ]);

      stopPlayback();
      setActiveSourceId(sourceId);
      activeSourceIdRef.current = sourceId;
      setItems(newItems);
      setSelectedKey(newItems[0]?.key ?? '');
      setEditorSyncVersion((v) => v + 1);
    },
    [stopPlayback],
  );

  const updateItem = useCallback(
    (key: string, updater: (prev: GmWorkbenchItem) => GmWorkbenchItem) => {
      setItems((prev) => {
        const next = prev.map((it) =>
          it.key === key ? { ...updater(it), updatedAt: new Date().toISOString() } : it,
        );
        persistItems(next);
        return next;
      });
    },
    [persistItems],
  );

  const toggleRelease = useCallback(
    (item: GmWorkbenchItem) => {
      const nextReleased = !isWorkbenchItemReleased(item);
      updateItem(item.key, (prev) => ({
        ...prev,
        released: nextReleased,
        presetEnabled: nextReleased,
        status: nextReleased ? 'done' : prev.status,
      }));
    },
    [updateItem],
  );

  const stats = useMemo(() => {
    let ok = 0;
    let ng = 0;
    let released = 0;
    for (const it of items) {
      const rev = it.review ?? 'none';
      if (rev === 'ok') ok++;
      if (rev === 'ng') ng++;
      if (isWorkbenchItemReleased(it)) released++;
    }
    return {
      total: items.length,
      ok,
      ng,
      unreviewed: items.length - ok - ng,
      released,
    };
  }, [items]);

  const unestimatedCount = useMemo(
    () => items.filter((it) => (it.similarity ?? 0) === 0).length,
    [items],
  );

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) set.add(it.category);
    return Array.from(set);
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((it) => {
      const rev = it.review ?? 'none';
      const rel = isWorkbenchItemReleased(it);
      if (reviewFilter !== 'all' && rev !== reviewFilter) return false;
      if (releaseFilter === 'released' && !rel) return false;
      if (releaseFilter === 'unreleased' && rel) return false;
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
  }, [items, searchQuery, reviewFilter, releaseFilter, categoryFilter]);

  const selectedItem = useMemo(
    () => items.find((it) => it.key === selectedKey) ?? filteredItems[0] ?? items[0] ?? null,
    [items, selectedKey, filteredItems],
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
    async (sourceId: string, wavFile: string): Promise<AudioBuffer> => {
      const cacheKey = `${sourceId}::${wavFile}`;
      const cached = wavCacheRef.current.get(cacheKey);
      if (cached) return cached;

      const ctx = getAudioContext();
      const localFile = localWavFilesRef.current.get(cacheKey);
      const arr = localFile
        ? await localFile.arrayBuffer()
        : await (async () => {
            const resp = await fetch(
              `/__gm_workbench/wav?source=${encodeURIComponent(sourceId)}&file=${encodeURIComponent(wavFile)}`,
            );
            if (!resp.ok) throw new Error(`WAV fetch failed: ${resp.status}`);
            return resp.arrayBuffer();
          })();

      const decoded = await ctx.decodeAudioData(arr);
      wavCacheRef.current.set(cacheKey, decoded);
      return decoded;
    },
    [getAudioContext],
  );

  const playOriginalWav = useCallback(
    async (item: GmWorkbenchItem, onDone?: () => void) => {
      stopPlayback();
      const sourceId = activeSourceIdRef.current;
      try {
        const ctx = getAudioContext();
        const buf = await loadWavBuffer(sourceId, item.wavFile);
        if (!isMountedRef.current) return;
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.onended = () => {
          if (!isMountedRef.current) return;
          setPlayingMode('none');
          onDone?.();
        };
        activeSourceNodeRef.current = src;
        setPlayingMode(onDone ? 'ab' : 'wav');
        src.start();
      } catch {
        setPlayingMode('none');
      }
    },
    [getAudioContext, loadWavBuffer, stopPlayback],
  );

  const playEditedFm = useCallback(
    (item: GmWorkbenchItem) => {
      stopPlayback();
      const ctx = getAudioContext();
      const sampleRate = ctx.sampleRate;
      const keyOffMs =
        item.envelopeKind === 'sustain' ? item.keyOffMs : Math.max(400, item.keyOffMs);
      const totalMs =
        item.envelopeKind === 'sustain'
          ? Math.min(1600, keyOffMs + 500)
          : Math.max(600, keyOffMs + 150);
      const pcm = renderCandidateOpm(
        item.editedTone,
        item.targetHz,
        sampleRate,
        totalMs,
        keyOffMs,
        true,
      );
      const buf = ctx.createBuffer(1, pcm.length, sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] * 0.72;

      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => {
        if (isMountedRef.current) setPlayingMode('none');
      };
      activeSourceNodeRef.current = src;
      setPlayingMode('fm');
      src.start();
    },
    [getAudioContext, stopPlayback],
  );

  const playAbCompare = useCallback(
    (item: GmWorkbenchItem) => {
      void playOriginalWav(item, () => {
        abTimerRef.current = window.setTimeout(() => {
          if (isMountedRef.current) playEditedFm(item);
        }, 160);
      });
    },
    [playOriginalWav, playEditedFm],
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
      const anyUnreviewed = list.find(
        (it) => it.key !== currentKey && (it.review ?? 'none') === 'none',
      );
      if (anyUnreviewed) {
        selectItemKey(anyUnreviewed.key);
        return;
      }
      if (curIdx >= 0 && curIdx + 1 < list.length) {
        selectItemKey(list[curIdx + 1].key);
      }
    },
    [items, selectItemKey],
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
              updatedAt: new Date().toISOString(),
            }
          : it,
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
    [selectedItem, updateItem],
  );

  const estimateSingleItem = useCallback(
    async (sourceId: string, item: GmWorkbenchItem): Promise<GmWorkbenchItem> => {
      const buf = await loadWavBuffer(sourceId, item.wavFile);
      const channels: Float32Array[] = [];
      for (let c = 0; c < buf.numberOfChannels; c++) {
        channels.push(buf.getChannelData(c));
      }
      const analysis = analyzePcmForFm(channels, buf.sampleRate);
      const est = await estimateFmToneFromAnalysis(analysis, {
        envelopeMode: item.envelopeKind,
        keyOffMs: item.keyOffMs,
      });
      const best = est.candidates[0];
      const nextTone = cloneFmToneData(best.tone, { id: 0, name: item.name });
      return {
        ...item,
        targetHz: Number(analysis.f0Hz.toFixed(2)),
        similarity: best.similarity,
        estimatedTone: cloneFmToneData(nextTone),
        editedTone: cloneFmToneData(nextTone),
        updatedAt: new Date().toISOString(),
      };
    },
    [loadWavBuffer],
  );

  const handleReestimateSelected = useCallback(async () => {
    if (!selectedItem || reestimating || batchProgress) return;
    const sourceId = activeSourceIdRef.current;
    setReestimating(true);
    stopPlayback();
    try {
      const updated = await estimateSingleItem(sourceId, selectedItem);
      if (!isMountedRef.current || activeSourceIdRef.current !== sourceId) return;
      updateItem(selectedItem.key, () => updated);
      setEditorSyncVersion((v) => v + 1);
    } catch {
      // ignore
    } finally {
      if (isMountedRef.current) setReestimating(false);
    }
  }, [selectedItem, reestimating, batchProgress, stopPlayback, estimateSingleItem, updateItem]);

  const handleBatchEstimateUnestimated = useCallback(async () => {
    if (reestimating || batchProgress) return;
    const sourceId = activeSourceIdRef.current;
    const sourceLabel = activeSourceLabelRef.current;
    const targets = items.filter((it) => (it.similarity ?? 0) === 0);
    if (targets.length === 0) return;

    stopPlayback();
    setBatchProgress({ done: 0, total: targets.length });
    const updatedMap = new Map<string, GmWorkbenchItem>();

    try {
      for (let i = 0; i < targets.length; i++) {
        if (!isMountedRef.current || activeSourceIdRef.current !== sourceId) break;
        try {
          const est = await estimateSingleItem(sourceId, targets[i]);
          updatedMap.set(est.key, est);
        } catch {
          // skip failed WAV
        }
        if (isMountedRef.current) {
          setBatchProgress({ done: i + 1, total: targets.length });
        }
      }

      if (updatedMap.size > 0 && isMountedRef.current && activeSourceIdRef.current === sourceId) {
        setItems((prev) => {
          const next = prev.map((it) => updatedMap.get(it.key) ?? it);
          persistItems(next, sourceId, sourceLabel);
          return next;
        });
        setEditorSyncVersion((v) => v + 1);
      }
    } finally {
      if (isMountedRef.current) setBatchProgress(null);
    }
  }, [reestimating, batchProgress, items, stopPlayback, estimateSingleItem, persistItems]);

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
            ? { ...it, editedTone: cloneFmToneData(nextTone), updatedAt: new Date().toISOString() }
            : it,
        );
        persistItems(next);
        return next;
      });
    },
    [persistItems],
  );

  const handleExportJson = useCallback(() => {
    const catalog: GmWorkbenchCatalog = {
      version: 1,
      generatedAt: new Date().toISOString(),
      sourceId: activeSourceId,
      items,
    };
    const blob = new Blob([JSON.stringify(catalog, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `gmWorkbenchCatalog.${activeSourceId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, [items, activeSourceId]);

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
    [persistItems],
  );

  const isSelectedReleased = selectedItem ? isWorkbenchItemReleased(selectedItem) : false;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-2.5">
      <div className="w-full max-w-[1520px] h-[94vh] bg-[#12131a] border border-white/15 rounded-xl shadow-2xl flex flex-col overflow-hidden text-zinc-200">
        {/* ヘッダー */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 bg-[#181a24] border-b border-white/10 shrink-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <Volume2 className="w-4 h-4 text-cyan-400" />
            <h2 className="text-sm font-bold tracking-wide text-zinc-100">
              FM プリセット工房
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
              <span
                className="px-2 py-0.5 rounded bg-cyan-950/70 border border-cyan-500/40 text-cyan-300 font-semibold flex items-center gap-1"
                title="この音源でリリースONにされた音色数"
              >
                <Star className="w-3 h-3 fill-cyan-300" />
                <span>音源リリース: {stats.released}</span>
              </span>
              <span
                className="px-2 py-0.5 rounded bg-indigo-950/70 border border-indigo-500/40 text-indigo-200 font-semibold"
                title="全WAV音源を合算した本番プリセット総数"
              >
                全リリース合計: {releasedPresets.length}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {saveState === 'saving' && <span className="text-[11px] text-amber-300">保存中...</span>}
            {saveState === 'saved' && (
              <span className="text-[11px] text-emerald-400">JSON保存済</span>
            )}
            {saveState === 'error' && (
              <span className="text-[11px] text-rose-400">サーバー保存失敗(LocalStorage済)</span>
            )}
            <button
              onClick={handleExportJson}
              className="h-7 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-[11px] flex items-center gap-1 cursor-pointer"
              title="現在の音源カタログ JSON をダウンロード"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export</span>
            </button>
            <button
              onClick={() => importInputRef.current?.click()}
              className="h-7 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-[11px] flex items-center gap-1 cursor-pointer"
              title="現在の音源カタログ JSON を読み込み"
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

        {/* WAV 音源ソース切替バー */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 bg-[#141620] border-b border-white/10 shrink-0 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-400 font-semibold mr-1">WAV音源ソース:</span>
            {sources.map((src) => {
              const isActive = src.id === activeSourceId;
              return (
                <button
                  key={src.id}
                  onClick={() => void handleSelectSource(src.id)}
                  className={`h-6 px-2.5 rounded text-[11px] font-medium border flex items-center gap-1.5 transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-cyan-950/80 border-cyan-400 text-cyan-200 shadow-[0_0_8px_rgba(34,211,238,0.2)]'
                      : 'bg-zinc-900/90 hover:bg-zinc-800 border-white/10 text-zinc-400 hover:text-zinc-200'
                  }`}
                  title={`${src.label} (${src.wavCount} WAVs)`}
                >
                  <span>{src.label}</span>
                  <span className="text-[10px] opacity-80 font-mono">
                    ({src.releasedCount ?? 0}採用/{src.wavCount})
                  </span>
                </button>
              );
            })}

            <button
              onClick={() => localWavInputRef.current?.click()}
              className="h-6 px-2 rounded bg-zinc-800/90 hover:bg-zinc-700 border border-white/10 text-[11px] text-zinc-300 flex items-center gap-1 cursor-pointer"
              title="ローカル PC から任意の WAV ファイル群を追加音源として読み込む"
            >
              <FolderPlus className="w-3 h-3 text-cyan-400" />
              <span>+ ローカルWAV追加</span>
            </button>
            <input
              ref={localWavInputRef}
              type="file"
              multiple
              accept=".wav,audio/wav"
              className="hidden"
              onChange={(e) => {
                void handleImportLocalWavs(e.target.files);
                e.target.value = '';
              }}
            />
          </div>

          {unestimatedCount > 0 && (
            <button
              onClick={() => void handleBatchEstimateUnestimated()}
              disabled={Boolean(batchProgress) || reestimating}
              className="h-6 px-2.5 rounded bg-indigo-950/70 hover:bg-indigo-900/80 border border-indigo-400/50 text-indigo-200 text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-50"
              title="まだ FM 音色が推定されていない WAV を一括解析します"
            >
              <Sparkles className={`w-3 h-3 ${batchProgress ? 'animate-pulse' : ''}`} />
              <span>
                {batchProgress
                  ? `一括推定中 ${batchProgress.done}/${batchProgress.total}...`
                  : `未推定を一括推定 (${unestimatedCount}件)`}
              </span>
            </button>
          )}
        </div>

        {/* メイン2ペイン */}
        <div className="flex-1 min-h-0 flex">
          {/* 左ペイン: 音色リスト */}
          <div className="w-[385px] shrink-0 border-r border-white/10 flex flex-col bg-[#0e1017]">
            {/* 検索・フィルタバー */}
            <div className="p-2 border-b border-white/10 flex flex-col gap-1.5 shrink-0">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="音色名 / 番号 / コメント検索..."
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
                  <option value="none">未評価</option>
                  <option value="ok">OKのみ</option>
                  <option value="ng">NGのみ</option>
                </select>

                <select
                  value={releaseFilter}
                  onChange={(e) => setReleaseFilter(e.target.value as ReleaseFilter)}
                  className="h-6 px-1.5 rounded bg-zinc-900 border border-white/10 text-zinc-300"
                >
                  <option value="all">リリース: 全て</option>
                  <option value="released">リリースON</option>
                  <option value="unreleased">未リリース</option>
                </select>

                <select
                  value={categoryFilter}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  className="h-6 px-1.5 rounded bg-zinc-900 border border-white/10 text-zinc-300 flex-1 min-w-[100px]"
                >
                  <option value="all">カテゴリ: すべて</option>
                  <option value="melodic">GMメロディ</option>
                  <option value="drum">パーカッション</option>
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
                  const released = isWorkbenchItemReleased(it);
                  return (
                    <div
                      key={it.key}
                      onClick={() => selectItemKey(it.key)}
                      className={`px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-cyan-950/50 border-l-2 border-l-cyan-400'
                          : 'hover:bg-white/[0.03]'
                      }`}
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.5 rounded shrink-0 ${
                            it.kind === 'drum'
                              ? 'bg-amber-950/60 text-amber-300 border border-amber-500/30'
                              : 'bg-zinc-800 text-zinc-400 border border-white/10'
                          }`}
                        >
                          {it.kind === 'drum'
                            ? `D${it.program}`
                            : `#${String(it.program).padStart(3, '0')}`}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-zinc-200 truncate">
                            {it.name}
                          </div>
                          <div className="text-[10px] text-zinc-500 flex items-center gap-1.5 truncate">
                            <span>{it.category}</span>
                            <span>{it.similarity > 0 ? `${it.similarity}%` : '未推定'}</span>
                            {it.notes?.trim() && (
                              <span className="text-amber-300/90 truncate">• {it.notes}</span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <span
                          className={`h-5 px-1.5 rounded text-[10px] font-bold border inline-flex items-center ${
                            rev === 'ok'
                              ? 'bg-emerald-950/80 text-emerald-300 border-emerald-500/50'
                              : rev === 'ng'
                                ? 'bg-rose-950/80 text-rose-300 border-rose-500/50'
                                : 'bg-zinc-900 text-zinc-500 border-white/10'
                          }`}
                        >
                          {rev === 'ok' ? 'OK' : rev === 'ng' ? 'NG' : '未'}
                        </span>

                        {/* リリースマーク ON/OFF スイッチ */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleRelease(it);
                          }}
                          className={`h-5 px-1.5 rounded text-[10px] font-bold border cursor-pointer flex items-center gap-0.5 ${
                            released
                              ? 'bg-cyan-950/80 text-cyan-200 border-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.2)]'
                              : 'bg-zinc-900 text-zinc-500 border-white/10 hover:text-zinc-300'
                          }`}
                          title="リリースマーク ON/OFF (ON の音色のみ本番プリセットに収録)"
                        >
                          <Star className={`w-2.5 h-2.5 ${released ? 'fill-cyan-300' : ''}`} />
                          <span>{released ? 'REL' : 'OFF'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 右ペイン: 試聴・評価・リリーススイッチ・FM音色エディタ */}
          <div className="flex-1 min-w-0 overflow-y-auto p-3.5 flex flex-col gap-2.5 bg-[#090a0f]">
            {!selectedItem ? (
              <div className="flex-1 flex items-center justify-center text-sm text-zinc-500">
                音色がありません。音源ソースやローカルWAVを確認してください。
              </div>
            ) : (
              <>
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
                        ({activeSourceLabel} / {selectedItem.category} / {selectedItem.targetHz}Hz /
                        類似度 {selectedItem.similarity}%)
                      </span>
                    </div>

                    {/* リリースマークスイッチ */}
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => toggleRelease(selectedItem)}
                        className={`h-7 px-3 rounded text-xs font-bold border flex items-center gap-1.5 cursor-pointer transition-colors ${
                          isSelectedReleased
                            ? 'bg-cyan-600/30 hover:bg-cyan-600/40 text-cyan-200 border-cyan-400 shadow-[0_0_10px_rgba(34,211,238,0.2)]'
                            : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border-white/15'
                        }`}
                        title="この音色にリリースマークを付けて本番プリセットへ公開するか切り替えます"
                      >
                        <Star
                          className={`w-3.5 h-3.5 ${isSelectedReleased ? 'fill-cyan-300 text-cyan-300' : ''}`}
                        />
                        <span>
                          {isSelectedReleased
                            ? 'リリース ON（プリセット公開中）'
                            : 'リリース OFF（未公開）'}
                        </span>
                      </button>
                    </div>
                  </div>

                  {/* 試聴ボタン & 評価ボタン */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => void playOriginalWav(selectedItem)}
                        className={`h-8 px-3 rounded text-xs font-semibold border flex items-center gap-1.5 cursor-pointer ${
                          playingMode === 'wav'
                            ? 'bg-amber-600/30 border-amber-400 text-amber-200'
                            : 'bg-zinc-900 hover:bg-zinc-800 border-white/15 text-zinc-200'
                        }`}
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>オリジナルWAV</span>
                      </button>

                      <button
                        onClick={() => playEditedFm(selectedItem)}
                        className={`h-8 px-3 rounded text-xs font-semibold border flex items-center gap-1.5 cursor-pointer ${
                          playingMode === 'fm'
                            ? 'bg-cyan-600/30 border-cyan-400 text-cyan-200'
                            : 'bg-cyan-950/50 hover:bg-cyan-900/60 border-cyan-500/40 text-cyan-300'
                        }`}
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>FM音色再生</span>
                      </button>

                      <button
                        onClick={() => playAbCompare(selectedItem)}
                        className={`h-8 px-3 rounded text-xs font-semibold border flex items-center gap-1.5 cursor-pointer ${
                          playingMode === 'ab'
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

                    {/* 評価 (OK / NG / 次へ) */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        onClick={handleMarkOkAndNext}
                        className={`h-8 px-3 rounded text-xs font-bold border flex items-center gap-1 cursor-pointer ${
                          (selectedItem.review ?? 'none') === 'ok'
                            ? 'bg-emerald-600/80 border-emerald-300 text-white'
                            : 'bg-emerald-700/70 hover:bg-emerald-600/80 border-emerald-400/60 text-white'
                        }`}
                        title="評価を OK にして次の未評価へ進みます（リリースマークは別途 ON にします）"
                      >
                        <ThumbsUp className="w-3.5 h-3.5" />
                        <span>OK (良・次へ)</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>

                      <button
                        onClick={handleMarkNg}
                        className={`h-8 px-3 rounded text-xs font-bold border flex items-center gap-1 cursor-pointer ${
                          (selectedItem.review ?? 'none') === 'ng'
                            ? 'bg-rose-600/80 border-rose-300 text-white'
                            : 'bg-rose-950/80 hover:bg-rose-800/80 border-rose-500/60 text-rose-200'
                        }`}
                        title="NGマークを付けてコメント欄へフォーカスします"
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
                    </div>
                  </div>

                  {/* コメント入力 & 再推定ツール */}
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
                        placeholder="音質の評価や改善点（例: 倍音多すぎ、アタックが丸い等）を記入..."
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
                        disabled={reestimating || Boolean(batchProgress)}
                        className="h-7 px-2.5 rounded bg-cyan-950/60 hover:bg-cyan-900/70 border border-cyan-500/40 text-cyan-300 text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${reestimating ? 'animate-spin' : ''}`} />
                        <span>{reestimating ? '推定中...' : '再推定'}</span>
                      </button>

                      <button
                        onClick={() => {
                          updateItem(selectedItem.key, (prev) => ({
                            ...prev,
                            editedTone: cloneFmToneData(prev.estimatedTone),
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
                            onLoadToEditor(cloneFmToneData(selectedItem.editedTone));
                            onClose();
                          }}
                          className="h-7 px-2.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-zinc-200 text-[11px] cursor-pointer"
                        >
                          本体へ反映
                        </button>
                      )}
                    </div>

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
