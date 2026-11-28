/**
 * MML 本体のパーサ (マクロ定義除去済みソースを処理する)。
 * (移植元: MzSound.MmlCompiler/Internal/MmlParser*.cs — partial class を統合)
 */
import {
  DiagnosticSeverity,
  type MmlDiagnostic,
  type TrackId,
  parseTrackId,
} from '../TrackId';
import type { FmTone, PitchEnvelope, VolumeEnvelope } from '../Envelopes';
import { ParseResult, TrackBuilder, type TrackState } from './MmlParserTypes';

const OpNote = 0x00;
const OpRest = 0x01;
const OpTempo = 0x02;
const OpVolume = 0x03;
const OpVenv = 0x04;
const OpPenv = 0x05;
const OpDetune = 0x07;
const OpTranspose = 0x08;
const OpTone = 0x09;
const OpNoiseCtl = 0x0a;
const OpLoopStart = 0x0b;
const OpLoopEnd = 0x0c;
const OpPan = 0x0d;
const OpTrackEnd = 0x0e;
const OpFmVolume = 0x0f;

const MaxLoopDepth = 8;

const isDigitChar = (ch: string): boolean => ch >= '0' && ch <= '9';
const isWhiteSpaceChar = (ch: string): boolean => /\s/.test(ch);

/** エラー診断を生成する (column は 1-based)。 */
export function mmlError(line: number, column: number, message: string): MmlDiagnostic {
  return { severity: DiagnosticSeverity.Error, line, column, message };
}

/** 警告診断を生成する (column は 1-based)。 */
export function mmlWarn(line: number, column: number, message: string): MmlDiagnostic {
  return { severity: DiagnosticSeverity.Warning, line, column, message };
}

export class MmlParser {
  private readonly source: string;
  private readonly diagnostics: MmlDiagnostic[];
  private readonly venvIndexByNumber = new Map<number, number>();
  private readonly penvIndexByNumber = new Map<number, number>();
  private readonly psIndexByNumber = new Map<number, number>();
  private readonly toneIndexByNumber = new Map<number, number>();
  private readonly reverseOctave: boolean;

  private result = new ParseResult();

  constructor(
    source: string,
    volumeEnvelopes: readonly VolumeEnvelope[],
    pitchEnvelopes: readonly PitchEnvelope[],
    fmTones: readonly FmTone[],
    diagnostics: MmlDiagnostic[],
    peIndexByNumber?: ReadonlyMap<number, number>,
    psIndexByNumber?: ReadonlyMap<number, number>,
    reverseOctave: boolean = false,
  ) {
    this.source = source;
    this.diagnostics = diagnostics;
    this.reverseOctave = reverseOctave;

    volumeEnvelopes.forEach((env, i) => {
      this.venvIndexByNumber.set(env.number, i);
    });
    if (peIndexByNumber) {
      peIndexByNumber.forEach((v, k) => this.penvIndexByNumber.set(k, v));
    } else {
      pitchEnvelopes.forEach((env, i) => {
        this.penvIndexByNumber.set(env.number, i);
      });
    }
    if (psIndexByNumber) {
      psIndexByNumber.forEach((v, k) => this.psIndexByNumber.set(k, v));
    }
    fmTones.forEach((tone, i) => {
      this.toneIndexByNumber.set(tone.number, i);
    });
  }

  /** パースを実行する。致命的エラー時は null。 */
  parse(): ParseResult | null {
    this.result = new ParseResult();
    const lines = this.source.split('\n');
    let current: TrackBuilder[] | null = null;

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex].replace(/\r$/, '');
      const trimmed = line.trimStart();

      // 作業用トラック (W1〜W99) は実機音源バイナリ生成対象外としてスキップ
      if (/^W\d+\b/i.test(trimmed)) {
        current = null;
        continue;
      }

      const { ids, contentStart } = detectTrackSpec(line);

      if (ids !== null) {
        current = [];
        for (const id of ids) {
          let existing = this.result.tracks.get(id.index);
          if (!existing) {
            existing = new TrackBuilder(id);
            this.result.tracks.set(id.index, existing);
          }

          current.push(existing);
        }
      }

      if (current === null || current.length === 0) {
        // トラック未指定の行では、曲全体設定であるテンポ (t / @t) のみ許可する
        if (!this.tryProcessGlobalTempo(line, lineIndex + 1)
          && stripComment(line).trim().length > 0) {
          this.diagnostics.push(mmlError(
            lineIndex + 1,
            1,
            'トラック指定がありません (行頭に P1 などのトラック記号を書いてください)',
          ));
        }

        continue;
      }

      this.parseLine(line, contentStart, lineIndex + 1, current);
    }

    for (const track of this.result.tracks.values()) {
      if (track.loopDepth > 0) {
        this.diagnostics.push(mmlError(1, 1, '[ に対応する ] がありません'));
      }

      track.code.push(OpTrackEnd);
    }

    if (this.result.tracks.size === 0) {
      this.diagnostics.push(mmlError(1, 1, 'トラックが 1 つも定義されていません'));
      return null;
    }

    return this.result;
  }

  /** トラック未指定行の曲全体テンポ設定 (t120 / @t1,86) を処理する。テンポ行であれば true を返す。 */
  private tryProcessGlobalTempo(line: string, lineNo: number): boolean {
    // 元の行 + 先頭非空白位置で処理し、診断の列位置がズレないようにする
    const stripped = stripComment(line);
    const contentStart = stripped.length - stripped.replace(/^\s+/, '').length;
    const trimmed = stripped.replace(/^\s+/, '');

    if (trimmed.startsWith('@t')) {
      return this.processFrameTempo(line, contentStart + 2, lineNo, []) >= 0;
    }

    if (trimmed.startsWith('t')
      && (trimmed.length === 1 || isDigitChar(trimmed[1]))) {
      return this.processTempo(line, contentStart, lineNo, []) >= 0;
    }

    return false;
  }

  private parseLine(line: string, start: number, lineNo: number, tracks: TrackBuilder[]): void {
    let pos = start;
    while (pos < line.length) {
      const c = line[pos];
      if (c === ';' || c === '/') {
        break;
      }

      if (isWhiteSpaceChar(c)) {
        pos++;
        continue;
      }

      const next = this.processToken(line, pos, lineNo, tracks);
      if (next < 0) {
        break;
      }

      pos = next;
    }
  }

  private processToken(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const c = line[pos];

    switch (true) {
      case c === '[': return this.processLoopStart(pos, lineNo, tracks);
      case c === ']': return this.processLoopEnd(line, pos, lineNo, tracks);
      case c === 'L': return this.processWholeLoopMark(pos, tracks);
      case c === 'o': return this.processOctave(line, pos, lineNo, tracks);
      case c === '<': return this.processOctaveShift(line, pos, this.reverseOctave ? 1 : -1, tracks);
      case c === '>': return this.processOctaveShift(line, pos, this.reverseOctave ? -1 : 1, tracks);
      case c === 'l': return this.processDefaultLength(line, pos, lineNo, tracks);
      case c === 't': return this.processTempo(line, pos, lineNo, tracks);
      case c === 'v': return this.processVolume(line, pos, lineNo, tracks);
      case c === 'q': return this.processQuantize(line, pos, lineNo, tracks);
      case c === 'K': return this.processTranspose(line, pos, lineNo, tracks);
      case c === 'D': return this.processDetune(line, pos, lineNo, tracks);
      case c === 'p': return this.processPan(line, pos, lineNo, tracks);
      case c === 'r': return this.emitRestSequence(line, pos, lineNo, tracks);
      case c === '^': return this.emitTie(line, pos, lineNo, tracks);
      case c === '{': return this.emitTuplet(line, pos, lineNo, tracks);
      case c === '@': return this.processAt(line, pos + 1, lineNo, tracks);
      case c >= 'a' && c <= 'g': return this.emitNoteSequence(line, pos, lineNo, tracks);
      default:
        this.diagnostics.push(mmlError(lineNo, pos + 1, `不明な文字 '${c}' があります`));
        return -1;
    }
  }

  // ---- 音符・休符・タイ・連符 ----

  private emitNoteSequence(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const col = pos + 1;
    const letter = line[pos];
    let cursor = pos + 1;
    let accidental = 0;
    if (cursor < line.length && (line[cursor] === '+' || line[cursor] === '#' || line[cursor] === '-')) {
      accidental = line[cursor] === '-' ? -1 : 1;
      cursor++;
    }

    const read = this.readNoteLength(line, cursor, lineNo, tracks[0].state);
    if (read === null) {
      return -1;
    }

    for (const t of tracks) {
      // トークン長 = 音符文字から音長 / 付点まで (0-based の pos 〜 next)
      this.emitNote(t, noteNumber(t.state.octave, letter, accidental), read.units, lineNo, col, read.next - pos);
    }

    return read.next;
  }

  private emitRestSequence(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const col = pos + 1;
    const read = this.readNoteLength(line, pos + 1, lineNo, tracks[0].state);
    if (read === null) {
      return -1;
    }

    for (const t of tracks) {
      this.emitRest(t, read.units, lineNo, col, read.next - pos);
    }

    return read.next;
  }

  private emitTie(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    if (tracks.some((t) => t.notePatch === null)) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 1, 'タイ ^ の対象となる音符/休符がありません'));
    }

    const read = this.readNoteLength(line, pos + 1, lineNo, tracks[0].state);
    if (read === null) {
      return -1;
    }

    for (const t of tracks) {
      const patch = t.notePatch;
      if (patch === null) {
        continue;
      }

      const added = this.advance(t, read.units);
      const len = Math.min(65535, readLengthAt(t, patch.offset) + added);
      t.code[patch.offset] = len & 0xff;
      t.code[patch.offset + 1] = len >> 8;

      if (patch.isNote) {
        const gate = computeGate(len, t.state);
        t.code[patch.offset + 2] = gate & 0xff;
        t.code[patch.offset + 3] = gate >> 8;
      }
    }

    return read.next;
  }

  private emitTuplet(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    let cursor = pos + 1; // skip '{'
    const letters: Array<{ letter: string; accidental: number }> = [];

    while (true) {
      if (cursor >= line.length) {
        this.diagnostics.push(mmlError(lineNo, pos + 1, '連符 { に対応する } がありません'));
        return -1;
      }

      const ch = line[cursor];
      if (ch === '}') {
        cursor++;
        break;
      }

      if (isWhiteSpaceChar(ch)) {
        cursor++;
        continue;
      }

      if (ch === ';' || ch === '/') {
        this.diagnostics.push(mmlError(lineNo, cursor + 1, '連符内にコメントは書けません (} の後に書いてください)'));
        return -1;
      }

      if ((ch >= 'a' && ch <= 'g') || ch === 'r') {
        let acc = 0;
        cursor++;
        if (cursor < line.length && (line[cursor] === '+' || line[cursor] === '#' || line[cursor] === '-')) {
          acc = line[cursor] === '-' ? -1 : 1;
          cursor++;
        }

        letters.push({ letter: ch, accidental: acc });
        continue;
      }

      this.diagnostics.push(mmlError(lineNo, cursor + 1, `連符内では音符 (a-g, r) のみ指定できます ('${ch}')`));
      return -1;
    }

    if (letters.length === 0) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, '連符の要素がありません'));
      return -1;
    }

    const read = this.readNoteLength(line, cursor, lineNo, tracks[0].state);
    if (read === null) {
      return -1;
    }

    const each = read.units / letters.length;
    for (const t of tracks) {
      for (const { letter, accidental } of letters) {
        if (letter === 'r') {
          this.emitRest(t, each, lineNo, 0, 0);
        } else {
          this.emitNote(t, noteNumber(t.state.octave, letter, accidental), each, lineNo, 0, 0);
        }
      }
    }

    return read.next;
  }

  // ---- @ で始まるコマンド ----

  private processAt(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    // 長い語から先に判定する (@PE / @VE / @FM は mml_reference.md 3.4-3.6 のエイリアス)
    // 音量エンベロープは @VE のみ対応 (@v は FM 専用音量コマンドとして再利用)
    if (startsWithWord(line, pos, 'EP')) return this.processPitchEnvelopeCmd(line, pos + 2, lineNo, tracks, 'PE');
    if (startsWithWord(line, pos, 'PE')) return this.processPitchEnvelopeCmd(line, pos + 2, lineNo, tracks, 'PE');
    if (startsWithWord(line, pos, 'PS')) return this.processPitchEnvelopeCmd(line, pos + 2, lineNo, tracks, 'PS');
    if (startsWithWord(line, pos, 'VE')) return this.processVolumeEnvelopeCmd(line, pos + 2, lineNo, tracks);
    if (startsWithWord(line, pos, 'FM')) return this.processTone(line, pos + 2, lineNo, tracks);
    if (startsWithWord(line, pos, 'SW')) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, '@SW は廃止されました。@PS を使用してください'));
      return -1;
    }
    if (startsWithWord(line, pos, 'v')) return this.processFineVolume(line, pos + 1, lineNo, tracks);
    if (startsWithWord(line, pos, 'wn')) return this.processNoiseWave(line, pos + 2, lineNo, tracks);
    if (startsWithWord(line, pos, 'in')) return this.processNoiseSync(line, pos + 2, lineNo, tracks);
    if (startsWithWord(line, pos, 't')) return this.processFrameTempo(line, pos + 1, lineNo, tracks);
    if (startsWithWord(line, pos, 'q')) return this.processFrameQuantize(line, pos + 1, lineNo, tracks);

    // @<n> : FM 音色指定
    return this.processTone(line, pos, lineNo, tracks);
  }

  /** @<n> / @FM<n> : FM 音色指定。 */
  private processTone(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, '不明な @ コマンドです'));
      return -1;
    }

    const toneIndex = this.toneIndexByNumber.get(read.value);
    if (toneIndex === undefined) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, `未定義の FM 音色 @FM${read.value} です`));
      return -1;
    }

    for (const t of tracks) {
      if (!t.track.isFm) {
        this.diagnostics.push(mmlWarn(lineNo, pos + 1, '@ (FM 音色) は FM トラック (F1-F8) でのみ有効です'));
        break;
      }

      t.code.push(OpTone);
      t.code.push(toneIndex);
    }

    return read.next;
  }

  private processFrameTempo(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const denomRead = readUnsigned(line, pos, -1);
    if (denomRead === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, '@t は @t<N分音符>,<フレーム数> の形式で指定します'));
      return -1;
    }

    if (denomRead.next >= line.length || line[denomRead.next] !== ',') {
      this.diagnostics.push(mmlError(lineNo, denomRead.next + 1, '@t は @t1,86 の形式で指定します'));
      return -1;
    }

    const framesRead = readUnsigned(line, denomRead.next + 1, -1);
    if (framesRead === null || denomRead.value <= 0) {
      this.diagnostics.push(mmlError(lineNo, denomRead.next + 2, '@t のフレーム数が不正です'));
      return -1;
    }

    const quarter = Math.min(4095, Math.max(1, Math.round((framesRead.value * 4) / denomRead.value)));
    this.result.quarterFrames = quarter;
    for (const t of tracks) {
      t.code.push(OpTempo);
      writeW16(t.code, quarter);
    }

    return framesRead.next;
  }

  private processFrameQuantize(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, '@q にはゲートカット フレーム数が必要です'));
      return -1;
    }

    for (const t of tracks) {
      t.state.quantizeFrames = Math.min(255, Math.max(0, read.value));
    }

    return read.next;
  }

  private processVolumeEnvelopeCmd(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos, -1);
    if (read === null) {
      // 引数なし → 解除
      for (const t of tracks) {
        t.state.volumeEnvIndex = -1;
        t.code.push(OpVenv);
        t.code.push(0xff);
      }

      return pos;
    }

    const index = this.venvIndexByNumber.get(read.value);
    if (index === undefined) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, `未定義の音量エンベロープ @VE${read.value} です`));
      return -1;
    }

    for (const t of tracks) {
      t.state.volumeEnvIndex = index;
      t.code.push(OpVenv);
      t.code.push(index);
    }

    return read.next;
  }

  private processPitchEnvelopeCmd(
    line: string,
    pos: number,
    lineNo: number,
    tracks: TrackBuilder[],
    prefix: 'PE' | 'PS' = 'PE',
  ): number {
    const read = readUnsigned(line, pos, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, `@${prefix} には番号が必要です (解除は @${prefix}0 または @${prefix}255)`));
      return -1;
    }

    if (read.value === 0 || read.value === 255) {
      for (const t of tracks) {
        t.state.pitchEnvIndex = -1;
        t.code.push(OpPenv);
        t.code.push(0xff);
      }

      return read.next;
    }

    const indexMap = prefix === 'PS' ? this.psIndexByNumber : this.penvIndexByNumber;
    const index = indexMap.get(read.value);
    if (index === undefined) {
      const typeName = prefix === 'PS' ? 'ピッチスイープ' : 'ピッチエンベロープ';
      this.diagnostics.push(mmlError(lineNo, pos + 1, `未定義の${typeName} @${prefix}${read.value} です`));
      return -1;
    }

    for (const t of tracks) {
      t.state.pitchEnvIndex = index;
      t.code.push(OpPenv);
      t.code.push(index);
    }

    return read.next;
  }

  /** p<n> : ステレオ定位指定 (0: 無出力 / 1: 左 / 2: 右 / 3: 左右)。FM トラック専用。 */
  private processPan(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 'p の後に定位値 (0-3) が必要です'));
      return -1;
    }

    if (read.value > 3) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, `p の定位値は 0-3 で指定してください (${read.value})`));
      return -1;
    }

    let hasFm = false;
    for (const t of tracks) {
      if (!t.track.isFm) {
        continue;
      }

      hasFm = true;
      t.code.push(OpPan);
      t.code.push(read.value);
    }

    if (!hasFm) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 1, 'p は FM トラック (F1-F8) でのみ有効です'));
    }

    return read.next;
  }

  /** @v<n> : FM 音量指定 (0-127、127 = 最大音量)。YM2151 TL (Total Level) へ「音色 TL + (127 - n)」で反映。FM トラック専用。 */
  private processFineVolume(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    // pos は 'v' の次 (数値の先頭) を指す (processAt から pos + 1 で呼ばれる)
    const read = readUnsigned(line, pos, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, '@v の後に音量 (0-127) が必要です'));
      return -1;
    }

    let vol = read.value;
    if (vol > 127) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 1, `音量 ${vol} は 0-127 の範囲外です (制限しました)`));
      vol = 127;
    }

    let hasFm = false;
    for (const t of tracks) {
      if (!t.track.isFm) {
        continue;
      }

      hasFm = true;
      t.state.volumeEnvIndex = -1; // 即値指定でエンベロープ解除
      t.code.push(OpFmVolume);
      t.code.push(vol);
    }

    if (!hasFm) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 1, '@v は FM トラック (F1-F8) でのみ有効です'));
    }

    return read.next;
  }

  // ---- @wn / @in ----

  private processNoiseWave(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos, -1);
    if (read === null || (read.value !== 0 && read.value !== 1)) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, '@wn には 0 (周期ノイズ) または 1 (ホワイトノイズ) が必要です'));
      return -1;
    }

    let hasNoise = false;
    for (const t of tracks) {
      t.state.noiseWhite = read.value;
      if (!t.track.isNoise) {
        continue;
      }

      hasNoise = true;
      t.code.push(OpNoiseCtl);
      t.code.push(t.state.noiseWhite);
    }

    if (!hasNoise) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 1, '@wn はノイズ トラック (N1, N2) でのみ有効です'));
    }

    return read.next;
  }

  private processNoiseSync(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos, -1);
    if (read === null || (read.value !== 0 && read.value !== 1 && read.value !== 2)) {
      this.diagnostics.push(
        mmlError(lineNo, pos + 1, '@in には 0 (統合解除) / 1 (周期ノイズ連動) / 2 (ホワイトノイズ連動) が必要です'),
      );
      return -1;
    }

    let hasTone3 = false;
    for (const t of tracks) {
      t.state.noiseIntegrate = read.value;
      if (!t.track.isDcsgTone3) {
        continue;
      }

      hasTone3 = true;
      t.code.push(OpNoiseCtl);
      t.code.push(t.state.noiseIntegrate);
    }

    if (!hasTone3) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 1, '@in はトーン 3 トラック (P3, P6) でのみ有効です'));
    }

    return read.next;
  }

  // ---- 基本コマンド ([ ] L o l) ----

  private processLoopStart(pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    for (const t of tracks) {
      t.loopDepth++;
      if (t.loopDepth > MaxLoopDepth) {
        this.diagnostics.push(mmlError(lineNo, pos + 1, 'ループのネストが深すぎます (上限 8)'));
        return -1;
      }

      t.code.push(OpLoopStart);
    }

    return pos + 1;
  }

  private processLoopEnd(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos + 1, 2);
    if (read === null) {
      return -1;
    }

    for (const t of tracks) {
      t.loopDepth--;
      if (t.loopDepth < 0) {
        this.diagnostics.push(mmlError(lineNo, pos + 1, '] に対応する [ がありません'));
        return -1;
      }

      t.code.push(OpLoopEnd);
      t.code.push(Math.min(255, Math.max(2, read.value)));
    }

    return read.next;
  }

  private processWholeLoopMark(pos: number, tracks: TrackBuilder[]): number {
    for (const t of tracks) {
      if (t.wholeLoopOffset < 0) {
        t.wholeLoopOffset = t.code.length;
      }
    }

    this.result.wholeLoopEnabled = true;
    return pos + 1;
  }

  private processOctave(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 'o の後にオクターブ番号が必要です'));
      return -1;
    }

    let octave = read.value;
    if (octave < 0 || octave > 10) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 2, `オクターブ ${octave} は 0-10 の範囲外です (制限しました)`));
      octave = Math.min(10, Math.max(0, octave));
    }

    for (const t of tracks) {
      t.state.octave = octave;
    }

    return read.next;
  }

  private processOctaveShift(_line: string, pos: number, delta: number, tracks: TrackBuilder[]): number {
    for (const t of tracks) {
      t.state.octave = Math.min(10, Math.max(0, t.state.octave + delta));
    }

    return pos + 1;
  }

  private processDefaultLength(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 'l の後に音長が必要です'));
      return -1;
    }

    let len = read.value;
    if (len < 1 || len > 64) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 2, `音長 ${len} は 1-64 の範囲外です (制限しました)`));
      len = Math.min(64, Math.max(1, len));
    }

    for (const t of tracks) {
      t.state.defaultLength = len;
    }

    return read.next;
  }

  // ---- テンポ・音量・ゲート・移調・ディチューン ----

  private processTempo(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 't の後にテンポ (BPM) が必要です'));
      return -1;
    }

    let bpm = read.value;
    if (bpm < 30 || bpm > 255) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 2, `テンポ ${bpm} は 30-255 BPM に制限しました`));
      bpm = Math.min(255, Math.max(30, bpm));
    }

    const quarter = Math.min(4095, Math.max(1, Math.round(3600.0 / bpm)));
    this.result.quarterFrames = quarter;
    for (const t of tracks) {
      t.code.push(OpTempo);
      writeW16(t.code, quarter);
    }

    return read.next;
  }

  private processVolume(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 'v の後に音量 (0-15) が必要です'));
      return -1;
    }

    let vol = read.value;
    if (vol < 0 || vol > 15) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 2, `音量 ${vol} は 0-15 の範囲外です (制限しました)`));
      vol = Math.min(15, Math.max(0, vol));
    }

    for (const t of tracks) {
      t.state.volume = vol;
      t.state.volumeEnvIndex = -1; // 即値指定でエンベロープ解除
      t.code.push(OpVolume);
      t.code.push(vol);
      t.code.push(OpVenv);
      t.code.push(0xff);
    }

    return read.next;
  }

  private processQuantize(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readUnsigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 'q の後にゲート比 (1-8) が必要です'));
      return -1;
    }

    let q = read.value;
    if (q < 1 || q > 8) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 2, `ゲート比 ${q} は 1-8 に制限しました`));
      q = Math.min(8, Math.max(1, q));
    }

    for (const t of tracks) {
      t.state.quantize = q;
      t.state.quantizeFrames = -1;
    }

    return read.next;
  }

  private processTranspose(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readSigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 'K の後に移調量 (半音) が必要です'));
      return -1;
    }

    const transpose = Math.min(127, Math.max(-127, read.value));
    for (const t of tracks) {
      t.state.transpose = transpose;
      t.code.push(OpTranspose);
      t.code.push(transpose & 0xff);
    }

    return read.next;
  }

  private processDetune(line: string, pos: number, lineNo: number, tracks: TrackBuilder[]): number {
    const read = readSigned(line, pos + 1, -1);
    if (read === null) {
      this.diagnostics.push(mmlError(lineNo, pos + 1, 'D の後にディチューン量が必要です'));
      return -1;
    }

    const detune = Math.min(32767, Math.max(-32768, read.value));
    for (const t of tracks) {
      t.state.detune = detune;
      t.code.push(OpDetune);
      t.code.push(detune & 0xff);
      t.code.push((detune >> 8) & 0xff);
    }

    return read.next;
  }

  // ---- コード emit と読み取りヘルパ ----

  /**
   * ノート命令を emit する。
   * @param sourceLength MML ソース上の発音トークン長 (文字数)。連符由来 (列位置不定) は 0。
   */
  private emitNote(t: TrackBuilder, rawNote: number, units: number, lineNo: number, col: number, sourceLength: number): void {
    const startFrame = Math.round(t.tickSeconds * 60.0);
    const len = this.advance(t, units);
    const gate = computeGate(len, t.state);
    const offset = t.code.length;
    t.code.push(OpNote);
    t.code.push(Math.min(127, Math.max(0, rawNote + t.state.transpose)));
    t.code.push(len & 0xff);
    t.code.push(len >> 8);
    t.code.push(gate & 0xff);
    t.code.push(gate >> 8);
    t.events.push({ offset, line: lineNo, column: col, length: sourceLength, kind: 'note', startFrame, durationFrames: len });
    t.notePatch = { offset: offset + 2, isNote: true };
  }

  /** レスト命令を emit する (sourceLength の意味は emitNote と同一)。 */
  private emitRest(t: TrackBuilder, units: number, lineNo: number, col: number, sourceLength: number): void {
    const startFrame = Math.round(t.tickSeconds * 60.0);
    const len = this.advance(t, units);
    const offset = t.code.length;
    t.code.push(OpRest);
    t.code.push(len & 0xff);
    t.code.push(len >> 8);
    t.events.push({ offset, line: lineNo, column: col, length: sourceLength, kind: 'rest', startFrame, durationFrames: len });
    t.notePatch = { offset: offset + 1, isNote: false };
  }

  /** 時間を進め、増分フレーム数を返す。 */
  private advance(t: TrackBuilder, units: number): number {
    const startFrame = Math.round(t.tickSeconds * 60.0);
    const endSeconds = t.tickSeconds + ((units * 4.0 * this.result.quarterFrames) / 60.0);
    const endFrame = Math.round(endSeconds * 60.0);
    t.tickSeconds = endSeconds;
    return Math.max(1, endFrame - startFrame);
  }

  private readNoteLength(
    line: string,
    pos: number,
    lineNo: number,
    state: TrackState,
  ): { next: number; units: number } | null {
    const read = readUnsigned(line, pos, -1);
    let len: number;
    let next: number;
    if (read === null) {
      len = state.defaultLength;
      next = pos;
    } else {
      len = read.value;
      next = read.next;
    }

    if (len < 1 || len > 64) {
      this.diagnostics.push(mmlWarn(lineNo, pos + 1, `音長 ${len} は 1-64 の範囲外です (制限しました)`));
      len = Math.min(64, Math.max(1, len));
    }

    let dots = 0;
    const dotsStart = next;
    while (next < line.length && line[next] === '.') {
      dots++;
      next++;
    }

    if (dots > 3) {
      this.diagnostics.push(mmlWarn(lineNo, dotsStart + 1, '付点は 3 個までに制限しました'));
      dots = 3;
    }

    const units = (1.0 / len) * (2.0 - 0.5 ** dots);
    return { next, units };
  }
}

// [MMLPARSER-HELPERS]

function computeGate(len: number, state: TrackState): number {
  if (state.quantizeFrames >= 0) {
    return Math.min(len, Math.max(1, len - state.quantizeFrames));
  }

  return Math.min(len, Math.max(1, Math.floor((len * state.quantize) / 8.0)));
}

function readLengthAt(t: TrackBuilder, offset: number): number {
  return t.code[offset] | (t.code[offset + 1] << 8);
}

function noteNumber(octave: number, letter: string, accidental: number): number {
  const semitone = (() => {
    switch (letter) {
      case 'c': return 0;
      case 'd': return 2;
      case 'e': return 4;
      case 'f': return 5;
      case 'g': return 7;
      case 'a': return 9;
      case 'b': return 11;
      default: return 0;
    }
  })();

  return Math.min(127, Math.max(0, ((octave + 1) * 12) + semitone + accidental));
}

/** 符号なし整数を読み取る。見つからない場合は defaultValue (>= 0) を返し、それも無い場合は null。 */
function readUnsigned(line: string, pos: number, defaultValue: number): { next: number; value: number } | null {
  const start = pos;
  while (pos < line.length && isDigitChar(line[pos])) {
    pos++;
  }

  if (pos === start) {
    if (defaultValue >= 0) {
      return { next: pos, value: defaultValue };
    }

    return null;
  }

  return { next: pos, value: parseInt(line.slice(start, pos), 10) };
}

/** 符号付き整数を読み取る (+/- 接頭辞可)。 */
function readSigned(line: string, pos: number, defaultValue: number): { next: number; value: number } | null {
  const start = pos;
  if (pos < line.length && (line[pos] === '-' || line[pos] === '+')) {
    pos++;
  }

  const digitsStart = pos;
  while (pos < line.length && isDigitChar(line[pos])) {
    pos++;
  }

  if (pos === digitsStart) {
    if (defaultValue >= 0) {
      return { next: pos, value: defaultValue };
    }

    return null;
  }

  return { next: pos, value: parseInt(line.slice(start, pos), 10) };
}

function writeW16(code: number[], value: number): void {
  code.push(value & 0xff);
  code.push((value >> 8) & 0xff);
}

function startsWithWord(line: string, pos: number, word: string): boolean {
  if (pos + word.length > line.length) {
    return false;
  }

  return line.slice(pos, pos + word.length).toLowerCase() === word.toLowerCase();
}


/** 行頭のトラック指定を検出する。 */
function detectTrackSpec(line: string): { ids: TrackId[] | null; contentStart: number } {
  let pos = 0;
  const ids: TrackId[] = [];

  while (pos < line.length) {
    const c = line[pos];

    if (isWhiteSpaceChar(c)) {
      if (ids.length > 0) {
        // トラック記号列の後の空白で指定終了
        return { ids, contentStart: pos + 1 };
      }

      pos++;
      continue;
    }

    // トラック記号は大文字のみ (小文字 f4 などは音符として解釈させる)
    if ((c === 'P' || c === 'N' || c === 'B' || c === 'F')
      && pos + 1 < line.length && isDigitChar(line[pos + 1])) {
      const id = parseTrackId(line.slice(pos, pos + 2));
      if (id === null) {
        break; // P7 / N9 など無効なトラック → トラック指定ではない
      }

      if (!ids.includes(id)) {
        ids.push(id);
      }

      pos += 2;
      continue;
    }

    if (c === ',') {
      pos++;
      continue;
    }

    break;
  }

  return ids.length > 0 ? { ids, contentStart: pos } : { ids: null, contentStart: 0 };
}

function stripComment(line: string): string {
  const semi = line.indexOf(';');
  const slash = line.indexOf('/');
  const index = semi < 0 ? slash : slash < 0 ? semi : Math.min(semi, slash);
  return index < 0 ? line : line.slice(0, index);
}
