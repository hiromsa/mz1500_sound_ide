import React from 'react';
import {
  FlipHorizontal,
  ArrowUpDown,
  Trash2,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowDown,
} from 'lucide-react';
import { formatEnvelopeDuration } from '../../utils/envelopeDuration';

export interface EnvelopeRangeOption {
  value: number;
  desc: string;
}

export interface EnvelopeToolbarProps {
  /** 現在のフレーム長 */
  length: number;
  /** 最大フレーム長 (既定 128) */
  maxLength?: number;
  /** 長さ変更コールバック */
  onChangeLength: (nextLength: number) => void;
  /** ピッチレンジ選択肢 (ピッチ系エディタのみ指定) */
  rangeOptions?: readonly EnvelopeRangeOption[];
  /** 現在のピッチレンジ */
  pitchRange?: number;
  /** ピッチレンジ変更コールバック */
  onChangePitchRange?: (range: number) => void;
  /** 上下反転ハンドラ */
  onInvertVertical: () => void;
  /** 上下反転ボタンの説明 */
  invertVerticalTitle: string;
  /** 左右反転ハンドラ */
  onFlipHorizontal: () => void;
  /** エディタ固有の波形加工・生成ボタン群 */
  extraWaveTools?: React.ReactNode;
  /** 全ステップ 0 リセットハンドラ */
  onResetZero: () => void;
  /** 0 リセットボタンの説明 */
  resetZeroTitle: string;
  /** 左へ1ステップ移動 */
  onShiftLeft: () => void;
  /** 右へ1ステップ移動 */
  onShiftRight: () => void;
  /** 全体値を上げる */
  onShiftUp: () => void;
  /** 全体値を下げる */
  onShiftDown: () => void;
  /** 上移動ボタンの説明 */
  shiftUpTitle?: string;
  /** 下移動ボタンの説明 */
  shiftDownTitle?: string;
  /** 現在のズーム倍率 */
  zoomLevel: number;
  /** 縮小 */
  onZoomOut: () => void;
  /** 拡大 */
  onZoomIn: () => void;
  /** 100% リセット＆先頭スクロール */
  onResetZoomAndScroll: () => void;
  /** Space キー押下中か */
  isSpacePressed: boolean;
  /** 先頭へスクロール */
  onScrollToStart: () => void;
  /** カーソル位置の表示文字列 (未ホバー時は null) */
  cursorText: string | null;
}

/**
 * 音量ENV / ピッチENV / スイープ の 3 エディタで共有する統一タイムライン & 編集ツールバー。
 * 同じ意味の項目（長さ・範囲・波形・移動・拡大・Space移動・位置）を常に同一の配置・操作感で提供する。
 */
export function EnvelopeToolbar({
  length,
  maxLength = 128,
  onChangeLength,
  rangeOptions,
  pitchRange,
  onChangePitchRange,
  onInvertVertical,
  invertVerticalTitle,
  onFlipHorizontal,
  extraWaveTools,
  onResetZero,
  resetZeroTitle,
  onShiftLeft,
  onShiftRight,
  onShiftUp,
  onShiftDown,
  shiftUpTitle = '全体の値を上げる',
  shiftDownTitle = '全体の値を下げる',
  zoomLevel,
  onZoomOut,
  onZoomIn,
  onResetZoomAndScroll,
  isSpacePressed,
  onScrollToStart,
  cursorText,
}: EnvelopeToolbarProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 bg-[#12131a] p-2.5 rounded-lg border border-white/[0.08] text-xs shrink-0 shadow-xs">
      {/* 1. 長さ変更 */}
      <div className="flex items-center gap-2">
        <span className="text-zinc-500 text-[10px] font-medium">長さ:</span>
        <div className="flex items-center gap-1">
          {[16, 32, 64, 128].map(len => (
            <button
              key={len}
              type="button"
              onClick={() => onChangeLength(len)}
              className={`h-5 px-1.5 rounded text-[10px] font-medium border transition-colors cursor-pointer ${
                length === len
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
            type="button"
            onClick={() => onChangeLength(length - 1)}
            disabled={length <= 2}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 font-bold cursor-pointer"
            title="1フレーム短くする"
          >
            -
          </button>
          <span
            className="font-semibold text-zinc-200 min-w-[34px] text-center text-xs font-mono"
            title="グラフ右端のハンドルを左右ドラッグしても長さを変更できます"
          >
            {length}F
          </span>
          <span className="text-[10px] text-zinc-500 font-mono">
            ({formatEnvelopeDuration(length)})
          </span>
          <button
            type="button"
            onClick={() => onChangeLength(length + 1)}
            disabled={length >= maxLength}
            className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 font-bold cursor-pointer"
            title="1フレーム長くする"
          >
            +
          </button>
        </div>
      </div>

      {/* 2. 範囲 (ピッチ系のみ) */}
      {rangeOptions && rangeOptions.length > 0 && onChangePitchRange && (
        <div className="flex items-center gap-1.5 border-l border-white/[0.08] pl-2.5">
          <span className="text-zinc-500 text-[10px] font-medium">範囲:</span>
          <div className="flex items-center gap-1">
            {rangeOptions.map(r => (
              <button
                key={r.value}
                type="button"
                onClick={() => onChangePitchRange(r.value)}
                title={r.desc}
                className={`h-5 px-2 rounded text-[10px] font-mono font-medium border transition-colors cursor-pointer ${
                  pitchRange === r.value
                    ? 'bg-cyan-950 text-cyan-300 border-cyan-400/60 font-bold shadow-xs'
                    : 'bg-zinc-900/60 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border-white/[0.06]'
                }`}
              >
                ±{r.value}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 3. 波形編集ツール (全エディタ統一順: 上下反転 → 左右反転 → [固有] → 0 リセット) */}
      <div className="flex items-center gap-1 border-l border-white/[0.08] pl-2.5">
        <span className="text-zinc-500 text-[10px] font-medium mr-1">波形:</span>
        <button
          type="button"
          onClick={onInvertVertical}
          className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
          title={invertVerticalTitle}
        >
          <ArrowUpDown className="w-3 h-3" />
          <span>上下反転</span>
        </button>
        <button
          type="button"
          onClick={onFlipHorizontal}
          className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
          title="左右反転（逆再生）"
        >
          <FlipHorizontal className="w-3 h-3" />
          <span>左右反転</span>
        </button>
        {extraWaveTools}
        <button
          type="button"
          onClick={onResetZero}
          className="h-5 px-1.5 rounded bg-zinc-900/80 hover:bg-red-950/80 hover:text-red-400 text-zinc-400 border border-white/[0.06] text-[10px] font-medium cursor-pointer transition-colors flex items-center gap-1"
          title={resetZeroTitle}
        >
          <Trash2 className="w-3 h-3" />
          <span>0 リセット</span>
        </button>
      </div>

      {/* 4. 値の上下左右移動 (シフト) */}
      <div className="flex items-center gap-1 border-l border-white/[0.08] pl-2.5">
        <span className="text-zinc-500 text-[10px] font-medium mr-0.5">移動:</span>
        <button
          type="button"
          onClick={onShiftLeft}
          className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
          title="左へ1ステップずらす"
        >
          <ArrowLeft className="w-3 h-3" />
        </button>
        <button
          type="button"
          onClick={onShiftRight}
          className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
          title="右へ1ステップずらす"
        >
          <ArrowRight className="w-3 h-3" />
        </button>
        <button
          type="button"
          onClick={onShiftUp}
          className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
          title={shiftUpTitle}
        >
          <ArrowUp className="w-3 h-3" />
        </button>
        <button
          type="button"
          onClick={onShiftDown}
          className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900/80 hover:bg-zinc-800 hover:text-cyan-300 text-zinc-400 border border-white/[0.06] transition-colors cursor-pointer"
          title={shiftDownTitle}
        >
          <ArrowDown className="w-3 h-3" />
        </button>
      </div>

      {/* 5. 拡大コントロール & パン & カーソル位置 */}
      <div className="flex items-center gap-1.5 border-l border-white/[0.08] pl-2.5">
        <span className="text-zinc-500 font-medium text-[10px]">拡大:</span>
        <button
          type="button"
          onClick={onZoomOut}
          disabled={zoomLevel <= 0.6}
          className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 text-xs cursor-pointer"
          title="縮小 (Ctrl + ホイール下)"
        >
          -
        </button>
        <button
          type="button"
          onClick={onResetZoomAndScroll}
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
          type="button"
          onClick={onZoomIn}
          disabled={zoomLevel >= 3.5}
          className="w-5 h-5 flex items-center justify-center rounded bg-zinc-900 hover:bg-zinc-800 text-zinc-300 disabled:opacity-20 border border-white/10 text-xs cursor-pointer"
          title="拡大 (Ctrl + ホイール上)"
        >
          +
        </button>

        <button
          type="button"
          onClick={onScrollToStart}
          className={`ml-1 px-1.5 py-0.5 rounded text-[9px] font-medium border transition-colors flex items-center gap-1 cursor-pointer ${
            isSpacePressed
              ? 'bg-cyan-950/80 text-cyan-300 border-cyan-500'
              : 'bg-zinc-900 text-zinc-500 border-white/10 hover:text-zinc-300'
          }`}
          title="Spaceキーを押しながらドラッグで横スクロール。クリックで先頭へ戻ります。"
        >
          <span>{isSpacePressed ? '✋ 移動中' : 'Space: 移動'}</span>
        </button>

        <div className="ml-1 px-2 py-0.5 rounded bg-[#0c0d12] border border-white/[0.06] text-[10px] font-mono flex items-center gap-1.5 min-w-[106px] justify-center">
          <span className="text-zinc-500">位置:</span>
          {cursorText ? (
            <span className="text-cyan-300 font-semibold">{cursorText}</span>
          ) : (
            <span className="text-zinc-600">--</span>
          )}
        </div>
      </div>
    </div>
  );
}
