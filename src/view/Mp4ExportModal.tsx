import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  X,
  Download,
  Film,
  Play,
  Pause,
  AlertCircle,
  CheckCircle2,
  SlidersHorizontal,
  Sparkles,
  Loader2,
} from 'lucide-react';
import {
  buildPianoRollTimelineFromMml,
  type PianoRollTimeline,
} from '../core/export/PianoRollTimelineBuilder';
import { renderPianoRollFrame } from '../core/export/PianoRollCanvasRenderer';
import {
  exportTimelineToMp4,
  probeMp4ExportSupport,
  type Mp4EncodeProgress,
  type Mp4FrameRate,
  type Mp4Resolution,
  type Mp4SupportReport,
} from '../core/export/Mp4VideoExporter';

interface Mp4ExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeFileName: string;
  mmlSource: string;
  onExportSuccess: (result: {
    fileName: string;
    title: string;
    byteLength: number;
    durationSeconds: number;
    width: number;
    height: number;
    fps: Mp4FrameRate;
  }) => void;
  onExportError: (message: string) => void;
}

function sanitizeMp4BaseName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 48);
  return cleaned || 'mz1500_song';
}

function formatSec(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function Mp4ExportModal({
  isOpen,
  onClose,
  activeFileName,
  mmlSource,
  onExportSuccess,
  onExportError,
}: Mp4ExportModalProps) {
  const [resolution, setResolution] = useState<Mp4Resolution>('720p');
  const [fps, setFps] = useState<Mp4FrameRate>(60);
  const [loopCount, setLoopCount] = useState<number>(2);
  const [fadeOutSeconds, setFadeOutSeconds] = useState<number>(4);

  const [previewFrame, setPreviewFrame] = useState<number | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState<boolean>(true);
  const [supportReport, setSupportReport] = useState<Mp4SupportReport | null>(null);

  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [progress, setProgress] = useState<Mp4EncodeProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // タイムライン生成 (MML コンパイル + 60Hz オフライン波形・音符解析)
  const simulation = useMemo<{
    timeline: PianoRollTimeline | null;
    error: string | null;
  }>(() => {
    if (!isOpen) {
      return { timeline: null, error: null };
    }
    try {
      const fallbackTitle = activeFileName.replace(/\.mml$/i, '') || 'MZ-1500 Track';
      const timeline = buildPianoRollTimelineFromMml(mmlSource, fallbackTitle, {
        loopCount,
        fadeOutSeconds,
      });
      return { timeline, error: null };
    } catch (err) {
      return {
        timeline: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [isOpen, mmlSource, activeFileName, loopCount, fadeOutSeconds]);

  const effectivePreviewFrame = useMemo(() => {
    if (!simulation.timeline) return 0;
    const fallback = Math.min(simulation.timeline.totalFrames - 1, simulation.timeline.leadInFrames + 30);
    if (previewFrame === null) return fallback;
    return Math.max(0, Math.min(simulation.timeline.totalFrames - 1, previewFrame));
  }, [simulation.timeline, previewFrame]);

  // 選択解像度・FPS の WebCodecs エンコード可否を確認
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void probeMp4ExportSupport(resolution, fps).then((report) => {
      if (!cancelled) {
        setSupportReport(report);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, resolution, fps]);

  // Canvas プレビュー描画
  useEffect(() => {
    const canvas = canvasRef.current;
    const timeline = simulation.timeline;
    if (!canvas || !timeline) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    renderPianoRollFrame(ctx, timeline, effectivePreviewFrame, canvas.width, canvas.height);
  }, [simulation.timeline, effectivePreviewFrame]);

  // プレビュー再生アニメーション (エンコード中は CPU を譲るため停止)
  useEffect(() => {
    if (!isOpen || !isPreviewPlaying || isExporting || !simulation.timeline) {
      return;
    }

    const total = simulation.timeline.totalFrames;
    const defaultStart = Math.min(total - 1, simulation.timeline.leadInFrames + 30);
    let rafId = 0;
    let lastTime = performance.now();
    let accMs = 0;

    const tick = (now: number) => {
      const dt = Math.min(100, now - lastTime);
      lastTime = now;
      accMs += dt;
      const frameIntervalMs = 1000 / 60;
      if (accMs >= frameIntervalMs) {
        const step = Math.floor(accMs / frameIntervalMs);
        accMs -= step * frameIntervalMs;
        setPreviewFrame((prev) => ((prev ?? defaultStart) + step) % Math.max(1, total));
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isOpen, isPreviewPlaying, isExporting, simulation.timeline]);

  // モーダルクローズ時は進行中ジョブを中断
  useEffect(() => {
    if (!isOpen && abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, [isOpen]);

  const handleStartExport = useCallback(async () => {
    const timeline = simulation.timeline;
    if (!timeline || isExporting) return;

    setExportError(null);
    setIsExporting(true);
    setIsPreviewPlaying(false);
    setProgress({ currentFrame: 0, totalFrames: timeline.totalFrames, ratio: 0, phase: 'encoding' });

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const result = await exportTimelineToMp4(
        timeline,
        { resolution, fps },
        (prog) => setProgress(prog),
        controller.signal,
      );

      const fileName = `${sanitizeMp4BaseName(timeline.title)}.mp4`;
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      onExportSuccess({
        fileName,
        title: timeline.title,
        byteLength: result.byteLength,
        durationSeconds: result.durationSeconds,
        width: result.width,
        height: result.height,
        fps: result.fps,
      });
      onClose();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setExportError('エンコードを中止しました。');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        setExportError(msg);
        onExportError(msg);
      }
    } finally {
      abortControllerRef.current = null;
      setIsExporting(false);
      setProgress(null);
    }
  }, [simulation.timeline, isExporting, resolution, fps, onExportSuccess, onExportError, onClose]);

  const handleCancelExport = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  if (!isOpen) return null;

  const timeline = simulation.timeline;
  const canExport =
    !isExporting &&
    timeline !== null &&
    simulation.error === null &&
    (supportReport?.supported ?? false);

  const previewFileName = `${sanitizeMp4BaseName(timeline?.title ?? activeFileName.replace(/\.mml$/i, ''))}.mp4`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 font-mono">
      <div className="w-full max-w-5xl bg-[#0e1017] border border-white/[0.08] rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* ヘッダー */}
        <div className="px-5 py-3.5 bg-[#121520] border-b border-white/[0.08] flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#00A8FF]/15 border border-[#00A8FF]/40 flex items-center justify-center shrink-0">
              <Film className="w-4 h-4 text-[#00A8FF]" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-zinc-100 flex items-center gap-2">
                <span>EXPORT VIDEO (.mp4)</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 font-semibold">
                  HORIZONTAL PIANO ROLL
                </span>
              </h2>
              <p className="text-[11px] text-zinc-400 font-sans truncate">
                現在のアクティブ曲 ({activeFileName}) を横スクロールピアノロール＋48kHz音声付き MP4 動画へ書き出します。
              </p>
            </div>
          </div>
          <button
            onClick={isExporting ? handleCancelExport : onClose}
            className="p-1.5 rounded-md text-zinc-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            title={isExporting ? '中止' : '閉じる'}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 本体 */}
        <div className="p-5 overflow-y-auto grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* 左: ライブピアノロールプレビュー (7 cols) */}
          <div className="lg:col-span-7 flex flex-col gap-3">
            <div className="relative rounded-lg overflow-hidden border border-cyan-500/25 bg-[#05070c] shadow-[0_0_24px_rgba(0,168,255,0.08)]">
              <canvas
                ref={canvasRef}
                width={1280}
                height={720}
                className="w-full aspect-video block"
              />
              {simulation.error && (
                <div className="absolute inset-0 bg-black/85 flex flex-col items-center justify-center p-6 text-center">
                  <AlertCircle className="w-8 h-8 text-red-400 mb-2" />
                  <p className="text-xs font-bold text-red-300 mb-1">MML コンパイルエラーのため生成できません</p>
                  <p className="text-[11px] text-zinc-400 font-sans max-w-md">{simulation.error}</p>
                </div>
              )}
              {isExporting && progress && (
                <div className="absolute inset-0 bg-black/70 backdrop-blur-[1px] flex flex-col items-center justify-center p-6">
                  <Loader2 className="w-8 h-8 text-[#00A8FF] animate-spin mb-3" />
                  <p className="text-xs font-bold text-white mb-1">
                    {progress.phase === 'finalizing'
                      ? 'MP4 コンテナを確定中...'
                      : `フレーム描画 & エンコード中 (${progress.currentFrame} / ${progress.totalFrames})`}
                  </p>
                  <div className="w-64 h-2 bg-zinc-800 rounded-full overflow-hidden border border-white/10 mt-2">
                    <div
                      className="h-full bg-gradient-to-r from-[#0284c7] to-[#00e5ff] transition-all duration-150"
                      style={{ width: `${Math.round(progress.ratio * 100)}%` }}
                    />
                  </div>
                  <p className="text-[11px] text-cyan-300 mt-1.5 font-bold">
                    {Math.round(progress.ratio * 100)}%
                  </p>
                </div>
              )}
            </div>

            {/* スクラブ・プレビューコントロール */}
            <div className="bg-[#121520] border border-white/[0.08] rounded-lg px-3 py-2 flex items-center gap-3">
              <button
                onClick={() => setIsPreviewPlaying((v) => !v)}
                disabled={!timeline || isExporting}
                className="h-7 px-2.5 rounded bg-[#00A8FF]/15 hover:bg-[#00A8FF]/25 text-[#00A8FF] border border-[#00A8FF]/40 text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                title="ビジュアルプレビュー再生/一時停止 (音声は出力ファイルに含まれます)"
              >
                {isPreviewPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                <span>{isPreviewPlaying ? 'PAUSE' : 'PREVIEW'}</span>
              </button>
              <input
                type="range"
                min={0}
                max={Math.max(1, (timeline?.totalFrames ?? 1) - 1)}
                value={effectivePreviewFrame}
                disabled={!timeline || isExporting}
                onChange={(e) => {
                  setIsPreviewPlaying(false);
                  setPreviewFrame(Number(e.target.value));
                }}
                className="flex-1 accent-[#00A8FF] cursor-pointer"
              />
              <span className="text-[11px] text-zinc-400 tabular-nums shrink-0">
                {formatSec(effectivePreviewFrame / 60)} / {formatSec(timeline?.durationSeconds ?? 0)}
              </span>
            </div>
          </div>

          {/* 右: エンコード設定 & 曲情報 (5 cols) */}
          <div className="lg:col-span-5 flex flex-col gap-3.5">
            {/* 曲サマリー */}
            <div className="bg-[#121520] border border-white/[0.08] rounded-lg p-3.5">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-cyan-400 mb-2">
                <Sparkles className="w-3.5 h-3.5" />
                <span>ACTIVE TRACK SUMMARY</span>
              </div>
              {timeline ? (
                <div className="space-y-1.5 text-xs">
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">TITLE</span>
                    <span className="text-zinc-100 font-semibold truncate">{timeline.title}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">BPM / LOOP</span>
                    <span className="text-zinc-200">
                      {timeline.bpm.toFixed(1)} BPM / {timeline.hasWholeLoop ? 'L ループあり' : 'ワンショット'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">NOTES / LENGTH</span>
                    <span className="text-zinc-200">
                      {timeline.notes.length.toLocaleString()} notes / {formatSec(timeline.durationSeconds)}
                    </span>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-zinc-500 font-sans">解析できませんでした。</p>
              )}
            </div>

            {/* 動画出力パラメータ */}
            <div className="bg-[#121520] border border-white/[0.08] rounded-lg p-3.5 space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-zinc-300">
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#00A8FF]" />
                <span>VIDEO / TIMELINE SETTINGS</span>
              </div>

              {/* 解像度 */}
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">解像度</label>
                <div className="grid grid-cols-2 gap-2">
                  {(['720p', '1080p'] as const).map((res) => (
                    <button
                      key={res}
                      disabled={isExporting}
                      onClick={() => setResolution(res)}
                      className={`h-8 rounded border text-xs font-bold transition-colors cursor-pointer ${
                        resolution === res
                          ? 'bg-[#00A8FF]/20 border-[#00A8FF] text-[#00A8FF]'
                          : 'bg-[#0a0c12] border-white/[0.08] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {res === '720p' ? '1280×720 (HD)' : '1920×1080 (FHD)'}
                    </button>
                  ))}
                </div>
              </div>

              {/* フレームレート */}
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">フレームレート</label>
                <div className="grid grid-cols-2 gap-2">
                  {([60, 30] as const).map((rate) => (
                    <button
                      key={rate}
                      disabled={isExporting}
                      onClick={() => setFps(rate)}
                      className={`h-8 rounded border text-xs font-bold transition-colors cursor-pointer ${
                        fps === rate
                          ? 'bg-[#00A8FF]/20 border-[#00A8FF] text-[#00A8FF]'
                          : 'bg-[#0a0c12] border-white/[0.08] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {rate} fps {rate === 60 ? '(滑らか)' : '(高速)'}
                    </button>
                  ))}
                </div>
              </div>

              {/* L ループ回数 & フェードアウト */}
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    ループ回数 {timeline && !timeline.hasWholeLoop ? '(固定)' : ''}
                  </label>
                  <select
                    disabled={isExporting || !(timeline?.hasWholeLoop ?? true)}
                    value={loopCount}
                    onChange={(e) => setLoopCount(Number(e.target.value))}
                    className="w-full h-8 px-2.5 rounded bg-[#0a0c12] border border-white/[0.08] text-xs text-zinc-200 disabled:opacity-45"
                  >
                    <option value={1}>1 周</option>
                    <option value={2}>2 周</option>
                    <option value={3}>3 周</option>
                    <option value={4}>4 周</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">フェードアウト</label>
                  <select
                    disabled={isExporting}
                    value={fadeOutSeconds}
                    onChange={(e) => setFadeOutSeconds(Number(e.target.value))}
                    className="w-full h-8 px-2.5 rounded bg-[#0a0c12] border border-white/[0.08] text-xs text-zinc-200 disabled:opacity-45"
                  >
                    <option value={0}>なし (0s)</option>
                    <option value={2}>2 秒</option>
                    <option value={4}>4 秒</option>
                    <option value={6}>6 秒</option>
                  </select>
                </div>
              </div>
            </div>

            {/* WebCodecs エンコード環境チェック結果 */}
            {supportReport && (
              <div
                className={`rounded-lg border p-3 text-[11px] flex items-start gap-2 ${
                  supportReport.supported
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-red-500/10 border-red-500/30 text-red-300'
                }`}
              >
                {supportReport.supported ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                )}
                <div className="font-sans leading-relaxed">
                  {supportReport.supported ? (
                    <span>
                      WebCodecs エンコード利用可能 ({supportReport.videoCodec} + {supportReport.audioCodec} / 48kHz Stereo)
                    </span>
                  ) : (
                    <span>{supportReport.reason}</span>
                  )}
                </div>
              </div>
            )}

            {exportError && (
              <div className="rounded-lg border border-red-500/35 bg-red-500/10 p-3 text-[11px] text-red-300 font-sans flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{exportError}</span>
              </div>
            )}
          </div>
        </div>

        {/* フッター */}
        <div className="px-5 py-3 bg-[#121520] border-t border-white/[0.08] flex items-center justify-between gap-3">
          <div className="text-[11px] text-zinc-400 font-sans truncate">
            出力ファイル: <code className="text-zinc-200 font-mono">{previewFileName}</code> (H.264 / AAC MP4)
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={isExporting ? handleCancelExport : onClose}
              className="h-8 px-4 rounded-md text-xs font-semibold bg-[#222531] hover:bg-[#2c3040] text-zinc-300 border border-white/10 transition-colors cursor-pointer"
            >
              {isExporting ? 'エンコード中止' : 'キャンセル'}
            </button>
            <button
              onClick={() => void handleStartExport()}
              disabled={!canExport}
              className="h-8 px-4 rounded-md text-xs font-bold bg-[#00A8FF] hover:bg-[#33b9ff] disabled:bg-zinc-800 disabled:text-zinc-500 text-[#090a0f] flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed shadow-sm"
            >
              <Download className="w-3.5 h-3.5" />
              <span>EXPORT VIDEO (.mp4)</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
