/**
 * MML 定義ブロック → エディタデータ ローダー (mmlDefinitionLoader) のテスト。
 * 各エディタ (FM TONE / VOL ENV / PITCH ENV) の「ID 変更時の定義内容ロード」の基幹ロジックを検証する。
 */
import { describe, expect, it } from 'vitest';
import {
  isIdDefined,
  loadFmToneDefinition,
  loadPitchEnvDefinition,
  loadPitchSweepDefinition,
  loadVolEnvDefinition,
} from '../mmlDefinitionLoader';

describe('loadVolEnvDefinition', () => {
  it('ループ / リリース マーカー付きの 1 行定義を読み込む (エディタ出力の `| 12` 形式にも対応)', () => {
    const content = '@VE2 = { 15, 14, | 12, 11, > 8, 5, 2, 0 }\n';
    const loaded = loadVolEnvDefinition(content, 2);
    expect(loaded).not.toBeNull();
    expect(loaded?.data).toEqual([15, 14, 12, 11, 8, 5, 2, 0]);
    expect(loaded?.loopPoint).toBe(2);
    expect(loaded?.releasePoint).toBe(4);
  });

  it('カンマ区切りのマーカー書式 (`|,`) も読み込める', () => {
    const content = '@VE2 = { 15, 14, |, 12, 11, >, 8, 5, 2, 0 }\n';
    const loaded = loadVolEnvDefinition(content, 2);
    expect(loaded?.data).toEqual([15, 14, 12, 11, 8, 5, 2, 0]);
    expect(loaded?.loopPoint).toBe(2);
    expect(loaded?.releasePoint).toBe(4);
  });

  it('複数行 (折り返し) 定義を読み込める', () => {
    const content = [
      '@VE3 = {',
      '  15,',
      '  12, 10,',
      '  8, 5',
      '}',
    ].join('\n');
    const loaded = loadVolEnvDefinition(content, 3);
    expect(loaded?.data).toEqual([15, 12, 10, 8, 5]);
    expect(loaded?.loopPoint).toBe(-1);
    expect(loaded?.releasePoint).toBe(-1);
  });

  it('定義されていない ID は null を返す', () => {
    expect(loadVolEnvDefinition('@VE2 = { 15, 14 }\n', 9)).toBeNull();
  });

  it('利用箇所のみで定義が無い ID は null を返す', () => {
    const content = 'P1 c @VE3 d\n';
    expect(loadVolEnvDefinition(content, 3)).toBeNull();
  });

  it('旧書式 (@v) は @VE へ一本化されたため定義として認識しない', () => {
    const content = '@v4 = { 10, 5 }\n';
    expect(loadVolEnvDefinition(content, 4)).toBeNull();
  });

  it('範囲外の音量値は 0-15 にクランプされる', () => {
    const content = '@VE1 = { 20, -3, 8 }\n';
    const loaded = loadVolEnvDefinition(content, 1);
    expect(loaded?.data).toEqual([15, 0, 8]);
  });

  it('繰り返し記法 (0x8 / 15x3 / 10×2) を展開しループ・リリース位置も正しく計算する', () => {
    const content = '@VE1 = {0x8, 13,14,15,14,13,|,12,>,7,6,5,4,3,2,1}\n';
    const loaded = loadVolEnvDefinition(content, 1);
    expect(loaded).not.toBeNull();
    expect(loaded?.data).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0,
      13, 14, 15, 14, 13, 12,
      7, 6, 5, 4, 3, 2, 1,
    ]);
    expect(loaded?.loopPoint).toBe(13);
    expect(loaded?.releasePoint).toBe(14);
  });
});

describe('loadPitchEnvDefinition', () => {
  it('ループ マーカー付き定義を読み込む (負値も保持)', () => {
    const content = '@PE1 = { |, 0, 3, 6, -8, -6 }\n';
    const loaded = loadPitchEnvDefinition(content, 1);
    expect(loaded?.data).toEqual([0, 3, 6, -8, -6]);
    expect(loaded?.loopPoint).toBe(0);
  });

  it('/* NAME: ... */ 付き複数行かつ 0x8 繰り返しを含む定義を読み込める', () => {
    const content = [
      '@PE1 = {',
      '  /* NAME: UNNAMED */',
      '  0x8, |, 1, 2, 3, 2, 1, 0, -1, -2, -3, -2, -1, 0, 1',
      '}',
    ].join('\n');
    const loaded = loadPitchEnvDefinition(content, 1);
    expect(loaded).not.toBeNull();
    expect(loaded?.name).toBe('UNNAMED');
    expect(loaded?.data).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0,
      1, 2, 3, 2, 1, 0, -1, -2, -3, -2, -1, 0, 1,
    ]);
    expect(loaded?.loopPoint).toBe(8);
  });

  it('定義されていない ID は null を返す', () => {
    expect(loadPitchEnvDefinition('@PE1 = { 0, 3 }\n', 2)).toBeNull();
  });
});

describe('loadFmToneDefinition', () => {
  const fmToneMml = [
    '@5 = {',
    '  /* TEST TONE */',
    '  /* ALG=4, FB=3 */',
    '  4, 3,',
    '  /* OP1: AR, D1R, D2R, RR, D1L, TL, KS, MUL, DT1, DT2, AME */',
    '  31, 10, 5, 7, 3, 20, 1, 2, 3, 0, 1 ; Carrier,',
    '  /* OP2 */',
    '  20, 8, 4, 6, 2, 30, 0, 1, 1, 1, 0,',
    '  /* OP3 */',
    '  15, 6, 3, 5, 1, 40, 1, 0, 0, 2, 0,',
    '  /* OP4 (Carrier) */',
    '  25, 9, 2, 8, 4, 50, 2, 3, 4, 3, 1,',
    '}',
  ].join('\n');

  it('複数行の FM 音色定義から音色名・ALG・FB・各 OP パラメータを復元する', () => {
    const loaded = loadFmToneDefinition(fmToneMml, 5);
    expect(loaded).not.toBeNull();
    expect(loaded?.id).toBe(5);
    expect(loaded?.name).toBe('TEST TONE');
    expect(loaded?.alg).toBe(4);
    expect(loaded?.fb).toBe(3);

    const op1 = loaded?.ops[0];
    expect(op1).toEqual({ ar: 31, d1r: 10, d2r: 5, rr: 7, d1l: 3, tl: 20, ks: 1, mul: 2, dt1: 3, dt2: 0, ame: true });
    expect(loaded?.ops[1].ame).toBe(false);
    expect(loaded?.ops[3].tl).toBe(50);
    expect(loaded?.ops[3].ame).toBe(true);
  });

  it('エディタ新出力書式 (/* ALG, FB */ ラベル・OP個別ラベルなし) からも復元できる', () => {
    const mml = [
      '@2 = {',
      '  /* NAME: E.PIANO 1 */',
      '  /* ALG, FB */',
      '  4, 6,',
      '  /* AR, D1R, D2R, RR, D1L, TL, KS, MUL, DT1, DT2, AME */',
      '  31, 12, 4, 10, 3, 45, 1, 1, 0, 0, 0,',
      '  31, 18, 2, 8, 6, 24, 1, 1, 3, 0, 0,',
      '  31, 14, 3, 9, 4, 32, 2, 14, 0, 0, 0,',
      '  31, 8, 1, 7, 2, 0, 1, 1, 0, 0, 0',
      '}',
    ].join('\n');
    const loaded = loadFmToneDefinition(mml, 2);
    expect(loaded).not.toBeNull();
    expect(loaded?.name).toBe('E.PIANO 1');
    expect(loaded?.alg).toBe(4);
    expect(loaded?.fb).toBe(6);
    expect(loaded?.ops[0]).toEqual({
      ar: 31, d1r: 12, d2r: 4, rr: 10, d1l: 3, tl: 45, ks: 1, mul: 1, dt1: 0, dt2: 0, ame: false,
    });
    expect(loaded?.ops[1]).toEqual({
      ar: 31, d1r: 18, d2r: 2, rr: 8, d1l: 6, tl: 24, ks: 1, mul: 1, dt1: 3, dt2: 0, ame: false,
    });
  });

  it('パラメータ数が不足している定義は null を返す', () => {
    const shortMml = '@5 = { 4, 3, 31, 10, 5 }';
    expect(loadFmToneDefinition(shortMml, 5)).toBeNull();
  });

  it('定義されていない ID は null を返す', () => {
    expect(loadFmToneDefinition(fmToneMml, 6)).toBeNull();
  });
});

describe('extractDefinitionName via load functions', () => {
  it('FM TONE: /* NAME: xxx */ から音色名を読み取れる', () => {
    const mml = [
      '@1 = {',
      '  /* NAME: Electric Piano Custom */',
      '  /* ALG=4, FB=3 */',
      '  4, 3,',
      '  31, 10, 5, 7, 3, 20, 1, 2, 3, 0, 1,',
      '  20, 8, 4, 6, 2, 30, 0, 1, 1, 1, 0,',
      '  15, 6, 3, 5, 1, 40, 1, 0, 0, 2, 0,',
      '  25, 9, 2, 8, 4, 50, 2, 3, 4, 3, 1',
      '}',
    ].join('\n');
    const loaded = loadFmToneDefinition(mml, 1);
    expect(loaded?.name).toBe('Electric Piano Custom');
  });

  it('VOL ENV: /* name: Pluck Fast */ (小文字) からエンベロープ名を読み取れる', () => {
    const mml = [
      '@VE2 = {',
      '  /* name: Pluck Fast */',
      '  15, 12, 9, 6, 3, 0',
      '}',
    ].join('\n');
    const loaded = loadVolEnvDefinition(mml, 2);
    expect(loaded?.name).toBe('Pluck Fast');
  });

  it('PITCH ENV: /* NAME: Slow Vibrato */ からエンベロープ名を読み取れる', () => {
    const mml = [
      '@PE1 = {',
      '  /* NAME: Slow Vibrato */',
      '  | 0, 1, 2, 1, 0, -1, -2, -1',
      '}',
    ].join('\n');
    const loaded = loadPitchEnvDefinition(mml, 1);
    expect(loaded?.name).toBe('Slow Vibrato');
  });

  it('後方互換: NAME: が無い単なるコメント /* Retro Synth */ もフォールバックで名前として認識する', () => {
    const mml = [
      '@VE5 = {',
      '  /* Retro Synth */',
      '  15, 10, 5',
      '}',
    ].join('\n');
    const loaded = loadVolEnvDefinition(mml, 5);
    expect(loaded?.name).toBe('Retro Synth');
  });
});

describe('isIdDefined', () => {
  const content = [
    '@VE2 = { 15, 14 }',
    'P1 c @VE2 d @VE3 e',
  ].join('\n');

  it('定義ブロックが存在する ID は true を返す', () => {
    expect(isIdDefined(content, 'volEnv', 2)).toBe(true);
  });

  it('利用箇所のみの ID は false を返す', () => {
    expect(isIdDefined(content, 'volEnv', 3)).toBe(false);
  });

  it('種別が異なる同一 ID は定義済みと判定しない', () => {
    expect(isIdDefined(content, 'tone', 2)).toBe(false);
  });

  it('@PS 定義を判定できる', () => {
    const psContent = '@PS5 = { 0, 10, 20 }';
    expect(isIdDefined(psContent, 'pitchSweep', 5)).toBe(true);
    expect(isIdDefined(psContent, 'pitchSweep', 6)).toBe(false);
  });
});

describe('loadPitchSweepDefinition', () => {
  it('ピッチスイープ定義を読み込む', () => {
    const content = [
      '@PS1 = {',
      '  /* NAME: Rise */',
      '  0, 10, 20, 30, 40',
      '}',
    ].join('\n');

    const loaded = loadPitchSweepDefinition(content, 1);
    expect(loaded).not.toBeNull();
    expect(loaded?.name).toBe('Rise');
    expect(loaded?.data).toEqual([0, 10, 20, 30, 40]);
    expect(loaded?.loopPoint).toBe(-1);
  });

  it('ループ付きのピッチスイープ定義を読み込む', () => {
    const content = '@PS2 = { 0, 5, | 10, 15 }\n';
    const loaded = loadPitchSweepDefinition(content, 2);
    expect(loaded).not.toBeNull();
    expect(loaded?.data).toEqual([0, 5, 10, 15]);
    expect(loaded?.loopPoint).toBe(2);
  });

  it('繰り返し記法 (0x4 / -10×3) を含むピッチスイープ定義を読み込む', () => {
    const content = '@PS3 = { 0x4, -10×3 }\n';
    const loaded = loadPitchSweepDefinition(content, 3);
    expect(loaded?.data).toEqual([0, 0, 0, 0, -10, -10, -10]);
  });

  it('存在しない ID は null を返す', () => {
    const content = '@PS1 = { 0, 10 }\n';
    expect(loadPitchSweepDefinition(content, 99)).toBeNull();
  });
});
