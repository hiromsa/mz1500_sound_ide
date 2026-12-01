import { describe, expect, it } from 'vitest';
import { resolveMmlHover } from '../mmlHover';

describe('resolveMmlHover', () => {
  it('ヘッダディレクティブと #OCTAVE REVERSE 状態を説明する', () => {
    const mml = [
      '#TITLE "Test"',
      '#OCTAVE REVERSE',
      '#OPM ON',
      'P1 o4 c',
    ].join('\n');

    expect(resolveMmlHover(mml, 1, 2)?.markdown).toContain('#TITLE');
    const reverseHover = resolveMmlHover(mml, 2, 3)?.markdown;
    expect(reverseHover).toContain('REVERSE');
    expect(reverseHover).toContain('上がる: **`<`** ／ 下がる: **`>`**');
    expect(resolveMmlHover(mml, 3, 2)?.markdown).toContain('#OPM');

    const normalMml = '#OCTAVE NORMAL\nP1 o4 c';
    const normalHover = resolveMmlHover(normalMml, 1, 3)?.markdown;
    expect(normalHover).toContain('NORMAL');
    expect(normalHover).toContain('上がる: **`>`** ／ 下がる: **`<`**');
  });

  it('トラック指定子 (P1〜P6 / N1〜N2 / B1 / F1〜F8 / W1) の詳細を返す', () => {
    const mml = [
      'P3 o4 c',
      'P5 o4 c',
      'N1 o4 c',
      'B1 o4 c',
      'F2 o4 c',
      'W1 o4 c',
    ].join('\n');

    expect(resolveMmlHover(mml, 1, 1)?.markdown).toContain('左');
    expect(resolveMmlHover(mml, 1, 1)?.markdown).toContain('@IN');
    expect(resolveMmlHover(mml, 2, 1)?.markdown).toContain('右');
    expect(resolveMmlHover(mml, 3, 1)?.markdown).toContain('ノイズ');
    expect(resolveMmlHover(mml, 4, 1)?.markdown).toContain('音量 `v`・`@VE` 不可');
    expect(resolveMmlHover(mml, 5, 1)?.markdown).toContain('#OPM ON');
    expect(resolveMmlHover(mml, 6, 1)?.markdown).toContain('作業用トラック');
  });

  it('FM 音色・エンベロープマクロ参照で同じファイル内の定義内容をプレビュー表示する', () => {
    const mml = [
      '@1 = {',
      '  /* NAME: E.PIANO 1 */',
      '  4, 6,',
      '  31, 12, 4, 10, 3, 45, 1, 1, 0, 0, 0,',
      '  31, 18, 2,  8, 6, 24, 1, 1, 3, 0, 0,',
      '  31, 14, 3,  9, 4, 32, 2,14, 0, 0, 0,',
      '  31,  8, 1,  7, 2,  0, 1, 1, 0, 0, 0',
      '}',
      '@VE1 = {0x8, 13, 14, |, 12, >, 7, 3, 0}',
      '@PE1 = { |, 0, 3, -3 }',
      '@PS1 = { 0, -20, -50 }',
      'F1 @1 @v100 c',
      'P1 @VE1 @PE1 @PS1 @9 c',
    ].join('\n');

    const fmHover = resolveMmlHover(mml, 12, 4);
    expect(fmHover?.markdown).toContain('E.PIANO 1');
    expect(fmHover?.markdown).toContain('ALG:4');
    expect(fmHover?.markdown).toContain('FB:6');

    const veHover = resolveMmlHover(mml, 13, 5);
    expect(veHover?.markdown).toContain('音量エンベロープ #1');
    expect(veHover?.markdown).toContain('14F');
    expect(veHover?.markdown).toContain('ループ:10');
    expect(veHover?.markdown).toContain('リリース:11');

    const peHover = resolveMmlHover(mml, 13, 10);
    expect(peHover?.markdown).toContain('ピッチエンベロープ #1');
    expect(peHover?.markdown).toContain('0, 3, -3');

    const psHover = resolveMmlHover(mml, 13, 15);
    expect(psHover?.markdown).toContain('ピッチスイープ #1');
    expect(psHover?.markdown).toContain('0, -20, -50');

    const undefHover = resolveMmlHover(mml, 13, 20);
    expect(undefHover?.markdown).toContain('未定義');
  });

  it('マクロ定義ブロック内の繰り返し記法 (0x8) と | / > マーカーを説明する', () => {
    const mml = '@VE1 = {0x8, 13, |, 12, >, 6, 0}\n';

    const repeatHover = resolveMmlHover(mml, 1, 10);
    expect(repeatHover?.markdown).toContain('0x8');
    expect(repeatHover?.markdown).toContain('8 フレーム');

    const loopHover = resolveMmlHover(mml, 1, 18);
    expect(loopHover?.markdown).toContain('ループ復帰位置');

    const releaseHover = resolveMmlHover(mml, 1, 25);
    expect(releaseHover?.markdown).toContain('リリース開始位置');

    // 単なる数値には出さない
    expect(resolveMmlHover(mml, 1, 14)).toBeNull();
  });

  it('スペースなし連結 (o4l8v12t140q7) でもカーソル下のコマンド単位で範囲と説明を返す', () => {
    const mml = 'P1 o4l8v12t140q7K-2D3c4.r8';

    const oHover = resolveMmlHover(mml, 1, 4);
    expect(oHover).toMatchObject({ startColumn: 4, endColumn: 6 });
    expect(oHover?.markdown).toContain('o4');

    const lHover = resolveMmlHover(mml, 1, 6);
    expect(lHover).toMatchObject({ startColumn: 6, endColumn: 8 });
    expect(lHover?.markdown).toContain('8分音符');

    const vHover = resolveMmlHover(mml, 1, 9);
    expect(vHover).toMatchObject({ startColumn: 8, endColumn: 11 });
    expect(vHover?.markdown).toContain('12 / 15');

    const tHover = resolveMmlHover(mml, 1, 13);
    expect(tHover).toMatchObject({ startColumn: 11, endColumn: 15 });
    expect(tHover?.markdown).toContain('140 BPM');

    const qHover = resolveMmlHover(mml, 1, 16);
    expect(qHover).toMatchObject({ startColumn: 15, endColumn: 17 });
    expect(qHover?.markdown).toContain('7/8');

    const kHover = resolveMmlHover(mml, 1, 18);
    expect(kHover).toMatchObject({ startColumn: 17, endColumn: 20 });
    expect(kHover?.markdown).toContain('-2 半音');

    const dHover = resolveMmlHover(mml, 1, 21);
    expect(dHover).toMatchObject({ startColumn: 20, endColumn: 22 });
    expect(dHover?.markdown).toContain('+3');
  });

  it('音符・休符・相対オクターブ・フロー記号・コメント・空白では null を返す (うるささ防止)', () => {
    const mml = [
      '; P1 o4 l8 @1 コメント内は無視',
      '/* o4 v12 */',
      'P1 L [c4. d+8 e^8 {f g a}4 < b > r4]2',
    ].join('\n');

    // コメント内
    expect(resolveMmlHover(mml, 1, 4)).toBeNull();
    expect(resolveMmlHover(mml, 2, 5)).toBeNull();

    // L には出る
    expect(resolveMmlHover(mml, 3, 4)?.markdown).toContain('永久ループ');

    // [ c 4 . d + 8 { < > r 4 ] 2 ではすべて null
    expect(resolveMmlHover(mml, 3, 6)).toBeNull();  // [
    expect(resolveMmlHover(mml, 3, 7)).toBeNull();  // c
    expect(resolveMmlHover(mml, 3, 8)).toBeNull();  // 4
    expect(resolveMmlHover(mml, 3, 9)).toBeNull();  // .
    expect(resolveMmlHover(mml, 3, 12)).toBeNull(); // +
    expect(resolveMmlHover(mml, 3, 18)).toBeNull(); // ^
    expect(resolveMmlHover(mml, 3, 21)).toBeNull(); // {
    expect(resolveMmlHover(mml, 3, 29)).toBeNull(); // <
    expect(resolveMmlHover(mml, 3, 33)).toBeNull(); // >
    expect(resolveMmlHover(mml, 3, 35)).toBeNull(); // r
    expect(resolveMmlHover(mml, 3, 37)).toBeNull(); // ]
    expect(resolveMmlHover(mml, 3, 38)).toBeNull(); // 2
  });
});
