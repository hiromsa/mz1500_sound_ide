import { describe, expect, it } from 'vitest';
import { parseOpmPatches } from '../OpmPatchParser';

describe('parseOpmPatches', () => {
  it('VOPM 形式の .opm テキストを FmToneData 配列へ変換する', () => {
    const sample = `
//MiOPMdrv sound bank Paramer Ver2002.04.22
//LFO: LFRQ AMD PMD WF NFRQ
//@:[Num] [Name]
//CH: PAN FL CON AMS PMS SLOT NE
//[OPname]: AR D1R D2R RR D1L TL KS MUL DT1 DT2 AMS-EN

@:0 E.Piano 1
LFO:  0   0   0   0   0
CH: 64   6   4   0   0 120   0
M1: 31  12   4  10   3  45   1   1   0   0   0
C1: 31  18   2   8   6  24   1   1   3   0   0
M2: 31  14   3   9   4  32   2  14   0   0   0
C2: 31   8   1   7   2   0   1   1   0   0   128

//@:1 Brass
CH: 64 5 5 0 0 120 0
M1: 24 10 2 8 2 38 1 1 0 0 0
C1: 20 8 1 6 3 8 1 1 4 0 0
M2: 22 9 2 7 2 12 1 1 1 0 0
C2: 20 6 0 6 2 0 1 1 0 0 0
`;
    const patches = parseOpmPatches(sample);
    expect(patches).toHaveLength(2);

    expect(patches[0]).toMatchObject({
      id: 1,
      name: 'E.Piano 1',
      alg: 4,
      fb: 6,
    });
    expect(patches[0].ops[0]).toEqual({
      ar: 31, d1r: 12, d2r: 4, rr: 10, d1l: 3, tl: 45, ks: 1, mul: 1, dt1: 0, dt2: 0, ame: false,
    });
    expect(patches[0].ops[3].ame).toBe(true);

    expect(patches[1]).toMatchObject({
      id: 2,
      name: 'Brass',
      alg: 5,
      fb: 5,
    });
  });

  it('不完全なパッチ (OP 欠損) は除外する', () => {
    const incomplete = `
@:0 Incomplete
CH: 64 3 4 0 0 120 0
M1: 31 0 0 15 0 0 0 1 0 0 0
`;
    expect(parseOpmPatches(incomplete)).toHaveLength(0);
  });
});
