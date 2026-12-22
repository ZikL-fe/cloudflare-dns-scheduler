import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isValidTimeZone, parseTimeString } from '../../shared/schedule.js';
import { HttpError } from '../errors.js';
import { desiredForTarget, nextTransitionForTarget } from '../scheduler.js';
import {
  decryptIntegrationToken,
  getAllRulesMap,
  getIntegration,
  getTarget,
  normalizeRecordValue,
  normalizeSafe,
  SUPPORTED_TYPES,
  targetRowToDto,
  validateTtl,
  weekdaysMask,
  type TargetRow,
} from '../targets.js';
import { cfToHttp, HEX_ID, parseInput, validateDisplayName, type RouteContext } from './common.js';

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

interface PreparedRule {
  label: string;
  value: string;
  startMinutes: number;
  endMinutes: number;
  weekdaysMask: number;
  enabled: number;
  sortOrder: number;
}

export function registerTargetRoutes(ctx: RouteContext): void {
  const {
    app,
    services: { db, config, audit, cloudflare, scheduler },
    protectedRoute,
    getSession,
  } = ctx;

  const listTargetRows = () =>
    db.prepare(
      `SELECT t.*, i.name AS integration_name FROM targets t JOIN integrations i ON i.id = t.integration_id ORDER BY t.created_at ASC`,
    ).all() as Array<TargetRow & { integration_name: string }>;

  const buildStatus = (now = Date.now()) => {
    const rows = listTargetRows();
    const rulesMap = getAllRulesMap(db);
    const nowDate = new Date(now);
    const targets = rows.map((row) => {
      const rules = rulesMap.get(row.id) ?? [];
      const base = targetRowToDto(db, row, {
        rules: true,
        rulesData: rules,
        integrationName: row.integration_name,
      }) as { id: string; name: string; recordName: string; enabled: boolean; [key: string]: unknown };
      const desired = desiredForTarget(db, row, nowDate, rules);
      const nextTransition = nextTransitionForTarget(db, row, nowDate, rules);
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

  const prepareTargetInput = async (rawBody: unknown, existing?: TargetRow) => {
    const body = parseInput(targetSchema, rawBody);
    const name = validateDisplayName(body.name, '目标名称不能为空或包含控制字符');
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
    const rules: PreparedRule[] = body.rules.map((rule, index) => {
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

  const insertRules = (targetId: string, rules: PreparedRule[], now: number) => {
    const insert = db.prepare(
      `INSERT INTO rules (id, target_id, label, value, start_minutes, end_minutes, weekdays, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const rule of rules) {
      insert.run(randomUUID(), targetId, rule.label, rule.value, rule.startMinutes, rule.endMinutes, rule.weekdaysMask, rule.enabled, rule.sortOrder, now, now);
    }
  };

  app.get('/api/status', protectedRoute, async () => buildStatus());

  app.get('/api/targets', protectedRoute, async () => {
    const rows = listTargetRows();
    const rulesMap = getAllRulesMap(db);
    return {
      targets: rows.map((row) =>
        targetRowToDto(db, row, {
          rules: true,
          rulesData: rulesMap.get(row.id) ?? [],
          integrationName: row.integration_name,
        }),
      ),
    };
  });

  app.post('/api/targets', protectedRoute, async (req) => {
    const session = getSession(req);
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
    const session = getSession(req);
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
    const session = getSession(req);
    const { id } = req.params as { id: string };
    const existing = getTarget(db, id);
    if (!existing) throw new HttpError(404, '解析目标不存在', 'not_found');
    db.prepare('DELETE FROM targets WHERE id = ?').run(id);
    audit.log({ actor: session.username, action: 'target.deleted', resourceType: 'target', resourceId: id, summary: `删除解析目标「${existing.name}」（${existing.record_name}）`, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/targets/:id/apply', protectedRoute, async (req) => {
    const session = getSession(req);
    const { id } = req.params as { id: string };
    if (!getTarget(db, id)) throw new HttpError(404, '解析目标不存在', 'not_found');
    const result = await scheduler.syncTarget(id, { force: true, actor: session.username });
    if (result.status === 'failed') throw new HttpError(502, result.error ?? 'DNS 同步失败', 'cloudflare_error');
    return { ok: true, result };
  });

  app.post('/api/scheduler', protectedRoute, async (req) => {
    const session = getSession(req);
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
}
