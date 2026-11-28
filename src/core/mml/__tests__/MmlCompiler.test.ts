/**
 * MML コンパイラの基本動作テスト。
 * (移植元: tests/MzSound.MmlCompiler.Tests/MmlCompilerTests.cs)
 */
import { describe, expect, it } from 'vitest';
import { DiagnosticSeverity } from '../TrackId';
import { MmlCompiler, type MmlCompileResult } from '../MmlCompiler';

function compile(mml: string): MmlCompileResult {
  return new MmlCompiler().compile(mml);
}

/** トラックデータ (コード先頭から) を取り出す。 */
export function getTrackData(result: MmlCompileResult, trackId: string): Uint8Array {
  if (result.musicData === null || result.map === null) {
    throw new Error('コンパイルに成功していない結果からトラックデータは取得できません');
  }

  const data = result.musicData;
  const mapTrack = result.map.tracks.find((t) => t.id === trackId);
  if (mapTrack === undefined) {
    throw new Error(`トラック ${trackId} はマップに存在しません`);
  }

  const nextOffsets = result.map.tracks
    .filter((t) => t.index > mapTrack.index)
    .map((t) => t.offset);
  const nextOffset = nextOffsets.length > 0 ? Math.min(...nextOffsets) : data.length;

  return data.slice(mapTrack.offset, nextOffset);
}

describe('MmlCompiler', () => {
  it('single note produces NOTE and TRACK_END', () => {
    const result = compile('P1 o4 c');
    expect(result.success).toBe(true);
    expect(result.musicData).not.toBeNull();

    const data = result.musicData as Uint8Array;
    expect(data[0]).toBe(0x4d); // 'M'
    expect(data[1]).toBe(0x5a); // 'Z'
    expect(data[2]).toBe(0x53); // 'S'
    expect(data[3]).toBe(0x44); // 'D'

    expect(result.quarterFrames).toBe(30); // t120 既定 → 四分音符 30 フレーム

    const tableOffset = data[10] | (data[11] << 8);
    const p1 = data[tableOffset] | (data[tableOffset + 1] << 8);
    expect(data[p1]).toBe(0x00); // NOTE
    expect(data[p1 + 1]).toBe(60); // o4 c = C4 = 60
    const len = data[p1 + 2] | (data[p1 + 3] << 8);
    expect(len).toBe(30); // 四分音符 = 30 フレーム
    const gate = data[p1 + 4] | (data[p1 + 5] << 8);
    expect(gate).toBe(26); // floor(30 × 7 / 8) = 26
    expect(data[p1 + 6]).toBe(0x0e); // TRACK_END
  });

  it('multiple tracks duplicate phrase', () => {
    const result = compile('P1,P2,P3 c d e');
    expect(result.success).toBe(true);
    expect(result.tracks.length).toBe(3);
  });

  it('tie extends length', () => {
    const result = compile('P1 c4^4');
    expect(result.success).toBe(true);

    const p1 = getTrackData(result, 'P1');
    const len = p1[2] | (p1[3] << 8);
    expect(len).toBe(60); // 四分 + 四分 = 60 フレーム
    const gate = p1[4] | (p1[5] << 8);
    expect(gate).toBe(52); // floor(60 × 7 / 8) = 52
  });

  it('loop produces loop opcodes', () => {
    const result = compile('P1 [cde]3');
    expect(result.success).toBe(true);

    const p1 = getTrackData(result, 'P1');
    expect(p1[0]).toBe(0x0b); // LOOP_START
    expect(p1[1]).toBe(0x00); // NOTE
    expect(p1[p1.length - 3]).toBe(0x0c); // LOOP_END
    expect(p1[p1.length - 2]).toBe(3); // 3 回
    expect(p1[p1.length - 1]).toBe(0x0e); // TRACK_END
  });

  it('tuplet splits evenly', () => {
    const result = compile('P1 {cde}2');
    expect(result.success).toBe(true);

    const p1 = getTrackData(result, 'P1');
    // 二分音符 = 60 フレーム (t120) → 3 等分で各 20 フレーム
    // NOTE 命令は 6 バイト (op, note, len2, gate2)
    expect(p1[2] | (p1[3] << 8)).toBe(20);
    expect(p1[8] | (p1[9] << 8)).toBe(20);
    expect(p1[14] | (p1[15] << 8)).toBe(20);
  });

  it('tempo command updates quarter frames', () => {
    const result = compile('P1 t150 c');
    expect(result.success).toBe(true);
    expect(result.quarterFrames).toBe(24); // 3600 / 150 = 24
  });

  it('frame tempo is precise', () => {
    // @t1,86 = 全音符が 86 フレーム → 四分音符 = 344 フレーム
    const result = compile('P1 @t1,86 c');
    expect(result.success).toBe(true);
    expect(result.quarterFrames).toBe(344);
  });

  it('FM トラックの p コマンドで PAN 命令を出力する', () => {
    const result = compile('F1 p1 c');
    expect(result.success).toBe(true);

    const data = getTrackData(result, 'F1');
    expect(data[0]).toBe(0x0d); // PAN
    expect(data[1]).toBe(1); // 左出力
    expect(data[2]).toBe(0x00); // NOTE
  });

  it('p コマンドは FM トラック以外では警告になる', () => {
    const result = compile('P1 p1 c');
    expect(result.success).toBe(true);
    expect(
      result.diagnostics.some(
        (d) => d.severity === DiagnosticSeverity.Warning && d.message.includes('p は FM トラック'),
      ),
    ).toBe(true);

    const data = getTrackData(result, 'P1');
    expect(Array.from(data).includes(0x0d)).toBe(false);
  });

  it('p の定位値は 0-3 のみ許可する', () => {
    const overflow = compile('F1 p4 c');
    expect(overflow.success).toBe(false);

    const missing = compile('F1 p c');
    expect(missing.success).toBe(false);
  });

  it('作業用トラック (W1〜W99) はエラーにならず実機バイナリからスキップされる', () => {
    const mml = `
      P1 o4 c d e
      W1 o3 [c e g]
      W2 o2 c r e r
    `;
    const result = compile(mml);
    expect(result.success).toBe(true);
    expect(result.diagnostics).toHaveLength(0);
    expect(result.tracks.map((t) => t.id)).toEqual(['P1']);
  });

  it('作業用トラックの音符は実機トラック (P1) のデータへ混線しない', () => {
    const result = compile('P1 o4 c d e\nW1 o3 c d e');
    expect(result.success).toBe(true);

    // P1 宣言行の 3 音分のみが MmlMap に記録される (W1 の 3 音は含まれない)
    const mapTrack = result.map?.tracks.find((t) => t.id === 'P1');
    expect(mapTrack).toBeDefined();
    expect(mapTrack?.events.filter((event) => event.kind === 'note')).toHaveLength(3);
  });

  it('MmlMap に作業用トラックは含まれない (演奏ハイライト・シーケンサの対象外)', () => {
    const result = compile('P1 o4 c\nW1 o3 e');
    expect(result.map?.tracks.map((t) => t.id)).toEqual(['P1']);
  });

  it('作業用トラック行の後の無宣言行はコンテキストクリアでエラーになる (実機トラックへの混線防止)', () => {
    // W 行の後はコンパイルコンテキストがクリアされるため、無宣言行はエラーになる
    // (W の音符が直前の実機トラックへ混ざることを防止する仕様)
    const result = compile('P1 o4 c\nW1 o3 e\n f g');
    expect(result.success).toBe(false);
    expect(result.diagnostics.some((d) => d.message.includes('トラック指定'))).toBe(true);
  });

  it('@PS 定義と呼び出しが成功し、@PE と独立した番号で管理される', () => {
    const mml = `
      @PE1 = { |, 0, 4, 0, -4 }
      @PS1 = { 0, 10, 20, 30 }
      P1 o4 c @PE1 d @PS1 e @PS0 f @PS255 g
    `;
    const result = compile(mml);
    expect(result.success).toBe(true);
    expect(result.diagnostics).toHaveLength(0);
  });

  it('旧 @SW コマンドは廃止エラーとなり @PS への案内を行う', () => {
    const mml = 'P1 o4 c @SW10 d';
    const result = compile(mml);
    expect(result.success).toBe(false);
    expect(result.diagnostics.some((d) => d.message.includes('@SW は廃止されました。@PS を使用してください'))).toBe(true);
  });

  it('#OCTAVE REVERSE 指定時は < でオクターブが上がり、> で下がる', () => {
    const mml = [
      '#OCTAVE REVERSE',
      'P1 o4 c < d > e',
    ].join('\n');
    const result = compile(mml);
    expect(result.success).toBe(true);

    const p1 = getTrackData(result, 'P1');
    const notes: number[] = [];
    for (let i = 0; i < p1.length; i++) {
      if (p1[i] === 0x00) {
        notes.push(p1[i + 1]);
        i += 5;
      }
    }
    // o4 c (60), < で o5 d (74), > で o4 e (64)
    expect(notes).toEqual([60, 74, 64]);
  });

  it('コメント内の #OCTAVE REVERSE は無視し、複数指定時は最後の #OCTAVE を採用する', () => {
    const mml = [
      '; #OCTAVE REVERSE',
      '#OCTAVE REVERSE',
      '#OCTAVE NORMAL',
      'P1 o4 c < d > e',
    ].join('\n');
    const result = compile(mml);
    expect(result.success).toBe(true);

    const p1 = getTrackData(result, 'P1');
    const notes: number[] = [];
    for (let i = 0; i < p1.length; i++) {
      if (p1[i] === 0x00) {
        notes.push(p1[i + 1]);
        i += 5;
      }
    }
    // NORMAL 扱い: o4 c (60), < で o3 d (50), > で o4 e (64)
    expect(notes).toEqual([60, 50, 64]);
  });
});
