import {
  findDefinitionAt,
  findDefinitionBlocks,
  type MmlDefinitionKind,
} from './mmlContextParser';
import {
  loadFmToneDefinition,
  loadPitchEnvDefinition,
  loadPitchSweepDefinition,
  loadVolEnvDefinition,
} from './mmlDefinitionLoader';
import { resolveOctaveReverse } from '../core/mml/MmlCompiler';
import { parseTrackId } from '../core/mml/TrackId';

/**
 * MML エディタのホバーツールチップ情報。
 * `startColumn` / `endColumn` は Monaco `IRange` 準拠 (1-based、endColumn は排他的)。
 */
export interface MmlHoverInfo {
  readonly startColumn: number;
  readonly endColumn: number;
  readonly markdown: string;
}

const MAX_PREVIEW_VALUES = 10;

function makeHover(start0: number, end0: number, markdown: string): MmlHoverInfo {
  return {
    startColumn: start0 + 1,
    endColumn: end0 + 1,
    markdown,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatValuesPreview(values: readonly number[]): string {
  if (values.length <= MAX_PREVIEW_VALUES) {
    return values.join(', ');
  }
  return `${values.slice(0, MAX_PREVIEW_VALUES).join(', ')}, ... (全${values.length}F)`;
}

/**
 * 指定行のコメント (`/* ... *\/` / `;` / `//` / トラック行上の `/`) を空白でマスクする。
 * 文字列長・列位置はそのまま維持されるため、返却した位置情報を Monaco の列番号へそのまま変換できる。
 */
function maskCommentsPreservingColumns(lines: readonly string[], targetLineIndex: number): string {
  let inBlockComment = false;

  for (let idx = 0; idx <= targetLineIndex; idx++) {
    const line = lines[idx];
    const chars = [...line];
    let i = 0;

    while (i < chars.length) {
      if (inBlockComment) {
        if (chars[i] === '*' && chars[i + 1] === '/') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          inBlockComment = false;
          i += 2;
        } else {
          chars[i] = ' ';
          i++;
        }
        continue;
      }

      if (chars[i] === '/' && chars[i + 1] === '*') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        inBlockComment = true;
        i += 2;
        continue;
      }

      if (chars[i] === ';' || chars[i] === '/') {
        for (let j = i; j < chars.length; j++) {
          chars[j] = ' ';
        }
        break;
      }

      i++;
    }

    if (idx === targetLineIndex) {
      return chars.join('');
    }
  }

  return '';
}

/** ヘッダディレクティブ行 (#TITLE / #COMPOSER / #OCTAVE / #OPM / #FM) のホバーを解決する。 */
function resolveDirectiveHover(maskedLine: string, col0: number, content: string): MmlHoverInfo | null {
  const match = /^[ \t]*(#[A-Za-z]+)/.exec(maskedLine);
  if (!match) return null;

  const directiveStart = maskedLine.indexOf('#');
  const directiveEnd = directiveStart + match[1].length;
  const upper = match[1].toUpperCase();

  if (col0 < directiveStart) return null;

  // 行内の残り部分 (値含む) にカーソルがある場合もディレクティブ説明を出す
  const trimmedEnd = maskedLine.replace(/\s+$/, '').length;
  if (col0 >= trimmedEnd) return null;

  const rangeStart = directiveStart;
  const rangeEnd = col0 < directiveEnd ? directiveEnd : trimmedEnd;

  switch (upper) {
    case '#TITLE':
      return makeHover(rangeStart, rangeEnd, '**`#TITLE`** — 楽曲タイトルを指定します（コンソール・QDF/MP4 出力に反映）');
    case '#COMPOSER':
      return makeHover(rangeStart, rangeEnd, '**`#COMPOSER`** — 作曲者・編曲者名を指定します');
    case '#OCTAVE': {
      const isReverse = resolveOctaveReverse(content);
      const modeName = isReverse ? 'REVERSE' : 'NORMAL';
      const directionLine = isReverse
        ? '上がる: **`<`** ／ 下がる: **`>`** *(NORMAL 指定時は逆)*'
        : '上がる: **`>`** ／ 下がる: **`<`** *(REVERSE 指定時は逆)*';
      return makeHover(
        rangeStart,
        rangeEnd,
        `**\`#OCTAVE\`** — オクターブ増減方向の設定（現在: **${modeName}**）\n\n${directionLine}`,
      );
    }
    case '#OPM':
    case '#FM':
      return makeHover(rangeStart, rangeEnd, '**`#OPM` / `#FM`** — 拡張 FM 音源ボード (YM2151 / `F1〜F8`) の有効・無効を指定します');
    default:
      return null;
  }
}

/** マクロ参照・定義ヘッダ (`@1`, `@FM1`, `@VE1`, `@PE1`, `@EP1`, `@PS1`) のホバー内容を構築する。 */
function describeMacroHover(
  content: string,
  kind: MmlDefinitionKind,
  numStr: string,
  rawToken: string,
  start0: number,
  end0: number,
): MmlHoverInfo {
  if (kind === 'tone') {
    const id = parseInt(numStr, 10);
    const tone = loadFmToneDefinition(content, id);
    if (!tone) {
      return makeHover(
        start0,
        end0,
        `**\`${rawToken}\`** — FM 音色 #${id} *(⚠ この MML 内に未定義)*\n\n\`@${id} = { ... }\` で 46 パラメータを定義すると FM トラックで使用できます`,
      );
    }
    const nameLabel = tone.name ? ` **${tone.name}**` : '';
    const tls = tone.ops.map((op) => op.tl).join('/');
    return makeHover(
      start0,
      end0,
      `**\`${rawToken}\`** — FM 音色 #${id}${nameLabel}\n\n\`ALG:${tone.alg}\` / \`FB:${tone.fb}\` / \`TL:${tls}\` *(FM 専用)*`,
    );
  }

  if (kind === 'volEnv') {
    if (numStr.length === 0) {
      return makeHover(start0, end0, '**`@VE`** — 音量エンベロープを解除して固定音量へ戻します');
    }
    const id = parseInt(numStr, 10);
    const env = loadVolEnvDefinition(content, id);
    if (!env) {
      return makeHover(
        start0,
        end0,
        `**\`${rawToken}\`** — 音量エンベロープ #${id} *(⚠ この MML 内に未定義)*`,
      );
    }
    const nameLabel = env.name ? ` **${env.name}**` : '';
    const markers = [
      env.loopPoint >= 0 ? `ループ:${env.loopPoint}` : null,
      env.releasePoint >= 0 ? `リリース:${env.releasePoint}` : null,
    ]
      .filter(Boolean)
      .join(' / ');
    const meta = markers ? ` (${env.data.length}F / ${markers})` : ` (${env.data.length}F)`;
    return makeHover(
      start0,
      end0,
      `**\`${rawToken}\`** — 音量エンベロープ #${id}${nameLabel}${meta}\n\n\`${formatValuesPreview(env.data)}\` *(PSG / ノイズ用)*`,
    );
  }

  const label = kind === 'pitchSweep' ? 'ピッチスイープ' : 'ピッチエンベロープ';
  const resetCmd = kind === 'pitchSweep' ? '@PS0 / @PS255' : '@PE0 / @PE255';
  if (numStr.length === 0) {
    return makeHover(start0, end0, `**\`${rawToken}\`** — ${label}番号を指定してください（解除: \`${resetCmd}\`）`);
  }
  const id = parseInt(numStr, 10);
  if (id === 0 || id === 255) {
    return makeHover(start0, end0, `**\`${rawToken}\`** — ${label}を解除します`);
  }

  const env =
    kind === 'pitchSweep'
      ? loadPitchSweepDefinition(content, id)
      : loadPitchEnvDefinition(content, id);
  if (!env) {
    return makeHover(
      start0,
      end0,
      `**\`${rawToken}\`** — ${label} #${id} *(⚠ この MML 内に未定義)*`,
    );
  }
  const nameLabel = env.name ? ` **${env.name}**` : '';
  const loopLabel = env.loopPoint >= 0 ? ` / ループ:${env.loopPoint}` : '';
  return makeHover(
    start0,
    end0,
    `**\`${rawToken}\`** — ${label} #${id}${nameLabel} (${env.data.length}F${loopLabel})\n\n\`${formatValuesPreview(env.data)}\``,
  );
}

/** マクロ定義ブロック内部 (`{ ... }`) の記号・繰り返し記法のホバーを解決する。 */
function resolveMacroBodyHover(
  maskedLine: string,
  col0: number,
  kind: MmlDefinitionKind,
): MmlHoverInfo | null {
  const ch = maskedLine[col0];
  if (ch === '|') {
    return makeHover(col0, col0 + 1, '**`|`** — ループ復帰位置（末尾到達後にこのステップへ戻ります）');
  }
  if (ch === '>' && kind === 'volEnv') {
    return makeHover(col0, col0 + 1, '**`>`** — リリース開始位置（ノート OFF / 休符後に再生する余韻）');
  }

  // `0x8` / `-10×3` のような繰り返し記法 (単なる数値には出さない)
  const repeatRegex = /([+-]?\d+)[x×](\d+)/gi;
  for (const match of maskedLine.matchAll(repeatRegex)) {
    const start0 = match.index ?? 0;
    const end0 = start0 + match[0].length;
    if (col0 >= start0 && col0 < end0) {
      const value = parseInt(match[1], 10);
      const count = parseInt(match[2], 10);
      return makeHover(
        start0,
        end0,
        `**\`${match[0]}\`** — 値 \`${value}\` を **${count} フレーム** 連続（1/60 秒 × ${count}）`,
      );
    }
  }

  return null;
}

/** トラック識別子 (`P1〜P6` / `N1〜N2` / `B1` / `F1〜F8` / `W1〜W99`) の説明を返す。 */
function describeTrackHover(token: string, start0: number, end0: number): MmlHoverInfo {
  const upper = token.toUpperCase();
  if (/^W\d+$/.test(upper)) {
    return makeHover(
      start0,
      end0,
      `**\`${upper}\`** — 作業用トラック（実機バイナリ出力・再生時は自動スキップ / TRANSFORM で実機へ配分可）`,
    );
  }
  if (/^P[1-3]$/.test(upper)) {
    const extra = upper === 'P3' ? ' / `@IN` ノイズ統合対応' : '';
    return makeHover(start0, end0, `**\`${upper}\`** — DCSG1 矩形波チャンネル（実機配線: **左**${extra}）`);
  }
  if (/^P[4-6]$/.test(upper)) {
    const extra = upper === 'P6' ? ' / `@IN` ノイズ統合対応' : '';
    return makeHover(start0, end0, `**\`${upper}\`** — DCSG2 矩形波チャンネル（実機配線: **右**${extra}）`);
  }
  if (upper === 'N1' || upper === 'N2') {
    const side = upper === 'N1' ? '左 (DCSG1)' : '右 (DCSG2)';
    return makeHover(
      start0,
      end0,
      `**\`${upper}\`** — DCSG ノイズチャンネル（${side} / \`@WN\` で波形・\`v\` で音量指定）`,
    );
  }
  if (upper === 'B1') {
    return makeHover(
      start0,
      end0,
      '**`B1`** — BEEP 8253 PIT 1bit 矩形波（中央出力 / **音量 `v`・`@VE` 不可**）',
    );
  }
  return makeHover(
    start0,
    end0,
    `**\`${upper}\`** — YM2151 (OPM) FM 音源トラック（4OP FM / **\`#OPM ON\`** が必要）`,
  );
}

/** 行頭のトラック指定列を検出し、ホバー該当時はツールチップ、それ以外は本体開始位置を返す。 */
function scanLeadingTrackSpec(
  maskedLine: string,
  col0: number,
): { hover: MmlHoverInfo | null; contentStart: number } {
  const trimmedMatch = /^(\s*)W\d+\b/i.exec(maskedLine);
  if (trimmedMatch) {
    const start0 = trimmedMatch[1].length;
    const token = maskedLine.slice(start0).match(/^W\d+/i)![0];
    const end0 = start0 + token.length;
    if (col0 >= start0 && col0 < end0) {
      return { hover: describeTrackHover(token, start0, end0), contentStart: end0 };
    }
    return { hover: null, contentStart: end0 };
  }

  let pos = 0;
  let hasTrack = false;
  while (pos < maskedLine.length) {
    const ch = maskedLine[pos];
    if (/\s/.test(ch)) {
      if (hasTrack) {
        return { hover: null, contentStart: pos + 1 };
      }
      pos++;
      continue;
    }

    if (
      (ch === 'P' || ch === 'N' || ch === 'B' || ch === 'F') &&
      pos + 1 < maskedLine.length &&
      maskedLine[pos + 1] >= '0' &&
      maskedLine[pos + 1] <= '9'
    ) {
      const token = maskedLine.slice(pos, pos + 2);
      if (parseTrackId(token) === null) break;
      hasTrack = true;
      if (col0 >= pos && col0 < pos + 2) {
        return { hover: describeTrackHover(token, pos, pos + 2), contentStart: pos + 2 };
      }
      pos += 2;
      continue;
    }

    if (ch === ',') {
      pos++;
      continue;
    }
    break;
  }

  return { hover: null, contentStart: hasTrack ? pos : 0 };
}

/** `@` で始まるコマンド（マクロ呼び出し・`@v`/`@WN`/`@IN`/`@t`/`@q`）を走査して返す。 */
function matchAtCommand(
  line: string,
  start0: number,
  content: string,
): { end0: number; markdown: string | null } {
  const rest = line.slice(start0 + 1);

  const macroPatterns: ReadonlyArray<{
    regex: RegExp;
    kind: MmlDefinitionKind;
  }> = [
    { regex: /^(?:EP|PE)(\d*)/i, kind: 'pitchEnv' },
    { regex: /^PS(\d*)/i, kind: 'pitchSweep' },
    { regex: /^VE(\d*)/i, kind: 'volEnv' },
    { regex: /^FM(\d+)/i, kind: 'tone' },
  ];

  for (const { regex, kind } of macroPatterns) {
    const m = regex.exec(rest);
    if (m) {
      const end0 = start0 + 1 + m[0].length;
      const raw = line.slice(start0, end0);
      return {
        end0,
        markdown: describeMacroHover(content, kind, m[1], raw, start0, end0).markdown,
      };
    }
  }

  const swMatch = /^SW(\d*)/i.exec(rest);
  if (swMatch) {
    const end0 = start0 + 1 + swMatch[0].length;
    return {
      end0,
      markdown: '**`@SW`** — 廃止された旧コマンドです（代わりに **`@PS`** を使用してください）',
    };
  }

  const fvMatch = /^v(\d+)/i.exec(rest);
  if (fvMatch) {
    const end0 = start0 + 1 + fvMatch[0].length;
    const vol = parseInt(fvMatch[1], 10);
    const clamped = clamp(vol, 0, 127);
    const offset = 127 - clamped;
    return {
      end0,
      markdown: `**\`@v${vol}\`** — FM 専用高分解能音量 (0〜127 / 音色 TL へ **+${offset}** 加算)`,
    };
  }

  const wnMatch = /^wn(\d+)/i.exec(rest);
  if (wnMatch) {
    const end0 = start0 + 1 + wnMatch[0].length;
    const mode = parseInt(wnMatch[1], 10);
    const desc =
      mode === 0
        ? '周期ノイズ（金属音・パルス風）'
        : mode === 1
          ? 'ホワイトノイズ（スネア・爆発音・標準）'
          : '0 (周期) または 1 (ホワイト) を指定';
    return { end0, markdown: `**\`@WN${mode}\`** — ノイズ波形選択: ${desc}` };
  }

  const inMatch = /^in(\d+)/i.exec(rest);
  if (inMatch) {
    const end0 = start0 + 1 + inMatch[0].length;
    const mode = parseInt(inMatch[1], 10);
    const desc =
      mode === 0
        ? 'ノイズ統合を解除（通常の矩形波へ戻す）'
        : mode === 1
          ? '周期ノイズ連動（トーン 3 の音程でノイズを駆動）'
          : mode === 2
            ? 'ホワイトノイズ連動（トーン 3 の音程でノイズを駆動）'
            : '0 (解除) / 1 (周期) / 2 (ホワイト) を指定';
    return { end0, markdown: `**\`@IN${mode}\`** — トーン 3 (` + '`P3` / `P6`' + `) ノイズ統合: ${desc}` };
  }

  const ftMatch = /^t(\d+),(\d+)/i.exec(rest);
  if (ftMatch) {
    const end0 = start0 + 1 + ftMatch[0].length;
    const denom = parseInt(ftMatch[1], 10);
    const frames = parseInt(ftMatch[2], 10);
    const quarter = denom > 0 ? Math.round((frames * 4) / denom) : 0;
    const bpmText = quarter > 0 ? `（≒ ${Math.round(3600 / quarter)} BPM）` : '';
    return {
      end0,
      markdown: `**\`@t${denom},${frames}\`** — フレーム精度テンポ: ${denom}分音符 = **${frames}F**${bpmText}`,
    };
  }

  const fqMatch = /^q(\d+)/i.exec(rest);
  if (fqMatch) {
    const end0 = start0 + 1 + fqMatch[0].length;
    const frames = parseInt(fqMatch[1], 10);
    return {
      end0,
      markdown: `**\`@q${frames}\`** — フレーム単位ゲートカット（発音末尾 **${frames}F** を強制消音）`,
    };
  }

  const toneMatch = /^(\d+)/.exec(rest);
  if (toneMatch) {
    const end0 = start0 + 1 + toneMatch[0].length;
    const raw = line.slice(start0, end0);
    return {
      end0,
      markdown: describeMacroHover(content, 'tone', toneMatch[1], raw, start0, end0).markdown,
    };
  }

  return { end0: start0 + 1, markdown: null };
}

/** トラック本体（音符・休符・記号はスキップし、コマンドのみホバー表示）を走査する。 */
function resolveTrackBodyHover(
  maskedLine: string,
  contentStart: number,
  col0: number,
  content: string,
): MmlHoverInfo | null {
  let i = contentStart;
  while (i < maskedLine.length) {
    const c = maskedLine[i];

    // 空白・区切り・音符・休符・相対オクターブ・フロー記号はホバー非表示（うるささ防止）
    if (/\s|[,^{}<>[]/.test(c)) {
      i++;
      continue;
    }

    if (c === ']') {
      const m = /^\]\d*/.exec(maskedLine.slice(i));
      i += m ? m[0].length : 1;
      continue;
    }

    if (c === 'r') {
      const m = /^r\d*\.*/.exec(maskedLine.slice(i));
      const end0 = i + (m ? m[0].length : 1);
      if (col0 >= i && col0 < end0) return null;
      i = end0;
      continue;
    }

    if (c >= 'a' && c <= 'g') {
      const m = /^[a-g][+#-]?\d*\.*/.exec(maskedLine.slice(i));
      const end0 = i + (m ? m[0].length : 1);
      if (col0 >= i && col0 < end0) return null;
      i = end0;
      continue;
    }

    if (c === 'L') {
      if (col0 === i) {
        return makeHover(i, i + 1, '**`L`** — 永久ループ復帰点（曲終端でこの位置へ戻ります）');
      }
      i++;
      continue;
    }

    if (c === '@') {
      const { end0, markdown } = matchAtCommand(maskedLine, i, content);
      if (col0 >= i && col0 < end0) {
        return markdown ? makeHover(i, end0, markdown) : null;
      }
      i = end0;
      continue;
    }

    const rest = maskedLine.slice(i);
    let end0 = i + 1;
    let markdown: string | null = null;

    if (c === 'o') {
      const m = /^o(\d+)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const oct = parseInt(m[1], 10);
        markdown = `**\`o${oct}\`** — オクターブ絶対指定（0〜10 / 標準 \`o4\` = C4 周辺）`;
      }
    } else if (c === 'l') {
      const m = /^l(\d+)(\.*)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const len = parseInt(m[1], 10);
        const dots = m[2];
        markdown = `**\`l${len}${dots}\`** — デフォルト音長（省略時は **${len}分音符**${dots ? '・付点付き' : ''}）`;
      }
    } else if (c === 't') {
      const m = /^t(\d+)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const bpm = parseInt(m[1], 10);
        const qf = Math.max(1, Math.round(3600 / clamp(bpm, 30, 255)));
        markdown = `**\`t${bpm}\`** — テンポ **${bpm} BPM**（四分音符 ≒ ${qf} フレーム）`;
      }
    } else if (c === 'v') {
      const m = /^v(\d+)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const vol = parseInt(m[1], 10);
        markdown = `**\`v${vol}\`** — 音量 **${vol} / 15** *(PSG / ノイズ / FM 用。BEEP では無効)*`;
      }
    } else if (c === 'q') {
      const m = /^q(\d+)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const q = parseInt(m[1], 10);
        const note = q === 8 ? 'スラー・隙間なし' : `ゲート比率 ${q}/8`;
        markdown = `**\`q${q}\`** — クオンタイズ（${note}）`;
      }
    } else if (c === 'K') {
      const m = /^K([+-]?\d+)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const shift = parseInt(m[1], 10);
        const desc = shift === 0 ? '移調をリセット' : `後続の音程を **${shift > 0 ? `+${shift}` : shift} 半音** シフト`;
        markdown = `**\`${m[0]}\`** — キー移調（${desc}）`;
      }
    } else if (c === 'D') {
      const m = /^D([+-]?\d+)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const detune = parseInt(m[1], 10);
        const desc = detune === 0 ? 'ディチューン解除' : `ピッチ微調整オフセット **${detune > 0 ? `+${detune}` : detune}**`;
        markdown = `**\`${m[0]}\`** — ディチューン（${desc}）`;
      }
    } else if (c === 'p') {
      const m = /^p(\d+)/.exec(rest);
      if (m) {
        end0 = i + m[0].length;
        const pan = parseInt(m[1], 10);
        const panLabel =
          pan === 0 ? '無出力' : pan === 1 ? '左 (L)' : pan === 2 ? '右 (R)' : pan === 3 ? '中央 (L+R)' : '0〜3 を指定';
        markdown = `**\`p${pan}\`** — FM ステレオ定位: **${panLabel}** *(FM 専用)*`;
      }
    }

    if (col0 >= i && col0 < end0) {
      return markdown ? makeHover(i, end0, markdown) : null;
    }
    i = end0;
  }

  return null;
}

/**
 * MML ソース上の指定位置 (1-based lineNumber / column) に対するコマンドホバーを解決する。
 * 音符・休符・コメント・空白・カンマ等では null を返し、コマンド / マクロ / トラックのみ表示する。
 */
export function resolveMmlHover(
  content: string,
  lineNumber: number,
  column: number,
): MmlHoverInfo | null {
  const lines = content.split(/\r?\n/);
  if (lineNumber < 1 || lineNumber > lines.length) return null;

  const col0 = column - 1;
  const rawLine = lines[lineNumber - 1];
  if (col0 < 0 || col0 >= rawLine.length) return null;

  const maskedLine = maskCommentsPreservingColumns(lines, lineNumber - 1);
  if (col0 >= maskedLine.length || /\s/.test(maskedLine[col0])) return null;

  // 1) ヘッダディレクティブ (#TITLE, #OPM 等)
  const directiveHover = resolveDirectiveHover(maskedLine, col0, content);
  if (directiveHover) return directiveHover;

  // 2) マクロ定義ブロック (ヘッダ行 or 本体 { ... })
  const defBlock = findDefinitionAt(findDefinitionBlocks(content), lineNumber);
  if (defBlock) {
    const braceIdx = maskedLine.indexOf('{');
    const isHeaderRegion = lineNumber === defBlock.startLine && (braceIdx < 0 || col0 < braceIdx);
    if (isHeaderRegion) {
      const headerMatch = /^(\s*)(@(?:FM|VE|PE|EP|PS)?\d+)/i.exec(maskedLine);
      if (headerMatch) {
        const start0 = headerMatch[1].length;
        const end0 = start0 + headerMatch[2].length;
        if (col0 >= start0 && col0 < end0) {
          const numMatch = /(\d+)$/.exec(headerMatch[2]);
          return describeMacroHover(
            content,
            defBlock.kind,
            numMatch ? numMatch[1] : '',
            headerMatch[2],
            start0,
            end0,
          );
        }
      }
      return null;
    }

    return resolveMacroBodyHover(maskedLine, col0, defBlock.kind);
  }

  // 3) トラック指定子 (P1〜F8 / W1〜W99)
  const { hover: trackHover, contentStart } = scanLeadingTrackSpec(maskedLine, col0);
  if (trackHover) return trackHover;

  // 4) トラック本体コマンド
  return resolveTrackBodyHover(maskedLine, contentStart, col0, content);
}
