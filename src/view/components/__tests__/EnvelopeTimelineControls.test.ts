import { describe, expect, it } from 'vitest';
import { formatEnvelopeDuration } from '../../../utils/envelopeDuration';

describe('formatEnvelopeDuration', () => {
  it('6フレーム未満はミリ秒で表示する', () => {
    expect(formatEnvelopeDuration(0)).toBe('0ms');
    expect(formatEnvelopeDuration(3)).toBe('50ms');
    expect(formatEnvelopeDuration(5)).toBe('83ms');
  });

  it('6フレーム以上は秒単位（小数2桁）で表示する', () => {
    expect(formatEnvelopeDuration(6)).toBe('0.10秒');
    expect(formatEnvelopeDuration(30)).toBe('0.50秒');
    expect(formatEnvelopeDuration(32)).toBe('0.53秒');
    expect(formatEnvelopeDuration(60)).toBe('1.00秒');
    expect(formatEnvelopeDuration(128)).toBe('2.13秒');
  });
});
