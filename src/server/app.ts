import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import type { AppConfig } from './config.js';
import { openDatabase } from './db.js';
import { AuditLogger } from './audit.js';
import { AuthService, type RequestMeta, type SessionInfo } from './auth.js';
import { CloudflareClient, CloudflareError } from './cloudflare.js';
import { HttpError } from './errors.js';
import { SchedulerService } from './scheduler.js';
import { BarkNotifier } from './bark.js';
import { DnsVerifier } from './dns-verifier.js';
import { safeEqual } from './crypto.js';
import type { AppServices, RouteContext } from './routes/common.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerIntegrationRoutes } from './routes/integrations.js';
import { registerTargetRoutes } from './routes/targets.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerLogRoutes } from './routes/logs.js';

export type { AppServices } from './routes/common.js';

export interface BuildOptions {
  staticDir?: string | null;
  startScheduler?: boolean;
  fetchImpl?: typeof fetch;
}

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

  const ctx: RouteContext = {
    app,
    services,
    protectedRoute: { preHandler: requireAuth },
    getSession: (req) => sessions.get(req)!,
    cookieNames,
    setSessionCookie,
    clearSessionCookie,
    setMfaCookie,
    clearMfaCookie,
    metaOf,
  };

  registerAuthRoutes(ctx);
  registerTargetRoutes(ctx);
  registerIntegrationRoutes(ctx);
  registerNotificationRoutes(ctx);
  registerLogRoutes(ctx);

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
