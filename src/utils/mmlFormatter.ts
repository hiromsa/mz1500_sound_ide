/**
 * MZ-1500 MML エディタ用の純粋なコード整形・コメント操作ユーティリティ。
 *
 * - UI (React / Monaco) に依存しない純粋関数として分離し、単体テストを容易にする。
 * - `formatMmlDocument` / `formatMmlSelection`:
 *   コンパイル意味論（音程・音長・オクターブ・トラック指定・マクロ数値・コメント）を一切変えずに
 *   インデント、スペース、FM 音色パラメータ列の桁揃え、連続空行を整理する。
 * - `applyMmlLineComment`:
 *   MML 標準の行コメント `; ` の追加（コメントアウト）・解除・トグルを行う。
 */

export interface EditorLineSelection {
  readonly startLineNumber: number;
  readonly startColumn: number;
  readonly endLineNumber: number;
  readonly endColumn: number;
}

export interface LineRange1Based {
  readonly startLine: number;
  readonly endLine: number;
}

export type CommentActionMode = 'comment' | 'uncomment' | 'toggle';

/**
 * 選択範囲から操作対象の 1-based 行範囲を解決する。
 * - 選択なし: カーソル行のみ
 * - 複数行選択で終端が次行の先頭列 (column === 1) の場合は、終端の空行を含めない (VS Code 準拠)
 */
export function resolveTargetLineRange(selection: EditorLineSelection): LineRange1Based {
  const startLine = Math.max(1, selection.startLineNumber);
  const endLine = Math.max(startLine, selection.endLineNumber);

  const isEmpty =
    selection.startLineNumber === selection.endLineNumber &&
    selection.startColumn === selection.endColumn;
  if (isEmpty) {
    return { startLine, endLine: startLine };
  }

  if (endLine > startLine && selection.endColumn <= 1) {
    return { startLine, endLine: endLine - 1 };
  }

  return { startLine, endLine };
}

/** 行配列の指定 1-based 行範囲に対してコメントアウト / コメント解除 / トグルを実行する */
export function applyMmlLineCommentToLines(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  mode: CommentActionMode,
): string[] {
  if (lines.length === 0) return [];
  const clampedStart = Math.max(1, Math.min(startLine, lines.length));
  const clampedEnd = Math.max(clampedStart, Math.min(endLine, lines.length));

  const startIdx = clampedStart - 1;
  const endIdx = clampedEnd - 1;
  const slice = lines.slice(startIdx, endIdx + 1);

  const effectiveMode: 'comment' | 'uncomment' = (() => {
    if (mode !== 'toggle') return mode;
    const nonEmpty = slice.filter((line) => line.trim().length > 0);
    if (nonEmpty.length === 0) {
      return slice.every((line) => /^[ \t]*(?:;|\/(?!\*))/.test(line))
        ? 'uncomment'
        : 'comment';
    }
    return nonEmpty.every((line) => /^[ \t]*(?:;|\/(?!\*))/.test(line))
      ? 'uncomment'
      : 'comment';
  })();

  const updatedSlice =
    effectiveMode === 'comment'
      ? commentOutLineSlice(slice)
      : uncommentLineSlice(slice);

  return [
    ...lines.slice(0, startIdx),
    ...updatedSlice,
    ...lines.slice(endIdx + 1),
  ];
}

/** テキスト全体の指定行範囲に対してコメントアウト / コメント解除 / トグルを実行する */
export function applyMmlLineComment(
  source: string,
  startLine: number,
  endLine: number,
  mode: CommentActionMode,
): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  return applyMmlLineCommentToLines(lines, startLine, endLine, mode).join(eol);
}

function commentOutLineSlice(slice: readonly string[]): string[] {
  const nonEmpty = slice.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) {
    return slice.map((line) => {
      const indentMatch = /^[ \t]*/.exec(line);
      const indentLen = indentMatch ? indentMatch[0].length : 0;
      return `${line.slice(0, indentLen)}; ${line.slice(indentLen)}`;
    });
  }

  const minIndent = Math.min(
    ...nonEmpty.map((line) => (/^[ \t]*/.exec(line)?.[0].length ?? 0)),
  );

  return slice.map((line) => {
    if (line.trim().length === 0) return line;
    return `${line.slice(0, minIndent)}; ${line.slice(minIndent)}`;
  });
}

function uncommentLineSlice(slice: readonly string[]): string[] {
  return slice.map((line) => {
    const semiMatch = /^([ \t]*); ?(.*)$/.exec(line);
    if (semiMatch) {
      return `${semiMatch[1]}${semiMatch[2]}`;
    }
    // MML の単一行スラッシュコメント (/* ... */ は対象外)
    const slashMatch = /^([ \t]*)\/(?!\*) ?(.*)$/.exec(line);
    if (slashMatch) {
      return `${slashMatch[1]}${slashMatch[2]}`;
    }
    return line;
  });
}

// ──────────────────────────────────────────────────────────────────────────────
// MML フォーマッター
// ──────────────────────────────────────────────────────────────────────────────

const TRACK_PREFIX_REGEX =
  /^(?:(?:P[1-6]|N[1-2]|B1|F[1-8]|W\d+)(?:,?(?:P[1-6]|N[1-2]|B1|F[1-8]|W\d+))*)(?=\s|$)/;

const MACRO_HEADER_REGEX = /^@((?:VE|EP|PE|PS|FM)?\d+)[ \t]*=[ \t]*\{(.*)$/i;

const DIRECTIVE_REGEX = /^(#[A-Za-z]+)(?:[ \t]+(.*))?$/;

const COMMENT_LINE_REGEX = /^(?:;|\/(?!\*)|\/\*)/;

/**
 * MML ソース全体をフォーマットする。
 */
export function formatMmlDocument(source: string): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = /(?:\r?\n)$/.test(source);
  const rawLines = source.split(/\r?\n/);

  // 末尾改行由来の最終空要素は一時的に除外して再付加する
  const contentLines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
  const formattedLines = formatAllLinesWithContext(contentLines);
  const collapsed = collapseConsecutiveBlankLines(formattedLines);

  const result = collapsed.join(eol);
  return hasTrailingNewline ? `${result}${eol}` : result;
}

/**
 * MML ソースの指定 1-based 行範囲 (`startLine..endLine`) のみをフォーマットする。
 * 文書全体のマクロ定義ブロック状態を文脈として考慮しつつ、指定行範囲外は変更しない。
 */
export function formatMmlSelectionLines(
  lines: readonly string[],
  startLine: number,
  endLine: number,
): string[] {
  if (lines.length === 0) return [];
  const clampedStart = Math.max(1, Math.min(startLine, lines.length));
  const clampedEnd = Math.max(clampedStart, Math.min(endLine, lines.length));

  const formattedAll = formatAllLinesWithContext(lines);
  const formattedSlice = collapseConsecutiveBlankLines(
    formattedAll.slice(clampedStart - 1, clampedEnd),
  );

  return [
    ...lines.slice(0, clampedStart - 1),
    ...formattedSlice,
    ...lines.slice(clampedEnd),
  ];
}

/** テキスト全体の指定行範囲をフォーマットして返す */
export function formatMmlSelection(
  source: string,
  startLine: number,
  endLine: number,
): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  return formatMmlSelectionLines(lines, startLine, endLine).join(eol);
}

interface MacroNumericRowInfo {
  readonly lineIndex: number;
  readonly values: string[];
  readonly hasTrailingComma: boolean;
  readonly trailingComment: string;
}

/** 文書全体の構文状態を追いながら全行をフォーマットする */
function formatAllLinesWithContext(lines: readonly string[]): string[] {
  const result = new Array<string>(lines.length);
  let insideMacro = false;
  let macroBlockStartLine = -1;
  let insideStandaloneBlockComment = false;
  let activeMacroNumericRows: MacroNumericRowInfo[] = [];

  const flushMacroAlignment = () => {
    if (activeMacroNumericRows.length < 2) {
      activeMacroNumericRows = [];
      return;
    }

    // 同じ列数の行グループ（特に FM 音色 OP1..OP4 の 11 列）ごとに列幅を揃える
    const groupsByColumnCount = new Map<number, MacroNumericRowInfo[]>();
    for (const row of activeMacroNumericRows) {
      if (row.values.length < 4) continue;
      const existing = groupsByColumnCount.get(row.values.length) ?? [];
      existing.push(row);
      groupsByColumnCount.set(row.values.length, existing);
    }

    for (const [colCount, rows] of groupsByColumnCount.entries()) {
      if (rows.length < 2) continue;
      const colWidths = new Array<number>(colCount).fill(1);
      for (const row of rows) {
        for (let c = 0; c < colCount; c++) {
          colWidths[c] = Math.max(colWidths[c], row.values[c].length);
        }
      }

      for (const row of rows) {
        const padded = row.values.map((val, c) => val.padStart(colWidths[c], ' ')).join(', ');
        const commaSuffix = row.hasTrailingComma ? ',' : '';
        const commentSuffix = row.trailingComment ? `  ${row.trailingComment}` : '';
        result[row.lineIndex] = `  ${padded}${commaSuffix}${commentSuffix}`;
      }
    }

    activeMacroNumericRows = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (insideStandaloneBlockComment) {
      result[i] = rawLine.replace(/[ \t]+$/, '');
      if (trimmed.includes('*/')) {
        insideStandaloneBlockComment = false;
      }
      continue;
    }

    if (insideMacro) {
      const formattedMacroLine = formatMacroInteriorLine(trimmed);
      result[i] = formattedMacroLine.line;

      if (formattedMacroLine.numericRow) {
        activeMacroNumericRows.push({
          lineIndex: i,
          values: formattedMacroLine.numericRow.values,
          hasTrailingComma: formattedMacroLine.numericRow.hasTrailingComma,
          trailingComment: formattedMacroLine.numericRow.trailingComment,
        });
      }

      if (formattedMacroLine.closesMacro) {
        flushMacroAlignment();
        insideMacro = false;
        macroBlockStartLine = -1;
      }
      continue;
    }

    if (trimmed.length === 0) {
      result[i] = '';
      continue;
    }

    // 複数行スタンドアロン /* ... */ コメント開始チェック
    if (trimmed.startsWith('/*') && !trimmed.includes('*/')) {
      insideStandaloneBlockComment = true;
      result[i] = rawLine.replace(/[ \t]+$/, '');
      continue;
    }

    // マクロ定義開始 (@1 = { ... }, @VE1 = { ... } 等)
    const macroMatch = MACRO_HEADER_REGEX.exec(trimmed);
    if (macroMatch) {
      const normalizedId = normalizeMacroHeaderId(macroMatch[1]);
      const afterBrace = macroMatch[2];
      const closeInfo = findMacroClosingBraceOnSameLine(afterBrace);

      if (closeInfo !== null) {
        const formattedInner = formatInlineMacroValues(closeInfo.beforeBrace);
        const bodyText = formattedInner.length > 0 ? ` ${formattedInner} ` : ' ';
        const trailingComment = formatCommentPart(closeInfo.afterBrace.trim());
        result[i] = `@${normalizedId} = {${bodyText}}${trailingComment ? `  ${trailingComment}` : ''}`;
      } else {
        const tail = afterBrace.trim();
        result[i] = `@${normalizedId} = {${tail ? ` ${tail}` : ''}`;
        insideMacro = true;
        macroBlockStartLine = i;
        activeMacroNumericRows = [];
      }
      continue;
    }

    // 純粋なコメント行 (末尾空白除去・インデント維持)
    if (COMMENT_LINE_REGEX.test(trimmed)) {
      result[i] = rawLine.replace(/[ \t]+$/, '');
      continue;
    }

    // ヘッダディレクティブ (#TITLE, #COMPOSER, #OCTAVE, #OPM, #FM)
    const directiveMatch = DIRECTIVE_REGEX.exec(trimmed);
    if (directiveMatch) {
      result[i] = formatDirectiveLine(directiveMatch[1], directiveMatch[2] ?? '');
      continue;
    }

    // トラック行または継続行・曲全体テンポ行
    const leadingIndent = /^[ \t]*/.exec(rawLine)?.[0] ?? '';
    result[i] = formatTrackOrBodyLine(trimmed, leadingIndent.length > 0);
  }

  // 万一閉じ括弧が欠落していた場合も安全にフラッシュする
  if (insideMacro && macroBlockStartLine >= 0) {
    flushMacroAlignment();
  }

  return result;
}

function collapseConsecutiveBlankLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let prevBlank = false;
  for (const line of lines) {
    const isBlank = line.length === 0;
    if (isBlank && prevBlank) {
      continue;
    }
    out.push(line);
    prevBlank = isBlank;
  }
  return out;
}

function normalizeMacroHeaderId(raw: string): string {
  const match = /^(VE|EP|PE|PS|FM)?(\d+)$/i.exec(raw);
  if (!match) return raw;
  const prefix = match[1] ? match[1].toUpperCase() : '';
  return `${prefix}${match[2]}`;
}

/** 同一行内でマクロ閉じ括弧 `}` を探す (ブロックコメントや行コメント内の `}` は無視) */
function findMacroClosingBraceOnSameLine(
  afterOpenBrace: string,
): { beforeBrace: string; afterBrace: string } | null {
  let i = 0;
  while (i < afterOpenBrace.length) {
    const ch = afterOpenBrace[i];
    if (ch === '/' && afterOpenBrace[i + 1] === '*') {
      const endBlock = afterOpenBrace.indexOf('*/', i + 2);
      if (endBlock < 0) return null;
      i = endBlock + 2;
      continue;
    }
    if (ch === ';' || ch === '/') {
      return null;
    }
    if (ch === '}') {
      return {
        beforeBrace: afterOpenBrace.slice(0, i),
        afterBrace: afterOpenBrace.slice(i + 1),
      };
    }
    i++;
  }
  return null;
}

/** 単一行マクロ内の `{ ... }` 要素列を整形する */
function formatInlineMacroValues(inner: string): string {
  const parts = splitMacroElementsPreservingComments(inner);
  const trimmedParts = parts.map((p) => p.replace(/[ \t]+/g, ' ').trim());
  while (trimmedParts.length > 0 && trimmedParts[trimmedParts.length - 1] === '') {
    trimmedParts.pop();
  }
  return trimmedParts.filter((p) => p.length > 0).join(', ');
}

function splitMacroElementsPreservingComments(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const endBlock = text.indexOf('*/', i + 2);
      if (endBlock < 0) {
        current += text.slice(i);
        break;
      }
      current += text.slice(i, endBlock + 2);
      i = endBlock + 2;
      continue;
    }
    if (ch === ',') {
      parts.push(current);
      current = '';
      i++;
      continue;
    }
    current += ch;
    i++;
  }

  parts.push(current);
  return parts;
}

function formatMacroInteriorLine(trimmed: string): {
  line: string;
  closesMacro: boolean;
  numericRow: Omit<MacroNumericRowInfo, 'lineIndex'> | null;
} {
  if (trimmed.length === 0) {
    return { line: '', closesMacro: false, numericRow: null };
  }

  // `}` 行 (先頭に閉じ括弧がある場合)
  if (trimmed.startsWith('}')) {
    const afterClose = formatCommentPart(trimmed.slice(1).trim());
    return {
      line: `}${afterClose ? `  ${afterClose}` : ''}`,
      closesMacro: true,
      numericRow: null,
    };
  }

  // 行内に `}` が含まれる場合 (ブロックコメントや行コメント内の `}` は除く)
  const inlineClose = findMacroClosingBraceOnSameLine(trimmed);
  if (inlineClose) {
    const formattedBody = formatCommaSeparatedMacroBodyLine(inlineClose.beforeBrace.trim());
    const afterClose = formatCommentPart(inlineClose.afterBrace.trim());
    const bodyPrefix = formattedBody ? `  ${formattedBody} ` : '';
    return {
      line: `${bodyPrefix}}${afterClose ? `  ${afterClose}` : ''}`,
      closesMacro: true,
      numericRow: null,
    };
  }

  // 純粋なコメント行 (`/* ... */` や `; ...`)
  if (trimmed.startsWith(';') || (trimmed.startsWith('/') && !trimmed.startsWith('/*'))) {
    return { line: `  ${trimmed}`, closesMacro: false, numericRow: null };
  }
  if (trimmed.startsWith('/*') && trimmed.endsWith('*/')) {
    return { line: `  ${trimmed}`, closesMacro: false, numericRow: null };
  }

  const { codePart, commentPart } = splitMacroLineComment(trimmed);
  const codeTrimmed = codePart.trim();

  // FM 音色 OP 行などの純数値カンマ行か判定
  const numericRow = tryParseNumericCommaRow(codeTrimmed, commentPart);
  if (numericRow) {
    const formatted = numericRow.values.join(', ');
    const commaSuffix = numericRow.hasTrailingComma ? ',' : '';
    const commentSuffix = commentPart ? `  ${commentPart}` : '';
    return {
      line: `  ${formatted}${commaSuffix}${commentSuffix}`,
      closesMacro: false,
      numericRow,
    };
  }

  const formattedCode = formatCommaSeparatedMacroBodyLine(codeTrimmed);
  const commentSuffix = commentPart ? (formattedCode ? `  ${commentPart}` : commentPart) : '';
  return {
    line: `  ${formattedCode}${commentSuffix}`,
    closesMacro: false,
    numericRow: null,
  };
}

function tryParseNumericCommaRow(
  codeTrimmed: string,
  trailingComment: string,
): Omit<MacroNumericRowInfo, 'lineIndex'> | null {
  if (codeTrimmed.length === 0) return null;
  const hasTrailingComma = codeTrimmed.endsWith(',');
  const withoutTrailing = hasTrailingComma ? codeTrimmed.slice(0, -1).trim() : codeTrimmed;
  if (withoutTrailing.length === 0) return null;

  const rawParts = withoutTrailing.split(',').map((p) => p.trim());
  if (rawParts.length === 0 || rawParts.some((p) => !/^-?\d+$/.test(p))) {
    return null;
  }

  return {
    values: rawParts,
    hasTrailingComma,
    trailingComment,
  };
}

function formatCommaSeparatedMacroBodyLine(codeTrimmed: string): string {
  if (codeTrimmed.length === 0) return '';
  const hasTrailingComma = codeTrimmed.endsWith(',');
  const rawParts = splitMacroElementsPreservingComments(codeTrimmed).map((p) =>
    p.replace(/[ \t]+/g, ' ').trim(),
  );
  const nonEmpty = rawParts.filter((p) => p.length > 0);
  const joined = nonEmpty.join(', ');
  return hasTrailingComma && joined.length > 0 ? `${joined},` : joined;
}

function splitMacroLineComment(line: string): { codePart: string; commentPart: string } {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '/' && line[i + 1] === '*') {
      const endBlock = line.indexOf('*/', i + 2);
      if (endBlock < 0) {
        return { codePart: line, commentPart: '' };
      }
      i = endBlock + 2;
      continue;
    }
    if (ch === ';' || ch === '/') {
      return {
        codePart: line.slice(0, i),
        commentPart: line.slice(i).trim(),
      };
    }
    i++;
  }
  return { codePart: line, commentPart: '' };
}

function formatDirectiveLine(rawKeyword: string, rawRest: string): string {
  const keyword = rawKeyword.toUpperCase();
  const { value, comment } = splitDirectiveValueAndComment(rawRest);
  let formattedValue = value.trim();

  if (keyword === '#OCTAVE' || keyword === '#OPM' || keyword === '#FM') {
    formattedValue = formattedValue.replace(/\b(NORMAL|REVERSE|ON|OFF)\b/gi, (m) =>
      m.toUpperCase(),
    );
  }

  const head = formattedValue.length > 0 ? `${keyword} ${formattedValue}` : keyword;
  return comment ? `${head}  ${comment}` : head;
}

function splitDirectiveValueAndComment(rest: string): { value: string; comment: string } {
  let inQuotes = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '\\' && inQuotes) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === ';' || ch === '/')) {
      return {
        value: rest.slice(0, i),
        comment: rest.slice(i).trim(),
      };
    }
  }
  return { value: rest, comment: '' };
}

function formatCommentPart(comment: string): string {
  return comment.replace(/[ \t]+$/, '');
}

function formatTrackOrBodyLine(trimmed: string, hadIndent: boolean): string {
  const { codePart, commentPart } = splitTrackTrailingComment(trimmed);
  const codeTrimmed = codePart.trim();

  if (codeTrimmed.length === 0) {
    return formatCommentPart(trimmed);
  }

  const prefixMatch = TRACK_PREFIX_REGEX.exec(codeTrimmed);
  if (prefixMatch) {
    const trackPrefix = prefixMatch[0];
    const bodyRaw = codeTrimmed.slice(trackPrefix.length).trim();
    const formattedBody = formatMmlBodyTokens(bodyRaw);
    const codeFormatted = formattedBody ? `${trackPrefix} ${formattedBody}` : trackPrefix;
    return commentPart ? `${codeFormatted}  ${commentPart}` : codeFormatted;
  }

  const formattedBody = formatMmlBodyTokens(codeTrimmed);
  // 曲全体テンポ行 (t120 / @t1,86) は常にインデントなし、トラック継続行で元々字下げがあれば 2 スペース維持
  const isGlobalTempo = /^(?:@t\d+,\d+|t\d+)\b/i.test(formattedBody);
  const indent = hadIndent && !isGlobalTempo ? '  ' : '';
  return commentPart
    ? `${indent}${formattedBody}  ${commentPart}`
    : `${indent}${formattedBody}`;
}

function splitTrackTrailingComment(line: string): { codePart: string; commentPart: string } {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ';' || line[i] === '/') {
      return {
        codePart: line.slice(0, i),
        commentPart: formatCommentPart(line.slice(i)),
      };
    }
  }
  return { codePart: line, commentPart: '' };
}

/** トラック本文の MML トークンをコンパイラ準拠で分解し、単一スペース区切りへ整形する */
export function formatMmlBodyTokens(body: string): string {
  if (body.length === 0) return '';
  const tokens: string[] = [];
  let pos = 0;

  while (pos < body.length) {
    if (/\s/.test(body[pos])) {
      pos++;
      continue;
    }

    const rest = body.slice(pos);

    // 1. 連符 {c d e}4.
    const tupletMatch = /^\{([^}]*)\}(\d*\.*)/.exec(rest);
    if (tupletMatch) {
      const innerFormatted = formatTupletInner(tupletMatch[1]);
      tokens.push(`{${innerFormatted}}${tupletMatch[2]}`);
      pos += tupletMatch[0].length;
      continue;
    }

    // 2. @ 系コマンド (@t1,86, @VE1, @PE1, @PS1, @FM1, @WN1, @IN1, @q2, @v100, @1)
    const atTempoMatch = /^@t\d+,\d+/i.exec(rest);
    if (atTempoMatch) {
      tokens.push(`@t${atTempoMatch[0].slice(2)}`);
      pos += atTempoMatch[0].length;
      continue;
    }

    const atNamedMacroMatch = /^@(VE|EP|PE|PS|FM|WN|IN)(\d*)/i.exec(rest);
    if (atNamedMacroMatch) {
      tokens.push(`@${atNamedMacroMatch[1].toUpperCase()}${atNamedMacroMatch[2]}`);
      pos += atNamedMacroMatch[0].length;
      continue;
    }

    const atFineMatch = /^@([qv])(\d+)/i.exec(rest);
    if (atFineMatch) {
      tokens.push(`@${atFineMatch[1].toLowerCase()}${atFineMatch[2]}`);
      pos += atFineMatch[0].length;
      continue;
    }

    const atToneMatch = /^@\d+/.exec(rest);
    if (atToneMatch) {
      tokens.push(atToneMatch[0]);
      pos += atToneMatch[0].length;
      continue;
    }

    // 3. リピート括弧・全体ループ・移調・ディチューン
    if (rest[0] === '[') {
      tokens.push('[');
      pos += 1;
      continue;
    }

    const loopEndMatch = /^\]\d*/.exec(rest);
    if (loopEndMatch) {
      tokens.push(loopEndMatch[0]);
      pos += loopEndMatch[0].length;
      continue;
    }

    if (rest[0] === 'L') {
      tokens.push('L');
      pos += 1;
      continue;
    }

    const kdMatch = /^[KD][+-]?\d+/.exec(rest);
    if (kdMatch) {
      tokens.push(kdMatch[0]);
      pos += kdMatch[0].length;
      continue;
    }

    // 4. オクターブ相対シフト (<, >)
    const octaveShiftMatch = /^(?:<+|>+)/.exec(rest);
    if (octaveShiftMatch) {
      tokens.push(octaveShiftMatch[0]);
      pos += octaveShiftMatch[0].length;
      continue;
    }

    // 5. 単一文字パラメータ (o, l, t, v, q, p)
    const paramMatch = /^[oltvqp]\d+/.exec(rest);
    if (paramMatch) {
      tokens.push(paramMatch[0]);
      pos += paramMatch[0].length;
      continue;
    }

    // 6. 音符・休符 (+ 後続タイ `^`)
    const noteOrRestMatch = /^(?:[a-g][+#-]?|r)\d*\.*(?:\s*\^\s*\d*\.*)*/.exec(rest);
    if (noteOrRestMatch) {
      tokens.push(noteOrRestMatch[0].replace(/\s+/g, ''));
      pos += noteOrRestMatch[0].length;
      continue;
    }

    // 7. 行頭等に置かれた単独タイ (`^8`)
    const tieMatch = /^\^\d*\.*(?:\s*\^\s*\d*\.*)*/.exec(rest);
    if (tieMatch) {
      tokens.push(tieMatch[0].replace(/\s+/g, ''));
      pos += tieMatch[0].length;
      continue;
    }

    // 8. 未認識文字フォールバック (文字を欠落させない)
    tokens.push(rest[0]);
    pos += 1;
  }

  return tokens.join(' ');
}

function formatTupletInner(inner: string): string {
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ((ch >= 'a' && ch <= 'g') || ch === 'r') {
      let item = ch;
      if (
        ch !== 'r' &&
        i + 1 < inner.length &&
        (inner[i + 1] === '+' || inner[i + 1] === '#' || inner[i + 1] === '-')
      ) {
        item += inner[i + 1];
        i++;
      }
      items.push(item);
      i++;
      continue;
    }
    items.push(ch);
    i++;
  }
  return items.join(' ');
}
