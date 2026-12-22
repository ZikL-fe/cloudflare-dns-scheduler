import { z } from 'zod';
import { HttpError } from '../errors.js';
import { parseInput, type RouteContext } from './common.js';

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
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(1).max(256),
});
const recoverySchema = z.object({
  password: z.string().min(1).max(256),
  code: z.string().min(1).max(64),
});

export function registerAuthRoutes(ctx: RouteContext): void {
  const {
    app,
    services: { auth },
    protectedRoute,
    getSession,
    cookieNames,
    setSessionCookie,
    clearSessionCookie,
    setMfaCookie,
    clearMfaCookie,
    metaOf,
  } = ctx;

  app.get('/api/health', async () => ({ status: 'ok', initialized: auth.isInitialized(), time: Date.now() }));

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
    const session = getSession(req);
    auth.logout(req.cookies[cookieNames.session], { ...metaOf(req), username: session.username });
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.post('/api/auth/change-password', protectedRoute, async (req, reply) => {
    const session = getSession(req);
    const body = parseInput(changePasswordSchema, req.body);
    await auth.changePassword(session, body, metaOf(req));
    clearSessionCookie(reply);
    return { ok: true, reloginRequired: true };
  });

  app.post('/api/auth/recovery-codes', protectedRoute, async (req) => {
    const session = getSession(req);
    const body = parseInput(recoverySchema, req.body);
    const recoveryCodes = await auth.regenerateRecoveryCodes(session, body, metaOf(req));
    return { recoveryCodes };
  });
}
