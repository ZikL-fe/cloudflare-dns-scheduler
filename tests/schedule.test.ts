import { describe, expect, it } from 'vitest';
import { buildTimeline, computeDesired, findNextTransition, formatMinutes, isRuleActiveAt, isValidTimeZone, localTimeParts, parseTimeString, type ScheduleRuleLike } from '../src/shared/schedule.js';

const daily: ScheduleRuleLike = {
  id: 'day',
  label: '白天 · 服务器 A',
  value: '203.0.113.10',
  startMinutes: 8 * 60,
  endMinutes: 16 * 60,
  weekdays: [0, 1, 2, 3, 4, 5, 6],
  enabled: true,
};

describe('schedule utilities', () => {
  it('parses and formats HH:MM', () => {
    expect(parseTimeString('08:00')).toBe(480);
    expect(parseTimeString('23:59')).toBe(1439);
    expect(parseTimeString('24:00')).toBeNull();
    expect(parseTimeString('8:00')).toBeNull();
    expect(formatMinutes(960)).toBe('16:00');
    expect(formatMinutes(0)).toBe('00:00');
  });

  it('validates IANA timezones', () => {
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });

  it('computes local weekday and minutes in Asia/Shanghai', () => {
    const p = localTimeParts('Asia/Shanghai', new Date('2026-12-18T00:00:00Z'));
    expect(p).toEqual({ weekday: 5, minutes: 480 });
  });

  it('switches at 08:00 and 16:00 Shanghai time with end-exclusive boundaries', () => {
    const rg = { timeZone: 'Asia/Shanghai' } as const;
    const t = (utc: string) => computeDesired('198.51.100.20', [daily], rg.timeZone, new Date(utc));
    expect(t('2026-12-18T00:00:00Z')).toMatchObject({ value: '203.0.113.10', source: 'rule', ruleLabel: '白天 · 服务器 A' });
    expect(t('2026-12-18T07:59:59Z').value).toBe('203.0.113.10');
    expect(t('2026-12-18T08:00:00Z')).toMatchObject({ value: '198.51.100.20', source: 'default' });
    expect(t('2026-12-17T23:59:59Z').value).toBe('198.51.100.20');
    expect(t('2026-12-18T00:00:00Z').ruleId).toBe('day');
  });

  it('honours first-match priority and enabled flags', () => {
    const rules: ScheduleRuleLike[] = [
      { ...daily, id: 'later', sortOrder: 1, value: '203.0.113.30' },
      { ...daily, id: 'disabled', sortOrder: 0, enabled: false, value: '203.0.113.40' },
      { ...daily, id: 'first', sortOrder: 0, value: '203.0.113.10' },
    ];
    const result = computeDesired('198.51.100.20', rules, 'Asia/Shanghai', new Date('2026-12-18T02:00:00Z'));
    expect(result.ruleId).toBe('first');
    expect(result.value).toBe('203.0.113.10');
  });

  it('handles overnight windows using the start weekday', () => {
    const overnight: ScheduleRuleLike = {
      id: 'night',
      label: '夜间',
      value: '203.0.113.99',
      startMinutes: 22 * 60,
      endMinutes: 6 * 60,
      weekdays: [5], // Friday night into Saturday morning
      enabled: true,
    };
    // Friday 22:30 CST = Friday 14:30Z
    expect(computeDesired('D', [overnight], 'Asia/Shanghai', new Date('2026-12-18T14:30:00Z')).value).toBe('203.0.113.99');
    // Saturday 05:30 CST = Friday 21:30Z
    expect(computeDesired('D', [overnight], 'Asia/Shanghai', new Date('2026-12-18T21:30:00Z')).value).toBe('203.0.113.99');
    // Saturday 06:00 CST = Friday 22:00Z -> end exclusive
    expect(computeDesired('D', [overnight], 'Asia/Shanghai', new Date('2026-12-18T22:00:00Z')).value).toBe('D');
    // Saturday 23:00 CST should be default (Saturday not listed as start day)
    expect(computeDesired('D', [overnight], 'Asia/Shanghai', new Date('2026-12-19T15:00:00Z')).value).toBe('D');
    // Friday 05:30 CST belongs to Thursday night, which is not listed
    expect(computeDesired('D', [overnight], 'Asia/Shanghai', new Date('2026-12-18T21:30:00Z')).value).toBe('203.0.113.99');
    expect(computeDesired('D', [overnight], 'Asia/Shanghai', new Date('2026-12-17T21:30:00Z')).value).toBe('D');
    expect(isRuleActiveAt(overnight, 5, 22 * 60)).toBe(true);
    expect(isRuleActiveAt(overnight, 6, 6 * 60)).toBe(false);
  });

  it('supports restricted weekdays', () => {
    const weekdaysRule: ScheduleRuleLike = { ...daily, weekdays: [1, 2, 3, 4, 5] };
    // Friday 10:00 CST active
    expect(computeDesired('B', [weekdaysRule], 'Asia/Shanghai', new Date('2026-12-18T02:00:00Z')).value).toBe('203.0.113.10');
    // Saturday 10:00 CST falls back
    expect(computeDesired('B', [weekdaysRule], 'Asia/Shanghai', new Date('2026-12-19T02:00:00Z')).value).toBe('B');
  });

  it('finds the next transition from inside an active window', () => {
    const next = findNextTransition('B', [daily], 'Asia/Shanghai', new Date('2026-12-18T07:59:30Z'));
    expect(next).toMatchObject({ value: 'B', at: Date.parse('2026-12-18T08:00:00Z') });
    const morning = findNextTransition('B', [daily], 'Asia/Shanghai', new Date('2026-12-18T00:00:00Z'));
    expect(morning).toMatchObject({ value: 'B', at: Date.parse('2026-12-18T08:00:00Z') });
    const evening = findNextTransition('B', [daily], 'Asia/Shanghai', new Date('2026-12-18T12:00:00Z'));
    expect(evening).toMatchObject({ value: '203.0.113.10', at: Date.parse('2026-12-19T00:00:00Z') });
  });

  it('returns null when the schedule never changes value', () => {
    expect(findNextTransition('A', [], 'Asia/Shanghai', new Date())).toBeNull();
    expect(findNextTransition('A', [{ ...daily, value: 'A' }], 'Asia/Shanghai', new Date())).toBeNull();
  });

  it('materialises a contiguous 24h timeline', () => {
    const from = new Date('2026-12-18T00:00:00Z'); // 08:00 CST
    const segments = buildTimeline('B', [daily], 'Asia/Shanghai', from, 24, 5);
    expect(segments[0].value).toBe('203.0.113.10');
    expect(segments[0].start).toBe(from.getTime());
    expect(segments[0].startLabel).toBe('08:00');
    expect(segments[0].endLabel).toBe('16:00');
    expect(segments[0].end).toBe(Date.parse('2026-12-18T08:00:00Z'));
    expect(segments[1].value).toBe('B');
    expect(segments[segments.length - 1].end - segments[0].start).toBe(24 * 3_600_000);
    for (let i = 1; i < segments.length; i++) expect(segments[i].start).toBe(segments[i - 1].end);
  });

  it('handles DST zones without throwing', () => {
    const date = new Date('2026-03-08T07:00:00Z'); // 03:00 EDT after spring forward
    expect(() => computeDesired('B', [daily], 'America/New_York', date)).not.toThrow();
    expect(buildTimeline('B', [daily], 'America/New_York', date, 24, 15).length).toBeGreaterThan(0);
  });
});
