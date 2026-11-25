import { useState, useEffect, useMemo, useRef, type ChangeEvent } from 'react';
import {
  X,
  Download,
  Plus,
  FilePlus2,
  Trash2,
  ChevronUp,
  ChevronDown,
  Music,
  CheckCircle2,
  AlertCircle,
  HardDrive,
  Search,
  Disc,
  Monitor,
} from 'lucide-react';
import { MmlCompiler } from '../core/mml/MmlCompiler';
import { DiagnosticSeverity } from '../core/mml/TrackId';
import { SAMPLE_MML_FILES } from '../data/sampleMmlSongs';
import { QdfImageSize } from '../core/export/QdfImageBuilder';
import {
  buildVfdPlayerQdf,
  estimateVfdPlayerCodeBytes,
  extractMmlHeaderInfo,
  QdfPlayerMaxExecutableSize,
  QdfPlayerMaxSongs,
  quarterFramesToBpm,
  type QdfPlayerSongInput,
} from '../core/export/QdfPlayerBuilder';

export interface WorkspaceMmlFile {
  readonly id: string;
  readonly name: string;
  readonly content: string;
  readonly isActive?: boolean;
}

interface PlaylistEntry {
  readonly uid: string;
  readonly sourceId?: string;
  readonly fileName: string;
  readonly source: string;
}

interface CompiledPlaylistEntry extends PlaylistEntry {
  readonly title: string;
  readonly composer: string;
  readonly bpm: number;
  readonly quarterFrames: number;
  readonly musicData: Uint8Array | null;
  readonly errorSummary: string | null;
}

interface QdfExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  openFiles: readonly WorkspaceMmlFile[];
  localFiles: readonly WorkspaceMmlFile[];
  onExportSuccess: (result: {
    diskTitle: string;
    image: Uint8Array;
    songCount: number;
    usedBytes: number;
    maxBytes: number;
  }) => void;
  onExportError: (message: string) => void;
}

const DEFAULT_NEW_MML = `; New MZ-1500 MML Track
#TITLE "New Track"
#COMPOSER "User"
#OCTAVE NORMAL

P1 L t120 l8 o4 v12 c d e f g a b > c
`;

function sanitizeDiskTitle(name: string): string {
  const ascii = name
    .trim()
    .toUpperCase()
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 16);
  return ascii || 'MZ_PLAYER';
}

function compilePlaylistEntry(entry: PlaylistEntry): CompiledPlaylistEntry {
  const fallbackTitle = entry.fileName.replace(/\.mml$/i, '') || 'SONG';
  const header = extractMmlHeaderInfo(entry.source, fallbackTitle);
  const result = new MmlCompiler().compile(entry.source);

  if (!result.success || result.musicData === null) {
    const firstError = result.diagnostics.find((d) => d.severity === DiagnosticSeverity.Error);
    const errorSummary = firstError
      ? `L${firstError.line}: ${firstError.message}`
      : 'MML コンパイルエラー';
    return {
      ...entry,
      title: header.title,
      composer: header.composer,
      bpm: 120,
      quarterFrames: 30,
      musicData: null,
      errorSummary,
    };
  }

  return {
    ...entry,
    title: header.title,
    composer: header.composer,
    bpm: quarterFramesToBpm(result.quarterFrames),
    quarterFrames: result.quarterFrames,
    musicData: result.musicData,
    errorSummary: null,
  };
}

export function QdfExportModal({
  isOpen,
  onClose,
  openFiles,
  localFiles,
  onExportSuccess,
  onExportError,
}: QdfExportModalProps) {
  const [sourceTab, setSourceTab] = useState<'workspace' | 'samples'>('workspace');
  const [sampleQuery, setSampleQuery] = useState('');
  const [playlist, setPlaylist] = useState<PlaylistEntry[]>(() => {
    const active = openFiles.find((f) => f.isActive) ?? openFiles[0];
    return active
      ? [
          {
            uid: 'qdf-init-0',
            sourceId: active.id,
            fileName: active.name,
            source: active.content,
          },
        ]
      : [];
  });
  const [customDiskTitle, setCustomDiskTitle] = useState('');
  const [isDiskTitleEdited, setIsDiskTitleEdited] = useState(false);

  // 新規 MML 直接入力フォーム
  const [isAddingNewMml, setIsAddingNewMml] = useState(false);
  const [newMmlName, setNewMmlName] = useState('new_song.mml');
  const [newMmlSource, setNewMmlSource] = useState(DEFAULT_NEW_MML);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uidCounterRef = useRef(1);

  const nextUid = () => `qdf-item-${uidCounterRef.current++}`;

  // Esc キーで閉じる
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  // ワークスペース候補 (開いているタブを優先し、ローカルフォルダの未オープン MML を結合)
  const workspaceCandidates = useMemo<WorkspaceMmlFile[]>(() => {
    const byId = new Map<string, WorkspaceMmlFile>();
    for (const file of openFiles) {
      byId.set(file.id, file);
    }
    for (const file of localFiles) {
      if (!byId.has(file.id)) {
        byId.set(file.id, file);
      }
    }
    return [...byId.values()];
  }, [openFiles, localFiles]);

  const filteredSamples = useMemo(() => {
    const q = sampleQuery.trim().toLowerCase();
    if (!q) return SAMPLE_MML_FILES;
    return SAMPLE_MML_FILES.filter(
      (s) =>
        s.fileName.toLowerCase().includes(q) ||
        s.folderPath.toLowerCase().includes(q) ||
        s.content.toLowerCase().includes(q),
    );
  }, [sampleQuery]);

  // 収録プレイリストを逐次コンパイル
  const compiledPlaylist = useMemo(
    () => playlist.map((entry) => compilePlaylistEntry(entry)),
    [playlist],
  );

  // 未編集時は 1 曲目のタイトルを QD ファイル名として自動追従
  const diskTitle = isDiskTitleEdited
    ? customDiskTitle
    : sanitizeDiskTitle(compiledPlaylist[0]?.title ?? 'MZ_PLAYER');

  const codeBytes = useMemo(
    () => estimateVfdPlayerCodeBytes(Math.max(1, compiledPlaylist.length)),
    [compiledPlaylist.length],
  );
  const songsBytes = useMemo(
    () => compiledPlaylist.reduce((sum, item) => sum + (item.musicData?.length ?? 0), 0),
    [compiledPlaylist],
  );
  const totalBytes = codeBytes + songsBytes;
  const usagePercent = Math.min(100, (totalBytes / QdfPlayerMaxExecutableSize) * 100);
  const isOverCapacity = totalBytes > QdfPlayerMaxExecutableSize;
  const isOverSongCount = compiledPlaylist.length > QdfPlayerMaxSongs;
  const hasCompileError = compiledPlaylist.some((item) => item.errorSummary !== null);
  const canExport =
    compiledPlaylist.length > 0 && !hasCompileError && !isOverCapacity && !isOverSongCount;

  const addedSourceIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of playlist) {
      if (item.sourceId) set.add(item.sourceId);
    }
    return set;
  }, [playlist]);

  if (!isOpen) return null;

  const handleToggleWorkspaceOrSample = (sourceId: string, fileName: string, content: string) => {
    if (addedSourceIds.has(sourceId)) {
      setPlaylist((prev) => prev.filter((item) => item.sourceId !== sourceId));
    } else {
      if (playlist.length >= QdfPlayerMaxSongs) return;
      setPlaylist((prev) => [
        ...prev,
        { uid: nextUid(), sourceId, fileName, source: content },
      ]);
    }
  };

  const handlePickDiskFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const additions: PlaylistEntry[] = [];
    for (const file of Array.from(fileList)) {
      const content = await file.text();
      additions.push({
        uid: nextUid(),
        fileName: file.name,
        source: content,
      });
    }
    setPlaylist((prev) => [...prev, ...additions].slice(0, QdfPlayerMaxSongs));
    e.target.value = '';
  };

  const handleAddInlineNewMml = () => {
    if (!newMmlSource.trim() || playlist.length >= QdfPlayerMaxSongs) return;
    const normalizedName = newMmlName.trim() || 'custom_song.mml';
    setPlaylist((prev) => [
      ...prev,
      {
        uid: nextUid(),
        fileName: normalizedName.endsWith('.mml') ? normalizedName : `${normalizedName}.mml`,
        source: newMmlSource,
      },
    ]);
    setIsAddingNewMml(false);
    setNewMmlSource(DEFAULT_NEW_MML);
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= playlist.length) return;
    setPlaylist((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleRemove = (uid: string) => {
    setPlaylist((prev) => prev.filter((item) => item.uid !== uid));
  };

  const handleExecuteExport = () => {
    if (!canExport) return;
    try {
      const safeTitle = sanitizeDiskTitle(diskTitle);
      const inputs: QdfPlayerSongInput[] = compiledPlaylist.map((item) => ({
        title: item.title,
        composer: item.composer,
        musicData: item.musicData!,
        quarterFrames: item.quarterFrames,
      }));
      const { image, build } = buildVfdPlayerQdf(safeTitle, inputs);
      onExportSuccess({
        diskTitle: safeTitle,
        image,
        songCount: inputs.length,
        usedBytes: build.totalBytes,
        maxBytes: build.maxBytes,
      });
      onClose();
    } catch (err) {
      onExportError(err instanceof Error ? err.message : String(err));
    }
  };

  const firstSong = compiledPlaylist[0];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-xs p-4 select-none font-mono animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        className="bg-[#14161e] border border-white/10 rounded-xl max-w-5xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden text-zinc-300"
        onClick={(e) => e.stopPropagation()}
      >
        {/* ヘッダー */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/[0.08] bg-[#101219]">
          <div className="flex items-center gap-3">
            <div className="p-1.5 rounded-lg bg-[#00A8FF]/15 border border-[#00A8FF]/30 text-[#00A8FF]">
              <Disc className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold text-zinc-100 tracking-wide">
                  EXPORT QUICKDISK PLAYER (.qdf)
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-semibold">
                  STUDIO / VFD METER UI
                </span>
              </div>
              <p className="text-[11px] text-zinc-500 font-sans mt-0.5">
                既存ファイルや新規 MML を複数収録して、17ch VFD メーター＆プレイリスト付きの実機起動用 .qdf を生成します。
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/10 transition-colors cursor-pointer"
            title="閉じる (Esc)"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 上段: QD ディスク名 & RAM 容量バー */}
        <div className="px-5 py-3 bg-[#101218] border-b border-white/[0.06] grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
          <div className="flex items-center gap-2.5">
            <label className="text-[11px] text-zinc-400 shrink-0 font-semibold">
              QD FILENAME:
            </label>
            <div className="flex-1 flex items-center bg-[#090b10] border border-white/10 rounded-md px-2.5 h-7 focus-within:border-[#00A8FF]/60">
              <input
                type="text"
                maxLength={16}
                value={diskTitle}
                onChange={(e) => {
                  setCustomDiskTitle(e.target.value);
                  setIsDiskTitleEdited(true);
                }}
                className="w-full bg-transparent text-xs text-zinc-100 outline-none"
                placeholder="MZ_PLAYER"
              />
              <span className="text-[11px] text-zinc-500 ml-1 shrink-0">.qdf</span>
            </div>
            <span className="text-[10px] text-zinc-500 shrink-0">
              ASCII 16字
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="flex items-center gap-1.5 text-zinc-400">
                <HardDrive className="w-3.5 h-3.5 text-[#00A8FF]" />
                <span>RAM 収録容量 (0x1200..0xAFFF)</span>
              </span>
              <span
                className={
                  isOverCapacity
                    ? 'text-red-400 font-bold'
                    : usagePercent > 80
                      ? 'text-amber-400 font-bold'
                      : 'text-zinc-200'
                }
              >
                {totalBytes.toLocaleString()} / {QdfPlayerMaxExecutableSize.toLocaleString()} B (
                {usagePercent.toFixed(1)}%)
              </span>
            </div>
            <div className="h-2 rounded-full bg-[#090b10] border border-white/[0.06] overflow-hidden">
              <div
                className={`h-full transition-all duration-200 ${
                  isOverCapacity
                    ? 'bg-red-500'
                    : usagePercent > 80
                      ? 'bg-amber-400'
                      : 'bg-[#00A8FF]'
                }`}
                style={{ width: `${usagePercent}%` }}
              />
            </div>
          </div>
        </div>

        {/* メイン 2 カラム: 左 = 収録ソース / 右 = 収録プレイリスト */}
        <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-white/[0.08] overflow-hidden">
          {/* 左カラム: 既存ファイル選択 / 新規 MML 追加 */}
          <div className="flex flex-col min-h-0 overflow-hidden bg-[#12141c]">
            <div className="px-4 py-2.5 border-b border-white/[0.06] flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 bg-[#0b0d12] p-0.5 rounded-md border border-white/[0.06]">
                <button
                  onClick={() => setSourceTab('workspace')}
                  className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors cursor-pointer ${
                    sourceTab === 'workspace'
                      ? 'bg-[#00A8FF]/20 text-[#00A8FF]'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  WORKSPACE ({workspaceCandidates.length})
                </button>
                <button
                  onClick={() => setSourceTab('samples')}
                  className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors cursor-pointer ${
                    sourceTab === 'samples'
                      ? 'bg-[#00A8FF]/20 text-[#00A8FF]'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  SAMPLES ({SAMPLE_MML_FILES.length})
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".mml,.txt"
                  multiple
                  className="hidden"
                  onChange={handlePickDiskFiles}
                />
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="h-7 px-2.5 rounded text-[11px] font-semibold bg-[#1d212d] hover:bg-[#272c3c] text-zinc-200 border border-white/10 flex items-center gap-1 cursor-pointer"
                  title="PC 上の .mml ファイルを追加"
                >
                  <Plus className="w-3.5 h-3.5 text-[#00A8FF]" />
                  <span>.MML 追加</span>
                </button>
                <button
                  onClick={() => setIsAddingNewMml((prev) => !prev)}
                  className={`h-7 px-2.5 rounded text-[11px] font-semibold border flex items-center gap-1 cursor-pointer transition-colors ${
                    isAddingNewMml
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      : 'bg-[#1d212d] hover:bg-[#272c3c] text-zinc-200 border-white/10'
                  }`}
                  title="新規 MML を直接入力してプレイリストへ追加"
                >
                  <FilePlus2 className="w-3.5 h-3.5 text-emerald-400" />
                  <span>新規 MML</span>
                </button>
              </div>
            </div>

            {/* 新規 MML 直接作成パネル */}
            {isAddingNewMml && (
              <div className="p-3 bg-[#0e1118] border-b border-emerald-500/20 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <input
                    type="text"
                    value={newMmlName}
                    onChange={(e) => setNewMmlName(e.target.value)}
                    className="flex-1 h-7 px-2 rounded bg-[#090b10] border border-white/10 text-xs text-zinc-100 outline-none focus:border-emerald-400/60"
                    placeholder="new_song.mml"
                  />
                  <button
                    onClick={handleAddInlineNewMml}
                    className="h-7 px-3 rounded text-[11px] font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 cursor-pointer"
                  >
                    リストに追加
                  </button>
                </div>
                <textarea
                  value={newMmlSource}
                  onChange={(e) => setNewMmlSource(e.target.value)}
                  rows={5}
                  spellCheck={false}
                  className="w-full p-2 rounded bg-[#090b10] border border-white/10 text-[11px] text-zinc-200 outline-none focus:border-emerald-400/60 resize-none font-mono"
                />
              </div>
            )}

            {/* サンプル検索バー */}
            {sourceTab === 'samples' && (
              <div className="px-3 py-2 border-b border-white/[0.06] bg-[#101219]">
                <div className="flex items-center gap-2 bg-[#090b10] border border-white/10 rounded px-2.5 h-7">
                  <Search className="w-3.5 h-3.5 text-zinc-500" />
                  <input
                    type="text"
                    value={sampleQuery}
                    onChange={(e) => setSampleQuery(e.target.value)}
                    placeholder="サンプル名・曲名で検索..."
                    className="w-full bg-transparent text-xs text-zinc-200 outline-none"
                  />
                </div>
              </div>
            )}

            {/* ソース一覧 */}
            <div className="flex-1 overflow-y-auto p-3 space-y-1.5">
              {sourceTab === 'workspace' ? (
                workspaceCandidates.length === 0 ? (
                  <div className="text-center py-8 text-xs text-zinc-500 font-sans">
                    開いている MML ファイルがありません。
                  </div>
                ) : (
                  workspaceCandidates.map((file) => {
                    const isAdded = addedSourceIds.has(file.id);
                    const info = extractMmlHeaderInfo(file.content, file.name);
                    return (
                      <div
                        key={file.id}
                        onClick={() =>
                          handleToggleWorkspaceOrSample(file.id, file.name, file.content)
                        }
                        className={`p-2.5 rounded-lg border flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                          isAdded
                            ? 'bg-[#00A8FF]/10 border-[#00A8FF]/40'
                            : 'bg-[#171923] hover:bg-[#1d202d] border-white/[0.06]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <Music className="w-3.5 h-3.5 text-[#00A8FF] shrink-0" />
                            <span className="text-xs font-semibold text-zinc-100 truncate">
                              {file.name}
                            </span>
                            {file.isActive && (
                              <span className="text-[9px] px-1.5 py-0.2 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">
                                ACTIVE
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-zinc-400 truncate mt-0.5 pl-5">
                            {info.title} — {info.composer}
                          </div>
                        </div>
                        <span
                          className={`text-[10px] px-2 py-0.5 rounded font-bold shrink-0 ${
                            isAdded
                              ? 'bg-[#00A8FF] text-[#090a0f]'
                              : 'bg-zinc-800 text-zinc-300 border border-white/10'
                          }`}
                        >
                          {isAdded ? 'ADDED' : '+ ADD'}
                        </span>
                      </div>
                    );
                  })
                )
              ) : (
                filteredSamples.map((sample) => {
                  const sid = `sample:${sample.id}`;
                  const isAdded = addedSourceIds.has(sid);
                  const info = extractMmlHeaderInfo(sample.content, sample.fileName);
                  return (
                    <div
                      key={sample.id}
                      onClick={() =>
                        handleToggleWorkspaceOrSample(sid, sample.fileName, sample.content)
                      }
                      className={`p-2.5 rounded-lg border flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        isAdded
                          ? 'bg-[#00A8FF]/10 border-[#00A8FF]/40'
                          : 'bg-[#171923] hover:bg-[#1d202d] border-white/[0.06]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <Music className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span className="text-xs font-semibold text-zinc-100 truncate">
                            {sample.fileName}
                          </span>
                          {sample.folderPath && (
                            <span className="text-[9px] px-1.5 rounded bg-zinc-800 text-zinc-400">
                              {sample.folderPath}
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-zinc-400 truncate mt-0.5 pl-5">
                          {info.title} — {info.composer}
                        </div>
                      </div>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded font-bold shrink-0 ${
                          isAdded
                            ? 'bg-[#00A8FF] text-[#090a0f]'
                            : 'bg-zinc-800 text-zinc-300 border border-white/10'
                        }`}
                      >
                        {isAdded ? 'ADDED' : '+ ADD'}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 右カラム: 収録プレイリスト & VFD ミニプレビュー */}
          <div className="flex flex-col min-h-0 overflow-hidden bg-[#101219]">
            <div className="px-4 py-2.5 border-b border-white/[0.06] flex items-center justify-between">
              <span className="text-xs font-bold text-zinc-200 tracking-wide">
                収録プレイリスト ({compiledPlaylist.length} / {QdfPlayerMaxSongs} 曲)
              </span>
              <span className="text-[10px] text-zinc-500">
                起動時は停止状態・SPC/CRで再生開始
              </span>
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-2">
              {compiledPlaylist.length === 0 ? (
                <div className="text-center py-10 text-xs text-zinc-500 font-sans">
                  左のリストまたは「.MML 追加」「新規 MML」から曲を追加してください。
                </div>
              ) : (
                compiledPlaylist.map((item, idx) => (
                  <div
                    key={item.uid}
                    className={`p-2.5 rounded-lg border transition-colors ${
                      item.errorSummary
                        ? 'bg-red-950/25 border-red-500/40'
                        : 'bg-[#171923] border-white/[0.08]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[11px] font-bold px-1.5 py-0.5 rounded bg-[#090b10] text-[#00A8FF] border border-white/10 shrink-0">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-zinc-100 truncate">
                            {item.title}
                          </div>
                          <div className="text-[10px] text-zinc-400 truncate">
                            {item.fileName} • BY {item.composer} • BPM:{item.bpm}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {item.musicData ? (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" />
                            {item.musicData.length.toLocaleString()}B
                          </span>
                        ) : (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 border border-red-500/40 flex items-center gap-1">
                            <AlertCircle className="w-3 h-3" />
                            ERR
                          </span>
                        )}

                        <button
                          onClick={() => handleMove(idx, -1)}
                          disabled={idx === 0}
                          className="p-1 rounded text-zinc-400 hover:text-zinc-100 hover:bg-white/10 disabled:opacity-30 cursor-pointer disabled:cursor-default"
                          title="上へ移動"
                        >
                          <ChevronUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => handleMove(idx, 1)}
                          disabled={idx === compiledPlaylist.length - 1}
                          className="p-1 rounded text-zinc-400 hover:text-zinc-100 hover:bg-white/10 disabled:opacity-30 cursor-pointer disabled:cursor-default"
                          title="下へ移動"
                        >
                          <ChevronDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => handleRemove(item.uid)}
                          className="p-1 rounded text-zinc-400 hover:text-red-400 hover:bg-red-500/10 cursor-pointer"
                          title="リストから削除"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {item.errorSummary && (
                      <div className="mt-1.5 text-[10px] text-red-300 bg-red-950/40 px-2 py-1 rounded border border-red-500/20">
                        {item.errorSummary}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {/* MZ-1500 VFD 画面ミニプレビュー */}
            <div className="p-3 border-t border-white/[0.08] bg-[#0a0c12]">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[10px] text-cyan-400 font-bold flex items-center gap-1.5">
                  <Monitor className="w-3 h-3" />
                  MZ-1500 実機 VFD 画面イメージ (40×25)
                </span>
                <span className="text-[10px] text-zinc-500">
                  操作: [↑↓] 曲選択 [SPC/CR] 再生/停止 [1-9] 即再生 [L] ループ
                </span>
              </div>
              <div className="bg-black border border-cyan-500/30 rounded p-2 text-[10px] leading-tight font-mono overflow-hidden">
                <div className="flex justify-between text-cyan-300">
                  <span>MZ-1500 SOUND IDE PLAYER</span>
                  <span className="text-red-400">(STOPPED)</span>
                </div>
                <div className="text-zinc-100 truncate mt-0.5">
                  <span className="text-cyan-400">TITLE: </span>
                  {(firstSong?.title ?? '---').toUpperCase().slice(0, 24)}
                  <span className="text-amber-300 ml-2">BPM:{firstSong?.bpm ?? 120}</span>
                </div>
                <div className="text-zinc-300 mt-0.5 flex items-center gap-1">
                  <span className="text-cyan-400">P1 C-4</span>
                  <span className="text-emerald-400">███████</span>
                  <span className="text-amber-400">██</span>
                  <span className="text-red-500">█</span>
                  <span className="text-blue-700">·</span>
                  <span className="text-blue-500 mx-1">|</span>
                  <span className="text-fuchsia-400">F1 E-4</span>
                  <span className="text-emerald-400">██████</span>
                  <span className="text-blue-700">·····</span>
                </div>
                <div className="text-cyan-400 mt-0.5 truncate">
                  <span className="bg-blue-700 text-white px-1">
                    ▶ 01. {(firstSong?.title ?? '---').toUpperCase().slice(0, 22)}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* フッター */}
        <div className="px-5 py-3 bg-[#101219] border-t border-white/[0.08] flex items-center justify-between gap-3">
          <div className="text-[11px] font-sans">
            {compiledPlaylist.length === 0 ? (
              <span className="text-amber-400">収録する曲を 1 曲以上選択してください。</span>
            ) : hasCompileError ? (
              <span className="text-red-400">
                コンパイルエラーのある曲が含まれています。修正または除外してください。
              </span>
            ) : isOverCapacity ? (
              <span className="text-red-400">
                合計サイズが RAM 上限 ({QdfPlayerMaxExecutableSize.toLocaleString()} B) を超えています。曲数を減らしてください。
              </span>
            ) : isOverSongCount ? (
              <span className="text-red-400">
                収録曲数が上限 ({QdfPlayerMaxSongs} 曲) を超えています。
              </span>
            ) : (
              <span className="text-zinc-400">
                出力ファイル: <code className="text-zinc-200">{sanitizeDiskTitle(diskTitle)}.qdf</code> (
                {QdfImageSize.toLocaleString()} bytes)
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onClose}
              className="h-8 px-4 rounded-md text-xs font-semibold bg-[#222531] hover:bg-[#2c3040] text-zinc-300 border border-white/10 transition-colors cursor-pointer"
            >
              キャンセル
            </button>
            <button
              onClick={handleExecuteExport}
              disabled={!canExport}
              className="h-8 px-4 rounded-md text-xs font-bold bg-[#00A8FF] hover:bg-[#33b9ff] disabled:bg-zinc-800 disabled:text-zinc-500 text-[#090a0f] flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed shadow-sm"
            >
              <Download className="w-3.5 h-3.5" />
              <span>EXPORT PLAYER (.qdf)</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
