import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import type { AuditLogger } from './audit.js';
import { HttpError } from './errors.js';
import {
  buildOtpAuthUri,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  hashRecoveryCode,
  normalizeRecoveryCode,
  randomToken,
  safeEqual,
  sha256Hex,
  validatePassword,
  verifyPassword,
  verifyTotp,
} from './crypto.js';

export interface RequestMeta {
  ip: string;
  userAgent?: string | null;
}

export interface SessionInfo {
  tokenHash: string;
  userId: string;
  username: string;
  csrfToken: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  totp_secret_ct: string | null;
  totp_secret_iv: string | null;
  totp_secret_tag: string | null;
  totp_enabled: number;
  totp_last_step: number;
  created_at: number;
  password_changed_at: number;
}

interface ChallengeRow {
  token_hash: string;
  user_id: string;
  purpose: string;
  created_at: number;
  expires_at: number;
  attempts: number;
  consumed_at: number | null;
}

const MFA_CHALLENGE_TTL_MS = 5 * 60_000;
const ENROLL_CHALLENGE_TTL_MS = 15 * 60_000;

class AttemptThrottle {
  private readonly attempts = new Map<string, { count: number; first: number; blockedUntil: number }>();

  blockedFor(key: string, now = Date.now()): number {
    const entry = this.attempts.get(key);
    if (!entry) return 0;
    if (entry.blockedUntil > now) return Math.ceil((entry.blockedUntil - now) / 1000);
    if (now - entry.first > 15 * 60_000) this.attempts.delete(key);
    return 0;
  }

  fail(key: string, now = Date.now()): number {
    let entry = this.attempts.get(key);
    if (!entry || now - entry.first > 15 * 60_000) {
      entry = { count: 0, first: now, blockedUntil: 0 };
    }
    entry.count += 1;
    if (entry.count >= 5) {
      const seconds = Math.min(900, 30 * 2 ** (entry.count - 5));
      entry.blockedUntil = now + seconds * 1000;
      this.attempts.set(key, entry);
      return seconds;
    }
    this.attempts.set(key, entry);
    return 0;
  }

  clear(key: string): void {
    this.attempts.delete(key);
  }
}

export interface EnrollmentBundle {
  enrollmentToken: string;
  secret: string;
  otpauthUri: string;
  qrDataUrl: string;
}

export class AuthService {
  private dummyHash = '';
  private readonly throttle = new AttemptThrottle();

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
    private readonly audit: AuditLogger,
  ) {}

  async init(): Promise<void> {
    this.dummyHash = await hashPassword(randomToken(24));
  }

  isInitialized(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
    return Number(row.c) > 0;
  }

  hasPendingEnrollment(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM users WHERE totp_enabled = 0').get() as { c: number };
    return Number(row.c) > 0;
  }

  private throttleKeys(prefix: string, username: string, meta: RequestMeta): string[] {
    return [`${prefix}:ip:${meta.ip}`, `${prefix}:user:${username.trim().toLowerCase()}`];
  }

  private assertNotBlocked(keys: string[]): void {
    for (const key of keys) {
      const seconds = this.throttle.blockedFor(key);
      if (seconds > 0) {
        throw new HttpError(429, `尝试次数过多，请在 ${seconds} 秒后重试`, 'too_many_attempts');
      }
    }
  }

  private recordFailure(keys: string[]): void {
    for (const key of keys) this.throttle.fail(key);
  }

  private clearFailures(keys: string[]): void {
    for (const key of keys) this.throttle.clear(key);
  }

  private async createEnrollment(user: UserRow): Promise<EnrollmentBundle> {
    const now = Date.now();
    const secret = decryptSecret(
      { ct: user.totp_secret_ct!, iv: user.totp_secret_iv!, tag: user.totp_secret_tag! },
      this.config.masterKey,
      `totp:${user.id}`,
    );
    const enrollmentToken = randomToken(32);
    this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ? AND purpose = ?').run(user.id, 'enroll');
    this.db.prepare(
      `INSERT INTO mfa_challenges (token_hash, user_id, purpose, created_at, expires_at, attempts, consumed_at)
       VALUES (?, ?, 'enroll', ?, ?, 0, NULL)`,
    ).run(sha256Hex(enrollmentToken), user.id, now, now + ENROLL_CHALLENGE_TTL_MS);
    const otpauthUri = buildOtpAuthUri('TempoDNS', user.username, secret);
    const qrDataUrl = await QRCode.toDataURL(otpauthUri, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 320,
      color: { dark: '#0b1220ff', light: '#ffffffff' },
    });
    return { enrollmentToken, secret, otpauthUri, qrDataUrl };
  }

  async setup(input: { bootstrapToken: string; username: string; password: string }, meta: RequestMeta): Promise<EnrollmentBundle> {
    if (this.isInitialized()) throw new HttpError(409, '系统已完成初始化，请直接登录', 'already_initialized');
    const keys = [`setup:ip:${meta.ip}`];
    this.assertNotBlocked(keys);
    if (!safeEqual(input.bootstrapToken, this.config.bootstrapToken)) {
      this.recordFailure(keys);
      this.audit.log({ actor: 'anonymous', action: 'auth.setup_failed', summary: '初始化引导令牌不正确', ip: meta.ip });
      throw new HttpError(403, '引导令牌不正确', 'invalid_bootstrap_token');
    }
    const username = input.username.trim();
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      throw new HttpError(400, '用户名需为 3–32 位字母、数字、下划线、点或连字符', 'invalid_username');
    }
    const policy = validatePassword(input.password);
    if (!policy.valid) throw new HttpError(400, policy.message ?? '密码不符合安全策略', 'weak_password');
    this.clearFailures(keys);

    const now = Date.now();
    const userId = randomUUID();
    const passwordHash = await hashPassword(input.password);
    const secret = generateTotpSecret();
    const encrypted = encryptSecret(secret, this.config.masterKey, `totp:${userId}`);
    this.db.prepare(
      `INSERT INTO users (id, username, password_hash, totp_secret_ct, totp_secret_iv, totp_secret_tag, totp_enabled, created_at, password_changed_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(userId, username, passwordHash, encrypted.ct, encrypted.iv, encrypted.tag, now, now);
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow;
    this.audit.log({ actor: username, action: 'auth.setup_started', resourceType: 'user', resourceId: userId, summary: '管理员账户已创建，等待绑定双因素认证', ip: meta.ip });
    return this.createEnrollment(user);
  }

  async resumeEnrollment(input: { username: string; password: string }, meta: RequestMeta): Promise<EnrollmentBundle> {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
    if (Number(row.c) !== 1) throw new HttpError(409, '当前没有待完成的初始化流程', 'not_pending');
    const user = this.db.prepare('SELECT * FROM users LIMIT 1').get() as UserRow;
    const keys = this.throttleKeys('pw', input.username, meta);
    this.assertNotBlocked(keys);
    const passwordOk = user.username.toLowerCase() === input.username.trim().toLowerCase()
      ? await verifyPassword(user.password_hash, input.password)
      : false;
    if (!passwordOk) {
      this.recordFailure(keys);
      throw new HttpError(401, '用户名或密码错误', 'invalid_credentials');
    }
    if (user.totp_enabled !== 0) throw new HttpError(409, '双因素认证已绑定，请直接登录', 'already_enrolled');
    this.clearFailures(keys);
    return this.createEnrollment(user);
  }

  private async issueSession(user: UserRow, meta: RequestMeta, now = Date.now()): Promise<{ sessionToken: string; csrfToken: string }> {
    const sessionToken = randomToken(32);
    const csrfToken = randomToken(32);
    const expiresAt = now + this.config.sessionTtlMs;
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM mfa_challenges WHERE expires_at <= ?').run(now);
    this.db.prepare(
      `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(sha256Hex(sessionToken), user.id, csrfToken, now, now, expiresAt, meta.ip, (meta.userAgent ?? '').slice(0, 256));
    return { sessionToken, csrfToken };
  }

  async confirmEnrollment(input: { enrollmentToken: string; code: string }, meta: RequestMeta): Promise<{
    user: { id: string; username: string };
    recoveryCodes: string[];
    sessionToken: string;
    csrfToken: string;
  }> {
    const now = Date.now();
    const tokenHash = sha256Hex(input.enrollmentToken);
    const challenge = this.db.prepare('SELECT * FROM mfa_challenges WHERE token_hash = ?').get(tokenHash) as ChallengeRow | undefined;
    if (!challenge || challenge.purpose !== 'enroll' || challenge.consumed_at || challenge.expires_at <= now || challenge.attempts >= 5) {
      throw new HttpError(400, '绑定会话已失效，请重新开始初始化', 'enrollment_expired');
    }
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(challenge.user_id) as UserRow | undefined;
    if (!user || user.totp_enabled !== 0) throw new HttpError(409, '账户已完成绑定，请直接登录', 'already_enrolled');
    const secret = decryptSecret(
      { ct: user.totp_secret_ct!, iv: user.totp_secret_iv!, tag: user.totp_secret_tag! },
      this.config.masterKey,
      `totp:${user.id}`,
    );
    const result = verifyTotp(secret, input.code.trim(), now);
    if (!result.valid || result.step <= user.totp_last_step) {
      this.db.prepare('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE token_hash = ?').run(tokenHash);
      this.audit.log({ actor: user.username, action: 'auth.mfa_failed', summary: '初始化阶段双因素验证码不正确', ip: meta.ip });
      throw new HttpError(400, '验证码不正确或已被使用，请检查认证器后重试', 'invalid_totp');
    }

    const recoveryCodes = generateRecoveryCodes();
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?').run(result.step, user.id);
      this.db.prepare('UPDATE mfa_challenges SET consumed_at = ? WHERE token_hash = ?').run(now, tokenHash);
      this.db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(user.id);
      const insert = this.db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)');
      for (const code of recoveryCodes) insert.run(user.id, hashRecoveryCode(code));
    });
    tx();

    const session = await this.issueSession(user, meta, now);
    this.audit.log({ actor: user.username, action: 'auth.admin_created', resourceType: 'user', resourceId: user.id, summary: '管理员账户初始化完成', ip: meta.ip });
    this.audit.log({ actor: user.username, action: 'auth.mfa_enabled', resourceType: 'user', resourceId: user.id, summary: '已启用 TOTP 双因素认证', ip: meta.ip });
    this.audit.log({ actor: user.username, action: 'auth.login', resourceType: 'session', summary: '管理员登录成功', ip: meta.ip });
    return { user: { id: user.id, username: user.username }, recoveryCodes, ...session };
  }

  async login(input: { username: string; password: string }, meta: RequestMeta): Promise<{ mfaChallengeToken: string; username: string }> {
    const username = input.username.trim();
    const keys = this.throttleKeys('pw', username, meta);
    this.assertNotBlocked(keys);
    const user = this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username) as UserRow | undefined;
    const passwordOk = user
      ? await verifyPassword(user.password_hash, input.password)
      : (await verifyPassword(this.dummyHash, input.password), false);
    if (!user || !passwordOk) {
      this.recordFailure(keys);
      this.audit.log({ actor: username.slice(0, 64) || 'unknown', action: 'auth.login_failed', summary: '登录失败：用户名或密码错误', ip: meta.ip });
      throw new HttpError(401, '用户名或密码错误', 'invalid_credentials');
    }
    if (user.totp_enabled !== 1) {
      throw new HttpError(409, '管理员尚未完成双因素认证绑定，请返回初始化向导继续', 'enrollment_pending');
    }
    this.clearFailures(keys);
    const raw = randomToken(32);
    const now = Date.now();
    this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ? AND purpose = ?').run(user.id, 'login');
    this.db.prepare(
      `INSERT INTO mfa_challenges (token_hash, user_id, purpose, created_at, expires_at, attempts, consumed_at)
       VALUES (?, ?, 'login', ?, ?, 0, NULL)`,
    ).run(sha256Hex(raw), user.id, now, now + MFA_CHALLENGE_TTL_MS);
    return { mfaChallengeToken: raw, username: user.username };
  }

  async verifyMfa(input: { challengeToken: string; code: string }, meta: RequestMeta): Promise<{
    user: { id: string; username: string };
    sessionToken: string;
    csrfToken: string;
    usedRecoveryCode: boolean;
  }> {
    const now = Date.now();
    const tokenHash = sha256Hex(input.challengeToken);
    const challenge = this.db.prepare('SELECT * FROM mfa_challenges WHERE token_hash = ?').get(tokenHash) as ChallengeRow | undefined;
    if (!challenge || challenge.purpose !== 'login' || challenge.consumed_at || challenge.expires_at <= now || challenge.attempts >= 5) {
      throw new HttpError(401, '登录验证已过期，请重新输入账号密码', 'mfa_expired');
    }
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(challenge.user_id) as UserRow | undefined;
    if (!user || user.totp_enabled !== 1) throw new HttpError(401, '登录验证失败，请重新登录', 'mfa_failed');

    const code = input.code.trim();
    let valid = false;
    let usedRecoveryCode = false;
    let matchedRecoveryId: number | null = null;
    let totpStep = 0;

    if (/^\d{6}$/.test(code)) {
      const secret = decryptSecret(
        { ct: user.totp_secret_ct!, iv: user.totp_secret_iv!, tag: user.totp_secret_tag! },
        this.config.masterKey,
        `totp:${user.id}`,
      );
      const result = verifyTotp(secret, code, now);
      if (result.valid && result.step > user.totp_last_step) {
        valid = true;
        totpStep = result.step;
      }
    } else {
      const normalized = normalizeRecoveryCode(code);
      if (normalized.length >= 12) {
        const candidateHash = hashRecoveryCode(code);
        const rows = this.db.prepare('SELECT id, code_hash FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').all(user.id) as Array<{ id: number; code_hash: string }>;
        for (const row of rows) {
          if (safeEqual(row.code_hash, candidateHash)) {
            valid = true;
            usedRecoveryCode = true;
            matchedRecoveryId = row.id;
            break;
          }
        }
      }
    }

    if (!valid) {
      this.db.prepare('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE token_hash = ?').run(tokenHash);
      this.audit.log({ actor: user.username, action: 'auth.mfa_failed', summary: '双因素验证码无效', ip: meta.ip });
      throw new HttpError(401, '验证码不正确或已失效', 'invalid_mfa_code');
    }

    const tx = this.db.transaction(() => {
      if (usedRecoveryCode && matchedRecoveryId !== null) {
        this.db.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ?').run(now, matchedRecoveryId);
      } else if (totpStep > 0) {
        this.db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(totpStep, user.id);
      }
      this.db.prepare('UPDATE mfa_challenges SET consumed_at = ? WHERE token_hash = ?').run(now, tokenHash);
      this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ? AND purpose = ? AND token_hash != ?').run(user.id, 'login', tokenHash);
    });
    tx();

    const session = await this.issueSession(user, meta, now);
    this.audit.log({ actor: user.username, action: 'auth.login', resourceType: 'session', summary: usedRecoveryCode ? '使用恢复码登录成功' : '双因素验证通过，登录成功', metadata: { method: usedRecoveryCode ? 'recovery_code' : 'totp' }, ip: meta.ip });
    return { user: { id: user.id, username: user.username }, ...session, usedRecoveryCode };
  }

  getSession(rawToken: string | undefined | null): SessionInfo | null {
    if (!rawToken || rawToken.length < 20 || rawToken.length > 256) return null;
    const tokenHash = sha256Hex(rawToken);
    const row = this.db.prepare(
      `SELECT s.token_hash, s.user_id, s.csrf_token, s.created_at, s.expires_at, s.last_seen_at, u.username
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    ).get(tokenHash) as { token_hash: string; user_id: string; csrf_token: string; created_at: number; expires_at: number; last_seen_at: number; username: string } | undefined;
    if (!row) return null;
    const now = Date.now();
    if (row.expires_at <= now || now - row.last_seen_at > this.config.sessionIdleMs) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    if (now - row.last_seen_at > 30_000) {
      this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, tokenHash);
      row.last_seen_at = now;
    }
    return {
      tokenHash: row.token_hash,
      userId: row.user_id,
      username: row.username,
      csrfToken: row.csrf_token,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  logout(rawToken: string | undefined | null, meta: RequestMeta & { username?: string }): void {
    if (!rawToken) return;
    const tokenHash = sha256Hex(rawToken);
    const row = this.db.prepare('SELECT user_id FROM sessions WHERE token_hash = ?').get(tokenHash) as { user_id: string } | undefined;
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    if (row) {
      const user = this.db.prepare('SELECT username FROM users WHERE id = ?').get(row.user_id) as { username: string } | undefined;
      this.audit.log({ actor: user?.username ?? 'unknown', action: 'auth.logout', summary: '管理员退出登录', ip: meta.ip });
    }
  }

  async changePassword(session: SessionInfo, input: { currentPassword: string; newPassword: string }, meta: RequestMeta): Promise<void> {
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId) as UserRow | undefined;
    if (!user) throw new HttpError(401, '会话无效', 'unauthenticated');
    if (!(await verifyPassword(user.password_hash, input.currentPassword))) {
      this.audit.log({ actor: user.username, action: 'auth.password_change_failed', summary: '修改密码失败：当前密码不正确', ip: meta.ip });
      throw new HttpError(400, '当前密码不正确', 'invalid_current_password');
    }
    const policy = validatePassword(input.newPassword);
    if (!policy.valid) throw new HttpError(400, policy.message ?? '新密码不符合安全策略', 'weak_password');
    if (await verifyPassword(user.password_hash, input.newPassword)) {
      throw new HttpError(400, '新密码不能与当前密码相同', 'password_reuse');
    }
    const newHash = await hashPassword(input.newPassword);
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(newHash, now, user.id);
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    });
    tx();
    this.audit.log({ actor: user.username, action: 'auth.password_changed', resourceType: 'user', resourceId: user.id, summary: '管理员密码已修改，所有会话已注销', ip: meta.ip });
  }

  async regenerateRecoveryCodes(session: SessionInfo, input: { password: string; code: string }, meta: RequestMeta): Promise<string[]> {
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId) as UserRow | undefined;
    if (!user || user.totp_enabled !== 1) throw new HttpError(401, '会话无效', 'unauthenticated');
    if (!(await verifyPassword(user.password_hash, input.password))) {
      throw new HttpError(400, '密码不正确', 'invalid_current_password');
    }
    const secret = decryptSecret(
      { ct: user.totp_secret_ct!, iv: user.totp_secret_iv!, tag: user.totp_secret_tag! },
      this.config.masterKey,
      `totp:${user.id}`,
    );
    const result = verifyTotp(secret, input.code.trim(), Date.now());
    if (!result.valid || result.step <= user.totp_last_step) {
      throw new HttpError(400, '验证码不正确或已被使用', 'invalid_totp');
    }
    const codes = generateRecoveryCodes();
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(result.step, user.id);
      this.db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(user.id);
      const insert = this.db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)');
      for (const code of codes) insert.run(user.id, hashRecoveryCode(code));
    });
    tx();
    this.audit.log({ actor: user.username, action: 'auth.recovery_regenerated', resourceType: 'user', resourceId: user.id, summary: '已重新生成双因素恢复码', ip: meta.ip });
    return codes;
  }
}
