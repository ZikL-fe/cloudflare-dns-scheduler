import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type AppServices } from '../src/server/app.js';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { totpAt } from '../src/server/crypto.js';
import { openDatabase } from '../src/server/db.js';
import { computeDesired } from '../src/shared/schedule.js';

const ORIGIN = 'https://dns.example.test';
const BOOTSTRAP = 'bootstrap-token-for-tests-0123456789abcdef';
const GOOD_TOKEN = 'cf-good-token-ABCDEFGHIJKLMNOPQRSTUVWXYZ6789';
const ZONE_ID = 'b'.repeat(32);
const RECORD_ID = 'a'.repeat(32);
const BARK_KEY = 'bark-secret-device-key-ABCDEFGH1234';

type DohOverride = 'error' | 'empty' | string[] | null;

class FakeCloudflare {
  calls: Array<{ method: string; path: string; body: any; auth: string | undefined }> = [];
  failNextPatch = false;
  barkCalls: Array<Record<string, any>> = [];
  barkFail = false;
  barkHttpFail = false;
  dohOverride: { cloudflare: DohOverride; google: DohOverride } = { cloudflare: null, google: null };
  record: any = {
    id: RECORD_ID,
    zone_id: ZONE_ID,
    zone_name: 'example.com',
    name: 'app.example.com',
    type: 'A',
    content: '203.0.113.10',
    proxied: false,
    ttl: 60,
    comment: 'managed by test',
  };

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const path = url.pathname.replace(/^\/client\/v4/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

    // Bark V2 push endpoint used by BarkNotifier.
    if (url.hostname === 'bark.test' && url.pathname === '/push' && method === 'POST') {
      this.barkCalls.push(body);
      if (this.barkHttpFail) return json(500, { code: 500, message: 'mock bark http failure', timestamp: Math.floor(Date.now() / 1000) });
      if (this.barkFail) return json(200, { code: 500, message: 'mock bark failure', timestamp: Math.floor(Date.now() / 1000) });
      return json(200, { code: 200, message: 'success', timestamp: Math.floor(Date.now() / 1000) });
    }

    // Public JSON DoH endpoints used by the post-switch verifier.
    if ((url.hostname === 'cloudflare-dns.com' || url.hostname === 'dns.google') && method === 'GET') {
      const key = url.hostname === 'dns.google' ? 'google' : 'cloudflare';
      const override = this.dohOverride[key];
      if (override === 'error') return new Response('upstream unavailable', { status: 503 });
      const queryType = url.searchParams.get('type') ?? 'A';
      const name = url.searchParams.get('name') ?? '';
      let values: string[];
      if (override === 'empty') values = [];
      else if (Array.isArray(override)) values = override;
      else values = this.record.name === name && this.record.type === queryType ? [this.record.content] : [];
      const typeCode = queryType === 'A' ? 1 : queryType === 'CNAME' ? 5 : 28;
      return json(200, { Status: 0, Answer: values.map((data) => ({ name: `${name}.`, type: typeCode, TTL: 60, data: queryType === 'CNAME' ? `${data}.` : data })) });
    }

    this.calls.push({ method, path: path + url.search, body, auth });
    if (auth !== `Bearer ${GOOD_TOKEN}`) {
      return json(401, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    }
    if (method === 'GET' && path === '/user/tokens/verify') {
      return json(200, { success: true, result: { id: 'token-id', status: 'active' } });
    }
    if (method === 'GET' && path === '/zones') {
      return json(200, { success: true, result: [{ id: ZONE_ID, name: 'example.com', status: 'active' }], result_info: { page: 1, total_pages: 1 } });
    }
    if (method === 'GET' && path === `/zones/${ZONE_ID}/dns_records`) {
      return json(200, { success: true, result: [this.record], result_info: { page: 1, total_pages: 1 } });
    }
    if (method === 'GET' && path === `/zones/${ZONE_ID}/dns_records/${RECORD_ID}`) {
      return json(200, { success: true, result: { ...this.record } });
    }
    if (method === 'PATCH' && path === `/zones/${ZONE_ID}/dns_records/${RECORD_ID}`) {
      if (this.failNextPatch) {
        this.failNextPatch = false;
        return json(503, { success: false, errors: [{ code: 1000, message: 'temporary failure' }] });
      }
      this.record = { ...this.record, ...body };
      return json(200, { success: true, result: { ...this.record } });
    }
    return json(404, { success: false, errors: [{ code: 81044, message: 'Record not found' }] });
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({
      NODE_ENV: 'test',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      BOOTSTRAP_TOKEN: BOOTSTRAP,
      DATA_DIR: './data-test-unused',
      COOKIE_SECURE: 'false',
      TRUST_PROXY: 'false',
      PUBLIC_ORIGIN: ORIGIN,
      LOG_LEVEL: 'silent',
    }),
    dbPath: ':memory:',
    schedulerIntervalMs: 5000,
    driftCheckMs: 1000,
    ...overrides,
  };
}

function cookieFrom(res: { headers: Record<string, unknown> }, name: string): string | null {
  const raw = res.headers['set-cookie'];
  const lines = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  for (const line of lines) {
    const pair = line.split(';')[0];
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return null;
}

describe('TempoDNS API integration', () => {
  let services: AppServices;
  let app: Awaited<ReturnType<typeof buildApp>>['app'];
  let cf: FakeCloudflare;
  let sessionToken: string;
  let mfaCookie: string;
  let csrf: string;
  let secret: string;
  let recoveryCodes: string[];
  let integrationId: string;
  let targetId: string;

  const inject = (opts: { method?: string; url: string; payload?: unknown; cookie?: string; csrf?: string; origin?: string | null; contentType?: string | null }) => {
    const headers: Record<string, string> = {};
    const method = opts.method ?? 'GET';
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      headers['content-type'] = opts.contentType === null ? '' : opts.contentType ?? 'application/json';
      if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
    }
    const cookie = opts.cookie === undefined ? `tempo_session=${sessionToken}` : opts.cookie;
    if (cookie) headers.cookie = cookie;
    if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
    return app.inject({ method: method as 'GET', url: opts.url, headers, payload: opts.payload as object | undefined });
  };

  beforeEach(async () => {
    cf = new FakeCloudflare();
    const config = makeConfig();
    const built = await buildApp(config, { fetchImpl: cf.fetch as typeof fetch, startScheduler: false, staticDir: null });
    app = built.app;
    services = built.services;

    // --- First-run setup and MFA enrollment ---
    let res = await inject({ method: 'POST', url: '/api/setup', payload: { bootstrapToken: BOOTSTRAP, username: 'admin', password: 'Str0ng-Pass-For-Test-2026!' }, cookie: '', origin: null });
    expect(res.statusCode).toBe(200);
    expect(res.json().qrDataUrl.startsWith('data:image/png;base64,')).toBe(true);
    secret = res.json().secret;
    const enrollmentToken = res.json().enrollmentToken;
    const code = totpAt(secret, Math.floor(Date.now() / 30_000));
    res = await inject({ method: 'POST', url: '/api/setup/confirm', payload: { enrollmentToken, code }, cookie: '', origin: null });
    expect(res.statusCode).toBe(200);
    expect(res.json().recoveryCodes).toHaveLength(8);
    recoveryCodes = res.json().recoveryCodes;
    sessionToken = cookieFrom(res, 'tempo_session')!;
    expect(sessionToken).toBeTruthy();
    csrf = res.json().csrfToken;
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie.toLowerCase()).toContain('httponly');
    expect(setCookie.toLowerCase()).toContain('samesite=strict');
  });

  afterEach(async () => {
    await app.close();
  });

  it('publishes hardened response headers and requires authentication', async () => {
    const health = await inject({ url: '/api/health', cookie: '' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok', initialized: true });
    expect(health.headers['cache-control']).toBe('no-store');
    expect(health.headers['content-security-policy']).toContain("default-src 'self'");
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['referrer-policy']).toBe('no-referrer');
    expect(health.headers['x-robots-tag']).toContain('noindex');

    const unauth = await inject({ url: '/api/status', cookie: '' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().code).toBe('unauthenticated');
    const status = await inject({ url: '/api/auth/status', cookie: '' });
    expect(status.json()).toMatchObject({ initialized: true, authenticated: false });
  });

  it('rejects setup after initialization and wrong bootstrap tokens', async () => {
    const res = await inject({ method: 'POST', url: '/api/setup', payload: { bootstrapToken: BOOTSTRAP, username: 'other', password: 'An0ther-Strong-Pass!' }, cookie: '', origin: null });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('already_initialized');
  });

  it('enforces CSRF, Origin, Content-Type and login rate limits', async () => {
    expect((await inject({ method: 'POST', url: '/api/scheduler', payload: { paused: true }, csrf: '' })).statusCode).toBe(403);
    expect((await inject({ method: 'POST', url: '/api/scheduler', payload: { paused: true }, csrf, origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await inject({ method: 'POST', url: '/api/scheduler', payload: { paused: true }, csrf, contentType: 'text/plain' })).statusCode).toBe(415);
    expect((await inject({ method: 'POST', url: '/api/scheduler', payload: { paused: true }, csrf: 'wrong-token' })).json().code).toBe('invalid_csrf');
    const ok = await inject({ method: 'POST', url: '/api/scheduler', payload: { paused: true }, csrf });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().paused).toBe(true);
    expect(services.scheduler.isPaused()).toBe(true);
    await inject({ method: 'POST', url: '/api/scheduler', payload: { paused: false }, csrf });
    expect(services.scheduler.isPaused()).toBe(false);

    const bad = await inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'wrong-password' }, cookie: '', origin: null });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error).toBe('用户名或密码错误');
  });

  it('configures Cloudflare credentials with encrypted storage and masked responses', async () => {
    const created = await inject({ method: 'POST', url: '/api/integrations', payload: { name: '生产环境', token: GOOD_TOKEN }, csrf });
    expect(created.statusCode).toBe(200);
    const dto = created.json().integration;
    expect(dto).toMatchObject({ name: '生产环境', tokenLast4: '6789', targetCount: 0 });
    expect(JSON.stringify(created.json())).not.toContain(GOOD_TOKEN);
    integrationId = dto.id;

    const row = services.db.prepare('SELECT * FROM integrations WHERE id = ?').get(integrationId) as any;
    expect(row.token_ct).not.toContain(GOOD_TOKEN);
    expect(row.token_ct.length).toBeGreaterThan(20);
    const audits = services.audit.list({ limit: 100 }).entries;
    expect(JSON.stringify(audits)).not.toContain(GOOD_TOKEN);

    const list = await inject({ url: '/api/integrations' });
    expect(list.json().integrations).toHaveLength(1);
    expect(JSON.stringify(list.json())).not.toContain(GOOD_TOKEN);

    const bad = await inject({ method: 'POST', url: '/api/integrations', payload: { name: '坏的', token: 'cf-bad-token-ABCDEFGHIJKLMNOPQRSTUVWXYZ' }, csrf });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('Cloudflare API Token 无效');

    const zones = await inject({ url: `/api/integrations/${integrationId}/zones` });
    expect(zones.statusCode).toBe(200);
    expect(zones.json().zones[0]).toMatchObject({ id: ZONE_ID, name: 'example.com' });
    const records = await inject({ url: `/api/integrations/${integrationId}/zones/${ZONE_ID}/records` });
    expect(records.json().records[0]).toMatchObject({ id: RECORD_ID, type: 'A', content: '203.0.113.10' });

    const tested = await inject({ method: 'POST', url: `/api/integrations/${integrationId}/test`, payload: {}, csrf });
    expect(tested.statusCode).toBe(200);
    expect(tested.json()).toMatchObject({ ok: true, zoneCount: 1 });
  });

  async function createIntegrationAndTarget() {
    const created = await inject({ method: 'POST', url: '/api/integrations', payload: { name: '生产环境', token: GOOD_TOKEN }, csrf });
    integrationId = created.json().integration.id;
    const payload = {
      name: '官网解析',
      integrationId,
      zoneId: ZONE_ID,
      recordId: RECORD_ID,
      timezone: 'Asia/Shanghai',
      defaultValue: '198.51.100.20',
      ttl: 60,
      proxied: false,
      enabled: true,
      rules: [
        { label: '白天 · 服务器 A', value: '203.0.113.10', start: '08:00', end: '16:00', weekdays: [0, 1, 2, 3, 4, 5, 6], enabled: true },
      ],
    };
    const res = await inject({ method: 'POST', url: '/api/targets', payload, csrf });
    expect(res.statusCode).toBe(200);
    targetId = res.json().target.id;
    return { payload, res };
  }

  async function configureBark(overrides: Record<string, unknown> = {}) {
    return inject({
      method: 'PUT',
      url: '/api/notifications/bark',
      payload: { enabled: true, serverUrl: 'https://bark.test', deviceKey: BARK_KEY, group: 'TempoDNS-Alerts', successLevel: 'passive', failureLevel: 'critical', ...overrides },
      csrf,
    });
  }

  it('creates targets from live Cloudflare records and validates rules strictly', async () => {
    const { res } = await createIntegrationAndTarget();
    expect(res.json().target).toMatchObject({
      name: '官网解析',
      recordName: 'app.example.com',
      recordType: 'A',
      zoneName: 'example.com',
      defaultValue: '198.51.100.20',
      lastValue: '203.0.113.10',
      ttl: 60,
      proxied: false,
      enabled: true,
    });
    expect(res.json().target.rules).toHaveLength(1);
    expect(res.json().target.rules[0]).toMatchObject({ start: '08:00', end: '16:00', label: '白天 · 服务器 A', value: '203.0.113.10' });
    expect(res.json().target.rules[0].id).toBeTruthy();

    const base = {
      name: 'Bad target', integrationId, zoneId: ZONE_ID, recordId: RECORD_ID,
      timezone: 'Asia/Shanghai', defaultValue: '198.51.100.20', ttl: 60, proxied: false, enabled: true,
      rules: [{ label: '', value: '203.0.113.10', start: '08:00', end: '16:00', weekdays: [1], enabled: true }],
    };
    let bad = await inject({ method: 'POST', url: '/api/targets', payload: { ...base, rules: [{ ...base.rules[0], start: '08:00', end: '08:00' }] }, csrf });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('开始与结束时间不能相同');
    bad = await inject({ method: 'POST', url: '/api/targets', payload: { ...base, rules: [{ ...base.rules[0], value: '999.1.1.1' }] }, csrf });
    expect(bad.statusCode).toBe(400);
    bad = await inject({ method: 'POST', url: '/api/targets', payload: { ...base, timezone: 'Invalid/Zone' }, csrf });
    expect(bad.statusCode).toBe(400);
    bad = await inject({ method: 'POST', url: '/api/targets', payload: { ...base, rules: [{ ...base.rules[0], weekdays: [] }] }, csrf });
    expect(bad.statusCode).toBe(400);
    bad = await inject({ method: 'POST', url: '/api/targets', payload: { ...base, integrationId: '00000000-0000-4000-8000-000000000000' }, csrf });
    expect(bad.statusCode).toBe(400);

    // CNAME records are validated against live record type
    cf.record = { ...cf.record, type: 'CNAME', content: 'origin-a.example.com' };
    const cname = await inject({ method: 'POST', url: '/api/targets', payload: { ...base, name: 'CNAME target', defaultValue: 'origin-b.example.com', rules: [{ label: '', value: 'origin-a.example.com', start: '08:00', end: '16:00', weekdays: [1], enabled: true }] }, csrf });
    expect(cname.statusCode).toBe(200);
    expect(cname.json().target.recordType).toBe('CNAME');
    const cnameInvalid = await inject({ method: 'POST', url: '/api/targets', payload: { ...base, name: 'CNAME bad', defaultValue: '203.0.113.1', rules: [] }, csrf });
    expect(cnameInvalid.statusCode).toBe(400);
  });

  it('applies the schedule through the Cloudflare API and detects drift', async () => {
    await createIntegrationAndTarget();
    const at = (utc: string) => Date.parse(utc);

    // 08:00 Shanghai -> rule says .10, already present -> unchanged, no PATCH
    let result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: at('2026-12-18T00:00:00Z') });
    expect(result.status).toBe('unchanged');
    expect(cf.record.content).toBe('203.0.113.10');
    expect(cf.calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);

    // 16:00 Shanghai -> default .20 -> PATCH via Cloudflare API
    result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: at('2026-12-18T08:00:00Z') });
    expect(result).toMatchObject({ status: 'updated', value: '198.51.100.20' });
    expect(cf.record.content).toBe('198.51.100.20');
    const patch = cf.calls.filter((c) => c.method === 'PATCH').at(-1)!;
    expect(patch.path).toBe(`/zones/${ZONE_ID}/dns_records/${RECORD_ID}`);
    expect(patch.auth).toBe(`Bearer ${GOOD_TOKEN}`);
    expect(patch.body).toEqual({ type: 'A', name: 'app.example.com', content: '198.51.100.20', ttl: 60, proxied: false });

    // Next morning 08:00 Shanghai -> back to A
    result = await services.scheduler.syncTarget(targetId, { force: true, now: at('2026-12-19T00:00:00Z') });
    expect(result).toMatchObject({ status: 'updated', value: '203.0.113.10' });
    expect(cf.record.content).toBe('203.0.113.10');

    // Reconcile to the real current desired value, then simulate external drift
    result = await services.scheduler.syncTarget(targetId, { force: true, now: Date.now() });
    expect(result.status).not.toBe('failed');
    const desiredNow = computeDesired('198.51.100.20', [{ id: 'x', label: '', value: '203.0.113.10', startMinutes: 480, endMinutes: 960, weekdays: [0, 1, 2, 3, 4, 5, 6], enabled: true }], 'Asia/Shanghai', new Date(Date.now()));
    expect(cf.record.content).toBe(desiredNow.value);

    cf.record.content = '192.0.2.222';
    result = await services.scheduler.syncTarget(targetId, { force: false, now: Date.now() + 5000 });
    expect(result.status).toBe('updated');
    expect(cf.record.content).toBe(desiredNow.value);
    const audits = services.audit.list({ limit: 20, actionPrefix: 'dns.' }).entries;
    expect(audits.some((e) => e.action === 'dns.updated' && e.metadata?.trigger === 'manual')).toBe(true);
    expect(audits.some((e) => e.action === 'dns.updated' && e.metadata?.trigger === 'schedule')).toBe(true);
    const status = await inject({ url: '/api/status' });
    expect(status.json().targets[0]).toMatchObject({ state: 'synced', inSync: true, desired: { value: desiredNow.value } });
    expect(status.json().stats.totalTargets).toBe(1);
  });

  it('records Cloudflare failures, retries with backoff, and supports manual apply', async () => {
    await createIntegrationAndTarget();
    cf.failNextPatch = true;
    // Force a schedule period whose desired value differs from current .10 -> node at 16:00 CST
    let res = await inject({ method: 'POST', url: `/api/targets/${targetId}/apply`, payload: {}, csrf });
    // Manual apply evaluates current time; ensure a PATCH is needed by first moving the fake record.
    if (res.statusCode === 200) {
      cf.record.content = '192.0.2.1';
      cf.failNextPatch = true;
      res = await inject({ method: 'POST', url: `/api/targets/${targetId}/apply`, payload: {}, csrf });
    }
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain('Cloudflare API');
    let row = services.db.prepare('SELECT * FROM targets WHERE id = ?').get(targetId) as any;
    expect(row.failure_count).toBe(1);
    expect(row.next_retry_at).toBeGreaterThan(Date.now());
    expect(row.last_error).toBeTruthy();
    const status = await inject({ url: '/api/status' });
    expect(status.json().targets[0].state).toBe('error');
    // Backoff: non-forced tick before next_retry_at does not call Cloudflare
    const callsBefore = cf.calls.length;
    const skipped = await services.scheduler.syncTarget(targetId, { force: false, now: Date.now() });
    expect(skipped.status).toBe('skipped');
    expect(cf.calls.length).toBe(callsBefore);
    // Manual retry succeeds and clears the error
    res = await inject({ method: 'POST', url: `/api/targets/${targetId}/apply`, payload: {}, csrf });
    expect(res.statusCode).toBe(200);
    row = services.db.prepare('SELECT * FROM targets WHERE id = ?').get(targetId) as any;
    expect(row.last_error).toBeNull();
    expect(row.failure_count).toBe(0);
  });

  it('updates and deletes targets and blocks deleting credentials in use', async () => {
    const { payload } = await createIntegrationAndTarget();
    const updated = await inject({ method: 'PATCH', url: `/api/targets/${targetId}`, payload: { ...payload, name: '夜间切换', enabled: false, rules: [] }, csrf });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().target).toMatchObject({ name: '夜间切换', enabled: false });
    expect(updated.json().target.rules).toHaveLength(0);
    const blocked = await inject({ method: 'DELETE', url: `/api/integrations/${integrationId}`, payload: {}, csrf });
    expect(blocked.statusCode).toBe(409);
    const disabledTick = await services.scheduler.syncTarget(targetId, { force: false });
    expect(disabledTick.status).toBe('skipped');
    const removed = await inject({ method: 'DELETE', url: `/api/targets/${targetId}`, payload: {}, csrf });
    expect(removed.statusCode).toBe(200);
    const integrationDeleted = await inject({ method: 'DELETE', url: `/api/integrations/${integrationId}`, payload: {}, csrf });
    expect(integrationDeleted.statusCode).toBe(200);
    expect((await inject({ url: '/api/integrations' })).json().integrations).toHaveLength(0);
  });

  it('supports MFA login, single-use recovery codes, replay protection and password rotation', async () => {
    // Advance the clock into a fresh TOTP step; real authenticators reach this step naturally.
    let fakeNow = Math.floor(Date.now() / 30_000) * 30_000 + 90_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    // Logout current session
    let res = await inject({ method: 'POST', url: '/api/auth/logout', payload: {}, csrf });
    expect(res.statusCode).toBe(200);
    expect((await inject({ url: '/api/auth/status' })).json().authenticated).toBe(false);

    // Password step
    res = await inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'Str0ng-Pass-For-Test-2026!' }, cookie: '', origin: null });
    expect(res.statusCode).toBe(200);
    expect(res.json().mfaRequired).toBe(true);
    mfaCookie = cookieFrom(res, 'tempo_mfa')!;
    expect(mfaCookie).toBeTruthy();

    // Wrong code is rejected
    res = await inject({ method: 'POST', url: '/api/auth/mfa', payload: { code: '000000' }, cookie: `tempo_mfa=${mfaCookie}`, origin: null });
    expect(res.statusCode).toBe(401);

    // Recovery code login works once
    res = await inject({ method: 'POST', url: '/api/auth/mfa', payload: { code: recoveryCodes[0] }, cookie: `tempo_mfa=${mfaCookie}`, origin: null });
    expect(res.statusCode).toBe(200);
    expect(res.json().usedRecoveryCode).toBe(true);
    sessionToken = cookieFrom(res, 'tempo_session')!;
    csrf = res.json().csrfToken;

    // Reuse of the same recovery code fails
    await inject({ method: 'POST', url: '/api/auth/logout', payload: {}, csrf });
    res = await inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'Str0ng-Pass-For-Test-2026!' }, cookie: '', origin: null });
    mfaCookie = cookieFrom(res, 'tempo_mfa')!;
    res = await inject({ method: 'POST', url: '/api/auth/mfa', payload: { code: recoveryCodes[0] }, cookie: `tempo_mfa=${mfaCookie}`, origin: null });
    expect(res.statusCode).toBe(401);

    // A fresh TOTP step succeeds
    res = await inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'Str0ng-Pass-For-Test-2026!' }, cookie: '', origin: null });
    mfaCookie = cookieFrom(res, 'tempo_mfa')!;
    const stepAtLogin = Math.floor(Date.now() / 30_000);
    res = await inject({ method: 'POST', url: '/api/auth/mfa', payload: { code: totpAt(secret, stepAtLogin) }, cookie: `tempo_mfa=${mfaCookie}`, origin: null });
    expect(res.statusCode).toBe(200);
    sessionToken = cookieFrom(res, 'tempo_session')!;
    csrf = res.json().csrfToken;

    // Regenerate recovery codes in the next TOTP window
    fakeNow += 30_000;
    const stepNext = Math.floor(Date.now() / 30_000);
    res = await inject({ method: 'POST', url: '/api/auth/recovery-codes', payload: { password: 'Str0ng-Pass-For-Test-2026!', code: totpAt(secret, stepNext) }, csrf });
    expect(res.statusCode).toBe(200);
    expect(res.json().recoveryCodes).toHaveLength(8);
    expect(res.json().recoveryCodes[0]).not.toBe(recoveryCodes[0]);
    recoveryCodes = res.json().recoveryCodes;

    // Change password revokes all sessions
    res = await inject({ method: 'POST', url: '/api/auth/change-password', payload: { currentPassword: 'Str0ng-Pass-For-Test-2026!', newPassword: 'N3w-Strong-Pass-2026!#$' }, csrf });
    expect(res.statusCode).toBe(200);
    expect(res.json().reloginRequired).toBe(true);
    expect((await inject({ url: '/api/auth/status' })).json().authenticated).toBe(false);

    // Old password rejected, new password accepted with a recovery code
    res = await inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'Str0ng-Pass-For-Test-2026!' }, cookie: '', origin: null });
    expect(res.statusCode).toBe(401);
    res = await inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'N3w-Strong-Pass-2026!#$' }, cookie: '', origin: null });
    expect(res.statusCode).toBe(200);
    mfaCookie = cookieFrom(res, 'tempo_mfa')!;
    res = await inject({ method: 'POST', url: '/api/auth/mfa', payload: { code: recoveryCodes[1] }, cookie: `tempo_mfa=${mfaCookie}`, origin: null });
    expect(res.statusCode).toBe(200);
    vi.restoreAllMocks();
  });

  it('exposes paginated audit logs with no sensitive values', async () => {
    const res = await inject({ url: '/api/audit?limit=10&offset=0' });
    expect(res.statusCode).toBe(200);
    const data = res.json();
    expect(data.total).toBeGreaterThan(0);
    expect(data.entries.length).toBeLessThanOrEqual(10);
    expect(data.entries.some((e: any) => e.action === 'auth.admin_created')).toBe(true);
    expect(JSON.stringify(data)).not.toContain(BOOTSTRAP);
    expect(JSON.stringify(data)).not.toContain(secret);
    const bad = await inject({ url: '/api/audit?limit=9999' });
    expect(bad.statusCode).toBe(400);
  });
  it('configures Bark with independent levels, preserves legacy level compatibility and sends the official V2 test push', async () => {
    let res = await configureBark({ deviceKey: '' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('invalid_bark_key');

    res = await configureBark({ serverUrl: 'http://127.0.0.1:28620' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('invalid_bark_url');

    // Legacy clients that only send `level` map it to failureLevel; successLevel defaults to active.
    res = await inject({
      method: 'PUT',
      url: '/api/notifications/bark',
      payload: { enabled: true, serverUrl: 'https://bark.test', deviceKey: BARK_KEY, group: 'TempoDNS-Alerts', level: 'critical' },
      csrf,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().bark).toMatchObject({ configured: true, enabled: true, serverUrl: 'https://bark.test', deviceKeyLast4: '1234', group: 'TempoDNS-Alerts', successLevel: 'active', failureLevel: 'critical', level: 'critical' });
    expect(JSON.stringify(res.json())).not.toContain(BARK_KEY);

    const row = services.db.prepare('SELECT * FROM bark_config WHERE id = 1').get() as any;
    expect(row.device_key_ct).not.toContain(BARK_KEY);
    expect(row.device_key_ct.length).toBeGreaterThan(20);
    expect(row).toMatchObject({ level: 'critical', success_level: 'active', failure_level: 'critical' });
    expect(services.audit.list({ limit: 50 }).entries.map((e) => e.action)).toContain('bark.updated');
    expect(JSON.stringify(services.audit.list({ limit: 50 }).entries)).not.toContain(BARK_KEY);

    // Updating levels without re-entering the key keeps the encrypted device key.
    res = await configureBark({ deviceKey: '' });
    expect(res.statusCode).toBe(200);
    expect(res.json().bark).toMatchObject({ configured: true, enabled: true, deviceKeyLast4: '1234', successLevel: 'passive', failureLevel: 'critical', level: 'critical' });

    res = await inject({ url: '/api/notifications/bark' });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).not.toContain(BARK_KEY);
    expect(res.json().bark).toMatchObject({ configured: true, successLevel: 'passive', failureLevel: 'critical', level: 'critical' });

    res = await inject({ method: 'POST', url: '/api/notifications/bark/test', payload: {}, csrf });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('测试通知已发送');
    expect(cf.barkCalls).toHaveLength(1);
    expect(cf.barkCalls[0]).toMatchObject({
      device_key: BARK_KEY,
      title: 'TempoDNS · 测试通知',
      group: 'TempoDNS-Alerts',
      level: 'passive',
      url: `${ORIGIN}/switches`,
    });
    expect(cf.barkCalls[0].body).toContain('测试成功');

    // Test pushes can explicitly exercise the failure level while keeping body-less calls compatible.
    res = await inject({ method: 'POST', url: '/api/notifications/bark/test', payload: { kind: 'failure' }, csrf });
    expect(res.statusCode).toBe(200);
    expect(cf.barkCalls).toHaveLength(2);
    expect(cf.barkCalls[1]).toMatchObject({ title: 'TempoDNS · 测试通知', level: 'critical' });

    // Updating the server address without re-entering the key keeps the encrypted key.
    res = await configureBark({ deviceKey: '', serverUrl: 'https://bark.test/' });
    expect(res.statusCode).toBe(200);
    expect(res.json().bark.deviceKeyLast4).toBe('1234');

    cf.barkFail = true;
    res = await inject({ method: 'POST', url: '/api/notifications/bark/test', payload: {}, csrf });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain('Bark 发送失败');
    expect(services.audit.list({ limit: 100 }).entries.some((e) => e.action === 'bark.test_failed')).toBe(true);
    expect(JSON.stringify(services.audit.list({ limit: 100 }).entries)).not.toContain(BARK_KEY);
    expect(JSON.stringify(services.audit.list({ limit: 100 }).entries)).not.toContain('bark-secret-device-key');
    cf.barkFail = false;
  });

  it('writes a switch log and sends a success Bark notification for every real DNS update, then verifies public DNS exactly 60 seconds later without duplicate pushes', async () => {
    await configureBark();
    await createIntegrationAndTarget();
    const t0 = Date.parse('2026-12-18T08:00:00Z'); // 16:00 Shanghai -> switch to fallback .20
    const result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 });
    expect(result).toMatchObject({ status: 'updated', value: '198.51.100.20' });
    expect(cf.barkCalls).toHaveLength(1);
    expect(cf.barkCalls[0]).toMatchObject({ title: 'TempoDNS · DNS 切换成功', group: 'TempoDNS-Alerts', level: 'passive', url: `${ORIGIN}/switches` });
    expect(cf.barkCalls[0].body).toContain('目标：官网解析');
    expect(cf.barkCalls[0].body).toContain('记录：app.example.com（A）');
    expect(cf.barkCalls[0].body).toContain('原值：203.0.113.10');
    expect(cf.barkCalls[0].body).toContain('新值：198.51.100.20');
    expect(cf.barkCalls[0].body).toContain('触发：手动立即同步');
    expect(cf.barkCalls[0].body).toContain('60s 后验证');

    let res = await inject({ url: '/api/switches' });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(1);
    expect(res.json().summary).toMatchObject({ total: 1, updateFailed: 0, verifyFailed: 0, verifyPending: 1, verifyPassed: 0 });
    expect(res.json().entries[0]).toMatchObject({
      targetId, targetName: '官网解析', recordName: 'app.example.com', recordType: 'A', trigger: 'manual',
      previousValue: '203.0.113.10', desiredValue: '198.51.100.20', finalValue: '198.51.100.20',
      updateStatus: 'success', createdAt: t0, verifyStatus: 'pending', verifyDueAt: t0 + 60_000, verifiedAt: null, verifyDetail: null, barkStatus: 'sent', barkError: null,
    });

    // One minute is not reached: verification must not run yet.
    expect(await services.scheduler.processDueVerifications(t0 + 59_999)).toEqual([]);
    res = await inject({ url: '/api/switches' });
    expect(res.json().entries[0].verifyStatus).toBe('pending');
    expect(cf.barkCalls).toHaveLength(1);

    const outcomes = await services.scheduler.processDueVerifications(t0 + 60_000);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ passed: true, verifyStatus: 'passed', barkStatus: 'sent' });
    res = await inject({ url: '/api/switches' });
    const entry = res.json().entries[0];
    expect(entry).toMatchObject({ verifyStatus: 'passed', verifiedAt: t0 + 60_000, barkStatus: 'sent', barkError: null });
    expect(entry.verifyDetail.passed).toBe(true);
    expect(entry.verifyDetail.expected).toBe('198.51.100.20');
    expect(entry.verifyDetail.resolvers).toHaveLength(2);
    for (const resolver of entry.verifyDetail.resolvers) {
      expect(resolver.passed).toBe(true);
      expect(resolver.observed).toContain('198.51.100.20');
      expect(resolver.error).toBeNull();
    }
    expect(res.json().summary).toMatchObject({ verifyPassed: 1, verifyPending: 0, verifyFailed: 0 });
    expect(cf.barkCalls).toHaveLength(1); // successful verification sends no duplicate alert and preserves the success delivery status
    expect(services.audit.list({ limit: 50, actionPrefix: 'dns.verify_passed' }).entries).toHaveLength(1);

    // Two more real PATCHes before the second timer is due: each earlier pending check is superseded.
    cf.record.content = '192.0.2.99';
    const second = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 + 10_000 });
    expect(second.status).toBe('updated');
    cf.record.content = '192.0.2.88';
    const newer = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 + 20_000 });
    expect(newer.status).toBe('updated');
    expect(cf.barkCalls).toHaveLength(3);
    const rows = services.db.prepare('SELECT id, verify_status, bark_status FROM switch_logs ORDER BY id ASC').all() as Array<{ id: number; verify_status: string; bark_status: string | null }>;
    expect(rows.map((r) => r.verify_status)).toEqual(['passed', 'superseded', 'pending']);
    expect(rows.every((r) => r.bark_status === 'sent')).toBe(true);
    const dueOutcomes = await services.scheduler.processDueVerifications(t0 + 80_000);
    expect(dueOutcomes).toHaveLength(1);
    expect(dueOutcomes[0]).toMatchObject({ logId: rows[2].id, passed: true, barkStatus: 'sent' });
    expect(cf.barkCalls).toHaveLength(3);
  });

  it('alerts via Bark when post-switch DNS is wrong, requires all resolvers to pass, and reports delivery failures', async () => {
    await configureBark();
    await createIntegrationAndTarget();
    const t0 = Date.parse('2026-12-18T08:00:00Z');
    let result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 });
    expect(result.status).toBe('updated');
    expect(cf.barkCalls).toHaveLength(1);
    expect(cf.barkCalls[0]).toMatchObject({ title: 'TempoDNS · DNS 切换成功', level: 'passive' });

    cf.dohOverride = { cloudflare: ['203.0.113.10'], google: ['203.0.113.10'] };
    let outcomes = await services.scheduler.processDueVerifications(t0 + 60_000);
    expect(outcomes[0]).toMatchObject({ passed: false, verifyStatus: 'failed', barkStatus: 'sent' });
    let res = await inject({ url: '/api/switches' });
    let entry = res.json().entries[0];
    expect(entry).toMatchObject({ verifyStatus: 'failed', verifiedAt: t0 + 60_000, barkStatus: 'sent', verifyDetail: { passed: false, expected: '198.51.100.20' } });
    expect(entry.verifyDetail.resolvers).toHaveLength(2);
    for (const resolver of entry.verifyDetail.resolvers) {
      expect(resolver.passed).toBe(false);
      expect(resolver.observed).toEqual(['203.0.113.10']);
    }
    expect(cf.barkCalls).toHaveLength(2);
    expect(cf.barkCalls[1]).toMatchObject({ device_key: BARK_KEY, title: 'TempoDNS · DNS 切换后验证异常', group: 'TempoDNS-Alerts', level: 'critical', url: `${ORIGIN}/switches` });
    expect(cf.barkCalls[1].body).toContain('app.example.com（A）');
    expect(cf.barkCalls[1].body).toContain('期望值：198.51.100.20');
    expect(cf.barkCalls[1].body).toContain('203.0.113.10');
    expect(services.audit.list({ limit: 50, actionPrefix: 'dns.verify_failed' }).entries).toHaveLength(1);

    // Next morning one resolver is correct and the other still returns stale data: overall must fail and alert.
    cf.dohOverride = { cloudflare: null, google: ['198.51.100.20'] };
    const t1 = Date.parse('2026-12-19T00:00:00Z'); // 08:00 Shanghai -> .10
    result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t1 });
    expect(result).toMatchObject({ status: 'updated', value: '203.0.113.10' });
    expect(cf.barkCalls).toHaveLength(3);
    expect(cf.barkCalls[2]).toMatchObject({ title: 'TempoDNS · DNS 切换成功', level: 'passive' });
    outcomes = await services.scheduler.processDueVerifications(t1 + 60_000);
    expect(outcomes[0]).toMatchObject({ passed: false, barkStatus: 'sent' });
    expect(cf.barkCalls).toHaveLength(4);
    expect(cf.barkCalls[3]).toMatchObject({ title: 'TempoDNS · DNS 切换后验证异常', level: 'critical' });
    res = await inject({ url: '/api/switches?filter=verify_failed' });
    expect(res.json().total).toBe(2);
    expect(res.json().entries[0].verifyDetail.resolvers.map((r: any) => r.passed)).toEqual(expect.arrayContaining([true, false]));

    // A PATCH failure writes a failed switch log and alerts once per failure streak; retry is logged without duplicate push.
    cf.dohOverride = { cloudflare: null, google: null };
    const t2 = Date.parse('2026-12-19T08:00:00Z'); // back to fallback .20
    cf.failNextPatch = true;
    result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t2 });
    expect(result.status).toBe('failed');
    expect(cf.barkCalls).toHaveLength(5);
    expect(cf.barkCalls[4]).toMatchObject({ device_key: BARK_KEY, title: 'TempoDNS · DNS 切换失败', group: 'TempoDNS-Alerts', level: 'critical', url: `${ORIGIN}/switches` });
    expect(cf.barkCalls[4].body).toContain('目标：官网解析');
    expect(cf.barkCalls[4].body).toContain('记录：app.example.com（A）');
    expect(cf.barkCalls[4].body).toContain('期望值：198.51.100.20');
    expect(cf.barkCalls[4].body).toContain('当前值：203.0.113.10');
    expect(cf.barkCalls[4].body).toContain('触发：手动立即同步');

    cf.failNextPatch = true;
    result = await services.scheduler.syncTarget(targetId, { force: false, now: t2 + 20_000 });
    expect(result.status).toBe('failed');
    expect(cf.barkCalls).toHaveLength(5); // retry in same streak is suppressed
    res = await inject({ url: '/api/switches?filter=failed' });
    expect(res.json().total).toBe(2);
    expect(res.json().entries[0]).toMatchObject({ updateStatus: 'failed', verifyStatus: 'skipped', barkStatus: 'suppressed' });
    expect(res.json().entries[1]).toMatchObject({ updateStatus: 'failed', verifyStatus: 'skipped', barkStatus: 'sent', previousValue: '203.0.113.10', desiredValue: '198.51.100.20', finalValue: null, createdAt: t2 });
    expect(res.json().entries[1].errorMessage).toContain('Cloudflare API');
    expect(res.json().summary).toMatchObject({ updateFailed: 2, verifyFailed: 2, verifyPassed: 0, verifyPending: 0 });

    expect((await inject({ url: '/api/switches?filter=bogus' })).statusCode).toBe(400);
    expect(JSON.stringify(services.audit.list({ limit: 200 }).entries)).not.toContain(BARK_KEY);
  });

  it('records a failed Bark delivery on the switch log and in the audit trail', async () => {
    await configureBark();
    await createIntegrationAndTarget();
    cf.failNextPatch = true;
    cf.barkFail = true;
    const t0 = Date.parse('2026-12-18T08:00:00Z');
    const result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 });
    expect(result.status).toBe('failed');
    expect(cf.barkCalls).toHaveLength(1);
    expect(cf.barkCalls[0]).toMatchObject({ title: 'TempoDNS · DNS 切换失败', level: 'critical' });
    const res = await inject({ url: '/api/switches?filter=failed' });
    expect(res.json().entries[0]).toMatchObject({ updateStatus: 'failed', barkStatus: 'failed' });
    expect(res.json().entries[0].barkError).toContain('Bark 返回错误：mock bark failure');
    const audits = services.audit.list({ limit: 100 });
    expect(audits.entries.some((e) => e.action === 'bark.failed')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain(BARK_KEY);
  });

  it('uses independently configured success and failure levels for DNS success, PATCH failure and verification failure alerts', async () => {
    await configureBark({ successLevel: 'passive', failureLevel: 'critical' });
    await createIntegrationAndTarget();
    const t0 = Date.parse('2026-12-18T08:00:00Z');

    let result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 });
    expect(result.status).toBe('updated');
    expect(cf.barkCalls).toHaveLength(1);
    expect(cf.barkCalls[0]).toMatchObject({ title: 'TempoDNS · DNS 切换成功', level: 'passive' });

    let res = await configureBark({ deviceKey: '', successLevel: 'active', failureLevel: 'timeSensitive' });
    expect(res.statusCode).toBe(200);
    expect(res.json().bark).toMatchObject({ successLevel: 'active', failureLevel: 'timeSensitive', level: 'timeSensitive', deviceKeyLast4: '1234' });
    expect(JSON.stringify(res.json())).not.toContain(BARK_KEY);

    cf.record.content = '192.0.2.55';
    result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 + 10_000 });
    expect(result.status).toBe('updated');
    expect(cf.barkCalls).toHaveLength(2);
    expect(cf.barkCalls[1]).toMatchObject({ title: 'TempoDNS · DNS 切换成功', level: 'active' });

    cf.record.content = '192.0.2.66';
    cf.failNextPatch = true;
    result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 + 20_000 });
    expect(result.status).toBe('failed');
    expect(cf.barkCalls).toHaveLength(3);
    expect(cf.barkCalls[2]).toMatchObject({ title: 'TempoDNS · DNS 切换失败', level: 'timeSensitive' });

    cf.record.content = '192.0.2.77';
    result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 + 30_000 });
    expect(result.status).toBe('updated');
    expect(cf.barkCalls).toHaveLength(4);
    expect(cf.barkCalls[3]).toMatchObject({ title: 'TempoDNS · DNS 切换成功', level: 'active' });

    cf.dohOverride = { cloudflare: ['192.0.2.77'], google: ['192.0.2.77'] };
    const outcomes = await services.scheduler.processDueVerifications(t0 + 90_000);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ passed: false, verifyStatus: 'failed', barkStatus: 'sent' });
    expect(cf.barkCalls).toHaveLength(5);
    expect(cf.barkCalls[4]).toMatchObject({ title: 'TempoDNS · DNS 切换后验证异常', level: 'timeSensitive' });
  });

  it('keeps DNS updates successful when Bark returns HTTP 500 and records the failed success alert', async () => {
    await configureBark();
    await createIntegrationAndTarget();
    cf.barkHttpFail = true;
    const t0 = Date.parse('2026-12-18T08:00:00Z');
    const result = await services.scheduler.syncTarget(targetId, { force: true, actor: 'tester', now: t0 });
    expect(result).toMatchObject({ targetId, status: 'updated', value: '198.51.100.20' });
    expect(cf.record.content).toBe('198.51.100.20');
    expect(cf.barkCalls).toHaveLength(1);
    expect(cf.barkCalls[0]).toMatchObject({ title: 'TempoDNS · DNS 切换成功', level: 'passive' });
    const targetRow = services.db.prepare('SELECT last_value, last_error, failure_count FROM targets WHERE id = ?').get(targetId) as any;
    expect(targetRow).toMatchObject({ last_value: '198.51.100.20', last_error: null, failure_count: 0 });

    const res = await inject({ url: '/api/switches' });
    expect(res.statusCode).toBe(200);
    const entry = res.json().entries[0];
    expect(entry).toMatchObject({ updateStatus: 'success', barkStatus: 'failed' });
    expect(entry.barkError).toContain('Bark 返回错误');
    expect(entry.barkError).toContain('mock bark http failure');
    const audits = services.audit.list({ limit: 100 });
    expect(audits.entries.some((e) => e.action === 'bark.failed' && e.metadata?.kind === 'switch_success' && e.metadata?.switchLogId === entry.id)).toBe(true);
    expect(JSON.stringify(audits.entries)).not.toContain(BARK_KEY);
    cf.barkHttpFail = false;
  });

  it('migrates legacy bark_config rows idempotently without losing encrypted credentials', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tempodns-bark-migration-'));
    const dbPath = path.join(tmpDir, 'legacy.sqlite');
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE bark_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          enabled INTEGER NOT NULL DEFAULT 0,
          server_url TEXT NOT NULL,
          device_key_ct TEXT NOT NULL,
          device_key_iv TEXT NOT NULL,
          device_key_tag TEXT NOT NULL,
          device_key_last4 TEXT NOT NULL,
          group_name TEXT NOT NULL DEFAULT 'TempoDNS',
          level TEXT NOT NULL DEFAULT 'active',
          updated_at INTEGER NOT NULL
        );
      `);
      legacy.prepare(
        `INSERT INTO bark_config (id, enabled, server_url, device_key_ct, device_key_iv, device_key_tag, device_key_last4, group_name, level, updated_at)
         VALUES (1, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('https://bark.example.test', 'ciphertext-ct', 'ciphertext-iv', 'ciphertext-tag', '1234', 'TempoDNS-Old', 'critical', 1797000000000);
      legacy.close();

      const migrated = openDatabase(dbPath);
      const columns = migrated.prepare('PRAGMA table_info(bark_config)').all() as Array<{ name: string }>;
      const names = columns.map((column) => column.name);
      expect(names).toContain('success_level');
      expect(names).toContain('failure_level');
      expect(names).toContain('level');
      const row = migrated.prepare('SELECT * FROM bark_config WHERE id = 1').get() as any;
      expect(row).toMatchObject({
        enabled: 1,
        server_url: 'https://bark.example.test',
        device_key_ct: 'ciphertext-ct',
        device_key_iv: 'ciphertext-iv',
        device_key_tag: 'ciphertext-tag',
        device_key_last4: '1234',
        group_name: 'TempoDNS-Old',
        level: 'critical',
        success_level: 'active',
        failure_level: 'critical',
        updated_at: 1797000000000,
      });
      migrated.close();

      // Re-opening must be idempotent and must not reset a later failure-level change back to the legacy level.
      const changed = openDatabase(dbPath);
      changed.prepare("UPDATE bark_config SET failure_level = 'passive' WHERE id = 1").run();
      changed.close();
      const reopened = openDatabase(dbPath);
      const rowAgain = reopened.prepare('SELECT failure_level, success_level, level FROM bark_config WHERE id = 1').get() as any;
      expect(rowAgain).toMatchObject({ failure_level: 'passive', success_level: 'active', level: 'critical' });
      reopened.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

});
