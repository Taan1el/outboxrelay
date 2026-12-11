import { describe, it, expect } from 'vitest';
import { formatClock, formatEur } from '../utils/format.js';
import { draftPolicy, formatShare, formatWait, parseFailureRate } from '../components/FaultSimulator.js';

describe('format helpers', () => {
  it('pads the clock to HH:MM:SS', () => {
    const d = new Date(2026, 2, 1, 4, 5, 9);
    expect(formatClock(d.getTime())).toBe('04:05:09');
    expect(formatClock(d.toISOString())).toBe('04:05:09');
  });

  it('prints euro amounts with two decimals', () => {
    expect(formatEur(499)).toBe('EUR 499.00');
    expect(formatEur(0.5)).toBe('EUR 0.50');
  });
});

describe('retry policy preview helpers', () => {
  it('prints waits in seconds, minutes or hours', () => {
    expect(formatWait(0)).toBe('0 s');
    expect(formatWait(6000)).toBe('6 s');
    expect(formatWait(119_000)).toBe('119 s');
    expect(formatWait(1_022_000)).toBe('17 min');
    expect(formatWait(4_860_000)).toBe('81 min');
    expect(formatWait(4_860_000 + 3_600_000)).toBe('2.4 h');
  });

  it('never prints a share that exists as 0%', () => {
    expect(formatShare(0)).toBe('0%');
    expect(formatShare(0.125)).toBe('12.5%');
    expect(formatShare(1)).toBe('100%');
    expect(formatShare(0.0004)).toBe('< 0.1%');
  });

  it('reads the form into a policy only when the server would accept it', () => {
    const saved = { maxAttempts: 3, backoffBaseMs: 2000, backoffMaxMs: 60000 };
    expect(draftPolicy({ maxAttempts: '4', backoffBaseMs: '500', backoffMaxMs: '60000' }, saved)).toEqual({
      maxAttempts: 4,
      backoffBaseMs: 500,
      backoffMaxMs: 60000,
    });
    expect(draftPolicy({ maxAttempts: '', backoffBaseMs: '2000', backoffMaxMs: '60000' }, saved)).toBeNull();
    expect(draftPolicy({ maxAttempts: '2.5', backoffBaseMs: '2000', backoffMaxMs: '60000' }, saved)).toBeNull();
    expect(draftPolicy({ maxAttempts: '11', backoffBaseMs: '2000', backoffMaxMs: '60000' }, saved)).toBeNull();
    expect(draftPolicy({ maxAttempts: '3', backoffBaseMs: '2000', backoffMaxMs: '1000' }, saved)).toBeNull();
  });

  it('reads a failure rate only when it is a whole number from 0 to 100', () => {
    expect(parseFailureRate('0')).toBe(0);
    expect(parseFailureRate('25')).toBe(25);
    expect(parseFailureRate(' 100 ')).toBe(100);
    for (const bad of ['', ' ', '101', '-1', '12.5', '1e1', 'abc', '1000']) expect(parseFailureRate(bad)).toBeNull();
  });
});
