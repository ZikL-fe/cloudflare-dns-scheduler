import { WEEKDAY_SHORT } from '../shared/schedule';

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function dtf(timeZone?: string): Intl.DateTimeFormat {
  const key = timeZone ?? '__local__';
  let fmt = dateTimeFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('zh-CN', {
      ...(timeZone ? { timeZone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    dateTimeFormatters.set(key, fmt);
  }
  return fmt;
}

export function formatDateTime(ms: number | null | undefined, timeZone?: string): string {
  if (!ms) return '—';
  return dtf(timeZone).format(new Date(ms));
}

export function formatTime(ms: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    ...(timeZone ? { timeZone } : {}),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

export function formatTimeWithSeconds(date: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    ...(timeZone ? { timeZone } : {}),
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

export function formatDateLong(date: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    ...(timeZone ? { timeZone } : {}),
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(date);
}

export function relativeTime(ms: number | null | undefined, now: number = Date.now()): string {
  if (!ms) return '从未';
  const diff = now - ms;
  if (diff < 0) return formatCountdown(ms - now);
  if (diff < 10_000) return '刚刚';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  if (total < 60) return `${total} 秒`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
  }
  if (total < 86_400) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }
  const d = Math.floor(total / 86_400);
  const h = Math.floor((total % 86_400) / 3600);
  return h ? `${d} 天 ${h} 小时` : `${d} 天`;
}

export function formatWeekdays(days: number[]): string {
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (sorted.length === 7) return '每天';
  if (sorted.length === 5 && [1, 2, 3, 4, 5].every((d) => sorted.includes(d))) return '工作日';
  if (sorted.length === 2 && sorted.includes(0) && sorted.includes(6)) return '周末';
  return '周' + sorted.map((d) => WEEKDAY_SHORT[d]).join('、');
}

export function shortId(id: string, head = 6, tail = 4): string {
  if (id.length <= head + tail + 1) return id;
  return `${id.slice(0, head)}…${id.slice(-tail)}`;
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
