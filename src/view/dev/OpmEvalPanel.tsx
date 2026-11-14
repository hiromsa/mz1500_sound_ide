import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square, Upload, X, ArrowLeftRight } from 'lucide-react';
import type { FmToneData } from '../../core/fm/FmTone';
import { parseOpmPatches } from '../../core/fm/OpmPatchParser';
import { ReferenceClockHz, StandardClockHz } from '../../core/chips/fm/Ym2151';
import { renderOpmComparison, type OpmComparisonResult } from '../../dev/opmEvalEngine';

export interface OpmEvalPanelProps {
  toneData: FmToneData;
  midiNote: number;
  onApplyTone: (tone: FmToneData) => void;
  onClose: () => void;
}

const MIDI_NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function formatMidiNote(midi: number): string {
  const octave = Math.floor(midi / 12) - 1;
  const name = MIDI_NOTE_NAMES[((midi % 12) + 12) % 12];
  return `${name}${octave} (${midi})`;
}

export const OpmEvalPanel: React.FC<OpmEvalPanelProps> = ({
  toneData,
  midiNote,
  onApplyTone,
  onClose,
}) => {
  const [clockHz, setClockHz] = useState<number>(ReferenceClockHz);
  const [result, setResult] = useState<OpmComparisonResult | null>(null);
  const [isRendering, setIsRendering] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [playingMode, setPlayingMode] = useState<'none' | 'app' | 'ymfm' | 'ab'>('none');
  const [importedPatches, setImportedPatches] = useState<FmToneData[]>([]);
  const [viewMode, setViewMode] = useState<'attack' | 'envelope'>('attack');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const abTimerRef = useRef<number | null>(null);

  const stopPlayback = useCallback(() => {
    if (abTimerRef.current !== null) {
      window.clearTimeout(abTimerRef.current);
      abTimerRef.current = null;
    }
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // 既に停止済みの場合は無視
      }
    }
    activeSourcesRef.current = [];
    setPlayingMode('none');
  }, []);

  useEffect(() => {
    return () => {
      stopPlayback();
      if (audioCtxRef.current) {
        void audioCtxRef.current.close();
        audioCtxRef.current = null;
      }
    };
  }, [stopPlayback]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setIsRendering(true);
      setErrorMsg(null);
      try {
        const res = await renderOpmComparison({
          tone: toneData,
          midiNote,
          clockHz,
          noteOnDurationSec: 0.9,
          releaseDurationSec: 0.4,
        });
        if (!cancelled) {
          setResult(res);
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) {
          setIsRendering(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [toneData, midiNote, clockHz]);

  // 波形キャンバス描画
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !result) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // 背景とセンターライン
    ctx.fillStyle = '#090a0f';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    const maxPeak = Math.max(result.app.peak, result.ymfm.peak, 0.001);
    const drawWave = (left: Float32Array, right: Float32Array, color: string) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.beginPath();

      const sampleCount =
        viewMode === 'attack'
          ? Math.min(left.length, Math.round(result.sampleRate * 0.03)) // 先頭 30ms
          : left.length;

      for (let x = 0; x < w; x++) {
        const startIdx = Math.floor((x / w) * sampleCount);
        const endIdx = Math.max(startIdx + 1, Math.floor(((x + 1) / w) * sampleCount));
        let minVal = 1;
        let maxVal = -1;
        for (let i = startIdx; i < endIdx && i < sampleCount; i++) {
          const mono = (left[i] + right[i]) * 0.5 / maxPeak;
          if (mono < minVal) minVal = mono;
          if (mono > maxVal) maxVal = mono;
        }
        const yTop = h / 2 - maxVal * (h * 0.44);
        const yBot = h / 2 - minVal * (h * 0.44);
        if (x === 0) {
          ctx.moveTo(x, (yTop + yBot) * 0.5);
        } else {
          ctx.lineTo(x, yTop);
          if (Math.abs(yBot - yTop) > 1) {
            ctx.lineTo(x, yBot);
          }
        }
      }
      ctx.stroke();
    };

    // ymfm を背面 (アンバー)、本アプリを前面 (シアン) で重ね描画
    drawWave(result.ymfm.left, result.ymfm.right, 'rgba(245, 158, 11, 0.75)');
    drawWave(result.app.left, result.app.right, 'rgba(0, 168, 255, 0.85)');
  }, [result, viewMode]);

  const ensureAudioContext = (): AudioContext => {
    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioContext();
    }
    if (audioCtxRef.current.state === 'suspended') {
      void audioCtxRef.current.resume();
    }
    return audioCtxRef.current;
  };

  const playSingle = (target: 'app' | 'ymfm', onEnded?: () => void) => {
    if (!result) return;
    const ctx = ensureAudioContext();
    const pcm = target === 'app' ? result.app : result.ymfm;
    const buffer = ctx.createBuffer(2, pcm.left.length, result.sampleRate);
    buffer.getChannelData(0).set(pcm.left);
    buffer.getChannelData(1).set(pcm.right);

    // 他の音源と同じく聴きやすい音量 (0.5) にスケーリング
    const gain = ctx.createGain();
    gain.gain.value = 0.5;
    gain.connect(ctx.destination);

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(gain);
    src.onended = () => {
      activeSourcesRef.current = activeSourcesRef.current.filter(s => s !== src);
      onEnded?.();
    };
    activeSourcesRef.current.push(src);
    src.start();
  };

  const handlePlayApp = () => {
    stopPlayback();
    setPlayingMode('app');
    playSingle('app', () => setPlayingMode('none'));
  };

  const handlePlayYmfm = () => {
    stopPlayback();
    setPlayingMode('ymfm');
    playSingle('ymfm', () => setPlayingMode('none'));
  };

  const handlePlayAB = () => {
    if (!result) return;
    stopPlayback();
    setPlayingMode('ab');
    playSingle('app', () => {
      abTimerRef.current = window.setTimeout(() => {
        abTimerRef.current = null;
        playSingle('ymfm', () => setPlayingMode('none'));
      }, 200);
    });
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const patches = parseOpmPatches(text);
    setImportedPatches(patches);
    if (patches.length > 0) {
      onApplyTone({ ...patches[0], id: toneData.id });
    }
    e.target.value = '';
  };

  return (
    <div className="fixed inset-0 z-[9999] bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 font-mono text-zinc-200">
      <div className="w-full max-w-3xl bg-[#12131a] border border-white/15 rounded-xl shadow-2xl flex flex-col max-h-[90vh] overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 bg-[#171923]">
          <div className="flex items-center gap-2.5">
            <ArrowLeftRight className="w-4 h-4 text-amber-400" />
            <h3 className="text-xs font-bold tracking-wider text-zinc-100">
              OPM (YM2151) 発音比較評価 [DEV]
            </h3>
            <span className="text-[10px] px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
              本アプリ (fmgen) vs 基準 OPM (ymfm)
            </span>
          </div>
          <button
            onClick={() => {
              stopPlayback();
              onClose();
            }}
            className="p-1 rounded hover:bg-white/10 text-zinc-400 hover:text-white cursor-pointer"
            title="閉じる"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto flex flex-col gap-3.5 text-xs">
          {/* 対象音色 & クロック & .opm 読込 */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-[#0c0d12] p-3 rounded-lg border border-white/[0.07]">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <span className="text-[10px] text-zinc-500 block">TARGET TONE</span>
                <span className="font-bold text-cyan-300">
                  @{toneData.id} {toneData.name || 'UNNAMED'}
                </span>
                <span className="text-[10px] text-zinc-400 ml-2">
                  (ALG {toneData.alg}, FB {toneData.fb})
                </span>
              </div>
              <div className="border-l border-white/10 pl-3">
                <span className="text-[10px] text-zinc-500 block">TEST NOTE</span>
                <span className="text-zinc-200">{formatMidiNote(midiNote)}</span>
              </div>
              <div className="border-l border-white/10 pl-3">
                <span className="text-[10px] text-zinc-500 block">CHIP CLOCK</span>
                <select
                  value={clockHz}
                  onChange={e => setClockHz(Number(e.target.value))}
                  className="bg-zinc-900 border border-white/15 rounded px-2 py-0.5 text-[11px] text-zinc-200"
                >
                  <option value={ReferenceClockHz}>4.00 MHz (MZ-1500)</option>
                  <option value={StandardClockHz}>3.58 MHz (Standard)</option>
                </select>
              </div>
            </div>

            <label className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-[11px] text-zinc-200 cursor-pointer transition-colors">
              <Upload className="w-3.5 h-3.5 text-amber-400" />
              <span>.opm 読込</span>
              <input
                type="file"
                accept=".opm,.txt"
                onChange={e => { void handleFileImport(e); }}
                className="hidden"
              />
            </label>
          </div>

          {/* 読み込んだ .opm パッチ一覧 */}
          {importedPatches.length > 0 && (
            <div className="bg-[#0c0d12] p-2.5 rounded-lg border border-white/[0.07]">
              <div className="text-[10px] text-zinc-400 mb-1.5">
                読込済み .opm バンク ({importedPatches.length} 音色) — クリックでエディタへ適用して比較:
              </div>
              <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                {importedPatches.map((patch, idx) => (
                  <button
                    key={`${patch.id}-${idx}`}
                    onClick={() => onApplyTone({ ...patch, id: toneData.id })}
                    className="px-2 py-0.5 rounded bg-zinc-900 hover:bg-zinc-800 border border-white/10 text-[10px] text-zinc-300 cursor-pointer"
                  >
                    {idx + 1}: {patch.name} (ALG {patch.alg})
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 再生比較ボタン */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handlePlayApp}
              disabled={!result || isRendering}
              className={`flex items-center gap-1.5 px-3 py-2 rounded border text-xs font-semibold cursor-pointer transition-colors ${
                playingMode === 'app'
                  ? 'bg-cyan-500/25 border-cyan-400 text-cyan-200'
                  : 'bg-cyan-950/60 hover:bg-cyan-900/60 border-cyan-500/40 text-cyan-300'
              }`}
            >
              <Play className="w-3.5 h-3.5" />
              <span>A: 本アプリ (fmgen)</span>
            </button>

            <button
              onClick={handlePlayYmfm}
              disabled={!result || isRendering}
              className={`flex items-center gap-1.5 px-3 py-2 rounded border text-xs font-semibold cursor-pointer transition-colors ${
                playingMode === 'ymfm'
                  ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                  : 'bg-amber-950/50 hover:bg-amber-900/50 border-amber-500/40 text-amber-300'
              }`}
            >
              <Play className="w-3.5 h-3.5" />
              <span>B: 基準 OPM (ymfm)</span>
            </button>

            <button
              onClick={handlePlayAB}
              disabled={!result || isRendering}
              className={`flex items-center gap-1.5 px-3 py-2 rounded border text-xs font-semibold cursor-pointer transition-colors ${
                playingMode === 'ab'
                  ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200'
                  : 'bg-emerald-950/50 hover:bg-emerald-900/50 border-emerald-500/40 text-emerald-300'
              }`}
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
              <span>A → B 連続比較</span>
            </button>

            <button
              onClick={stopPlayback}
              disabled={playingMode === 'none'}
              className="flex items-center gap-1 px-2.5 py-2 rounded border border-white/10 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-300 cursor-pointer"
            >
              <Square className="w-3 h-3" />
              <span>停止</span>
            </button>
          </div>

          {errorMsg && (
            <div className="p-2.5 rounded bg-red-950/50 border border-red-500/40 text-red-300 text-[11px]">
              エラー: {errorMsg}
            </div>
          )}

          {/* 波形比較表示 */}
          <div className="bg-[#0c0d12] p-3 rounded-lg border border-white/[0.07] flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3 text-[10px]">
                <span className="flex items-center gap-1 text-cyan-300">
                  <span className="inline-block w-2.5 h-2.5 bg-[#00A8FF] rounded-xs" />
                  A: 本アプリ (fmgen)
                </span>
                <span className="flex items-center gap-1 text-amber-300">
                  <span className="inline-block w-2.5 h-2.5 bg-amber-500 rounded-xs" />
                  B: 基準 OPM (ymfm)
                </span>
              </div>
              <div className="flex items-center gap-1 text-[10px]">
                <button
                  onClick={() => setViewMode('attack')}
                  className={`px-2 py-0.5 rounded border cursor-pointer ${
                    viewMode === 'attack'
                      ? 'bg-zinc-700 border-white/25 text-white'
                      : 'bg-zinc-900 border-white/10 text-zinc-400'
                  }`}
                >
                  アタック波形 (先頭 30ms)
                </button>
                <button
                  onClick={() => setViewMode('envelope')}
                  className={`px-2 py-0.5 rounded border cursor-pointer ${
                    viewMode === 'envelope'
                      ? 'bg-zinc-700 border-white/25 text-white'
                      : 'bg-zinc-900 border-white/10 text-zinc-400'
                  }`}
                >
                  全体エンベロープ (1.3s)
                </button>
              </div>
            </div>
            <canvas
              ref={canvasRef}
              width={680}
              height={170}
              className="w-full h-[170px] rounded border border-white/10 bg-[#090a0f]"
            />
          </div>

          {/* 数値メトリクス */}
          {result && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
              <div className="bg-[#0c0d12] p-2.5 rounded border border-white/[0.07]">
                <div className="text-[10px] text-zinc-500">SAMPLE RATE</div>
                <div className="text-zinc-200 font-bold">{result.sampleRate.toLocaleString()} Hz</div>
              </div>
              <div className="bg-[#0c0d12] p-2.5 rounded border border-white/[0.07]">
                <div className="text-[10px] text-zinc-500">PEAK (A / B)</div>
                <div className="text-zinc-200 font-bold">
                  <span className="text-cyan-300">{result.app.peak.toFixed(3)}</span>
                  {' / '}
                  <span className="text-amber-300">{result.ymfm.peak.toFixed(3)}</span>
                </div>
              </div>
              <div className="bg-[#0c0d12] p-2.5 rounded border border-white/[0.07]">
                <div className="text-[10px] text-zinc-500">RMS (A / B)</div>
                <div className="text-zinc-200 font-bold">
                  <span className="text-cyan-300">{result.app.rms.toFixed(4)}</span>
                  {' / '}
                  <span className="text-amber-300">{result.ymfm.rms.toFixed(4)}</span>
                </div>
              </div>
              <div className="bg-[#0c0d12] p-2.5 rounded border border-white/[0.07]">
                <div className="text-[10px] text-zinc-500">波形相関 / 差分RMS</div>
                <div className="font-bold">
                  <span className={result.correlation > 0.9 ? 'text-emerald-400' : 'text-amber-300'}>
                    r = {result.correlation.toFixed(3)}
                  </span>
                  <span className="text-zinc-500 text-[10px] ml-1.5">
                    (Δ {result.normalizedRmsDiff.toFixed(2)})
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
