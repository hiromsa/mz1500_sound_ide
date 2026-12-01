import { describe, expect, it } from 'vitest';
import {
  MANUAL_COMMAND_GROUPS,
  MANUAL_EXAMPLES,
  MANUAL_MACROS,
  filterManualCommandGroups,
} from '../helpManualData';

describe('helpManualData', () => {
  it('主要コマンドとマクロ・サンプルが網羅されている', () => {
    const allCommands = MANUAL_COMMAND_GROUPS.flatMap((g) => g.entries.map((e) => e.command));
    expect(allCommands).toContain('#OCTAVE');
    expect(allCommands).toContain('@v');
    expect(allCommands).toContain('@VE');
    expect(allCommands).toContain('@PE / @PS');
    expect(allCommands).toContain('@WN');
    expect(allCommands).toContain('@IN');
    expect(MANUAL_MACROS.map((m) => m.id)).toEqual(['ve', 'pe', 'ps', 'fm']);
    expect(MANUAL_EXAMPLES.length).toBeGreaterThanOrEqual(2);
  });

  it('検索キーワードでコマンドを絞り込める', () => {
    const full = filterManualCommandGroups('');
    expect(full.length).toBe(MANUAL_COMMAND_GROUPS.length);

    const byCommand = filterManualCommandGroups('@IN');
    expect(byCommand.some((g) => g.entries.some((e) => e.command === '@IN'))).toBe(true);

    const byKeyword = filterManualCommandGroups('ノイズ');
    expect(byKeyword.flatMap((g) => g.entries).length).toBeGreaterThanOrEqual(2);

    const none = filterManualCommandGroups('zzzz-nonexistent-command-999');
    expect(none).toHaveLength(0);
  });
});
