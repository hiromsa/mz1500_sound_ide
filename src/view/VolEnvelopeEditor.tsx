import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  X,
  TrendingUp,
  TrendingDown,
  FlipHorizontal,
  ArrowUpDown,
  Trash2,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowDown
} from 'lucide-react';
import { isIdDefined, loadVolEnvDefinition } from '../utils/mmlDefinitionLoader';
import { DefinitionIdInput } from './DefinitionIdInput';
import { TestNoteButton } from './components/TestNoteButton';
import {
  EnvelopeLengthHandle,
  EnvelopeMarkerLane,
} from './components/EnvelopeTimelineControls';
import { formatEnvelopeDuration } from '../utils/envelopeDuration';
import { virtualSynth } from '../utils/virtualSynth';
import { MmlLiveDock } from './MmlLiveDock';

/** ボリュームエンベロープ試聴音の基準出力ゲイン (TRACK MONITOR の MASTER VOL 100% 時)。 */

const MAX_FRAMES = 128;

interface EnvelopePreset {
  name: string;
  data: number[];
  loopPoint: number;
  releasePoint: number;
}

const PRESETS: Record<string, EnvelopePreset> = {
  piano: {
    name: 'ピアノ (減衰)',
    data: [15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    loopPoint: -1,
    releasePoint: 16,
  },
  organ: {
    name: 'オルガン (持続)',
    data: [15, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 12, 10, 8, 6, 4, 2, 1, 0, 0, 0, 0, 0],
    loopPoint: 4,
    releasePoint: 20,
  },
  strings: {
    name: 'ゆっくり立上り',
    data: [1, 2, 4, 6, 8, 10, 12, 14, 15, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 12, 10, 8, 6, 4, 2, 1, 0, 0, 0, 0, 0],
    loopPoint: 8,
    releasePoint: 20,
  },
  pluck: {
    name: '短い撥弦',
    data: [15, 11, 7, 4, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    loopPoint: -1,
    releasePoint: 4,
  },
};

// デフォルト32フレームの初期エンベロープデータ
const createInitialEnvData = (): number[] => {
  return [
    15, 15, 14, 13, 12, 11, 10, 9,
    8, 8, 8, 8, 8, 8, 8, 8,
    8, 8, 8, 8,
    7, 6, 5, 4, 3, 2, 2, 1,
    1, 0, 0, 0
  ];
};

export interface VolEnvelopeEditorProps {
  onChangeEnvData?: (data: number[], loopPoint: number, releasePoint: number) => void;
  /** MML右クリックメニューから指定されたロードリクエスト。変化したら該当 ID の定義をロードする。 */
  loadEnvId?: { id: number; requestNo: number } | null;
  /** アクティブ MML 全文。定義済み判定と定義内容のロードに使用する。 */
  mmlSource?: string;
  /** 「MMLに反映」ボタン押下時に呼ばれるコールバック。 */
  onApplyToMml?: (mmlSnippet: string, id: number) => void;
  /** テスト発音・プレビュー用MIDIノート番号 (仮想キーボード連動) */
  testMidiNote?: number;
  /** テストノート変更コールバック */
  onChangeTestMidiNote?: (note: number) => void;
}

export function VolEnvelopeEditor({
  onChangeEnvData,
  loadEnvId,
  mmlSource,
  onApplyToMml,
  testMidiNote,
  onChangeTestMidiNote,
}: VolEnvelopeEditorProps = {}) {
  // エンベロープデータ (デフォルト32フレーム, 各フレーム 0〜15)
  const [envData, setEnvData] = useState<number[]>(createInitialEnvData());
  
  // 繰り返しポイント (Loop Point): -1 はループなし
  const [loopPoint, setLoopPoint] = useState<number>(8);

  // KEYOFF時リリースポイント (Release Point): -1 はなし
  const [releasePoint, setReleasePoint] = useState<number>(20);

  // エンベロープデータ・ループ・リリース変更時に外部通知
  useEffect(() => {
    onChangeEnvData?.(envData, loopPoint, releasePoint);
  }, [envData, loopPoint, releasePoint, onChangeEnvData]);

  // エンベロープ定義番号 (例: @VE1)
  const [envNumber, setEnvNumber] = useState<number>(1);

  // エンベロープ名 (例: Pluck Fast) - 未設定時は空文字、MML 出力時に UNNAMED へフォールバック
  const [envName, setEnvName] = useState<string>('');

  // アクティブ MML 全文の最新値 (ロードリクエスト処理内で参照するため ref でも保持)
  const mmlSourceRef = useRef(mmlSource);
  useEffect(() => {
    mmlSourceRef.current = mmlSource;
  });

  // loadEnvId の変化を監視: 定義済み ID なら MML の定義内容を、未定義 ID なら初期値をロードする
  useEffect(() => {
    if (!loadEnvId) return;
    const { id } = loadEnvId;
    const loaded = mmlSourceRef.current ? loadVolEnvDefinition(mmlSourceRef.current, id) : null;
    if (loaded) {
      setEnvData(loaded.data);
      setLoopPoint(loaded.loopPoint);
      setReleasePoint(loaded.releasePoint);
      setEnvName(loaded.name || '');
    } else {
      setEnvData(createInitialEnvData());
      setLoopPoint(8);
      setReleasePoint(20);
      setEnvName('');
    }
    setEnvNumber(id);
  }, [loadEnvId]);

  // MML 上での定義済み判定 (ID 変更・MML 編集時に更新)
  const isVolEnvIdDefined = useMemo(
    () => (mmlSource ? isIdDefined(mmlSource, 'volEnv', envNumber) : false),
    [mmlSource, envNumber],
  );

  // ID 入力欄からの変更: 定義済みなら MML の定義内容を、未定義なら初期値をロードする
  const handleIdChange = (id: number) => {
    setEnvNumber(id);
    const loaded = mmlSource ? loadVolEnvDefinition(mmlSource, id) : null;
    if (loaded) {
      setEnvData(loaded.data);
      setLoopPoint(loaded.loopPoint);
      setReleasePoint(loaded.releasePoint);
      setEnvName(loaded.name || '');
    } else {
      setEnvData(createInitialEnvData());
      setLoopPoint(8);
      setReleasePoint(20);
      setEnvName('');
    }
  };

  // ズーム倍率 (0.6x 〜 3.5x, デフォルト 1.0x - 縦横同時ズーム)
  const [zoomLevel, setZoomLevel] = useState<number>(1.0);

  // ズームに応じた寸法計算 (ピッチ = stepWidth + 4px [gap-1])
  const stepWidth = Math.max(10, Math.round(18 * zoomLevel));
  const barWidth = Math.max(6, Math.min(36, stepWidth - 2));
  const graphHeight = Math.max(100, Math.round(160 * zoomLevel));
  const columnPitch = stepWidth + 4; // gap-1 = 4px

  // マウスホバー中のステップとボリューム { step: number, vol: number } | null
  const [hoveredPos, setHoveredPos] = useState<{ step: number; vol: number } | null>(null);

  // ズーム・スクロールコンテナ参照 & バー描画エリア参照
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const barsContainerRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef<boolean>(false);
  // ドラッグ時の直前ポイント（素早いドラッグ時のステップ抜け防止・線形補間用）
  const lastDrawnPosRef = useRef<{ step: number; vol: number } | null>(null);
  // Shift + クリック直線補間用の直近確定ポイント
  const lastCommittedPosRef = useRef<{ step: number; vol: number } | null>(null);

  // スペースキードラッグスクロール（ハンドツール/パン）用ステート・Ref
  const [isSpacePressed, setIsSpacePressed] = useState<boolean>(false);
  const isSpacePressedRef = useRef<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const isPanningRef = useRef<boolean>(false);
  const panStartXRef = useRef<number>(0);
  const panStartScrollLeftRef = useRef<number>(0);

  // スペースキー押下検知 (フォーカスが入力欄・Monacoエディタにない場合のみパンモード有効化)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        const target = e.target as HTMLElement | null;
        const activeEl = document.activeElement as HTMLElement | null;
        if (
          target?.tagName === 'INPUT' ||
          target?.tagName === 'TEXTAREA' ||
          target?.tagName === 'SELECT' ||
          target?.isContentEditable ||
          target?.closest('.monaco-editor') ||
          activeEl?.tagName === 'INPUT' ||
          activeEl?.tagName === 'TEXTAREA' ||
          activeEl?.tagName === 'SELECT' ||
          activeEl?.isContentEditable ||
          activeEl?.closest('.monaco-editor')
        ) {
          return;
        }
        e.preventDefault();
        if (!isSpacePressedRef.current) {
          isSpacePressedRef.current = true;
          setIsSpacePressed(true);
        }
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        isSpacePressedRef.current = false;
        setIsSpacePressed(false);
        isPanningRef.current = false;
        setIsPanning(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, []);

  // Ctrl + マウスホイールでタイムラインの拡大・縮小 (縦横同時ズーム、ブラウザデフォルトズームを防止)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.15 : -0.15;
        setZoomLevel(prev => {
          const next = Math.round((prev + delta) * 100) / 100;
          return Math.max(0.6, Math.min(3.5, next));
        });
      }
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleWheel);
    };
  }, []);

  // バーコンテナ上でのマウスホイール操作 (Ctrlなし時: ホバー中ステップの音量を ±1 変更)
  useEffect(() => {
    const el = barsContainerRef.current;
    if (!el) return;

    const handleBarWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // ズーム処理を優先

      e.preventDefault();
      e.stopPropagation();

      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (x < 0) return;
      const step = Math.floor(x / columnPitch);
      if (step < 0 || step >= envData.length) return;

      const delta = e.deltaY < 0 ? 1 : -1;
      setEnvData(prev => {
        const current = prev[step] ?? 0;
        const next = Math.max(0, Math.min(15, current + delta));
        if (next === current) return prev;
        const copy = [...prev];
        copy[step] = next;
        return copy;
      });

      setHoveredPos(prev => {
        if (prev && prev.step === step) {
          const next = Math.max(0, Math.min(15, prev.vol + delta));
          return { step, vol: next };
        }
        return prev;
      });
    };

    el.addEventListener('wheel', handleBarWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleBarWheel);
    };
  }, [columnPitch, envData.length]);

  // チップ駆動試聴ステート (発音は KeyboardSoundEngine = MML 演奏と同一の DCSG エミュレーション)
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const isKeyOffRef = useRef<boolean>(false);
  const playbackTimerRef = useRef<number | null>(null);
  /** 発音中の試聴ノート (キーオフ対象の追跡用)。 */
  const previewNoteRef = useRef<number | null>(null);
  const activeStepRef = useRef<number>(-1);
  const [previewActiveStep, setPreviewActiveStep] = useState<number>(-1);

  // ステップ数を指定値に変更 (2〜MAX_FRAMES)
  const changeLength = (newLen: number) => {
    const clamped = Math.max(2, Math.min(MAX_FRAMES, newLen));
    setEnvData(prev => {
      if (clamped === prev.length) return prev;
      if (clamped > prev.length) {
        const lastVal = prev.length > 0 ? prev[prev.length - 1] : 0;
        const added = new Array(clamped - prev.length).fill(lastVal);
        return [...prev, ...added];
      } else {
        return prev.slice(0, clamped);
      }
    });
    if (loopPoint >= clamped) setLoopPoint(-1);
    if (releasePoint >= clamped) setReleasePoint(-1);
  };

  // プリセット適用 (NAME は現在値を保持: プリセットはあくまで参考値としてのみ使用する)
  const handleApplyPreset = (key: string) => {
    const p = PRESETS[key];
    if (!p) return;
    setEnvData([...p.data]);
    setLoopPoint(p.loopPoint);
    setReleasePoint(Math.min(p.releasePoint, p.data.length - 1));
  };

  // 波形クイック編集ユーティリティ (プロDAWツール)
  const handleRampUp = () => {
    setEnvData(prev => {
      const len = prev.length;
      return prev.map((_, i) => Math.round((i / Math.max(1, len - 1)) * 15));
    });
  };

  const handleRampDown = () => {
    setEnvData(prev => {
      const len = prev.length;
      return prev.map((_, i) => Math.round(((len - 1 - i) / Math.max(1, len - 1)) * 15));
    });
  };

  const handleFlipHorizontal = () => {
    setEnvData(prev => [...prev].reverse());
  };

  const handleInvertVolume = () => {
    setEnvData(prev => prev.map(v => 15 - v));
  };

  const handleClearAll = () => {
    setEnvData(prev => prev.map(() => 0));
  };

  // 値の上下左右シフト (1ステップ / 1レベル変化)
  const handleShiftUp = () => {
    setEnvData(prev => prev.map(v => Math.min(15, v + 1)));
  };

  const handleShiftDown = () => {
    setEnvData(prev => prev.map(v => Math.max(0, v - 1)));
  };

  // 左へシフト: 一番右の値がコピーされ一番右に挿入
  const handleShiftLeft = () => {
    setEnvData(prev => {
      if (prev.length === 0) return prev;
      const lastVal = prev[prev.length - 1];
      return [...prev.slice(1), lastVal];
    });
  };

  // 右へシフト: 一番左の値がコピーされ一番左に挿入
  const handleShiftRight = () => {
    setEnvData(prev => {
      if (prev.length === 0) return prev;
      const firstVal = prev[0];
      return [firstVal, ...prev.slice(0, prev.length - 1)];
    });
  };

  // 特定ステップの音量設定 (0〜15)
  const setStepVolume = useCallback((index: number, vol: number) => {
    const clamped = Math.max(0, Math.min(15, vol));
    setEnvData(prev => {
      if (prev[index] === clamped) return prev;
      const next = [...prev];
      next[index] = clamped;
      return next;
    });
  }, []);

  // 複数ステップの線形補間更新 (素早いドラッグ時のステップ抜けを防止し一筆書き)
  const applyVolumeInterpolated = useCallback((fromStep: number, fromVol: number, toStep: number, toVol: number) => {
    setEnvData(prev => {
      const next = [...prev];
      const minS = Math.min(fromStep, toStep);
      const maxS = Math.max(fromStep, toStep);
      let changed = false;

      for (let s = minS; s <= maxS; s++) {
        if (s < 0 || s >= next.length) continue;
        let v: number;
        if (fromStep === toStep) {
          v = toVol;
        } else {
          const t = (s - fromStep) / (toStep - fromStep);
          v = Math.round(fromVol + t * (toVol - fromVol));
        }
        const clamped = Math.max(0, Math.min(15, v));
        if (next[s] !== clamped) {
          next[s] = clamped;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // マウス座標からステップとボリュームを計算するヘルパー（ピクセル完全一致・均等スロット）
  const calculateStepAndVol = useCallback((clientX: number, clientY: number) => {
    const container = barsContainerRef.current;
    if (!container) return null;
    const rect = container.getBoundingClientRect();

    // X座標: 列ピッチ columnPitch (= stepWidth + 4px) に基づいて正確に計算
    const x = clientX - rect.left;
    if (x < 0) return null;
    const step = Math.floor(x / columnPitch);
    if (step < 0 || step >= envData.length) return null;

    // Y座標: 上下パディング py-1 (4pxずつ) を考慮し、0〜15の16段階に均等マッピング
    const padY = 4;
    const innerHeight = Math.max(1, rect.height - padY * 2);
    const y = clientY - (rect.top + padY);
    const clampedY = Math.max(0, Math.min(innerHeight, y));
    const ratio = 1 - (clampedY / innerHeight);
    const vol = Math.max(0, Math.min(15, Math.floor(ratio * 16)));

    return { step, vol };
  }, [columnPitch, envData.length]);

  // パン操作 (水平ドラッグスクロール) の開始ハンドラ
  const startPan = (clientX: number) => {
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl) return;
    isPanningRef.current = true;
    setIsPanning(true);
    panStartXRef.current = clientX;
    panStartScrollLeftRef.current = scrollEl.scrollLeft;

    const onPointerMove = (e: PointerEvent) => {
      if (!isPanningRef.current || !scrollContainerRef.current) return;
      const dx = e.clientX - panStartXRef.current;
      // マウスを左へドラッグすると右側のコンテンツが現れる (scrollLeft増加)
      scrollContainerRef.current.scrollLeft = panStartScrollLeftRef.current - dx;
    };

    const onPointerUp = () => {
      isPanningRef.current = false;
      setIsPanning(false);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  };

  // バーコンテナ上のポインターダウン (ペン描画開始またはパン)
  const handleBarsPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isSpacePressedRef.current) {
      e.preventDefault();
      e.stopPropagation();
      startPan(e.clientX);
      return;
    }

    const pos = calculateStepAndVol(e.clientX, e.clientY);
    if (!pos) return;

    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    isDraggingRef.current = true;
    setHoveredPos(pos);

    if (e.shiftKey && lastCommittedPosRef.current) {
      applyVolumeInterpolated(
        lastCommittedPosRef.current.step,
        lastCommittedPosRef.current.vol,
        pos.step,
        pos.vol,
      );
    } else {
      setStepVolume(pos.step, pos.vol);
    }
    lastDrawnPosRef.current = pos;
    lastCommittedPosRef.current = pos;
  };

  // バーコンテナ上のポインター移動 (ホバー追従 & ドラッグ補間描画)
  const handleBarsPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isSpacePressedRef.current) return;
    const pos = calculateStepAndVol(e.clientX, e.clientY);

    if (!pos) {
      if (!isDraggingRef.current) setHoveredPos(null);
      return;
    }
    setHoveredPos(pos);

    if (isDraggingRef.current) {
      const last = lastDrawnPosRef.current;
      if (last) {
        applyVolumeInterpolated(last.step, last.vol, pos.step, pos.vol);
      } else {
        setStepVolume(pos.step, pos.vol);
      }
      lastDrawnPosRef.current = pos;
      lastCommittedPosRef.current = pos;
    }
  };

  // バーコンテナ上のポインターアップ / キャンセル (描画終了)
  const handleBarsPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDraggingRef.current) {
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      isDraggingRef.current = false;
      lastDrawnPosRef.current = null;
    }
  };

  const handleBarsPointerLeave = () => {
    if (!isDraggingRef.current) {
      setHoveredPos(null);
    }
  };

  // スクロールコンテナ背景でのポインターダウン (スペースキー押下中のパン開始用)
  const handleContainerPointerDownCapture = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isSpacePressedRef.current) {
      e.preventDefault();
      e.stopPropagation();
      startPan(e.clientX);
    }
  };

  // チップ駆動試聴の停止処理 (即時停止)
  const stopAudio = () => {
    if (playbackTimerRef.current) {
      window.clearInterval(playbackTimerRef.current);
      playbackTimerRef.current = null;
    }
    if (previewNoteRef.current !== null) {
      virtualSynth.stopNote(previewNoteRef.current);
      previewNoteRef.current = null;
    }
    setIsPlaying(false);
    isKeyOffRef.current = false;
    setPreviewActiveStep(-1);
    activeStepRef.current = -1;
  };

  useEffect(() => {
    return () => {
      stopAudio();
    };
  }, []);

  // チップ駆動試聴再生 (KEY ON): PSG 矩形波 + @VE 減衰レジスタ駆動 (エンジン内で 60Hz 進行)
  const handlePlayKeyOn = (previewNote?: number) => {
    stopAudio();

    const note = previewNote ?? testMidiNote ?? 60;
    previewNoteRef.current = note;

    virtualSynth.noteOn(note, {
      engine: 'psg',
      volume: 15,
      volEnv: envData,
      volEnvLoop: loopPoint,
      volEnvRelease: releasePoint,
    });

    setIsPlaying(true);
    isKeyOffRef.current = false;

    activeStepRef.current = 0;
    setPreviewActiveStep(0);

    // ステップハイライト進行 (音声はエンジン側で同一ロジックにより駆動されるため UI 表示専用)
    // 1フレーム = 約16.6ms (60fps)
    const FRAME_MS = 1000 / 60;

    playbackTimerRef.current = window.setInterval(() => {
      const step = activeStepRef.current;
      if (step < 0 || step >= envData.length) {
        stopAudio();
        return;
      }

      setPreviewActiveStep(step);

      // 次のステップを計算 (KEY ON 中はリリース直前でループ / ホールド・演奏エンジンと同一挙動)
      let nextStep = step + 1;
      if (!isKeyOffRef.current && loopPoint >= 0 && step === releasePoint - 1) {
        // キーオン中はリリース直前でループポイントに戻る
        nextStep = loopPoint;
      } else if (!isKeyOffRef.current && loopPoint >= 0 && step >= envData.length - 1) {
        // ループ指定があるがリリース未指定の場合は末尾からループ
        nextStep = loopPoint;
      } else if (!isKeyOffRef.current && loopPoint < 0 && step === releasePoint - 1) {
        // ループ未指定でリリースありの場合はリリース直前でホールド (演奏エンジンと同一挙動)
        nextStep = step;
      } else if (nextStep >= envData.length) {
        // 末尾に達したら再生終了
        stopAudio();
        return;
      }
      activeStepRef.current = nextStep;
    }, FRAME_MS);
  };

  // KEY OFF 実行 (リリースフェーズへ移行)
  const handleTriggerKeyOff = () => {
    if (!isPlaying) return;
    isKeyOffRef.current = true;
    if (previewNoteRef.current !== null) {
      virtualSynth.noteOff(previewNoteRef.current); // @VE リリース区間を再生して自動停止
    }
    if (releasePoint >= 0 && releasePoint < envData.length) {
      activeStepRef.current = releasePoint;
      setPreviewActiveStep(releasePoint);
    }
  };

  // STOP押下時: リリースポイントがあればリリースフェーズへ移行して自然終了、無ければ即時停止
  const handleStopOrRelease = () => {
    if (isPlaying && !isKeyOffRef.current && releasePoint >= 0 && releasePoint < envData.length) {
      handleTriggerKeyOff();
    } else {
      stopAudio();
    }
  };

  // MMLスニペット生成 (mml_reference.md の @VEN = { } 書式に準拠。ループ `|` / リリース `>`)
  const generateMmlSnippet = (): string => {
    const parts: string[] = [];
    envData.forEach((vol, idx) => {
      let prefix = '';
      if (idx === loopPoint) prefix += '| ';
      if (idx === releasePoint) prefix += '> ';
      parts.push(`${prefix}${vol}`);
    });
    return [
      `@VE${envNumber} = {`,
      `  /* NAME: ${envName || 'UNNAMED'} */`,
      `  ${parts.join(', ')}`,
      `}`,
    ].join('\n');
  };

  // 「MMLに反映」ボタン処理
  const handleApplyToMml = () => {
    const snippet = generateMmlSnippet();
    onApplyToMml?.(snippet, envNumber);
  };

  return (
    <div className="flex flex-col h-full bg-[#090a0f] p-3.5 overflow-y-auto font-mono text-xs select-none text-zinc-300 gap-3">
      {/* 1. Bento Card: エディタヘッダー & トランスポート & プリセット */}
      <div className="flex flex-col gap-2.5 bg-[#12131a] p-3 rounded-lg border border-white/[0.08] shrink-0 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <TrendingUp className="w-4 h-4 text-[#00A8FF]" />
            <h2 className="text-xs font-semibold text-zinc-200 tracking-wide">
              音量エンベロープ エディタ (@VE)
            </h2>
            <span className="text-[10px] text-zinc-400 px-2 py-0.5 rounded bg-zinc-800/80 border border-white/10 font-medium">
              DCSG (SN76489)
            </span>
            {/* エンベロープ番号 (@VEID) (左寄せ配置) */}
            <div className="flex items-center ml-2 border-l border-white/10 pl-2.5">
              <DefinitionIdInput
                prefix="@VE"
                value={envNumber}
                isDefined={isVolEnvIdDefined}
                onChange={handleIdChange}
                maxId={255}
                accentClassName="text-zinc-200"
                badgeTitle={isVolEnvIdDefined
                  ? `@VE${envNumber} は MML に定義済み (反映時は定義を置き換え)`
                  : `@VE${envNumber} は MML に未定義 (反映時は最後の定義の後に新規挿入)`}
              />
            </div>
            {/* エンベロープ名 (NAME) 入力欄 */}
            <div className="flex items-center gap-1.5 ml-2 border-l border-white/10 pl-2.5">
              <span className="text-[10px] text-zinc-500 font-medium shrink-0">名前:</span>
              <input
                type="text"
                value={envName}
                onChange={(e) => setEnvName(e.target.value)}
                className="h-6 w-32 px-2 text-xs bg-zinc-900 border border-white/10 rounded text-zinc-100 focus:border-[#00A8FF] focus:outline-none font-mono placeholder:text-zinc-600"
                placeholder="エンベロープ名"
                title="音量エンベロープ名 (MMLに /* NAME: ... */ として記録)"
              />
            </div>
          </div>

          {/* プレビューボタン群 & MMLに反映ボタン */}
          <div className="flex items-center gap-2">
            <TestNoteButton
              isPlaying={isPlaying}
              onPlay={(note) => handlePlayKeyOn(note)}
              onStop={handleStopOrRelease}
              midiNote={testMidiNote}
              onChangeNote={onChangeTestMidiNote}
              title="音量エンベロープを試聴"
            />
            {/* MMLに反映ボタン (onApplyToMml が設定されている場合のみ表示) */}
            {onApplyToMml && (
              <button
                onClick={handleApplyToMml}
                className="h-6 px-3 rounded bg-emerald-900/50 hover:bg-emerald-800/60 text-emerald-300 border border-emerald-600/60 hover:border-emerald-400 font-medium transition-colors flex items-center gap-1.5 text-xs cursor-pointer shadow-xs"
                title={isVolEnvIdDefined
                  ? `@VE${envNumber} の MML定義を置き換え`
                  : `@VE${envNumber} を新規定義として最後の定義の後に挿入`}
              >
                <span>▶ MMLに反映</span>
              </button>
            )}
          </div>
        </div>

        {/* プリセットセレクタ & L/Rステータス */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.05]">
          <div className="flex items-center gap-2">
            <span className="text-zinc-500 text-[10px] font-medium shrink-0">プリセット:</span>
            <div className="flex flex-wrap gap-1">
              {Object.entries(PRESETS).map(([key, p]) => (
                <button
                  key={key}
                  onClick={() => handleApplyPreset(key)}
                  className="h-5 px-2 rounded bg-zinc-900/80 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border border-white/[0.06] transition-colors text-[10px] font-medium cursor-pointer"
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-3 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="text-zinc-500 font-medium text-[10px]">| ループ:</span>
              {loopPoint >= 0 ? (
                <span className="px-2 h-5 rounded bg-cyan-950/40 text-cyan-300 border border-cyan-500/40 font-medium flex items-center gap-1 text-[10px]">
                  位置 {loopPoint}
                  <button 
                    onClick={() => setLoopPoint(-1)} 
                    className="hover:text-red-400 text-zinc-400 p-0.5 rounded cursor-pointer" 
                    title="ループ位置を解除"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </span>
              ) : (
                <span className="text-zinc-600 text-[10px]">なし</span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <span className="text-zinc-500 font-medium text-[10px]">{'>'} リリース:</span>
              {releasePoint >= 0 ? (
                <span className="px-2 h-5 rounded bg-amber-950/40 text-amber-300 border border-amber-500/40 font-medium flex items-center gap-1 text-[10px]">
                  位置 {releasePoint}
                  <button 
                    onClick={() => setReleasePoint(-1)} 
                    className="hover:text-amber-200 text-zinc-400 p-0.5 rounded cursor-pointer" 
                    title="リリース位置を解除"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </span>
              ) : (
                <span className="text-zinc-600 text-[10px]">なし</span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 2. Bento Card: タイムライン & 編集ユーティリティツールバー */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-[#12131a] p-2.5 rounded-lg border border-white/[0.08] text-xs shrink-0 shadow-xs">
        {/* 長さ変更 */}
        <div className="flex items-center gap-2">
          <span className="text-zinc-500 text-[10px] font-medium">長さ:</span>
          <div className="flex items-center gap-1">
            {[16, 32, 64, 128].map(len => (
              <button
                key={len}
                onClick={() => changeLength(len)}
                className={`h-5 px-1.5 rounded text-[10px] font-medium border transition-colors cursor-pointer ${
                  envData.length === len
                    ? 'bg-zinc-700 text-white border-white/20'
                    : 'bg-zinc-900/60 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border-white/[0.06]'
                }`}
                title={`長さを ${len} フレーム (${formatEnvelopeDuration(len)}) に設定`}
              >
                {len}F{len === 32 ? '*' : ''}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 ml-1">
            <button
              onClick={() => changeLength(envData.length - 1)}
              disabled={envData.length <= 2}
              className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 font-bold cursor-pointer"
              title="1フレーム短くする"
            >
              -
            </button>
            <span
              className="font-semibold text-zinc-200 min-w-[34px] text-center text-xs font-mono"
              title="グラフ右端のハンドルを左右ドラッグしても長さを変更できます"
            >
              {envData.length}F
            </span>
            <span className="text-[10px] text-zinc-500 font-mono">
              ({formatEnvelopeDuration(envData.length)})
            </span>
            <button
              onClick={() => changeLength(envData.length + 1)}
              disabled={envData.length >= MAX_FRAMES}
              className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 font-bold cursor-pointer"
              title="1フレーム長くする"
            >
              +
            </button>
          </div>
        </div>

        {/* プロDAW 波形クイック編集ツール */}
        <div className="flex items-center gap-1 border-l border-white/[0.08] pl-2.5">
          <span className="text-zinc-500 text-[10px] font-medium mr-1">波形:</span>
          <button
            onClick={handleRampUp}
            className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
            title="0 → 15 の直線的な立ち上がりカーブを生成"
          >
            <TrendingUp className="w-3 h-3" />
            <span>上り坂</span>
          </button>
          <button
            onClick={handleRampDown}
            className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
            title="15 → 0 の直線的な減衰カーブを生成"
          >
            <TrendingDown className="w-3 h-3" />
            <span>下り坂</span>
          </button>
          <button
            onClick={handleFlipHorizontal}
            className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
            title="時間軸を左右反転（逆再生）"
          >
            <FlipHorizontal className="w-3 h-3" />
            <span>左右反転</span>
          </button>
          <button
            onClick={handleInvertVolume}
            className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
            title="音量レベルを上下反転 (15 - 値)"
          >
            <ArrowUpDown className="w-3 h-3" />
            <span>上下反転</span>
          </button>
          <button
            onClick={handleClearAll}
            className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-red-950/80 hover:text-red-400 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
            title="すべて 0 (無音) にクリア"
          >
            <Trash2 className="w-3 h-3" />
            <span>クリア</span>
          </button>
        </div>

        {/* 値の上下左右シフト (SHIFT) */}
        <div className="flex items-center gap-1 border-l border-white/[0.08] pl-2.5">
          <span className="text-zinc-500 text-[10px] font-medium mr-0.5">移動:</span>
          <button
            onClick={handleShiftLeft}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
            title="左へ1ステップずらす"
          >
            <ArrowLeft className="w-3 h-3" />
          </button>
          <button
            onClick={handleShiftRight}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
            title="右へ1ステップずらす"
          >
            <ArrowRight className="w-3 h-3" />
          </button>
          <button
            onClick={handleShiftUp}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
            title="全体の音量を +1 上げる"
          >
            <ArrowUp className="w-3 h-3" />
          </button>
          <button
            onClick={handleShiftDown}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
            title="全体の音量を -1 下げる"
          >
            <ArrowDown className="w-3 h-3" />
          </button>
        </div>

        {/* ズームコントロール & パン & カーソル位置 */}
        <div className="flex items-center gap-1.5 border-l border-white/[0.08] pl-2.5">
          <span className="text-zinc-500 font-medium text-[10px]">拡大:</span>
          <button
            onClick={() => setZoomLevel(prev => Math.max(0.6, Math.round((prev - 0.25) * 100) / 100))}
            disabled={zoomLevel <= 0.6}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 text-xs cursor-pointer"
            title="縮小 (Ctrl + ホイール下)"
          >
            -
          </button>
          <button
            onClick={() => {
              setZoomLevel(1.0);
              if (scrollContainerRef.current) {
                scrollContainerRef.current.scrollLeft = 0;
              }
            }}
            className={`px-1.5 h-5 rounded text-[10px] font-mono border transition-colors min-w-[40px] text-center cursor-pointer ${
              zoomLevel === 1.0
                ? 'bg-zinc-900 text-zinc-400 border-white/10'
                : 'bg-zinc-800 text-cyan-300 border-cyan-500/50'
            }`}
            title="100% に戻して先頭へスクロール"
          >
            {Math.round(zoomLevel * 100)}%
          </button>
          <button
            onClick={() => setZoomLevel(prev => Math.min(3.5, Math.round((prev + 0.25) * 100) / 100))}
            disabled={zoomLevel >= 3.5}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 text-xs cursor-pointer"
            title="拡大 (Ctrl + ホイール上)"
          >
            +
          </button>

          {/* スペースキー・パン状態インジケータ */}
          <button
            type="button"
            onClick={() => {
              if (scrollContainerRef.current) {
                scrollContainerRef.current.scrollTo({ left: 0, behavior: 'smooth' });
              }
            }}
            className={`ml-1 px-1.5 py-0.5 rounded text-[9px] font-medium border transition-colors flex items-center gap-1 cursor-pointer ${
              isSpacePressed
                ? 'bg-cyan-950/80 text-cyan-300 border-cyan-500'
                : 'bg-zinc-900 text-zinc-500 border-white/10 hover:text-zinc-300'
            }`}
            title="Spaceキーを押しながらドラッグで横スクロール。クリックで先頭へ戻ります。"
          >
            <span>{isSpacePressed ? '✋ 移動中' : 'Space: 移動'}</span>
          </button>

          {/* カーソル位置 */}
          <div className="ml-1 px-2 py-0.5 rounded bg-[#0c0d12] border border-white/[0.06] text-xs font-mono flex items-center gap-1.5 min-w-[110px] justify-center">
            <span className="text-zinc-500 text-[10px]">位置:</span>
            {hoveredPos ? (
              <span className="text-cyan-300 font-semibold">
                S{hoveredPos.step}:音量{hoveredPos.vol}
              </span>
            ) : (
              <span className="text-zinc-600">--</span>
            )}
          </div>
        </div>
      </div>

      {/* 3. Bento Card: グラフィカル・エンベロープ・エディタ領域 (Studio Canvas) */}
      <div 
        ref={scrollContainerRef}
        onPointerDownCapture={handleContainerPointerDownCapture}
        onDoubleClick={() => {
          if (scrollContainerRef.current) {
            scrollContainerRef.current.scrollTo({ left: 0, behavior: 'smooth' });
          }
        }}
        className={`flex-1 min-h-[280px] bg-[#0c0d12] rounded-lg border border-white/[0.08] p-3 relative shadow-inner overflow-x-auto overflow-y-hidden select-none ${
          isSpacePressed ? (isPanning ? 'cursor-grabbing' : 'cursor-grab') : ''
        }`}
      >
        <div 
          className="flex flex-col relative min-w-full"
          style={{ 
            width: 'max-content',
          }}
        >
          {/* 上部: リージョン表示ブラケット (DAW風 ループ区間 & リリース区間) */}
          <div className="flex items-center gap-2 h-4 mb-1 relative pr-24">
            <span className="w-16 text-[9px] text-zinc-500 text-right shrink-0">区間:</span>
            <div
              className="relative h-full shrink-0"
              style={{ width: `${Math.max(stepWidth, envData.length * columnPitch - 4)}px` }}
            >
              {/* ループ区間ブラケット */}
              {loopPoint >= 0 && (
                <div 
                  className="absolute top-0 bottom-0 border-t-2 border-x border-cyan-400/60 bg-cyan-500/10 rounded-t flex items-center justify-center text-[8px] font-bold text-cyan-300 tracking-wider overflow-hidden"
                  style={{
                    left: `${loopPoint * columnPitch}px`,
                    width: `${Math.max(columnPitch - 4, ((releasePoint >= 0 ? releasePoint : envData.length) - loopPoint) * columnPitch - 4)}px`
                  }}
                >
                  ループ区間
                </div>
              )}
              {/* リリース区間ブラケット */}
              {releasePoint >= 0 && (
                <div 
                  className="absolute top-0 bottom-0 border-t-2 border-x border-amber-500/50 bg-amber-500/10 rounded-t flex items-center justify-center text-[8px] font-bold text-amber-300 tracking-wider overflow-hidden"
                  style={{
                    left: `${releasePoint * columnPitch}px`,
                    width: `${Math.max(columnPitch - 4, (envData.length - releasePoint) * columnPitch - 4)}px`
                  }}
                >
                  リリース区間
                </div>
              )}
            </div>
          </div>

          {/* 上部: | (ループ) / > (リリース) クリック＆ドラッグ指定レーン */}
          <div className="flex flex-col gap-1 z-20 pb-2 border-b border-white/[0.06] mb-2 pr-14">
            <EnvelopeMarkerLane
              label="| ループ"
              symbol="|"
              accentColor="cyan"
              length={envData.length}
              stepWidth={stepWidth}
              columnPitch={columnPitch}
              activeStep={loopPoint}
              hoveredStep={hoveredPos?.step ?? null}
              onChangeStep={setLoopPoint}
            />
            <EnvelopeMarkerLane
              label="> リリース"
              symbol=">"
              accentColor="amber"
              length={envData.length}
              stepWidth={stepWidth}
              columnPitch={columnPitch}
              activeStep={releasePoint}
              hoveredStep={hoveredPos?.step ?? null}
              onChangeStep={setReleasePoint}
            />
          </div>

          {/* 中央: ボリューム描画バーグラフ本体 + 右端長さドラッグハンドル */}
          <div 
            className="flex items-center gap-2 relative z-20 my-2 pr-24"
            style={{ minHeight: `${graphHeight}px`, height: `${graphHeight}px` }}
          >
            <span className="w-16 text-[9px] font-medium text-zinc-500 tracking-wider text-right shrink-0 self-center">
              音量 (0-15):
            </span>
            <div 
              ref={barsContainerRef}
              style={{ width: `${Math.max(stepWidth, envData.length * columnPitch - 4)}px` }}
              className={`shrink-0 h-full flex items-end gap-1 relative select-none py-1 touch-none ${
                isSpacePressed ? (isPanning ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-crosshair'
              }`}
              onPointerDown={handleBarsPointerDown}
              onPointerMove={handleBarsPointerMove}
              onPointerUp={handleBarsPointerUp}
              onPointerCancel={handleBarsPointerUp}
              onPointerLeave={handleBarsPointerLeave}
            >
              {/* リージョン背景カラー帯 & 縦マーカー破線 */}
              {loopPoint >= 0 && (
                <>
                  <div 
                    className="absolute inset-y-0 bg-cyan-500/[0.04] border-x border-cyan-500/20 pointer-events-none z-0"
                    style={{
                      left: `${loopPoint * columnPitch}px`,
                      width: `${Math.max(columnPitch - 4, ((releasePoint >= 0 ? releasePoint : envData.length) - loopPoint) * columnPitch - 4)}px`
                    }}
                  />
                  <div
                    className="absolute inset-y-0 border-l-2 border-dashed border-cyan-400/75 pointer-events-none z-25"
                    style={{ left: `${loopPoint * columnPitch}px` }}
                  />
                </>
              )}
              {releasePoint >= 0 && (
                <>
                  <div 
                    className="absolute inset-y-0 bg-amber-500/[0.04] border-x border-amber-500/20 pointer-events-none z-0"
                    style={{
                      left: `${releasePoint * columnPitch}px`,
                      width: `${Math.max(columnPitch - 4, (envData.length - releasePoint) * columnPitch - 4)}px`
                    }}
                  />
                  <div
                    className="absolute inset-y-0 border-l-2 border-dashed border-amber-400/75 pointer-events-none z-25"
                    style={{ left: `${releasePoint * columnPitch}px` }}
                  />
                </>
              )}

              {/* 背景目盛線 (15, 10, 5, 0) */}
              <div className="absolute inset-x-0 inset-y-1 flex flex-col justify-between pointer-events-none z-0">
                {[15, 10, 5, 0].map(v => (
                  <div key={v} className="border-b border-white/[0.04] flex items-center justify-between text-[8px] text-zinc-600 leading-none">
                    <span>{v}</span>
                    <span>{v}</span>
                  </div>
                ))}
              </div>

              {/* ホバー中の水平ガイドライン */}
              {hoveredPos && hoveredPos.vol > 0 && (
                <div 
                  className="absolute inset-x-0 border-t border-cyan-400/40 pointer-events-none z-20 flex justify-end pr-1"
                  style={{ bottom: `${(hoveredPos.vol / 15) * 100}%` }}
                >
                  <span className="text-[8px] font-mono text-cyan-300 bg-[#090a0f] px-1 rounded -translate-y-1/2 border border-cyan-500/30">
                    音量 {hoveredPos.vol}
                  </span>
                </div>
              )}

              {envData.map((vol, idx) => {
                const heightPercent = (vol / 15) * 100;
                const isLoop = idx === loopPoint;
                const isRelease = idx === releasePoint;
                const inLoopRegion = loopPoint >= 0 && idx >= loopPoint && (releasePoint < 0 || idx < releasePoint);
                const inReleaseRegion = releasePoint >= 0 && idx >= releasePoint;
                const isActivePlaying = idx === previewActiveStep;
                const isHoveredColumn = hoveredPos?.step === idx;

                return (
                  <div
                    key={idx}
                    style={{ width: `${stepWidth}px`, minWidth: `${stepWidth}px` }}
                    className={`h-full flex flex-col items-center justify-end relative pointer-events-none shrink-0 z-10 rounded-xs ${
                      isHoveredColumn ? 'bg-white/[0.04]' : ''
                    }`}
                  >
                    {/* 再生中インジケータ */}
                    {isActivePlaying && (
                      <div className="absolute -top-2.5 inset-x-0 flex justify-center">
                        <span className="w-2 h-2 rounded-full bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,1)] animate-ping" />
                      </div>
                    )}

                    {/* ホバー列の現在値バッジ */}
                    {isHoveredColumn && (
                      <div className="absolute -top-4.5 inset-x-0 flex justify-center z-30 pointer-events-none">
                        <span className="text-[8px] font-mono font-bold text-cyan-300 bg-[#12131a] border border-cyan-500/60 px-1 rounded shadow-xs">
                          {vol}
                        </span>
                      </div>
                    )}

                    {/* 実データ縦バー (0〜15) - 洗練されたプロDAWバー */}
                    <div 
                      className={`rounded-t-xs relative flex flex-col justify-end overflow-hidden z-20 transition-colors ${
                        isActivePlaying
                          ? 'bg-cyan-300 shadow-[0_0_12px_rgba(34,211,238,0.9)] border-t border-white'
                          : isLoop
                          ? 'bg-cyan-500 border-t-2 border-cyan-200 shadow-[0_0_8px_rgba(34,211,238,0.5)]'
                          : isRelease
                          ? 'bg-amber-500 border-t-2 border-amber-200 shadow-[0_0_6px_rgba(245,158,11,0.3)]'
                          : inLoopRegion
                          ? 'bg-cyan-600/70 border-t border-cyan-400/60 hover:bg-cyan-600/90'
                          : inReleaseRegion
                          ? 'bg-amber-700/60 border-t border-amber-500/40 hover:bg-amber-700/80'
                          : 'bg-zinc-700/90 hover:bg-zinc-600 border-t border-zinc-400'
                      }`}
                      style={{ 
                        height: `${Math.max(3, heightPercent)}%`,
                        width: `${barWidth}px`
                      }}
                    />
                  </div>
                );
              })}
            </div>

            {/* 右端: ドラッグによるフレーム長直接変更ハンドル */}
            <EnvelopeLengthHandle
              length={envData.length}
              minLength={2}
              maxLength={MAX_FRAMES}
              columnPitch={columnPitch}
              height={graphHeight}
              onChangeLength={changeLength}
            />
          </div>

          {/* 下部: 数値 & ステップ番号 */}
          <div className="flex items-center gap-2 z-20 pt-1.5 pr-14">
            <span className="w-16 text-[9px] text-zinc-500 text-right shrink-0">
              ステップ:
            </span>
            <div className="flex-1 flex gap-1">
              {envData.map((vol, idx) => {
                const isLoop = idx === loopPoint;
                const isRelease = idx === releasePoint;
                const isActivePlaying = idx === previewActiveStep;

                return (
                  <div 
                    key={idx} 
                    style={{ width: `${stepWidth}px`, minWidth: `${stepWidth}px` }}
                    className="flex flex-col items-center text-[10px] font-bold shrink-0"
                  >
                    <span className={`leading-none mb-0.5 ${
                      isActivePlaying 
                        ? 'text-cyan-300' 
                        : isLoop 
                        ? 'text-cyan-400' 
                        : isRelease 
                        ? 'text-amber-400' 
                        : 'text-zinc-400'
                    }`}>
                      {vol}
                    </span>
                    <span className="text-[8px] text-zinc-600 font-normal">
                      {idx}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* ガイド */}
          <div className="pt-2 mt-2 border-t border-white/[0.05] flex flex-wrap justify-between items-center gap-2 text-[9px] text-zinc-500">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-cyan-400/90">● ドラッグで描画 / Shift+クリックで直線</span>
              <span>● 右端ハンドルを左右ドラッグで長さ変更</span>
              <span>● | / &gt; レーン: クリック設定・ドラッグ移動</span>
              <span className="text-zinc-400">● ホイール: ±1微調整 / Ctrl+ホイール: 拡大縮小</span>
              <span className="text-zinc-400">● Space+ドラッグ: 横スクロール</span>
            </div>
            <div>
              1ステップ = 1/60秒 | 長さ: 2〜128F | 音量: 0(無音)〜15(最大)
            </div>
          </div>
        </div>
      </div>

      {/* 4. ボトムドック: MML チラ見せ & 展開編集 (LIVE MML DOCK) */}
      <MmlLiveDock
        title="音量ENV MML (@VE)"
        code={generateMmlSnippet()}
        onApplyToMml={onApplyToMml ? handleApplyToMml : undefined}
      />
    </div>
  );
}

