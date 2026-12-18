/**
 * Pure, timezone-aware weekly schedule evaluation shared by the API, scheduler,
 * tests and (for previews only) the browser. All day/time semantics are local
 * to the target's IANA timezone.
 */

export interface ScheduleRuleLike {
  id?: string;
  label: string;
  value: string;
  /** Minutes since local midnight, inclusive. */
  startMinutes: number;
  /** Minutes since local midnight, exclusive. May be smaller than start (overnight). */
  endMinutes: number;
  /** 0 = Sunday … 6 = Saturday. For overnight windows the weekday is the start day. */
  weekdays: number[];
  enabled: boolean;
  sortOrder?: number;
}

export interface DesiredState {
  value: string;
  source: 'rule' | 'default';
  ruleId: string | null;
  ruleLabel: string | null;
  weekday: number;
  minutes: number;
}

export interface NextTransition {
  at: number;
  value: string;
  ruleId: string | null;
  ruleLabel: string | null;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/** Returns local weekday (0=Sun) and minutes since local midnight in `timeZone`. */
export function localTimeParts(timeZone: string, date: Date = new Date()): { weekday: number; minutes: number } {
  const parts = formatterFor(timeZone).formatToParts(date);
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'weekday') weekday = WEEKDAY_INDEX[part.value] ?? 0;
    else if (part.type === 'hour') hour = Number(part.value);
    else if (part.type === 'minute') minute = Number(part.value);
  }
  // Some engines can emit "24" at midnight despite h23; normalise defensively.
  if (hour === 24) hour = 0;
  return { weekday, minutes: hour * 60 + minute };
}

export function parseTimeString(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatMinutes(minutes: number): string {
  const normalised = ((minutes % 1440) + 1440) % 1440;
  const h = Math.floor(normalised / 60);
  const m = normalised % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function hasDay(weekdays: readonly number[], day: number): boolean {
  return weekdays.includes(day);
}

/**
 * Day mask semantics:
 *  - Same-day window (start < end): active on listed weekdays inside [start, end).
 *  - Overnight window (start > end): the listed weekday is the day the window STARTS.
 *    It is active from start until local midnight, and on the following day before end.
 */
export function isRuleActiveAt(rule: ScheduleRuleLike, weekday: number, minutes: number): boolean {
  if (!rule.enabled || rule.weekdays.length === 0) return false;
  const { startMinutes: start, endMinutes: end } = rule;
  if (start === end) {
    // Defensive fallback; the API rejects zero-length rules. Treat as a full local day.
    return hasDay(rule.weekdays, weekday);
  }
  if (start < end) {
    return hasDay(rule.weekdays, weekday) && minutes >= start && minutes < end;
  }
  const previousDay = (weekday + 6) % 7;
  return (hasDay(rule.weekdays, weekday) && minutes >= start) || (hasDay(rule.weekdays, previousDay) && minutes < end);
}

export function sortRules<T extends ScheduleRuleLike>(rules: readonly T[]): T[] {
  return rules
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => {
      const ao = a.rule.sortOrder ?? a.index;
      const bo = b.rule.sortOrder ?? b.index;
      return ao - bo || a.index - b.index;
    })
    .map(({ rule }) => rule);
}

export function computeDesired(
  defaultValue: string,
  rules: readonly ScheduleRuleLike[],
  timeZone: string,
  date: Date = new Date(),
): DesiredState {
  const { weekday, minutes } = localTimeParts(timeZone, date);
  for (const rule of sortRules(rules)) {
    if (isRuleActiveAt(rule, weekday, minutes)) {
      return {
        value: rule.value,
        source: 'rule',
        ruleId: rule.id ?? null,
        ruleLabel: rule.label || null,
        weekday,
        minutes,
      };
    }
  }
  return { value: defaultValue, source: 'default', ruleId: null, ruleLabel: null, weekday, minutes };
}

/**
 * Finds the next local-time boundary at which the effective value changes.
 * Weekly schedules repeat, so scanning seven days is sufficient to prove there
 * is no upcoming change. Returns null when only one value is ever used.
 */
export function findNextTransition(
  defaultValue: string,
  rules: readonly ScheduleRuleLike[],
  timeZone: string,
  from: Date = new Date(),
  maxDays = 7,
): NextTransition | null {
  const current = computeDesired(defaultValue, rules, timeZone, from);
  // Align to the next minute boundary: schedules cannot change between minutes.
  let cursor = Math.floor(from.getTime() / 60_000) * 60_000;
  const steps = Math.floor(maxDays * 1440);
  for (let i = 0; i < steps; i++) {
    cursor += 60_000;
    const at = new Date(cursor);
    const next = computeDesired(defaultValue, rules, timeZone, at);
    if (next.value !== current.value) {
      return { at: cursor, value: next.value, ruleId: next.ruleId, ruleLabel: next.ruleLabel };
    }
  }
  return null;
}

/**
 * Materialises the next 24 hours into display-ready runs. Used by the UI
 * timeline; each run covers a contiguous span of local time with one value.
 */
export interface TimelineSegment {
  value: string;
  source: 'rule' | 'default';
  ruleLabel: string | null;
  /** Epoch milliseconds at which this run starts. */
  start: number;
  /** Epoch milliseconds at which this run ends. */
  end: number;
  startLabel: string;
  endLabel: string;
}

export function buildTimeline(
  defaultValue: string,
  rules: readonly ScheduleRuleLike[],
  timeZone: string,
  from: Date = new Date(),
  hours = 24,
  stepMinutes = 5,
): TimelineSegment[] {
  const startMs = Math.floor(from.getTime() / (stepMinutes * 60_000)) * stepMinutes * 60_000;
  const totalMs = hours * 3_600_000;
  const steps = Math.round(totalMs / (stepMinutes * 60_000));
  const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const segments: TimelineSegment[] = [];
  let run: TimelineSegment | null = null;
  for (let i = 0; i < steps; i++) {
    const t = startMs + i * stepMinutes * 60_000;
    const state = computeDesired(defaultValue, rules, timeZone, new Date(t));
    if (run && run.value === state.value) {
      run.end = t + stepMinutes * 60_000;
      run.endLabel = timeFmt.format(new Date(run.end));
    } else {
      if (run) segments.push(run);
      run = {
        value: state.value,
        source: state.source,
        ruleLabel: state.ruleLabel,
        start: t,
        end: t + stepMinutes * 60_000,
        startLabel: timeFmt.format(new Date(t)),
        endLabel: timeFmt.format(new Date(t + stepMinutes * 60_000)),
      };
    }
  }
  if (run) segments.push(run);
  return segments;
}

export const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六'] as const;
