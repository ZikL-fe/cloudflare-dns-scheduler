import net from 'node:net';
import ipaddr from 'ipaddr.js';
import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import { maskToWeekdays, weekdaysToMask } from './db.js';
import { decryptSecret } from './crypto.js';
import { HttpError } from './errors.js';
import { formatMinutes } from '../shared/schedule.js';

export const SUPPORTED_TYPES = ['A', 'AAAA', 'CNAME'] as const;
export const ALLOWED_TTLS = [60, 300, 600, 900, 1800, 3600, 7200, 18000, 43200, 86400] as const;

export interface IntegrationRow {
  id: string;
  name: string;
  token_ct: string;
  token_iv: string;
  token_tag: string;
  token_last4: string;
  created_at: number;
  updated_at: number;
}

export interface TargetRow {
  id: string;
  name: string;
  integration_id: string;
  zone_id: string;
  zone_name: string | null;
  record_id: string;
  record_name: string;
  record_type: string;
  timezone: string;
  default_value: string;
  ttl: number;
  proxied: number;
  enabled: number;
  last_value: string | null;
  last_checked_at: number | null;
  last_applied_at: number | null;
  last_error: string | null;
  failure_count: number;
  next_retry_at: number;
  created_at: number;
  updated_at: number;
}

export interface RuleRow {
  id: string;
  target_id: string;
  label: string;
  value: string;
  start_minutes: number;
  end_minutes: number;
  weekdays: number;
  enabled: number;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

export interface RuleDto {
  id: string;
  label: string;
  value: string;
  start: string;
  end: string;
  weekdays: number[];
  enabled: boolean;
  sortOrder: number;
}

export interface RuleInput {
  id?: string;
  label: string;
  value: string;
  start: string;
  end: string;
  weekdays: number[];
  enabled: boolean;
}

export function getIntegration(db: Db, id: string): IntegrationRow | undefined {
  return db.prepare('SELECT * FROM integrations WHERE id = ?').get(id) as IntegrationRow | undefined;
}

export function decryptIntegrationToken(integration: IntegrationRow, config: AppConfig): string {
  return decryptSecret(
    { ct: integration.token_ct, iv: integration.token_iv, tag: integration.token_tag },
    config.masterKey,
    `cf-token:${integration.id}`,
  );
}

export function getTarget(db: Db, id: string): TargetRow | undefined {
  return db.prepare('SELECT * FROM targets WHERE id = ?').get(id) as TargetRow | undefined;
}

export function getRules(db: Db, targetId: string): RuleRow[] {
  return db.prepare('SELECT * FROM rules WHERE target_id = ? ORDER BY sort_order ASC, created_at ASC').all(targetId) as RuleRow[];
}

/** Loads all rules grouped by target_id in a single query to avoid N+1 reads. */
export function getAllRulesMap(db: Db): Map<string, RuleRow[]> {
  const rows = db.prepare('SELECT * FROM rules ORDER BY target_id ASC, sort_order ASC, created_at ASC').all() as RuleRow[];
  const map = new Map<string, RuleRow[]>();
  for (const row of rows) {
    let list = map.get(row.target_id);
    if (!list) {
      list = [];
      map.set(row.target_id, list);
    }
    list.push(row);
  }
  return map;
}

export function ruleRowToDto(row: RuleRow): RuleDto {
  return {
    id: row.id,
    label: row.label,
    value: row.value,
    start: formatMinutes(row.start_minutes),
    end: formatMinutes(row.end_minutes),
    weekdays: maskToWeekdays(row.weekdays),
    enabled: row.enabled === 1,
    sortOrder: row.sort_order,
  };
}

export function targetRowToDto(
  db: Db,
  row: TargetRow,
  options: { rules?: boolean; rulesData?: RuleRow[]; integrationName?: string } = {},
): Record<string, unknown> {
  const integration = options.integrationName
    ? { name: options.integrationName }
    : (db.prepare('SELECT name FROM integrations WHERE id = ?').get(row.integration_id) as { name: string } | undefined);
  const dto: Record<string, unknown> = {
    id: row.id,
    name: row.name,
    integrationId: row.integration_id,
    integrationName: integration?.name ?? '',
    zoneId: row.zone_id,
    zoneName: row.zone_name,
    recordId: row.record_id,
    recordName: row.record_name,
    recordType: row.record_type,
    timezone: row.timezone,
    defaultValue: row.default_value,
    ttl: row.ttl,
    proxied: row.proxied === 1,
    enabled: row.enabled === 1,
    lastValue: row.last_value,
    lastCheckedAt: row.last_checked_at,
    lastAppliedAt: row.last_applied_at,
    lastError: row.last_error,
    failureCount: row.failure_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (options.rules !== false) {
    const ruleRows = options.rulesData ?? getRules(db, row.id);
    dto.rules = ruleRows.map(ruleRowToDto);
  }
  return dto;
}

export function normalizeSafe(type: string, value: string): string {
  try {
    return normalizeRecordValue(type, value);
  } catch {
    return value;
  }
}

export function normalizeRecordValue(type: string, rawValue: unknown): string {
  if (typeof rawValue !== 'string') throw new HttpError(400, 'DNS 记录值必须是字符串', 'invalid_value');
  const value = rawValue.trim();
  if (!value || value.length > 253) throw new HttpError(400, 'DNS 记录值长度无效', 'invalid_value');
  if (type === 'A') {
    if (net.isIP(value) !== 4) throw new HttpError(400, `“${value}” 不是合法的 IPv4 地址`, 'invalid_ipv4');
    return value;
  }
  if (type === 'AAAA') {
    if (net.isIP(value) !== 6) throw new HttpError(400, `“${value}” 不是合法的 IPv6 地址`, 'invalid_ipv6');
    try {
      const parsed = ipaddr.parse(value);
      const rfc = (parsed as unknown as { toRFC5952String?: () => string }).toRFC5952String?.();
      return (rfc ?? parsed.toString()).toLowerCase();
    } catch {
      return value.toLowerCase();
    }
  }
  if (type === 'CNAME') {
    const host = value.toLowerCase().replace(/\.$/, '');
    if (net.isIP(host) !== 0) throw new HttpError(400, 'CNAME 目标必须是主机名，不能是 IP 地址', 'invalid_cname');
    const labels = host.split('.');
    const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (host.length > 253 || labels.length < 2 || !labels.every((l) => validLabel.test(l))) {
      throw new HttpError(400, `“${value}” 不是合法的 CNAME 主机名`, 'invalid_cname');
    }
    return host;
  }
  throw new HttpError(400, `不支持的 DNS 记录类型：${type}`, 'unsupported_type');
}

export function validateTtl(rawTtl: unknown, proxied: boolean): number {
  if (proxied) return 1;
  const ttl = Number(rawTtl);
  if (!Number.isInteger(ttl) || !(ALLOWED_TTLS as readonly number[]).includes(ttl)) {
    throw new HttpError(400, `TTL 必须是 Cloudflare 支持的值：${ALLOWED_TTLS.join('、')} 秒`, 'invalid_ttl');
  }
  return ttl;
}

export function normalizeWeekdays(days: unknown): number[] {
  if (!Array.isArray(days) || days.length === 0) {
    throw new HttpError(400, '每条规则至少需要选择一天', 'invalid_weekdays');
  }
  const unique = [...new Set(days.map((d) => Number(d)))].sort((a, b) => a - b);
  if (unique.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw new HttpError(400, '星期取值范围必须是 0–6', 'invalid_weekdays');
  }
  return unique;
}

export function weekdaysMask(days: number[]): number {
  return weekdaysToMask(days);
}
