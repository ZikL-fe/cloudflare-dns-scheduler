import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { encryptSecret } from '../crypto.js';
import { HttpError } from '../errors.js';
import { decryptIntegrationToken, getIntegration, SUPPORTED_TYPES } from '../targets.js';
import { cfToHttp, HEX_ID, isUniqueConstraint, parseInput, validateDisplayName, type RouteContext } from './common.js';

const integrationCreateSchema = z.object({
  name: z.string().min(1).max(60),
  token: z.string().min(20).max(512),
});
const integrationUpdateSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  token: z.string().max(512).optional(),
});

interface IntegrationListRow {
  id: string;
  name: string;
  token_last4: string;
  created_at: number;
  updated_at: number;
  target_count?: number;
}

function integrationDto(row: IntegrationListRow) {
  return {
    id: row.id,
    name: row.name,
    tokenLast4: row.token_last4,
    targetCount: Number(row.target_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function registerIntegrationRoutes(ctx: RouteContext): void {
  const {
    app,
    services: { db, config, audit, cloudflare, scheduler },
    protectedRoute,
    getSession,
  } = ctx;

  const listIntegrations = () => {
    const rows = db.prepare(
      `SELECT i.id, i.name, i.token_last4, i.created_at, i.updated_at,
              (SELECT COUNT(*) FROM targets t WHERE t.integration_id = i.id) AS target_count
       FROM integrations i ORDER BY i.created_at ASC`,
    ).all() as IntegrationListRow[];
    return rows.map(integrationDto);
  };

  const verifyCloudflareToken = async (rawToken: string): Promise<string> => {
    const token = rawToken.trim();
    if (token.length < 20) throw new HttpError(400, 'Cloudflare API Token 格式不正确', 'invalid_token');
    try {
      await cloudflare.verifyToken(token);
      await cloudflare.listZones(token);
    } catch (error) {
      cfToHttp(error);
    }
    return token;
  };

  app.get('/api/integrations', protectedRoute, async () => ({ integrations: listIntegrations() }));

  app.post('/api/integrations', protectedRoute, async (req) => {
    const session = getSession(req);
    const body = parseInput(integrationCreateSchema, req.body);
    const name = validateDisplayName(body.name, '凭据名称不能为空或包含控制字符');
    const token = await verifyCloudflareToken(body.token);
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
    const session = getSession(req);
    const { id } = req.params as { id: string };
    const existing = getIntegration(db, id);
    if (!existing) throw new HttpError(404, 'Cloudflare 凭据不存在', 'not_found');
    const body = parseInput(integrationUpdateSchema, req.body);
    const now = Date.now();
    const name = body.name !== undefined
      ? validateDisplayName(body.name, '凭据名称不能为空或包含控制字符')
      : existing.name;
    let encrypted = { ct: existing.token_ct, iv: existing.token_iv, tag: existing.token_tag };
    let last4 = existing.token_last4;
    let rotated = false;
    if (body.token !== undefined && body.token.trim().length > 0) {
      const token = await verifyCloudflareToken(body.token);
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
    const session = getSession(req);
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
    const session = getSession(req);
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
}
