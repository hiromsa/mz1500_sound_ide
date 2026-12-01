import { useMemo, useState } from 'react';
import { BookOpen, Search, X, Copy, Check, Keyboard, Cpu, Terminal, Sparkles } from 'lucide-react';
import {
  MANUAL_CATEGORIES,
  MANUAL_EXAMPLES,
  MANUAL_MACROS,
  MANUAL_QUICKSTART_STEPS,
  MANUAL_SHORTCUTS,
  MANUAL_TRACKS,
  filterManualCommandGroups,
  type ManualCategoryId,
} from '../data/helpManualData';

interface CodeCopyBlockProps {
  code: string;
}

function CodeCopyBlock({ code }: CodeCopyBlockProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="relative rounded border border-white/[0.08] bg-[#090a0f] overflow-hidden group">
      <button
        type="button"
        onClick={handleCopy}
        className="absolute top-1.5 right-1.5 h-5 px-2 rounded bg-zinc-800/90 hover:bg-zinc-700 text-zinc-300 hover:text-white border border-white/10 text-[10px] flex items-center gap-1 cursor-pointer transition-colors"
        title="サンプルコードをクリップボードへコピー"
      >
        {copied ? (
          <>
            <Check className="w-2.5 h-2.5 text-emerald-400" />
            <span className="text-emerald-300">コピー済</span>
          </>
        ) : (
          <>
            <Copy className="w-2.5 h-2.5 text-zinc-400" />
            <span>コピー</span>
          </>
        )}
      </button>
      <pre className="p-2.5 pr-20 text-[11px] font-mono text-cyan-200 overflow-x-auto leading-relaxed select-text whitespace-pre">
        {code}
      </pre>
    </div>
  );
}

/**
 * 右ペイン「マニュアル」タブ。
 * IDE の基本的な使い方、ショートカット、トラック一覧、MML コマンドリファレンス、
 * マクロ定義例、そのまま動くサンプルコードを検索付きで分かりやすく提供する。
 */
export function HelpManualPanel() {
  const [activeCategory, setActiveCategory] = useState<ManualCategoryId>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredCommandGroups = useMemo(
    () => filterManualCommandGroups(searchQuery),
    [searchQuery],
  );

  const filteredQuickstart = useMemo(() => {
    if (!normalizedQuery) return MANUAL_QUICKSTART_STEPS;
    return MANUAL_QUICKSTART_STEPS.filter((item) =>
      `${item.title} ${item.detail}`.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const filteredShortcuts = useMemo(() => {
    if (!normalizedQuery) return MANUAL_SHORTCUTS;
    return MANUAL_SHORTCUTS.filter((item) =>
      `${item.keys} ${item.action} ${item.detail}`.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const filteredTracks = useMemo(() => {
    if (!normalizedQuery) return MANUAL_TRACKS;
    return MANUAL_TRACKS.filter((item) =>
      `${item.track} ${item.chip} ${item.features}`.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const filteredMacros = useMemo(() => {
    if (!normalizedQuery) return MANUAL_MACROS;
    return MANUAL_MACROS.filter((item) =>
      `${item.title} ${item.badge} ${item.summary} ${item.points.join(' ')} ${item.example}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const filteredExamples = useMemo(() => {
    if (!normalizedQuery) return MANUAL_EXAMPLES;
    return MANUAL_EXAMPLES.filter((item) =>
      `${item.title} ${item.description} ${item.code}`.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const showSection = (id: Exclude<ManualCategoryId, 'all'>): boolean =>
    activeCategory === 'all' || activeCategory === id || normalizedQuery.length > 0;

  const hasAnyResult =
    filteredQuickstart.length > 0 ||
    filteredShortcuts.length > 0 ||
    filteredTracks.length > 0 ||
    filteredCommandGroups.length > 0 ||
    filteredMacros.length > 0 ||
    filteredExamples.length > 0;

  return (
    <div className="flex flex-col h-full bg-[#090a0f] p-3.5 overflow-y-auto font-mono text-xs text-zinc-300 gap-3 select-none">
      {/* 1. Bento Card: ヘッダー + 検索バー + カテゴリタブ */}
      <div className="flex flex-col gap-2.5 bg-[#12131a] p-3 rounded-lg border border-white/[0.08] shrink-0 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <BookOpen className="w-4 h-4 text-[#00A8FF]" />
            <h2 className="text-xs font-semibold text-zinc-200 tracking-wide">
              使い方 & MML リファレンス
            </h2>
            <span className="text-[10px] text-zinc-400 px-2 py-0.5 rounded bg-zinc-800/80 border border-white/10 font-medium">
              MZ-1500 サウンド開発ガイド
            </span>
          </div>

          {/* キーワード検索ボックス */}
          <div className="relative flex items-center w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="コマンド・用語を検索 (例: @VE, @IN, q8)"
              className="h-6.5 w-full pl-8 pr-7 text-[11px] bg-zinc-900 border border-white/10 rounded text-zinc-100 focus:border-[#00A8FF] focus:outline-none placeholder:text-zinc-600"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-1.5 text-zinc-500 hover:text-zinc-200 p-0.5 rounded cursor-pointer"
                title="検索をクリア"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {/* カテゴリ切替ピル */}
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-white/[0.06]">
          <span className="text-[10px] text-zinc-500 mr-1">項目:</span>
          {MANUAL_CATEGORIES.map((cat) => {
            const isActive = activeCategory === cat.id && !normalizedQuery;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => {
                  setActiveCategory(cat.id);
                  if (normalizedQuery) setSearchQuery('');
                }}
                className={`h-5 px-2.5 rounded text-[10px] font-medium border transition-colors cursor-pointer ${
                  isActive
                    ? 'bg-cyan-950 text-cyan-300 border-cyan-400/60 font-bold'
                    : 'bg-zinc-900/70 hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 border-white/[0.06]'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
          {normalizedQuery && (
            <span className="ml-auto text-[10px] text-cyan-300">
              「{searchQuery}」の検索結果を全項目から表示中
            </span>
          )}
        </div>
      </div>

      {!hasAnyResult && (
        <div className="bg-[#12131a] p-6 rounded-lg border border-white/[0.08] text-center text-zinc-500">
          「{searchQuery}」に一致する項目が見つかりませんでした。別のキーワード（例: <code className="text-cyan-300">@VE</code>, <code className="text-cyan-300">@IN</code>, <code className="text-cyan-300">#OCTAVE</code>）をお試しください。
        </div>
      )}

      {/* 2. 使い方・操作 & ショートカット */}
      {showSection('quickstart') && (filteredQuickstart.length > 0 || filteredShortcuts.length > 0) && (
        <div className="bg-[#12131a] p-3.5 rounded-lg border border-white/[0.08] flex flex-col gap-3">
          <div className="flex items-center gap-2 border-b border-white/[0.06] pb-2">
            <Keyboard className="w-3.5 h-3.5 text-[#00A8FF]" />
            <h3 className="text-xs font-bold text-zinc-100">基本的な使い方 & ショートカット</h3>
          </div>

          {filteredQuickstart.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {filteredQuickstart.map((item) => (
                <div
                  key={item.step}
                  className="p-2.5 rounded bg-[#1a1c24] border border-white/[0.06] flex flex-col gap-1"
                >
                  <div className="flex items-center gap-2 text-[11px] font-bold text-cyan-300">
                    <span className="w-4 h-4 rounded-full bg-cyan-500/20 border border-cyan-500/40 flex items-center justify-center text-[10px]">
                      {item.step}
                    </span>
                    <span className="text-zinc-100">{item.title}</span>
                  </div>
                  <p className="text-[10.5px] text-zinc-400 leading-relaxed font-sans select-text">
                    {item.detail}
                  </p>
                </div>
              ))}
            </div>
          )}

          {filteredShortcuts.length > 0 && (
            <div className="flex flex-col gap-1.5 pt-1">
              <div className="text-[10px] font-semibold text-zinc-400">主なショートカット・便利操作</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {filteredShortcuts.map((s) => (
                  <div
                    key={s.keys}
                    className="px-2.5 py-1.5 rounded bg-[#0c0d12] border border-white/[0.05] flex flex-col gap-0.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-bold text-cyan-300">{s.keys}</span>
                      <span className="text-[10px] font-semibold text-zinc-200">{s.action}</span>
                    </div>
                    <span className="text-[10px] text-zinc-500 font-sans select-text">{s.detail}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 3. トラック・音源チップ構成 */}
      {showSection('tracks') && filteredTracks.length > 0 && (
        <div className="bg-[#12131a] p-3.5 rounded-lg border border-white/[0.08] flex flex-col gap-2.5">
          <div className="flex items-center gap-2 border-b border-white/[0.06] pb-2">
            <Cpu className="w-3.5 h-3.5 text-[#00A8FF]" />
            <h3 className="text-xs font-bold text-zinc-100">トラック名 & 音源チップ一覧（標準 9ch / 拡張 17ch）</h3>
          </div>

          <div className="flex flex-col gap-1.5">
            {filteredTracks.map((t) => (
              <div
                key={t.track}
                className="p-2.5 rounded bg-[#1a1c24] border border-white/[0.06] flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="flex items-center gap-2 shrink-0">
                  <span className="px-2 py-0.5 rounded bg-cyan-950/70 text-cyan-300 border border-cyan-500/40 font-bold text-[11px]">
                    {t.track}
                  </span>
                  <span className="text-[10.5px] font-semibold text-zinc-200">{t.chip}</span>
                  <span className="text-[9px] px-1.5 py-0.2 rounded bg-zinc-800 text-zinc-400 border border-white/10">
                    {t.channels}
                  </span>
                </div>
                <p className="text-[10.5px] text-zinc-400 font-sans leading-relaxed sm:text-right select-text">
                  {t.features}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 4. MML コマンドリファレンス */}
      {showSection('commands') && filteredCommandGroups.length > 0 && (
        <div className="bg-[#12131a] p-3.5 rounded-lg border border-white/[0.08] flex flex-col gap-3">
          <div className="flex items-center gap-2 border-b border-white/[0.06] pb-2">
            <Terminal className="w-3.5 h-3.5 text-[#00A8FF]" />
            <h3 className="text-xs font-bold text-zinc-100">MML コマンドリファレンス</h3>
          </div>

          <div className="flex flex-col gap-3.5">
            {filteredCommandGroups.map((group) => (
              <div key={group.id} className="flex flex-col gap-1.5">
                <div className="text-[11px] font-bold text-cyan-300/90 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#00A8FF]" />
                  <span>{group.title}</span>
                </div>

                <div className="grid grid-cols-1 gap-1.5">
                  {group.entries.map((entry) => (
                    <div
                      key={entry.command}
                      className="p-2.5 rounded bg-[#181a22] border border-white/[0.06] flex flex-col gap-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <code className="px-1.5 py-0.5 rounded bg-cyan-950/70 text-cyan-300 border border-cyan-500/35 font-bold text-[11px]">
                            {entry.command}
                          </code>
                          <span className="text-[11px] font-semibold text-zinc-100">{entry.name}</span>
                          <code className="text-[10px] text-zinc-400 bg-zinc-900 px-1.5 py-0.5 rounded border border-white/[0.06]">
                            {entry.syntax}
                          </code>
                        </div>
                        <span className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800/90 text-zinc-400 border border-white/10">
                          対象: {entry.target}
                        </span>
                      </div>

                      <p className="text-[10.5px] text-zinc-400 font-sans leading-relaxed select-text">
                        {entry.summary}
                      </p>

                      {entry.example && (
                        <div className="mt-0.5 px-2 py-1 rounded bg-[#090a0f] border border-white/[0.05] text-[10.5px] text-emerald-300 font-mono select-text">
                          <span className="text-zinc-500 mr-1.5">例:</span>
                          {entry.example}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5. マクロ定義書式 (@VE / @PE / @PS / FM) */}
      {showSection('macros') && filteredMacros.length > 0 && (
        <div className="bg-[#12131a] p-3.5 rounded-lg border border-white/[0.08] flex flex-col gap-3">
          <div className="flex items-center gap-2 border-b border-white/[0.06] pb-2">
            <Sparkles className="w-3.5 h-3.5 text-[#00A8FF]" />
            <h3 className="text-xs font-bold text-zinc-100">エンベロープ & FM音色 マクロ書式</h3>
          </div>

          <div className="flex flex-col gap-3">
            {filteredMacros.map((macro) => (
              <div
                key={macro.id}
                className="p-3 rounded bg-[#181a22] border border-white/[0.06] flex flex-col gap-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-zinc-100">{macro.title}</span>
                  <span className="text-[9px] px-2 py-0.5 rounded bg-cyan-950/60 text-cyan-300 border border-cyan-500/30">
                    {macro.badge}
                  </span>
                </div>
                <p className="text-[10.5px] text-zinc-300 font-sans leading-relaxed select-text">
                  {macro.summary}
                </p>
                <ul className="list-disc list-inside space-y-0.5 text-[10px] text-zinc-400 font-sans select-text">
                  {macro.points.map((pt, i) => (
                    <li key={i}>{pt}</li>
                  ))}
                </ul>
                <CodeCopyBlock code={macro.example} />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 6. そのまま動く実例サンプル */}
      {showSection('examples') && filteredExamples.length > 0 && (
        <div className="bg-[#12131a] p-3.5 rounded-lg border border-white/[0.08] flex flex-col gap-3">
          <div className="flex items-center justify-between border-b border-white/[0.06] pb-2">
            <div className="flex items-center gap-2">
              <BookOpen className="w-3.5 h-3.5 text-[#00A8FF]" />
              <h3 className="text-xs font-bold text-zinc-100">そのまま動かせる MML サンプル集</h3>
            </div>
            <span className="text-[10px] text-zinc-500">右上の「コピー」で新規ファイルへ貼付け可能</span>
          </div>

          <div className="flex flex-col gap-3">
            {filteredExamples.map((ex) => (
              <div
                key={ex.id}
                className="p-3 rounded bg-[#181a22] border border-white/[0.06] flex flex-col gap-2"
              >
                <div className="text-[11px] font-bold text-cyan-300">{ex.title}</div>
                <p className="text-[10.5px] text-zinc-400 font-sans select-text">{ex.description}</p>
                <CodeCopyBlock code={ex.code} />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
