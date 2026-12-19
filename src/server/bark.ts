import net from 'node:net';
import ipaddr from 'ipaddr.js';
import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { HttpError } from './errors.js';

export const BARK_LEVELS = ['active', 'timeSensitive', 'passive', 'critical'] as const;
export type BarkLevel = (typeof BARK_LEVELS)[number];

export interface BarkPublicSettings {
  configured: boolean;
  enabled: boolean;
  serverUrl: string;
  deviceKeyLast4: string | null;
  group: string;
  level: BarkLevel;
  successLevel: BarkLevel;
  failureLevel: BarkLevel;
  updatedAt: number | null;
}

export interface BarkSettingsInput {
  enabled: boolean;
  serverUrl: string;
  deviceKey?: string;
  group?: string;
  level?: string;
  successLevel?: string;
  failureLevel?: string;
}

export interface BarkMessage {
  title: string;
  body: string;
  level?: BarkLevel;
}

export type BarkDeliveryStatus = 'sent' | 'failed' | 'disabled' | 'not_configured';

export interface BarkDeliveryResult {
  status: BarkDeliveryStatus;
  error?: string;
  at?: number;
}

interface BarkRow {
  id: number;
  enabled: number;
  server_url: string;
  device_key_ct: string;
  device_key_iv: string;
  device_key_tag: string;
  device_key_last4: string;
  group_name: string;
  level: string;
  success_level: string;
  failure_level: string;
  updated_at: number;
}

const BARK_AAD = 'bark:device_key:v1';

function isPrivateIp(host: string): boolean {
  const cleaned = host.replace(/^\[|\]$/g, '');
  if (net.isIP(cleaned) === 0) return false;
  try {
    const parsed = ipaddr.parse(cleaned);
    if (parsed.kind() === 'ipv6') {
      const v6 = parsed as ipaddr.IPv6;
      if (v6.isIPv4MappedAddress()) return v6.toIPv4Address().range() !== 'unicast';
    }
    return parsed.range() !== 'unicast';
  } catch {
    return true;
  }
}

/** Normalises and validates a Bark server base URL. Only a base origin/path is accepted. */
export function normalizeBarkServerUrl(raw: string): string {
  const value = raw.trim();
  if (!value) throw new HttpError(400, '请填写 Bark 服务器地址', 'invalid_bark_url');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'Bark 服务器地址格式无效，例如 https://api.day.app', 'invalid_bark_url');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HttpError(400, 'Bark 服务器地址只支持 http/https', 'invalid_bark_url');
  }
  if (url.username || url.password) throw new HttpError(400, 'Bark 服务器地址不能包含用户名或密码', 'invalid_bark_url');
  if (url.search || url.hash) throw new HttpError(400, 'Bark 服务器地址不能包含查询参数或片段', 'invalid_bark_url');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata.google.internal') {
    throw new HttpError(400, 'Bark 服务器地址不能指向本机或内部保留域名', 'invalid_bark_url');
  }
  if (isPrivateIp(host)) throw new HttpError(400, 'Bark 服务器地址不能指向回环、私网或链路本地 IP', 'invalid_bark_url');
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path === '/' ? '' : path}`;
}

function validateDeviceKey(raw: string): string {
  const key = raw.trim();
  if (key.length < 8 || key.length > 256 || /[\s\u0000-\u001f\u007f]/.test(key)) {
    throw new HttpError(400, 'Bark Device Key 格式无效（应为 8–256 位且不含空白字符）', 'invalid_bark_key');
  }
  return key;
}

function isBarkLevel(raw: string | undefined): raw is BarkLevel {
  return raw !== undefined && (BARK_LEVELS as readonly string[]).includes(raw);
}

function normalizeLevel(raw: string | undefined, fallback: BarkLevel = 'active'): BarkLevel {
  const level = (raw ?? fallback).trim();
  if (!(BARK_LEVELS as readonly string[]).includes(level)) {
    throw new HttpError(400, `Bark level 必须是 ${BARK_LEVELS.join(' / ')} 之一`, 'invalid_bark_level');
  }
  return level as BarkLevel;
}

function normalizeGroup(raw: string | undefined): string {
  const group = (raw ?? '').trim() || 'TempoDNS';
  if (group.length > 60 || /[\u0000-\u001f\u007f]/.test(group)) {
    throw new HttpError(400, 'Bark 通知分组名称需为 1–60 个字符且不能包含控制字符', 'invalid_bark_group');
  }
  return group;
}

export class BarkNotifier {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
    options: { fetchImpl?: typeof fetch } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private getRow(): BarkRow | undefined {
    return this.db.prepare('SELECT * FROM bark_config WHERE id = 1').get() as BarkRow | undefined;
  }

  getSettings(): BarkPublicSettings {
    const row = this.getRow();
    if (!row) {
      return { configured: false, enabled: false, serverUrl: 'https://api.day.app', deviceKeyLast4: null, group: 'TempoDNS', level: 'timeSensitive', successLevel: 'active', failureLevel: 'timeSensitive', updatedAt: null };
    }
    const legacyLevel: BarkLevel = isBarkLevel(row.level) ? row.level : 'timeSensitive';
    const successLevel: BarkLevel = isBarkLevel(row.success_level) ? row.success_level : 'active';
    const failureLevel: BarkLevel = isBarkLevel(row.failure_level) ? row.failure_level : legacyLevel;
    return {
      configured: true,
      enabled: row.enabled === 1,
      serverUrl: row.server_url,
      deviceKeyLast4: row.device_key_last4,
      group: row.group_name,
      level: failureLevel,
      successLevel,
      failureLevel,
      updatedAt: row.updated_at,
    };
  }

  saveSettings(input: BarkSettingsInput): BarkPublicSettings {
    const existing = this.getRow();
    const serverUrl = normalizeBarkServerUrl(input.serverUrl);
    const group = normalizeGroup(input.group);
    const existingSuccess = existing && isBarkLevel(existing.success_level) ? existing.success_level : undefined;
    const existingFailure = existing && isBarkLevel(existing.failure_level)
      ? existing.failure_level
      : existing && isBarkLevel(existing.level)
        ? existing.level
        : undefined;
    const successLevel = normalizeLevel(input.successLevel ?? existingSuccess, 'active');
    const failureLevel = normalizeLevel(input.failureLevel ?? input.level ?? existingFailure, 'timeSensitive');
    const newDeviceKey = (input.deviceKey ?? '').trim();
    let encrypted = existing
      ? { ct: existing.device_key_ct, iv: existing.device_key_iv, tag: existing.device_key_tag }
      : null;
    let last4 = existing?.device_key_last4 ?? '';
    if (newDeviceKey) {
      const key = validateDeviceKey(newDeviceKey);
      encrypted = encryptSecret(key, this.config.masterKey, BARK_AAD);
      last4 = key.slice(-4);
    }
    if (!encrypted) {
      throw new HttpError(400, '首次配置 Bark 需要填写 Device Key', 'invalid_bark_key');
    }
    if (input.enabled && !last4) {
      throw new HttpError(400, '启用 Bark 通知前需要填写 Device Key', 'invalid_bark_key');
    }
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO bark_config (id, enabled, server_url, device_key_ct, device_key_iv, device_key_tag, device_key_last4, group_name, level, success_level, failure_level, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled, server_url = excluded.server_url,
         device_key_ct = excluded.device_key_ct, device_key_iv = excluded.device_key_iv,
         device_key_tag = excluded.device_key_tag, device_key_last4 = excluded.device_key_last4,
         group_name = excluded.group_name, level = excluded.level,
         success_level = excluded.success_level, failure_level = excluded.failure_level,
         updated_at = excluded.updated_at`,
    ).run(input.enabled ? 1 : 0, serverUrl, encrypted.ct, encrypted.iv, encrypted.tag, last4, group, failureLevel, successLevel, failureLevel, now);
    return this.getSettings();
  }

  /**
   * Sends an alert through the official Bark V2 push endpoint:
   * POST {server}/push  JSON { device_key, title, body, group, level, url? }.
   * `force` lets the administrator test a saved configuration while notifications are disabled.
   */
  async send(message: BarkMessage, options: { force?: boolean; kind?: 'success' | 'failure' | 'test' } = {}): Promise<BarkDeliveryResult> {
    const row = this.getRow();
    if (!row || !row.device_key_ct) return { status: 'not_configured' };
    if (row.enabled !== 1 && !options.force) return { status: 'disabled' };
    let deviceKey: string;
    try {
      deviceKey = decryptSecret({ ct: row.device_key_ct, iv: row.device_key_iv, tag: row.device_key_tag }, this.config.masterKey, BARK_AAD);
    } catch {
      return { status: 'failed', error: 'Bark Device Key 解密失败，请在网页中重新保存 Bark 配置' };
    }
    let level: BarkLevel;
    try {
      const rawLevel = message.level
        ?? (options.kind === 'success' || options.kind === 'test'
          ? (isBarkLevel(row.success_level) ? row.success_level : 'active')
          : options.kind === 'failure'
            ? (isBarkLevel(row.failure_level) ? row.failure_level : (isBarkLevel(row.level) ? row.level : 'timeSensitive'))
            : (isBarkLevel(row.level) ? row.level : (isBarkLevel(row.failure_level) ? row.failure_level : 'active')));
      level = normalizeLevel(rawLevel);
    } catch {
      level = 'active';
    }
    const payload: Record<string, unknown> = {
      device_key: deviceKey,
      title: message.title.slice(0, 120),
      body: message.body.slice(0, 1600),
      group: row.group_name || 'TempoDNS',
      level,
    };
    if (this.config.publicOrigin) payload.url = `${this.config.publicOrigin}/switches`;
    try {
      const response = await this.fetchImpl(`${row.server_url.replace(/\/+$/, '')}/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json', 'User-Agent': 'TempoDNS/1.1' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.barkTimeoutMs),
      });
      const text = await response.text();
      let data: { code?: number; message?: string } | null = null;
      try {
        data = JSON.parse(text) as { code?: number; message?: string };
      } catch {
        data = null;
      }
      if (!response.ok || !data || Number(data.code) !== 200) {
        const detail = data?.message ? String(data.message).slice(0, 200) : `HTTP ${response.status}`;
        return { status: 'failed', error: `Bark 返回错误：${detail}` };
      }
      return { status: 'sent', at: Date.now() };
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') return { status: 'failed', error: 'Bark 请求超时' };
      return { status: 'failed', error: '无法连接 Bark 服务器' };
    }
  }
}
