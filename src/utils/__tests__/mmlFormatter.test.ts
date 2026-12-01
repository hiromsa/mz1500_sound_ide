import { describe, expect, it } from 'vitest';
import {
  applyMmlLineComment,
  formatMmlDocument,
  formatMmlSelection,
  resolveTargetLineRange,
} from '../mmlFormatter';
import { MmlCompiler } from '../../core/mml/MmlCompiler';
import { SAMPLE_MML_FILES } from '../../data/sampleMmlSongs';

describe('resolveTargetLineRange', () => {
  it('returns the cursor line when selection is empty', () => {
    expect(
      resolveTargetLineRange({
        startLineNumber: 5,
        startColumn: 3,
        endLineNumber: 5,
        endColumn: 3,
      }),
    ).toEqual({ startLine: 5, endLine: 5 });
  });

  it('excludes trailing next line when endColumn === 1 on multi-line selection', () => {
    expect(
      resolveTargetLineRange({
        startLineNumber: 2,
        startColumn: 1,
        endLineNumber: 5,
        endColumn: 1,
      }),
    ).toEqual({ startLine: 2, endLine: 4 });
  });

  it('keeps endLine when endColumn > 1', () => {
    expect(
      resolveTargetLineRange({
        startLineNumber: 2,
        startColumn: 4,
        endLineNumber: 4,
        endColumn: 8,
      }),
    ).toEqual({ startLine: 2, endLine: 4 });
  });
});

describe('applyMmlLineComment', () => {
  it('comments out non-empty lines while preserving minimum common indentation and blank lines', () => {
    const src = ['@1 = {', '  4, 6,', '', '  31, 12, 4', '}'].join('\n');
    const out = applyMmlLineComment(src, 2, 4, 'comment');
    expect(out).toBe(['@1 = {', '  ; 4, 6,', '', '  ; 31, 12, 4', '}'].join('\n'));
  });

  it('adds another comment level on already commented lines so uncomment round-trips cleanly', () => {
    const src = ['; header comment', 'P1 cdef', 'P1 gabc'].join('\n');
    const commented = applyMmlLineComment(src, 1, 3, 'comment');
    expect(commented).toBe(['; ; header comment', '; P1 cdef', '; P1 gabc'].join('\n'));

    const uncommented = applyMmlLineComment(commented, 1, 3, 'uncomment');
    expect(uncommented).toBe(src);
  });

  it('uncomments ; and single / line comments without touching /* block comments */', () => {
    const src = ['; P1 o4 cdef', '/ P2 gabc', '  /* NAME: PIANO */', 'P3 a b c'].join('\n');
    const out = applyMmlLineComment(src, 1, 4, 'uncomment');
    expect(out).toBe(['P1 o4 cdef', 'P2 gabc', '  /* NAME: PIANO */', 'P3 a b c'].join('\n'));
  });

  it('toggles comments based on whether all non-empty lines in range are commented', () => {
    const src = ['; P1 c4 d4', 'P1 e4 f4'].join('\n');
    const toggledOn = applyMmlLineComment(src, 1, 2, 'toggle');
    expect(toggledOn).toBe(['; ; P1 c4 d4', '; P1 e4 f4'].join('\n'));

    const toggledOff = applyMmlLineComment(toggledOn, 1, 2, 'toggle');
    expect(toggledOff).toBe(src);
  });
});

describe('formatMmlDocument & formatMmlSelection', () => {
  it('normalizes directives, inline macros, FM tone columns, track spacing, and trailing comments', () => {
    const messy = [
      '  #title   "My Song; Demo"  ; title note  ',
      '  #octave   reverse  ',
      '  #opm  on',
      '',
      '',
      '',
      '@ve1={15,14, 12,|  10,> 6,0}   ; env  ',
      '@1   =   {',
      '/* NAME: LEAD */',
      '4,   6,',
      '31,12,4,10,3,45,1,1,0,0,0,',
      '31,8,1,7,2,0,1,1,0,0,0',
      '}',
      '',
      '  P1   L  o5l8v13q7  c4d4  e4^8  {f g a}4  [ c d ]2   ; melody ',
      'P1,P2   t130  o4   <c4  >>d4',
      '  o4 c d e f  ',
    ].join('\n');

    const formatted = formatMmlDocument(messy);
    expect(formatted).toBe(
      [
        '#TITLE "My Song; Demo"  ; title note',
        '#OCTAVE REVERSE',
        '#OPM ON',
        '',
        '@VE1 = { 15, 14, 12, | 10, > 6, 0 }  ; env',
        '@1 = {',
        '  /* NAME: LEAD */',
        '  4, 6,',
        '  31, 12, 4, 10, 3, 45, 1, 1, 0, 0, 0,',
        '  31,  8, 1,  7, 2,  0, 1, 1, 0, 0, 0',
        '}',
        '',
        'P1 L o5 l8 v13 q7 c4 d4 e4^8 {f g a}4 [ c d ]2  ; melody',
        'P1,P2 t130 o4 < c4 >> d4',
        '  o4 c d e f',
      ].join('\n'),
    );

    // べき等性 (2回実行しても変化しない)
    expect(formatMmlDocument(formatted)).toBe(formatted);
  });

  it('formats only the selected line range without touching surrounding lines', () => {
    const src = [
      '#title   "Unchanged"',
      'P1   o4l8   c4d4e4f4',
      'P2   o3l4   c2d2',
    ].join('\n');

    const selectedFormatted = formatMmlSelection(src, 2, 2);
    expect(selectedFormatted).toBe(
      [
        '#title   "Unchanged"',
        'P1 o4 l8 c4 d4 e4 f4',
        'P2   o3l4   c2d2',
      ].join('\n'),
    );
  });

  it('preserves byte-for-byte identical compiled output across all SAMPLE_MML_FILES', () => {
    const compiler = new MmlCompiler();

    for (const file of SAMPLE_MML_FILES) {
      const originalResult = compiler.compile(file.content);
      const formatted = formatMmlDocument(file.content);
      const formattedResult = compiler.compile(formatted);

      expect(originalResult.success, `${file.relativePath} original compile`).toBe(true);
      expect(formattedResult.success, `${file.relativePath} formatted compile`).toBe(true);
      expect(formattedResult.musicData, `${file.relativePath} binary equivalence`).toEqual(
        originalResult.musicData,
      );
      expect(formatMmlDocument(formatted), `${file.relativePath} idempotency`).toBe(formatted);
    }
  });
});
