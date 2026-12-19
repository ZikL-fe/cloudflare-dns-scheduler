import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import { openDatabase, type Db } from './db.js';
import { AuditLogger } from './audit.js';
import { AuthService, type RequestMeta, type SessionInfo } from './auth.js';
import { CloudflareClient, CloudflareError } from './cloudflare.js';
import { HttpError } from './errors.js';
import { decryptIntegrationToken, getIntegration, getRules, getTarget, normalizeRecordValue, ruleRowToDto, SUPPORTED_TYPES, targetRowToDto, validateTtl, weekdaysMask, type IntegrationRow, type RuleRow, type TargetRow } from './targets.js';
import { SchedulerService, desiredForTarget, nextTransitionForTarget } from './scheduler.js';
import { BarkNotifier, BARK_LEVELS } from './bark.js';
import { DnsVerifier } from './dns-verifier.js';
import { switchRowToDto, type SwitchLogRow } from './switch-logs.js';
import { encryptSecret, safeEqual } from './crypto.js';
import { isValidTimeZone, parseTimeString } from '../shared/schedule.js';

export interface BuildOptions {
  staticDir?: string | null;
  startScheduler?: boolean;
  fetchImpl?: typeof fetch;
}

export interface AppServices {
  db: Db;
  config: AppConfig;
  audit: AuditLogger;
  auth: AuthService;
  cloudflare: CloudflareClient;
  scheduler: SchedulerService;
  bark: BarkNotifier;
  verifier: DnsVerifier;
}

const HEX_ID = /^[a-f0-9]{32}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseInput<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join('.')}：` : '';
    throw new HttpError(400, `输入校验失败：${where}${issue?.message ?? '数据格式不正确'}`, 'validation_error');
  }
  return result.data;
}

function cfToHttp(error: unknown): never {
  if (error instanceof CloudflareError) {
    const status = error.statusCode === 429 ? 429 : error.statusCode >= 400 && error.statusCode < 500 ? 400 : 502;
    throw new HttpError(status, error.publicMessage, 'cloudflare_error');
  }
  throw error;
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Error && typeof (error as unknown as { code?: string }).code === 'string' && (error as unknown as { code: string }).code.startsWith('SQLITE_CONSTRAINT');
}

function normalizeSafe(type: string, value: string): string {
  try {
    return normalizeRecordValue(type, value);
  } catch {
    return value;
  }
}

const setupSchema = z.object({
  bootstrapToken: z.string().min(1).max(256),
  username: z.string().min(3).max(32),
  password: z.string().min(1).max(256),
});
const confirmSchema = z.object({
  enrollmentToken: z.string().min(16).max(256),
  code: z.string().min(1).max(64),
});
const resumeSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
});
const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
});
const mfaSchema = z.object({ code: z.string().min(1).max(64) });
const integrationCreateSchema = z.object({
  name: z.string().min(1).max(60),
  token: z.string().min(20).max(512),
});
const integrationUpdateSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  token: z.string().max(512).optional(),
});
const ruleSchema = z.object({
  label: z.string().max(60).optional().default(''),
  value: z.string().min(1).max(253),
  start: z.string().min(1).max(8),
  end: z.string().min(1).max(8),
  weekdays: z.array(z.number()).min(1).max(7),
  enabled: z.boolean().optional().default(true),
});
const targetSchema = z.object({
  name: z.string().min(1).max(80),
  integrationId: z.string().min(1).max(64),
  zoneId: z.string().min(1).max(64),
  recordId: z.string().min(1).max(64),
  timezone: z.string().min(1).max(64),
  defaultValue: z.string().min(1).max(253),
  ttl: z.number().int().min(1).max(86400).optional().default(60),
  proxied: z.boolean().optional().default(false),
  enabled: z.boolean().optional().default(true),
  rules: z.array(ruleSchema).max(50).optional().default([]),
});
const schedulerSchema = z.object({ paused: z.boolean() });
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(1).max(256),
});
const recoverySchema = z.object({
  password: z.string().min(1).max(256),
  code: z.string().min(1).max(64),
});
const barkSchema = z.object({
  enabled: z.boolean(),
  serverUrl: z.string().min(1).max(500),
  deviceKey: z.string().max(512).optional().default(''),
  group: z.string().max(60).optional().default('TempoDNS'),
  level: z.enum(BARK_LEVELS).optional(),
  successLevel: z.enum(BARK_LEVELS).optional(),
  failureLevel: z.enum(BARK_LEVELS).optional(),
});
const barkTestSchema = z.object({
  kind: z.enum(['success', 'failure']).optional(),
});

export async function buildApp(config: AppConfig, options: BuildOptions = {}): Promise<{ app: ReturnType<typeof Fastify>; services: AppServices }> {
  const db = openDatabase(config.dbPath);
  const audit = new AuditLogger(db);
  const auth = new AuthService(db, config, audit);
  await auth.init();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const cloudflare = new CloudflareClient({ fetchImpl, baseUrl: config.cfApiBase, timeoutMs: config.cfTimeoutMs });
  const verifier = new DnsVerifier({ fetchImpl, timeoutMs: Math.min(config.cfTimeoutMs, 10_000) });
  const bark = new BarkNotifier(db, config, { fetchImpl });
  const scheduler = new SchedulerService(db, config, cloudflare, audit, bark, verifier);
  const services: AppServices = { db, config, audit, auth, cloudflare, scheduler, bark, verifier };
  const staticDir = options.staticDir ?? config.staticDir;

  const app = Fastify({
    logger: config.env === 'test'
      ? false
      : {
          level: config.logLevel,
          redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
        },
    trustProxy: config.trustProxy,
    bodyLimit: 262_144,
    requestTimeout: 25_000,
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        ...(config.cookieSecure ? { upgradeInsecureRequests: [] } : { upgradeInsecureRequests: null }),
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: config.cookieSecure ? { maxAge: 31_536_000, includeSubDomains: false } : false,
    referrerPolicy: { policy: 'no-referrer' },
  });
  await app.register(rateLimit, {
    global: true,
    max: 600,
    timeWindow: '1 minute',
    errorResponseBuilder: () => ({ statusCode: 429, error: '请求过于频繁，请稍后再试', code: 'rate_limited' }),
  });

  const cookieNames = config.cookieSecure
    ? { session: '__Host-tempo_session', mfa: '__Host-tempo_mfa' }
    : { session: 'tempo_session', mfa: 'tempo_mfa' };
  const sessionCookieMaxAge = Math.floor(config.sessionTtlMs / 1000);
  const baseCookie = { httpOnly: true, secure: config.cookieSecure, sameSite: 'strict' as const, path: '/' };

  const setSessionCookie = (reply: FastifyReply, token: string) => {
    reply.setCookie(cookieNames.session, token, { ...baseCookie, maxAge: sessionCookieMaxAge });
  };
  const clearSessionCookie = (reply: FastifyReply) => {
    reply.clearCookie(cookieNames.session, baseCookie);
  };
  const setMfaCookie = (reply: FastifyReply, token: string) => {
    reply.setCookie(cookieNames.mfa, token, { ...baseCookie, maxAge: 300 });
  };
  const clearMfaCookie = (reply: FastifyReply) => {
    reply.clearCookie(cookieNames.mfa, baseCookie);
  };

  const metaOf = (req: FastifyRequest): RequestMeta => ({
    ip: req.ip,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
  });

  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/')) return;
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      throw new HttpError(415, '请求必须使用 application/json', 'unsupported_media_type');
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const expected = config.publicOrigin ?? `${req.protocol}://${req.headers.host}`;
      if (origin !== expected) throw new HttpError(403, '请求来源校验失败', 'invalid_origin');
    }
    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && !['same-origin', 'none'].includes(fetchSite)) {
      throw new HttpError(403, '跨站请求已被拒绝', 'invalid_origin');
    }
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');
    }
    reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
    return payload;
  });

  const sessions = new WeakMap<FastifyRequest, SessionInfo>();
  const requireAuth = async (req: FastifyRequest) => {
    const raw = req.cookies[cookieNames.session];
    const session = auth.getSession(raw);
    if (!session) throw new HttpError(401, '登录已过期，请重新登录', 'unauthenticated');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const token = req.headers['x-csrf-token'];
      if (typeof token !== 'string' || !safeEqual(token, session.csrfToken)) {
        throw new HttpError(403, 'CSRF 校验失败，请刷新页面后重试', 'invalid_csrf');
      }
    }
    sessions.set(req, session);
  };
  const protectedRoute = { preHandler: requireAuth };

  // ---------------- Health ----------------
  app.get('/api/health', async () => ({ status: 'ok', initialized: auth.isInitialized(), time: Date.now() }));

  // ---------------- Authentication ----------------
  app.get('/api/auth/status', async (req) => {
    const initialized = auth.isInitialized();
    const raw = req.cookies[cookieNames.session];
    const session = raw ? auth.getSession(raw) : null;
    return {
      initialized,
      enrollmentPending: initialized && auth.hasPendingEnrollment(),
      authenticated: Boolean(session),
      user: session ? { username: session.username } : null,
      csrfToken: session ? session.csrfToken : null,
    };
  });

  app.post('/api/setup', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (req) => {
    const body = parseInput(setupSchema, req.body);
    return auth.setup(body, metaOf(req));
  });

  app.post('/api/setup/confirm', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (req, reply) => {
    const body = parseInput(confirmSchema, req.body);
    const result = await auth.confirmEnrollment(body, metaOf(req));
    setSessionCookie(reply, result.sessionToken);
    return { user: result.user, recoveryCodes: result.recoveryCodes, csrfToken: result.csrfToken };
  });

  app.post('/api/setup/resume', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (req) => {
    const body = parseInput(resumeSchema, req.body);
    return auth.resumeEnrollment(body, metaOf(req));
  });

  app.post('/api/auth/login', { config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } }, async (req, reply) => {
    const body = parseInput(loginSchema, req.body);
    const result = await auth.login(body, metaOf(req));
    setMfaCookie(reply, result.mfaChallengeToken);
    return { mfaRequired: true, username: result.username };
  });

  app.post('/api/auth/mfa', { config: { rateLimit: { max: 40, timeWindow: '10 minutes' } } }, async (req, reply) => {
    const body = parseInput(mfaSchema, req.body);
    const raw = req.cookies[cookieNames.mfa];
    if (!raw) throw new HttpError(401, '登录验证已过期，请重新输入账号密码', 'mfa_expired');
    const result = await auth.verifyMfa({ challengeToken: raw, code: body.code }, metaOf(req));
    clearMfaCookie(reply);
    setSessionCookie(reply, result.sessionToken);
    return { user: result.user, csrfToken: result.csrfToken, usedRecoveryCode: result.usedRecoveryCode };
  });

  app.post('/api/auth/logout', protectedRoute, async (req, reply) => {
    const session = sessions.get(req)!;
    auth.logout(req.cookies[cookieNames.session], { ...metaOf(req), username: session.username });
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.post('/api/auth/change-password', protectedRoute, async (req, reply) => {
    const session = sessions.get(req)!;
    const body = parseInput(changePasswordSchema, req.body);
    await auth.changePassword(session, body, metaOf(req));
    clearSessionCookie(reply);
    return { ok: true, reloginRequired: true };
  });

  app.post('/api/auth/recovery-codes', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const body = parseInput(recoverySchema, req.body);
    const recoveryCodes = await auth.regenerateRecoveryCodes(session, body, metaOf(req));
    return { recoveryCodes };
  });

  // ---------------- Status ----------------
  const buildStatus = (now = Date.now()) => {
    const rows = db.prepare(
      `SELECT t.*, i.name AS integration_name FROM targets t JOIN integrations i ON i.id = t.integration_id ORDER BY t.created_at ASC`,
    ).all() as Array<TargetRow & { integration_name: string }>;
    const targets = rows.map((row) => {
      const base = targetRowToDto(db, row, { rules: true, integrationName: row.integration_name }) as { id: string; name: string; recordName: string; enabled: boolean; [key: string]: unknown };
      const desired = desiredForTarget(db, row, new Date(now));
      const nextTransition = nextTransitionForTarget(db, row, new Date(now));
      const inSync = row.last_value !== null && row.last_value === desired.value;
      const state = row.enabled !== 1 ? 'disabled' : row.last_error ? 'error' : row.last_value === null ? 'pending' : inSync ? 'synced' : 'pending';
      return {
        ...base,
        desired: { value: desired.value, source: desired.source, ruleId: desired.ruleId, ruleLabel: desired.ruleLabel },
        inSync,
        state,
        nextTransition,
      };
    });
    const enabled = targets.filter((t) => t.enabled);
    const upcoming = enabled
      .filter((t) => t.nextTransition)
      .map((t) => ({ targetId: t.id, targetName: t.name, recordName: t.recordName, at: t.nextTransition!.at, value: t.nextTransition!.value, ruleLabel: t.nextTransition!.ruleLabel }))
      .sort((a, b) => a.at - b.at);
    return {
      serverTime: now,
      scheduler: {
        paused: scheduler.isPaused(),
        running: scheduler.runtime.running,
        intervalSeconds: Math.round(config.schedulerIntervalMs / 1000),
        driftCheckSeconds: Math.round(config.driftCheckMs / 1000),
        lastTickAt: scheduler.runtime.lastTickAt,
        lastTickDurationMs: scheduler.runtime.lastTickDurationMs,
        lastTickError: scheduler.runtime.lastTickError,
      },
      stats: {
        totalTargets: targets.length,
        enabledTargets: enabled.length,
        syncedTargets: targets.filter((t) => t.state === 'synced').length,
        errorTargets: targets.filter((t) => t.state === 'error').length,
        updatesLast24h: audit.countSince('dns.updated', now - 86_400_000),
      },
      nextTransition: upcoming[0] ?? null,
      targets,
    };
  };

  app.get('/api/status', protectedRoute, async () => buildStatus());

  app.get('/api/targets', protectedRoute, async () => {
    const rows = db.prepare(
      `SELECT t.*, i.name AS integration_name FROM targets t JOIN integrations i ON i.id = t.integration_id ORDER BY t.created_at ASC`,
    ).all() as Array<TargetRow & { integration_name: string }>;
    return { targets: rows.map((row) => targetRowToDto(db, row, { rules: true, integrationName: row.integration_name })) };
  });

  // ---------------- Integrations ----------------
  const integrationDto = (row: { id: string; name: string; token_last4: string; created_at: number; updated_at: number; target_count?: number }) => ({
    id: row.id,
    name: row.name,
    tokenLast4: row.token_last4,
    targetCount: Number(row.target_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const listIntegrations = () => {
    const rows = db.prepare(
      `SELECT i.id, i.name, i.token_last4, i.created_at, i.updated_at,
              (SELECT COUNT(*) FROM targets t WHERE t.integration_id = i.id) AS target_count
       FROM integrations i ORDER BY i.created_at ASC`,
    ).all() as Array<{ id: string; name: string; token_last4: string; created_at: number; updated_at: number; target_count: number }>;
    return rows.map(integrationDto);
  };

  app.get('/api/integrations', protectedRoute, async () => ({ integrations: listIntegrations() }));

  app.post('/api/integrations', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const body = parseInput(integrationCreateSchema, req.body);
    const name = body.name.trim();
    const token = body.token.trim();
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, '凭据名称不能为空或包含控制字符', 'invalid_name');
    if (token.length < 20) throw new HttpError(400, 'Cloudflare API Token 格式不正确', 'invalid_token');
    try {
      await cloudflare.verifyToken(token);
      await cloudflare.listZones(token);
    } catch (error) {
      cfToHttp(error);
    }
    const id = randomUUID();
    const now = Date.now();
    const encrypted = encryptSecret(token, config.masterKey, `cf-token:${id}`);
    try {
      db.prepare(
        `INSERT INTO integrations (id, name, token_ct, token_iv, token_tag, token_last4, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, name, encrypted.ct, encrypted.iv, encrypted.tag, token.slice(-4), now, now);
    } catch (error) {
      if (isUniqueConstraint(error)) throw new HttpError(409, '已存在同名的 Cloudflare 凭据', 'duplicate_name');
      throw error;
    }
    audit.log({ actor: session.username, action: 'integration.created', resourceType: 'integration', resourceId: id, summary: `新增 Cloudflare 凭据「${name}」`, ip: req.ip });
    return { integration: listIntegrations().find((i) => i.id === id) };
  });

  app.patch('/api/integrations/:id', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const { id } = req.params as { id: string };
    const existing = getIntegration(db, id);
    if (!existing) throw new HttpError(404, 'Cloudflare 凭据不存在', 'not_found');
    const body = parseInput(integrationUpdateSchema, req.body);
    const now = Date.now();
    let name = existing.name;
    if (body.name !== undefined) {
      name = body.name.trim();
      if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, '凭据名称不能为空或包含控制字符', 'invalid_name');
    }
    let encrypted = { ct: existing.token_ct, iv: existing.token_iv, tag: existing.token_tag };
    let last4 = existing.token_last4;
    let rotated = false;
    if (body.token !== undefined && body.token.trim().length > 0) {
      const token = body.token.trim();
      if (token.length < 20) throw new HttpError(400, 'Cloudflare API Token 格式不正确', 'invalid_token');
      try {
        await cloudflare.verifyToken(token);
        await cloudflare.listZones(token);
      } catch (error) {
        cfToHttp(error);
      }
      encrypted = encryptSecret(token, config.masterKey, `cf-token:${id}`);
      last4 = token.slice(-4);
      rotated = true;
    }
    try {
      db.prepare('UPDATE integrations SET name = ?, token_ct = ?, token_iv = ?, token_tag = ?, token_last4 = ?, updated_at = ? WHERE id = ?')
        .run(name, encrypted.ct, encrypted.iv, encrypted.tag, last4, now, id);
    } catch (error) {
      if (isUniqueConstraint(error)) throw new HttpError(409, '已存在同名的 Cloudflare 凭据', 'duplicate_name');
      throw error;
    }
    if (rotated) db.prepare('UPDATE targets SET next_retry_at = 0, last_error = NULL, failure_count = 0 WHERE integration_id = ?').run(id);
    audit.log({
      actor: session.username,
      action: 'integration.updated',
      resourceType: 'integration',
      resourceId: id,
      summary: rotated ? `更新了 Cloudflare 凭据「${name}」并轮换了 API Token` : `重命名 Cloudflare 凭据为「${name}」`,
      ip: req.ip,
    });
    if (rotated) scheduler.kick();
    return { integration: listIntegrations().find((i) => i.id === id) };
  });

  app.delete('/api/integrations/:id', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const { id } = req.params as { id: string };
    const existing = getIntegration(db, id);
    if (!existing) throw new HttpError(404, 'Cloudflare 凭据不存在', 'not_found');
    const count = db.prepare('SELECT COUNT(*) AS c FROM targets WHERE integration_id = ?').get(id) as { c: number };
    if (Number(count.c) > 0) throw new HttpError(409, '仍有解析目标正在使用该凭据，请先删除或更换这些目标', 'in_use');
    db.prepare('DELETE FROM integrations WHERE id = ?').run(id);
    audit.log({ actor: session.username, action: 'integration.deleted', resourceType: 'integration', resourceId: id, summary: `删除了 Cloudflare 凭据「${existing.name}」`, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/integrations/:id/test', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const { id } = req.params as { id: string };
    const integration = getIntegration(db, id);
    if (!integration) throw new HttpError(404, 'Cloudflare 凭据不存在', 'not_found');
    try {
      const token = decryptIntegrationToken(integration, config);
      await cloudflare.verifyToken(token);
      const zones = await cloudflare.listZones(token);
      audit.log({ actor: session.username, action: 'integration.tested', resourceType: 'integration', resourceId: id, summary: `Cloudflare 凭据「${integration.name}」连接测试成功，可访问 ${zones.length} 个 Zone`, ip: req.ip });
      return { ok: true, zoneCount: zones.length };
    } catch (error) {
      cfToHttp(error);
    }
  });

  app.get('/api/integrations/:id/zones', protectedRoute, async (req) => {
    const { id } = req.params as { id: string };
    const integration = getIntegration(db, id);
    if (!integration) throw new HttpError(404, 'Cloudflare 凭据不存在', 'not_found');
    try {
      const token = decryptIntegrationToken(integration, config);
      const zones = await cloudflare.listZones(token);
      return { zones: zones.map((zone) => ({ id: zone.id, name: zone.name, status: zone.status })) };
    } catch (error) {
      cfToHttp(error);
    }
  });

  app.get('/api/integrations/:id/zones/:zoneId/records', protectedRoute, async (req) => {
    const { id, zoneId } = req.params as { id: string; zoneId: string };
    if (!HEX_ID.test(zoneId)) throw new HttpError(400, 'Zone ID 格式不正确', 'invalid_zone_id');
    const integration = getIntegration(db, id);
    if (!integration) throw new HttpError(404, 'Cloudflare 凭据不存在', 'not_found');
    try {
      const token = decryptIntegrationToken(integration, config);
      const records = await cloudflare.listRecords(token, zoneId.toLowerCase());
      return {
        records: records
          .filter((r) => (SUPPORTED_TYPES as readonly string[]).includes(r.type))
          .map((r) => ({ id: r.id, name: r.name, type: r.type, content: r.content, proxied: r.proxied, ttl: r.ttl, zoneName: r.zone_name ?? null }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type)),
      };
    } catch (error) {
      cfToHttp(error);
    }
  });

  // ---------------- Targets ----------------
  const prepareTargetInput = async (rawBody: unknown, existing?: TargetRow) => {
    const body = parseInput(targetSchema, rawBody);
    const name = body.name.trim();
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, '目标名称不能为空或包含控制字符', 'invalid_name');
    const integration = getIntegration(db, body.integrationId);
    if (!integration) throw new HttpError(400, '所选 Cloudflare 凭据不存在', 'integration_not_found');
    if (!HEX_ID.test(body.zoneId)) throw new HttpError(400, 'Zone ID 必须是 32 位十六进制字符串', 'invalid_zone_id');
    if (!HEX_ID.test(body.recordId)) throw new HttpError(400, 'DNS Record ID 必须是 32 位十六进制字符串', 'invalid_record_id');
    if (!isValidTimeZone(body.timezone)) throw new HttpError(400, '时区无效，请使用 IANA 时区名称，例如 Asia/Shanghai', 'invalid_timezone');
    const zoneId = body.zoneId.toLowerCase();
    const recordId = body.recordId.toLowerCase();

    let live;
    try {
      const token = decryptIntegrationToken(integration, config);
      live = await cloudflare.getRecord(token, zoneId, recordId);
    } catch (error) {
      cfToHttp(error);
    }
    if (!(SUPPORTED_TYPES as readonly string[]).includes(live.type)) {
      throw new HttpError(400, `仅支持 A、AAAA、CNAME 记录，当前记录类型为 ${live.type}`, 'unsupported_type');
    }
    if (live.zone_id && live.zone_id.toLowerCase() !== zoneId) {
      throw new HttpError(400, 'DNS 记录不属于指定的 Zone', 'zone_mismatch');
    }
    const proxied = body.proxied;
    const ttl = validateTtl(body.ttl, proxied);
    const defaultValue = normalizeRecordValue(live.type, body.defaultValue);
    const rules = body.rules.map((rule, index) => {
      const startMinutes = parseTimeString(rule.start);
      const endMinutes = parseTimeString(rule.end);
      if (startMinutes === null || endMinutes === null) {
        throw new HttpError(400, `第 ${index + 1} 条规则的时间格式无效，请使用 HH:MM`, 'invalid_time');
      }
      if (startMinutes === endMinutes) {
        throw new HttpError(400, `第 ${index + 1} 条规则的开始与结束时间不能相同`, 'invalid_time');
      }
      const label = rule.label.trim();
      if (/[\u0000-\u001f\u007f]/.test(label)) throw new HttpError(400, `第 ${index + 1} 条规则的名称包含非法字符`, 'invalid_label');
      let value: string;
      try {
        value = normalizeRecordValue(live.type, rule.value);
      } catch (error) {
        if (error instanceof HttpError) throw new HttpError(400, `第 ${index + 1} 条规则：${error.message}`, error.code);
        throw error;
      }
      return {
        label,
        value,
        startMinutes,
        endMinutes,
        weekdaysMask: weekdaysMask(rule.weekdays),
        enabled: rule.enabled ? 1 : 0,
        sortOrder: index,
      };
    });
    const liveValue = normalizeSafe(live.type, live.content);
    return {
      body,
      name,
      zoneId,
      recordId,
      live,
      liveValue,
      ttl,
      proxied,
      defaultValue,
      rules,
      zoneName: live.zone_name ?? existing?.zone_name ?? null,
      integrationName: integration.name,
    };
  };

  const insertRules = (targetId: string, rules: Array<{ label: string; value: string; startMinutes: number; endMinutes: number; weekdaysMask: number; enabled: number; sortOrder: number }>, now: number) => {
    const insert = db.prepare(
      `INSERT INTO rules (id, target_id, label, value, start_minutes, end_minutes, weekdays, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const rule of rules) {
      insert.run(randomUUID(), targetId, rule.label, rule.value, rule.startMinutes, rule.endMinutes, rule.weekdaysMask, rule.enabled, rule.sortOrder, now, now);
    }
  };

  app.post('/api/targets', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const prepared = await prepareTargetInput(req.body);
    const id = randomUUID();
    const now = Date.now();
    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO targets (id, name, integration_id, zone_id, zone_name, record_id, record_name, record_type, timezone,
           default_value, ttl, proxied, enabled, last_value, last_checked_at, last_applied_at, last_error, failure_count,
           next_retry_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)`,
      ).run(
        id, prepared.name, prepared.body.integrationId, prepared.zoneId, prepared.zoneName, prepared.recordId,
        prepared.live.name, prepared.live.type, prepared.body.timezone, prepared.defaultValue, prepared.ttl,
        prepared.proxied ? 1 : 0, prepared.body.enabled ? 1 : 0, prepared.liveValue, now, now, now,
      );
      insertRules(id, prepared.rules, now);
    });
    tx();
    audit.log({
      actor: session.username,
      action: 'target.created',
      resourceType: 'target',
      resourceId: id,
      summary: `新增解析目标「${prepared.name}」：${prepared.live.name}（${prepared.live.type}）`,
      metadata: { targetId: id, recordName: prepared.live.name, recordType: prepared.live.type, zoneId: prepared.zoneId, ruleCount: prepared.rules.length },
      ip: req.ip,
    });
    scheduler.kick();
    return { target: buildStatus().targets.find((t) => t.id === id) };
  });

  app.patch('/api/targets/:id', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const { id } = req.params as { id: string };
    const existing = getTarget(db, id);
    if (!existing) throw new HttpError(404, '解析目标不存在', 'not_found');
    const prepared = await prepareTargetInput(req.body, existing);
    const now = Date.now();
    const sameRecord = existing.integration_id === prepared.body.integrationId && existing.zone_id === prepared.zoneId && existing.record_id === prepared.recordId;
    const tx = db.transaction(() => {
      db.prepare(
        `UPDATE targets SET name = ?, integration_id = ?, zone_id = ?, zone_name = ?, record_id = ?, record_name = ?, record_type = ?,
           timezone = ?, default_value = ?, ttl = ?, proxied = ?, enabled = ?, last_value = ?, last_checked_at = ?, last_applied_at = ?,
           last_error = NULL, failure_count = 0, next_retry_at = 0, updated_at = ? WHERE id = ?`,
      ).run(
        prepared.name, prepared.body.integrationId, prepared.zoneId, prepared.zoneName, prepared.recordId, prepared.live.name,
        prepared.live.type, prepared.body.timezone, prepared.defaultValue, prepared.ttl, prepared.proxied ? 1 : 0,
        prepared.body.enabled ? 1 : 0, prepared.liveValue, now, sameRecord ? existing.last_applied_at : null, now, id,
      );
      db.prepare('DELETE FROM rules WHERE target_id = ?').run(id);
      insertRules(id, prepared.rules, now);
    });
    tx();
    audit.log({
      actor: session.username,
      action: 'target.updated',
      resourceType: 'target',
      resourceId: id,
      summary: `更新解析目标「${prepared.name}」：${prepared.live.name}（${prepared.live.type}）`,
      metadata: { targetId: id, recordName: prepared.live.name, recordType: prepared.live.type, ruleCount: prepared.rules.length, enabled: prepared.body.enabled },
      ip: req.ip,
    });
    scheduler.kick();
    return { target: buildStatus().targets.find((t) => t.id === id) };
  });

  app.delete('/api/targets/:id', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const { id } = req.params as { id: string };
    const existing = getTarget(db, id);
    if (!existing) throw new HttpError(404, '解析目标不存在', 'not_found');
    db.prepare('DELETE FROM targets WHERE id = ?').run(id);
    audit.log({ actor: session.username, action: 'target.deleted', resourceType: 'target', resourceId: id, summary: `删除解析目标「${existing.name}」（${existing.record_name}）`, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/targets/:id/apply', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const { id } = req.params as { id: string };
    if (!getTarget(db, id)) throw new HttpError(404, '解析目标不存在', 'not_found');
    const result = await scheduler.syncTarget(id, { force: true, actor: session.username });
    if (result.status === 'failed') throw new HttpError(502, result.error ?? 'DNS 同步失败', 'cloudflare_error');
    return { ok: true, result };
  });

  app.post('/api/scheduler', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const body = parseInput(schedulerSchema, req.body);
    scheduler.setPaused(body.paused);
    audit.log({
      actor: session.username,
      action: body.paused ? 'scheduler.paused' : 'scheduler.resumed',
      resourceType: 'scheduler',
      summary: body.paused ? '自动调度已暂停，Cloudflare DNS 记录不会再自动更改' : '自动调度已恢复',
      ip: req.ip,
    });
    if (!body.paused) scheduler.kick(50);
    return { paused: body.paused };
  });

  app.get('/api/audit', protectedRoute, async (req) => {
    const query = req.query as Record<string, string | undefined>;
    const limit = query.limit !== undefined ? Number(query.limit) : 50;
    const offset = query.offset !== undefined ? Number(query.offset) : 0;
    if (!Number.isFinite(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'limit 必须在 1–200 之间', 'validation_error');
    if (!Number.isFinite(offset) || offset < 0) throw new HttpError(400, 'offset 无效', 'validation_error');
    let prefix: string | null = null;
    if (query.action) {
      if (!/^[a-z_.]{1,32}$/.test(query.action)) throw new HttpError(400, 'action 过滤条件无效', 'validation_error');
      prefix = query.action;
    }
    return audit.list({ limit: Math.trunc(limit), offset: Math.trunc(offset), actionPrefix: prefix });
  });

  // ---------------- Bark notifications ----------------
  app.get('/api/notifications/bark', protectedRoute, async () => ({ bark: bark.getSettings() }));

  app.put('/api/notifications/bark', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    const body = parseInput(barkSchema, req.body);
    const settings = bark.saveSettings(body);
    audit.log({
      actor: session.username,
      action: 'bark.updated',
      resourceType: 'bark_config',
      summary: `${settings.enabled ? '启用' : '停用'} Bark 通知，服务器 ${settings.serverUrl}`,
      metadata: { enabled: settings.enabled, successLevel: settings.successLevel, failureLevel: settings.failureLevel, level: settings.level, group: settings.group, deviceKeyChanged: Boolean(body.deviceKey?.trim()) },
      ip: req.ip,
    });
    return { bark: settings };
  });

  app.post('/api/notifications/bark/test', protectedRoute, async (req) => {
    const session = sessions.get(req)!;
    if (!bark.getSettings().configured) throw new HttpError(400, '请先保存 Bark 配置，再发送测试通知', 'bark_not_configured');
    const body: { kind?: 'success' | 'failure' } = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? parseInput(barkTestSchema, req.body)
      : {};
    const kind = body.kind ?? 'success';
    const result = await bark.send({
      title: 'TempoDNS · 测试通知',
      body: `Bark 通知通道测试成功。\n服务器时间：${new Date().toISOString()}\n控制台：${config.publicOrigin ?? 'TempoDNS'}`,
    }, { force: true, kind });
    if (result.status === 'failed') {
      audit.log({ actor: session.username, action: 'bark.test_failed', resourceType: 'bark_config', summary: `Bark 测试通知发送失败：${result.error ?? '未知错误'}`, metadata: { kind }, ip: req.ip });
      throw new HttpError(502, `Bark 发送失败：${result.error ?? '未知错误'}`, 'bark_failed');
    }
    if (result.status !== 'sent') throw new HttpError(400, 'Bark 配置不完整，请先保存 Device Key', 'bark_not_configured');
    audit.log({ actor: session.username, action: 'bark.tested', resourceType: 'bark_config', summary: 'Bark 测试通知发送成功', metadata: { kind }, ip: req.ip });
    return { ok: true, message: '测试通知已发送，请检查 Bark App' };
  });

  // ---------------- DNS switch history & verification ----------------
  app.get('/api/switches', protectedRoute, async (req) => {
    const query = req.query as Record<string, string | undefined>;
    const filter = query.filter ?? 'all';
    const filters: Record<string, string> = {
      all: '',
      failed: "WHERE update_status = 'failed'",
      pending: "WHERE verify_status = 'pending'",
      passed: "WHERE verify_status = 'passed'",
      verify_failed: "WHERE verify_status = 'failed'",
    };
    if (!(filter in filters)) throw new HttpError(400, 'filter 过滤条件无效', 'validation_error');
    const limit = query.limit !== undefined ? Number(query.limit) : 50;
    const offset = query.offset !== undefined ? Number(query.offset) : 0;
    if (!Number.isFinite(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'limit 必须在 1–100 之间', 'validation_error');
    if (!Number.isFinite(offset) || offset < 0) throw new HttpError(400, 'offset 无效', 'validation_error');
    const where = filters[filter];
    const rows = db.prepare(`SELECT * FROM switch_logs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(Math.trunc(limit), Math.trunc(offset)) as SwitchLogRow[];
    const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM switch_logs ${where}`).get() as { c: number };
    const summaryRow = db.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN update_status = 'failed' THEN 1 ELSE 0 END), 0) AS update_failed,
              COALESCE(SUM(CASE WHEN verify_status = 'failed' THEN 1 ELSE 0 END), 0) AS verify_failed,
              COALESCE(SUM(CASE WHEN verify_status = 'pending' THEN 1 ELSE 0 END), 0) AS verify_pending,
              COALESCE(SUM(CASE WHEN verify_status = 'passed' THEN 1 ELSE 0 END), 0) AS verify_passed
       FROM switch_logs`,
    ).get() as { total: number; update_failed: number; verify_failed: number; verify_pending: number; verify_passed: number };
    return {
      entries: rows.map(switchRowToDto),
      total: Number(totalRow.c),
      summary: {
        total: Number(summaryRow.total),
        updateFailed: Number(summaryRow.update_failed),
        verifyFailed: Number(summaryRow.verify_failed),
        verifyPending: Number(summaryRow.verify_pending),
        verifyPassed: Number(summaryRow.verify_passed),
      },
    };
  });

  // ---------------- Static SPA ----------------
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    }
    if (error instanceof CloudflareError) {
      const status = error.statusCode === 429 ? 429 : error.statusCode >= 400 && error.statusCode < 500 ? 400 : 502;
      return reply.code(status).send({ error: error.publicMessage, code: 'cloudflare_error' });
    }
    const statusCode = typeof (error as { statusCode?: unknown }).statusCode === 'number' ? (error as { statusCode: number }).statusCode : 500;
    if (statusCode === 429) {
      return reply.code(429).send({ error: '请求过于频繁，请稍后再试', code: 'rate_limited' });
    }
    if (statusCode === 413) return reply.code(413).send({ error: '请求内容过大', code: 'payload_too_large' });
    if (statusCode >= 400 && statusCode < 500) {
      const code = (error as { code?: string }).code ?? '';
      if (code === 'FST_ERR_CTP_INVALID_JSON_BODY' || code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
        return reply.code(400).send({ error: '请求体不是有效的 JSON', code: 'invalid_json' });
      }
      return reply.code(statusCode).send({ error: '请求无效', code: 'bad_request' });
    }
    req.log.error({ err: { name: error instanceof Error ? error.name : 'unknown', message: error instanceof Error ? error.message : '' } }, 'request failed');
    return reply.code(500).send({ error: '服务器内部错误，请稍后重试', code: 'internal_error' });
  });

  if (staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: staticDir,
      prefix: '/',
      wildcard: false,
      cacheControl: false,
      index: ['index.html'],
      setHeaders: (reply, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          reply.header('Cache-Control', 'no-cache');
        }
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
      const accept = String(req.headers.accept ?? '');
      if (accept.includes('text/html')) {
        return reply.code(200).header('Cache-Control', 'no-cache').sendFile('index.html');
      }
    }
    return reply.code(404).send({ error: '未找到该资源', code: 'not_found' });
  });

  app.addHook('onClose', async () => {
    await scheduler.stop();
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });

  if (options.startScheduler) scheduler.start();

  return { app, services };
}
