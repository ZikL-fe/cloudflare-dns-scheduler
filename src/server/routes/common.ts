import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { AuditLogger } from '../audit.js';
import type { AuthService, RequestMeta, SessionInfo } from '../auth.js';
import type { BarkNotifier } from '../bark.js';
import { CloudflareClient, CloudflareError } from '../cloudflare.js';
import type { AppConfig } from '../config.js';
import type { Db } from '../db.js';
import type { DnsVerifier } from '../dns-verifier.js';
import { HttpError } from '../errors.js';
import type { SchedulerService } from '../scheduler.js';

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

export interface RouteContext {
  app: FastifyInstance;
  services: AppServices;
  protectedRoute: { preHandler: (req: FastifyRequest) => Promise<void> };
  getSession: (req: FastifyRequest) => SessionInfo;
  cookieNames: { session: string; mfa: string };
  setSessionCookie: (reply: FastifyReply, token: string) => void;
  clearSessionCookie: (reply: FastifyReply) => void;
  setMfaCookie: (reply: FastifyReply, token: string) => void;
  clearMfaCookie: (reply: FastifyReply) => void;
  metaOf: (req: FastifyRequest) => RequestMeta;
}

export const HEX_ID = /^[a-f0-9]{32}$/i;

export function parseInput<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join('.')}：` : '';
    throw new HttpError(400, `输入校验失败：${where}${issue?.message ?? '数据格式不正确'}`, 'validation_error');
  }
  return result.data;
}

export function cfToHttp(error: unknown): never {
  if (error instanceof CloudflareError) {
    const status = error.statusCode === 429 ? 429 : error.statusCode >= 400 && error.statusCode < 500 ? 400 : 502;
    throw new HttpError(status, error.publicMessage, 'cloudflare_error');
  }
  throw error;
}

export function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Error && typeof (error as unknown as { code?: string }).code === 'string' && (error as unknown as { code: string }).code.startsWith('SQLITE_CONSTRAINT');
}

export function validateDisplayName(raw: string, emptyMessage: string): string {
  const name = raw.trim();
  if (!name || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new HttpError(400, emptyMessage, 'invalid_name');
  }
  return name;
}

export function parsePagination(query: Record<string, string | undefined>, maxLimit: number): { limit: number; offset: number } {
  const limit = query.limit !== undefined ? Number(query.limit) : 50;
  const offset = query.offset !== undefined ? Number(query.offset) : 0;
  if (!Number.isFinite(limit) || limit < 1 || limit > maxLimit) {
    throw new HttpError(400, `limit 必须在 1–${maxLimit} 之间`, 'validation_error');
  }
  if (!Number.isFinite(offset) || offset < 0) {
    throw new HttpError(400, 'offset 无效', 'validation_error');
  }
  return { limit: Math.trunc(limit), offset: Math.trunc(offset) };
}
