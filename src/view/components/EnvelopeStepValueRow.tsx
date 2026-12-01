import { ChevronUp, ChevronDown } from 'lucide-react';

export interface EnvelopeStepValueRowProps {
  /** 左側ラベル ('音量' | 'ピッチ') */
  label: string;
  /** 各ステップの現在値 */
  data: readonly number[];
  /** 最小値 */
  minVal: number;
  /** 最大値 */
  maxVal: number;
  /** 正の値に '+' 符号を付けるか (ピッチ系で true) */
  signed?: boolean;
  /** ループ開始位置 (-1 = なし) */
  loopPoint: number;
  /** リリース開始位置 (-1 = なし) */
  releasePoint?: number;
  /** プレビュー再生中のステップ */
  previewActiveStep: number;
  /** ホバー中のステップ */
  hoveredStep: number | null;
  /** 1ステップの幅 (px) */
  stepWidth: number;
  /** 1列のピッチ (px) */
  columnPitch: number;
  /** 値変更コールバック */
  onStepDelta: (stepIdx: number, delta: number) => void;
}

/**
 * バーグラフ直下に配置する共通の数値表示＋各ステップ個別 +1 / -1 微調整ボタン＋ステップ番号行。
 * 音量ENV / ピッチENV / スイープ の全エディタで同一の操作感・配置を提供する。
 */
export function EnvelopeStepValueRow({
  label,
  data,
  minVal,
  maxVal,
  signed = false,
  loopPoint,
  releasePoint = -1,
  previewActiveStep,
  hoveredStep,
  stepWidth,
  columnPitch,
  onStepDelta,
}: EnvelopeStepValueRowProps) {
  const rowWidth = Math.max(stepWidth, data.length * columnPitch - 4);
  const supportsShiftBoost = maxVal - minVal > 32;

  return (
    <div className="flex flex-col gap-1 border-t border-white/[0.06] pt-1.5 mt-1 pr-24">
      {/* 1. 各ステップの現在値 + 個別上下 (+1 / -1) ボタン列 */}
      <div className="flex items-start gap-2">
        <span className="w-16 text-[9px] font-medium text-zinc-500 text-right shrink-0 pt-0.5">
          {label}:
        </span>
        <div
          style={{ width: `${rowWidth}px` }}
          className="shrink-0 flex gap-1"
        >
          {data.map((val, idx) => {
            const isLoop = idx === loopPoint;
            const isRelease = idx === releasePoint;
            const isHovered = hoveredStep === idx;
            const isPlayingStep = previewActiveStep === idx;
            const displayVal = signed && val > 0 ? `+${val}` : String(val);

            return (
              <div
                key={idx}
                style={{ width: `${stepWidth}px`, minWidth: `${stepWidth}px` }}
                className="flex flex-col items-center gap-0.5 shrink-0"
              >
                {/* 数値 */}
                <span
                  className={`text-[9px] font-mono text-center font-bold w-full truncate leading-tight ${
                    isPlayingStep
                      ? 'text-cyan-300 scale-105'
                      : isHovered
                      ? 'text-white'
                      : isLoop
                      ? 'text-cyan-400'
                      : isRelease
                      ? 'text-amber-400'
                      : signed
                      ? val > 0
                        ? 'text-cyan-400'
                        : val < 0
                        ? 'text-amber-400'
                        : 'text-zinc-600'
                      : 'text-zinc-300'
                  }`}
                >
                  {displayVal}
                </span>

                {/* +1 上ボタン */}
                <button
                  type="button"
                  disabled={val >= maxVal}
                  onClick={(e) => onStepDelta(idx, supportsShiftBoost && e.shiftKey ? 5 : 1)}
                  className="w-full h-3.5 rounded-t-[2px] bg-zinc-900/90 hover:bg-cyan-500/25 active:bg-cyan-500/40 text-zinc-400 hover:text-cyan-200 disabled:opacity-20 disabled:hover:bg-zinc-900/90 border border-white/[0.08] flex items-center justify-center transition-colors cursor-pointer"
                  title={
                    supportsShiftBoost
                      ? `ステップ ${idx}: +1 (Shift+クリックで +5)`
                      : `ステップ ${idx}: +1`
                  }
                >
                  <ChevronUp className="w-2.5 h-2.5" />
                </button>

                {/* -1 下ボタン */}
                <button
                  type="button"
                  disabled={val <= minVal}
                  onClick={(e) => onStepDelta(idx, supportsShiftBoost && e.shiftKey ? -5 : -1)}
                  className="w-full h-3.5 rounded-b-[2px] bg-zinc-900/90 hover:bg-amber-500/25 active:bg-amber-500/40 text-zinc-400 hover:text-amber-200 disabled:opacity-20 disabled:hover:bg-zinc-900/90 border border-white/[0.08] flex items-center justify-center transition-colors cursor-pointer"
                  title={
                    supportsShiftBoost
                      ? `ステップ ${idx}: -1 (Shift+クリックで -5)`
                      : `ステップ ${idx}: -1`
                  }
                >
                  <ChevronDown className="w-2.5 h-2.5" />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* 2. ステップ番号行 */}
      <div className="flex items-center gap-2">
        <span className="w-16 text-[9px] font-medium text-zinc-600 text-right shrink-0">
          ステップ:
        </span>
        <div
          style={{ width: `${rowWidth}px` }}
          className="shrink-0 flex gap-1"
        >
          {data.map((_, idx) => (
            <div
              key={idx}
              style={{ width: `${stepWidth}px`, minWidth: `${stepWidth}px` }}
              className={`text-[8px] font-mono text-center shrink-0 ${
                idx % 4 === 0 ? 'text-zinc-400 font-semibold' : 'text-zinc-600'
              }`}
            >
              {idx % 4 === 0 || stepWidth >= 24 ? idx : ''}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
