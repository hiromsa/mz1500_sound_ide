import React, { useRef, useState } from 'react';
import { GripVertical } from 'lucide-react';
import { formatEnvelopeDuration } from '../../utils/envelopeDuration';

export interface EnvelopeLengthHandleProps {
  /** 現在のフレーム長 */
  length: number;
  /** 最小フレーム長 (既定 2) */
  minLength?: number;
  /** 最大フレーム長 (既定 128) */
  maxLength?: number;
  /** 1列あたりの水平ピッチ (px) */
  columnPitch: number;
  /** グラフ領域の高さ (px) */
  height: number;
  /** 長さ変更コールバック */
  onChangeLength: (nextLength: number) => void;
}

/**
 * グラフ右端のドラッグ式フレーム長変更ハンドル。
 * 左右ドラッグで 2〜128F をシームレスに伸縮でき、ダブルクリックで標準長 (32F) にリセットする。
 */
export function EnvelopeLengthHandle({
  length,
  minLength = 2,
  maxLength = 128,
  columnPitch,
  height,
  onChangeLength,
}: EnvelopeLengthHandleProps) {
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef<{ startX: number; startLen: number } | null>(null);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dragStartRef.current = { startX: e.clientX, startLen: length };
    setIsDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging || !dragStartRef.current) return;
    const dx = e.clientX - dragStartRef.current.startX;
    const deltaFrames = Math.round(dx / Math.max(8, columnPitch));
    const nextLen = Math.max(minLength, Math.min(maxLength, dragStartRef.current.startLen + deltaFrames));
    if (nextLen !== length) {
      onChangeLength(nextLen);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    setIsDragging(false);
    dragStartRef.current = null;
  };

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onChangeLength(32);
      }}
      style={{ height: `${height}px` }}
      className="group relative flex items-center justify-center w-7 shrink-0 ml-1 cursor-ew-resize select-none touch-none"
      title={`左右にドラッグして長さを変更 (現在: ${length}F / ${formatEnvelopeDuration(length)} ・ ダブルクリックで 32F に戻す)`}
    >
      {/* 縦の区切りグリップ線 */}
      <div
        className={`w-1.5 h-[88%] rounded-full flex items-center justify-center transition-all border ${
          isDragging
            ? 'bg-cyan-400 border-cyan-200 shadow-[0_0_12px_rgba(34,211,238,0.85)]'
            : 'bg-zinc-800/90 border-white/15 group-hover:bg-cyan-500/70 group-hover:border-cyan-300/70'
        }`}
      >
        <GripVertical
          className={`w-2.5 h-2.5 -mx-1 ${
            isDragging ? 'text-slate-950' : 'text-zinc-400 group-hover:text-white'
          }`}
        />
      </div>

      {/* 長さバッジ (ドラッグ中またはホバー時は実時間も強調表示) */}
      <div
        className={`absolute left-full ml-1.5 top-1/2 -translate-y-1/2 px-1.5 py-0.5 rounded text-[9px] font-mono font-bold whitespace-nowrap pointer-events-none transition-all border z-30 ${
          isDragging
            ? 'bg-cyan-950 text-cyan-200 border-cyan-400 shadow-[0_0_10px_rgba(34,211,238,0.5)] scale-105'
            : 'bg-zinc-900/90 text-zinc-400 border-white/10 group-hover:text-cyan-200 group-hover:border-cyan-500/50'
        }`}
      >
        {length}F <span className="text-[8px] opacity-75">({formatEnvelopeDuration(length)})</span>
      </div>
    </div>
  );
}

export interface EnvelopeMarkerLaneProps {
  /** 左側ラベル (例: '| ループ', '> リリース') */
  label: string;
  /** マーカー記号 ('|' または '>') */
  symbol: '|' | '>';
  /** テーマカラー */
  accentColor: 'cyan' | 'amber';
  /** 総ステップ数 */
  length: number;
  /** 1ステップの幅 (px) */
  stepWidth: number;
  /** 1列のピッチ (stepWidth + gap px) */
  columnPitch: number;
  /** 左側ラベル領域の幅クラス (例: 'w-16', 'w-18') */
  labelWidthClass?: string;
  /** 現在のマーカー位置 (-1 = 未設定) */
  activeStep: number;
  /** グラフ上でホバー中のステップ */
  hoveredStep?: number | null;
  /** マーカー変更コールバック (-1 で解除) */
  onChangeStep: (nextStep: number) => void;
}

/**
 * クリックでトグル＆左右ドラッグでシームレスに移動できるループ / リリース指定レーン。
 */
export function EnvelopeMarkerLane({
  label,
  symbol,
  accentColor,
  length,
  stepWidth,
  columnPitch,
  labelWidthClass = 'w-16',
  activeStep,
  hoveredStep = null,
  onChangeStep,
}: EnvelopeMarkerLaneProps) {
  const laneRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    isDragging: boolean;
    startStep: number;
    wasAlreadyActive: boolean;
    moved: boolean;
  } | null>(null);

  const stepFromClientX = (clientX: number): number => {
    const el = laneRef.current;
    if (!el) return -1;
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left;
    return Math.max(0, Math.min(length - 1, Math.floor(x / columnPitch)));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const step = stepFromClientX(e.clientX);
    if (step < 0) return;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    const wasAlreadyActive = step === activeStep;
    dragStateRef.current = {
      isDragging: true,
      startStep: step,
      wasAlreadyActive,
      moved: false,
    };

    if (!wasAlreadyActive) {
      onChangeStep(step);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st || !st.isDragging) return;
    const step = stepFromClientX(e.clientX);
    if (step < 0) return;
    if (step !== st.startStep) {
      st.moved = true;
    }
    if (step !== activeStep) {
      onChangeStep(step);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    // すでに選択中のマーカーをドラッグせず単クリックした場合はトグル解除
    if (!st.moved && st.wasAlreadyActive) {
      onChangeStep(-1);
    }
    dragStateRef.current = null;
  };

  const isCyan = accentColor === 'cyan';

  return (
    <div className="flex items-center gap-2">
      <span
        className={`${labelWidthClass} text-[9px] font-semibold tracking-wider text-right shrink-0 ${
          isCyan ? 'text-cyan-400' : 'text-amber-400'
        }`}
      >
        {label}:
      </span>
      <div
        ref={laneRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        style={{ width: `${Math.max(stepWidth, length * columnPitch - 4)}px` }}
        className="shrink-0 flex gap-1 cursor-pointer select-none touch-none"
        title="クリックで位置を設定/解除、そのまま左右ドラッグで位置を移動できます"
      >
        {Array.from({ length }, (_, idx) => {
          const isSelected = idx === activeStep;
          const isHovered = hoveredStep === idx;
          return (
            <div
              key={idx}
              style={{ width: `${stepWidth}px`, minWidth: `${stepWidth}px` }}
              className={`h-5 rounded text-[9px] font-bold transition-all flex items-center justify-center border shrink-0 ${
                isSelected
                  ? isCyan
                    ? 'bg-cyan-500 text-slate-950 border-cyan-300 shadow-[0_0_8px_rgba(34,211,238,0.7)]'
                    : 'bg-amber-500 text-slate-950 border-amber-300 shadow-[0_0_8px_rgba(245,158,11,0.5)]'
                  : isHovered
                  ? isCyan
                    ? 'bg-zinc-800 text-cyan-300 border-cyan-700/60'
                    : 'bg-zinc-800 text-amber-300 border-amber-700/60'
                  : 'bg-zinc-900/60 text-zinc-600 border-white/[0.04] hover:bg-zinc-800 hover:text-zinc-300'
              }`}
            >
              {isSelected ? symbol : '·'}
            </div>
          );
        })}
      </div>
    </div>
  );
}
