import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileAudio,
  Play,
  Square,
  RefreshCw,
  Check,
  X,
  Sliders,
  Sparkles,
  AlertTriangle,
} from 'lucide-react';
import { type FmToneData, isOpCarrier } from '../../core/fm/FmTone';
import {
  type EnvelopeEstimationMode,
  type FmToneEstimateResult,
  estimateFmToneFromAnalysis,
  renderCandidateOpm,
} from '../../core/fm/FmToneEstimator';
import type {
  FmToneEstimatorWorkerRequest,
  FmToneEstimatorWorkerResponse,
} from '../../core/fm/fmToneEstimator.worker';
import { type WavAnalysisResult, analyzePcmForFm } from '../../core/fm/WavToneAnalyzer';

export interface WavToneImportModalProps {
  file: File;
  onApplyTone: (tone: FmToneData) => void;
  onClose: () => void;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function formatMidiNote(midi: number): string {
  const note = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${note}${octave}`;
}

function applyReleaseRateToTone(tone: FmToneData, rrOverride: number): FmToneData {
  const nextOps = tone.ops.map((op, idx) => {
    if (isOpCarrier(tone.alg, idx)) {
      return { ...op, rr: rrOverride };
    }
    // 発音中モジュレータはリリース中に音色（倍音構成）を変化させないよう D2R=0, RR=0(スウェル時は緩やか) を維持
    if (op.tl < 120 && op.d1l < 15) {
      return {
        ...op,
        d2r: 0,
        rr: op.ar >= 28 ? 0 : Math.max(1, Math.min(3, Math.floor(rrOverride / 2) - 1)),
      };
    }
    return { ...op };
  }) as FmToneData['ops'];
  return {
    ...tone,
    ops: nextOps,
  };
}

export const WavToneImportModal: React.FC<WavToneImportModalProps> = ({
  file,
  onApplyTone,
  onClose,
}) => {
  const [error, setError] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState<boolean>(true);
  const [progress, setProgress] = useState<{ percent: number; phase: string }>({
    percent: 0,
    phase: 'WAV ファイルをデコード中...',
  });

  const [sourceBuffer, setSourceBuffer] = useState<AudioBuffer | null>(null);
  const [analysis, setAnalysis] = useState<WavAnalysisResult | null>(null);
  const [result, setResult] = useState<FmToneEstimateResult | null>(null);

  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [envelopeMode, setEnvelopeMode] = useState<EnvelopeEstimationMode>('auto');
  const [keyOffMs, setKeyOffMs] = useState<number>(280);
  const [rrOverride, setRrOverride] = useState<number | null>(null);
  const [playingTarget, setPlayingTarget] = useState<'none' | 'wav' | 'fm'>('none');

  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const requestSeqRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);

  const terminateWorker = useCallback(() => {
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
  }, []);

  const getAudioContext = useCallback((): AudioContext => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      audioCtxRef.current = new AudioContext();
    }
    if (audioCtxRef.current.state === 'suspended') {
      void audioCtxRef.current.resume();
    }
    return audioCtxRef.current;
  }, []);

  const stopPlayback = useCallback(() => {
    if (activeSourceRef.current) {
      try {
        activeSourceRef.current.stop();
        activeSourceRef.current.disconnect();
      } catch {
        // 既に終了している場合は無視
      }
      activeSourceRef.current = null;
    }
    setPlayingTarget('none');
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      terminateWorker();
      stopPlayback();
      if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
        void audioCtxRef.current.close();
      }
    };
  }, [stopPlayback, terminateWorker]);

  const runEstimation = useCallback(
    async (
      targetAnalysis: WavAnalysisResult,
      mode: EnvelopeEstimationMode,
      targetKeyOffMs?: number
    ) => {
      setIsAnalyzing(true);
      setError(null);
      terminateWorker();
      const reqId = ++requestSeqRef.current;

      try {
        let est: FmToneEstimateResult;
        if (typeof Worker !== 'undefined') {
          est = await new Promise<FmToneEstimateResult>((resolve, reject) => {
            const worker = new Worker(
              new URL('../../core/fm/fmToneEstimator.worker.ts', import.meta.url),
              { type: 'module' }
            );
            workerRef.current = worker;

            worker.onmessage = (ev: MessageEvent<FmToneEstimatorWorkerResponse>) => {
              const msg = ev.data;
              if (msg.id !== reqId) return;
              if (msg.type === 'progress') {
                if (isMountedRef.current) {
                  setProgress({ percent: msg.percent, phase: msg.phase });
                }
              } else if (msg.type === 'result') {
                worker.terminate();
                if (workerRef.current === worker) workerRef.current = null;
                resolve(msg.result);
              } else if (msg.type === 'error') {
                worker.terminate();
                if (workerRef.current === worker) workerRef.current = null;
                reject(new Error(msg.message));
              }
            };

            worker.onerror = (ev) => {
              worker.terminate();
              if (workerRef.current === worker) workerRef.current = null;
              reject(new Error(ev.message || 'Worker estimation failed'));
            };

            const payload: FmToneEstimatorWorkerRequest = {
              id: reqId,
              analysis: targetAnalysis,
              options: {
                envelopeMode: mode,
                keyOffMs: targetKeyOffMs,
              },
            };
            worker.postMessage(payload);
          });
        } else {
          est = await estimateFmToneFromAnalysis(targetAnalysis, {
            envelopeMode: mode,
            keyOffMs: targetKeyOffMs,
            onProgress: (percent, phase) => {
              if (isMountedRef.current) {
                setProgress({ percent, phase });
              }
            },
          });
        }

        if (!isMountedRef.current || reqId !== requestSeqRef.current) return;
        setResult(est);
        setSelectedIdx(0);
        setKeyOffMs(est.usedKeyOffMs);
        setRrOverride(null);
      } catch (err) {
        if (!isMountedRef.current || reqId !== requestSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (isMountedRef.current && reqId === requestSeqRef.current) {
          setIsAnalyzing(false);
        }
      }
    },
    [terminateWorker]
  );

  // ファイル読み込み＆初期解析
  useEffect(() => {
    let cancelled = false;
    const loadAndEstimate = async () => {
      setIsAnalyzing(true);
      setError(null);
      setProgress({ percent: 5, phase: 'WAV ファイルを読み込み中...' });
      try {
        const arrayBuf = await file.arrayBuffer();
        const ctx = getAudioContext();
        const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
        if (cancelled || !isMountedRef.current) return;

        setSourceBuffer(decoded);
        const channels: Float32Array[] = [];
        for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
          channels.push(decoded.getChannelData(ch));
        }

        setProgress({ percent: 10, phase: 'ピッチ・スペクトル特徴を解析中...' });
        const analyzed = analyzePcmForFm(channels, decoded.sampleRate);
        if (cancelled || !isMountedRef.current) return;

        setAnalysis(analyzed);
        setKeyOffMs(analyzed.suggestedKeyOffMs);
        await runEstimation(analyzed, 'auto');
      } catch (err) {
        if (cancelled || !isMountedRef.current) return;
        setError(
          `WAV のデコードまたは解析に失敗しました: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        setIsAnalyzing(false);
      }
    };
    void loadAndEstimate();
    return () => {
      cancelled = true;
    };
  }, [file, getAudioContext, runEstimation]);

  const selectedCandidate = result?.candidates[selectedIdx] ?? null;

  const effectiveTone = useMemo((): FmToneData | null => {
    if (!selectedCandidate) return null;
    if (rrOverride === null) return selectedCandidate.tone;
    return applyReleaseRateToTone(selectedCandidate.tone, rrOverride);
  }, [selectedCandidate, rrOverride]);

  const currentCarrierRr = useMemo(() => {
    if (!effectiveTone) return 6;
    const carrierIdx = [0, 1, 2, 3].find((i) => isOpCarrier(effectiveTone.alg, i)) ?? 3;
    return effectiveTone.ops[carrierIdx].rr;
  }, [effectiveTone]);

  const playOriginalWav = useCallback(() => {
    if (!sourceBuffer) return;
    stopPlayback();
    const ctx = getAudioContext();
    const src = ctx.createBufferSource();
    src.buffer = sourceBuffer;
    src.connect(ctx.destination);
    src.onended = () => {
      if (isMountedRef.current) setPlayingTarget('none');
    };
    activeSourceRef.current = src;
    setPlayingTarget('wav');
    src.start();
  }, [getAudioContext, sourceBuffer, stopPlayback]);

  const playEstimatedFm = useCallback(() => {
    if (!effectiveTone || !analysis) return;
    stopPlayback();
    const ctx = getAudioContext();
    const sampleRate = ctx.sampleRate;
    const previewKeyOffMs =
      (envelopeMode === 'auto' ? analysis.detectedEnvelopeKind : envelopeMode) === 'sustain'
        ? keyOffMs
        : Math.max(350, Math.round(analysis.durationMs));
    const totalDurationMs = Math.min(1800, Math.max(900, previewKeyOffMs + 600));
    const targetHz = analysis.f0Hz;

    const pcm = renderCandidateOpm(
      effectiveTone,
      targetHz,
      sampleRate,
      totalDurationMs,
      previewKeyOffMs,
      true
    );

    const buf = ctx.createBuffer(1, pcm.length, sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) {
      ch[i] = pcm[i] * 0.7;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.onended = () => {
      if (isMountedRef.current) setPlayingTarget('none');
    };
    activeSourceRef.current = src;
    setPlayingTarget('fm');
    src.start();
  }, [analysis, effectiveTone, envelopeMode, getAudioContext, keyOffMs, stopPlayback]);

  const handleApply = () => {
    if (!effectiveTone) return;
    onApplyTone({
      ...effectiveTone,
      name: effectiveTone.name || 'OPM TONE',
    });
    onClose();
  };

  const maxSliderMs = Math.max(200, Math.min(800, Math.round(analysis?.durationMs ?? 500)));

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl rounded-lg border border-[#3E3E3E] bg-[#1E1E1E] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-4 py-3 bg-[#252526] border-b border-[#333333] flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileAudio className="w-4 h-4 text-[#00A8FF] shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-bold text-zinc-100 flex items-center gap-2">
                <span>WAV → FM 音色推定 (YM2151)</span>
                <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-[#00A8FF]/15 text-[#00A8FF] border border-[#00A8FF]/30 truncate max-w-[220px]">
                  {file.name}
                </span>
              </div>
              {analysis && (
                <div className="text-[10px] text-zinc-400 font-mono mt-0.5">
                  推定音程: {formatMidiNote(analysis.detectedMidiNote)} ({analysis.f0Hz.toFixed(1)} Hz / 信頼度 {Math.round(analysis.pitchConfidence * 100)}%)
                  {' | '}有効長: {Math.round(analysis.durationMs)}ms
                  {' | '}Attack: {Math.round(analysis.attackMs)}ms
                  {' | '}立ち上がり倍音継続: {Math.round(analysis.attackHarmonicDurationMs)}ms
                </div>
              )}
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded text-zinc-400 hover:text-zinc-200 hover:bg-[#333333] transition-colors cursor-pointer"
            title="閉じる"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 overflow-y-auto flex flex-col gap-4">
          {error && (
            <div className="p-3 rounded bg-red-950/60 border border-red-500/40 text-red-200 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {isAnalyzing && (
            <div className="p-4 rounded bg-[#252526] border border-[#353535] flex flex-col gap-2">
              <div className="flex items-center justify-between text-xs text-zinc-200">
                <span className="flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-[#00A8FF] animate-pulse" />
                  <span>{progress.phase}</span>
                </span>
                <span className="font-mono text-[#00A8FF]">{progress.percent}%</span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-[#151515] overflow-hidden">
                <div
                  className="h-full bg-[#00A8FF] transition-all duration-150"
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
            </div>
          )}

          {!isAnalyzing && analysis && result && (
            <>
              {/* 比較試聴バー */}
              <div className="p-3 rounded bg-[#242424] border border-[#343434] flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    onClick={playOriginalWav}
                    className={`h-7 px-3 rounded text-xs font-bold flex items-center gap-1.5 border transition-colors cursor-pointer ${
                      playingTarget === 'wav'
                        ? 'bg-emerald-600/30 border-emerald-400 text-emerald-200'
                        : 'bg-[#2E2E2E] hover:bg-[#3A3A3A] border-[#454545] text-zinc-200'
                    }`}
                  >
                    <Play className="w-3 h-3" />
                    <span>原音 (WAV)</span>
                  </button>

                  <button
                    onClick={playEstimatedFm}
                    disabled={!effectiveTone}
                    className={`h-7 px-3 rounded text-xs font-bold flex items-center gap-1.5 border transition-colors cursor-pointer ${
                      playingTarget === 'fm'
                        ? 'bg-[#00A8FF]/30 border-[#00A8FF] text-cyan-100'
                        : 'bg-[#00A8FF]/15 hover:bg-[#00A8FF]/25 border-[#00A8FF]/40 text-[#00A8FF]'
                    }`}
                  >
                    <Play className="w-3 h-3" />
                    <span>推定 FM 試聴</span>
                  </button>

                  {playingTarget !== 'none' && (
                    <button
                      onClick={stopPlayback}
                      className="h-7 px-2.5 rounded text-xs bg-red-950/60 hover:bg-red-900/60 text-red-200 border border-red-500/40 flex items-center gap-1 cursor-pointer"
                    >
                      <Square className="w-3 h-3" />
                      <span>停止</span>
                    </button>
                  )}
                </div>

                <span className="text-[10px] font-mono text-zinc-400">
                  判定: {result.usedEnvelopeKind === 'sustain' ? '持続音 (KeyOff→RR減衰)' : '減衰音 (Decay自然減衰)'}
                </span>
              </div>

              {/* エンベロープ / KeyOff / RR 調整パネル */}
              <div className="p-3 rounded bg-[#232323] border border-[#333333] flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-zinc-200">
                    <Sliders className="w-3.5 h-3.5 text-[#00A8FF]" />
                    <span>減衰 / リリース (RR) 解釈と調整</span>
                  </div>
                  <button
                    onClick={() => void runEstimation(analysis, envelopeMode, keyOffMs)}
                    className="h-6 px-2.5 rounded bg-[#2E2E2E] hover:bg-[#3A3A3A] text-zinc-200 border border-[#454545] text-[11px] flex items-center gap-1 cursor-pointer"
                    title="選択したモード・Key Off 位置で再推定を実行"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>設定で再推定</span>
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      {
                        id: 'auto',
                        label: `自動判定 (${analysis.detectedEnvelopeKind === 'sustain' ? '持続' : '減衰'})`,
                      },
                      { id: 'decay', label: '減衰音 (Decay 優先)' },
                      { id: 'sustain', label: '持続音 (Key Off→RR)' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      onClick={() => setEnvelopeMode(opt.id)}
                      className={`h-7 px-2 rounded text-[11px] font-medium border transition-colors cursor-pointer ${
                        envelopeMode === opt.id
                          ? 'bg-[#00A8FF]/20 border-[#00A8FF] text-[#00A8FF]'
                          : 'bg-[#1B1B1B] border-[#333333] text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <label className="flex flex-col gap-1 text-[11px] text-zinc-300">
                    <div className="flex justify-between font-mono">
                      <span>Key Off 境界 (持続音用)</span>
                      <span className="text-[#00A8FF]">{keyOffMs} ms</span>
                    </div>
                    <input
                      type="range"
                      min={50}
                      max={maxSliderMs}
                      step={10}
                      value={Math.min(keyOffMs, maxSliderMs)}
                      onChange={(e) => setKeyOffMs(Number(e.target.value))}
                      className="accent-[#00A8FF] cursor-pointer"
                    />
                  </label>

                  <label className="flex flex-col gap-1 text-[11px] text-zinc-300">
                    <div className="flex justify-between font-mono">
                      <span>Release Rate (RR 微調整)</span>
                      <span className="text-amber-300">
                        {currentCarrierRr} {rrOverride !== null ? '(手動)' : '(推定)'}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={15}
                      step={1}
                      value={currentCarrierRr}
                      onChange={(e) => setRrOverride(Number(e.target.value))}
                      className="accent-amber-400 cursor-pointer"
                    />
                  </label>
                </div>
              </div>

              {/* 推定候補リスト */}
              <div className="flex flex-col gap-2">
                <div className="text-xs font-bold text-zinc-300">推定候補 (クリックで選択・試聴)</div>
                <div className="grid grid-cols-1 gap-1.5">
                  {result.candidates.map((cand, idx) => {
                    const isSelected = idx === selectedIdx;
                    return (
                      <button
                        key={`${cand.label}-${idx}`}
                        onClick={() => {
                          setSelectedIdx(idx);
                          setRrOverride(null);
                        }}
                        className={`p-2.5 rounded border text-left transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                          isSelected
                            ? 'bg-[#00A8FF]/12 border-[#00A8FF] text-zinc-100'
                            : 'bg-[#242424] border-[#333333] text-zinc-300 hover:border-[#4A4A4A]'
                        }`}
                      >
                        <div className="flex flex-col gap-0.5 min-w-0">
                          <div className="text-xs font-bold flex items-center gap-2">
                            <span>候補 #{idx + 1}</span>
                            <span className="text-cyan-300 font-mono tracking-wide truncate">
                              {cand.label}
                            </span>
                            <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-[#181818] border border-[#383838] text-zinc-300">
                              ALG {cand.tone.alg} / FB {cand.tone.fb}
                            </span>
                          </div>
                          <div className="text-[10px] font-mono text-zinc-400 truncate">
                            MUL [{cand.tone.ops.map((o) => o.mul).join(', ')}]
                            {' | '}TL [{cand.tone.ops.map((o) => o.tl).join(', ')}]
                            {' | '}AR [{cand.tone.ops.map((o) => o.ar).join(', ')}]
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="text-sm font-bold font-mono text-[#00A8FF]">
                            {cand.similarity}%
                          </div>
                          <div className="text-[9px] text-zinc-500 font-mono">SIMILARITY</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 bg-[#252526] border-t border-[#333333] flex items-center justify-end gap-2">
          <button
            onClick={onClose}
            className="h-7 px-3 rounded bg-[#2E2E2E] hover:bg-[#3A3A3A] text-zinc-300 border border-[#454545] text-xs font-medium cursor-pointer"
          >
            キャンセル
          </button>
          <button
            onClick={handleApply}
            disabled={!effectiveTone || isAnalyzing}
            className="h-7 px-3.5 rounded bg-[#00A8FF] hover:bg-[#1ab5ff] disabled:opacity-40 text-black text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            <span>この音色をエディタに反映</span>
          </button>
        </div>
      </div>
    </div>
  );
};
