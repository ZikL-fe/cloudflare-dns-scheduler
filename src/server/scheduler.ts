import { CloudflareClient, CloudflareError } from './cloudflare.js';
import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import { maskToWeekdays } from './db.js';
import type { AuditLogger } from './audit.js';
import { computeDesired, findNextTransition, type ScheduleRuleLike, type DesiredState } from '../shared/schedule.js';
import { decryptIntegrationToken, getIntegration, getRules, getTarget, normalizeRecordValue, type RuleRow } from './targets.js';

export type SyncStatus = 'updated' | 'unchanged' | 'failed' | 'skipped' | 'not_found';

export interface SyncResult {
  targetId: string;
  status: SyncStatus;
  desired?: string;
  value?: string;
  ruleLabel?: string | null;
  error?: string;
}

export interface SchedulerRuntime {
  lastTickAt: number | null;
  lastTickDurationMs: number;
  lastTickError: string | null;
  tickCount: number;
  running: boolean;
}

export function ruleRowsToSchedule(rules: RuleRow[]): ScheduleRuleLike[] {
  return rules.map((r) => ({
    id: r.id,
    label: r.label,
    value: r.value,
    startMinutes: r.start_minutes,
    endMinutes: r.end_minutes,
    weekdays: maskToWeekdays(r.weekdays),
    enabled: r.enabled === 1,
    sortOrder: r.sort_order,
  }));
}

export function desiredForTarget(db: Db, target: { id: string; default_value: string; timezone: string }, now: Date = new Date()): DesiredState {
  return computeDesired(target.default_value, ruleRowsToSchedule(getRules(db, target.id)), target.timezone, now);
}

export function nextTransitionForTarget(
  db: Db,
  target: { id: string; default_value: string; timezone: string },
  from: Date = new Date(),
): ReturnType<typeof findNextTransition> {
  return findNextTransition(target.default_value, ruleRowsToSchedule(getRules(db, target.id)), target.timezone, from);
}

export class SchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private kickTimer: NodeJS.Timeout | null = null;
  private readonly queues = new Map<string, Promise<unknown>>();
  private tickPromise: Promise<void> | null = null;
  private tickAgain = false;
  readonly runtime: SchedulerRuntime = {
    lastTickAt: null,
    lastTickDurationMs: 0,
    lastTickError: null,
    tickCount: 0,
    running: false,
  };

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
    private readonly cloudflare: CloudflareClient,
    private readonly audit: AuditLogger,
  ) {}

  isPaused(): boolean {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'scheduler_paused'").get() as { value: string } | undefined;
    return row?.value === '1';
  }

  setPaused(paused: boolean): void {
    this.db.prepare(
      "INSERT INTO settings (key, value) VALUES ('scheduler_paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(paused ? '1' : '0');
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.schedulerIntervalMs);
    this.timer.unref?.();
    this.kick();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.kickTimer) {
      clearTimeout(this.kickTimer);
      this.kickTimer = null;
    }
    if (this.tickPromise) {
      await Promise.race([this.tickPromise.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    }
  }

  /** Debounced nudge for config changes; coalesces bursts into one reconciliation pass. */
  kick(delayMs = 150): void {
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.tick();
    }, delayMs);
    this.kickTimer.unref?.();
  }

  tick(): Promise<void> {
    if (this.tickPromise) {
      this.tickAgain = true;
      return this.tickPromise;
    }
    this.tickPromise = this.runTick().finally(() => {
      this.tickPromise = null;
      if (this.tickAgain) {
        this.tickAgain = false;
        this.kick(50);
      }
    });
    return this.tickPromise;
  }

  private async runTick(): Promise<void> {
    const started = Date.now();
    this.runtime.running = true;
    try {
      this.runtime.lastTickAt = started;
      if (this.isPaused()) return;
      const rows = this.db.prepare('SELECT id FROM targets WHERE enabled = 1').all() as Array<{ id: string }>;
      for (const row of rows) {
        if (this.isPaused()) break;
        await this.syncTarget(row.id, { force: false, actor: 'scheduler' });
      }
      this.runtime.lastTickError = null;
    } catch (error) {
      this.runtime.lastTickError = '调度器执行异常';
      console.error('[scheduler] tick failed', error instanceof Error ? error.name : 'unknown');
    } finally {
      this.runtime.lastTickDurationMs = Date.now() - started;
      this.runtime.tickCount += 1;
      this.runtime.running = false;
    }
  }

  private enqueue<T>(targetId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(targetId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.queues.set(targetId, next);
    next.then(
      () => {
        if (this.queues.get(targetId) === next) this.queues.delete(targetId);
      },
      () => {
        if (this.queues.get(targetId) === next) this.queues.delete(targetId);
      },
    );
    return next;
  }

  syncTarget(targetId: string, options: { force?: boolean; actor?: string; now?: number } = {}): Promise<SyncResult> {
    return this.enqueue(targetId, () => this.performSync(targetId, options));
  }

  private async performSync(targetId: string, options: { force?: boolean; actor?: string; now?: number }): Promise<SyncResult> {
    const now = options.now ?? Date.now();
    const force = options.force === true;
    const actor = options.actor ?? 'scheduler';
    const target = getTarget(this.db, targetId);
    if (!target) return { targetId, status: 'not_found' };
    const desired = desiredForTarget(this.db, target, new Date(now));
    if (target.enabled !== 1 && !force) return { targetId, status: 'skipped', desired: desired.value, ruleLabel: desired.ruleLabel };
    if (!force) {
      if (now < target.next_retry_at) {
        return { targetId, status: 'skipped', desired: desired.value, ruleLabel: desired.ruleLabel };
      }
      const recentlyChecked = target.last_checked_at !== null && now - target.last_checked_at < this.config.driftCheckMs;
      if (target.last_value !== null && target.last_value === desired.value && !target.last_error && recentlyChecked) {
        return { targetId, status: 'skipped', desired: desired.value, ruleLabel: desired.ruleLabel };
      }
    }

    let integrationToken: string | null = null;
    try {
      const integration = getIntegration(this.db, target.integration_id);
      if (!integration) {
        throw new CloudflareError('关联的 Cloudflare 凭据已被删除，请重新配置解析目标');
      }
      integrationToken = decryptIntegrationToken(integration, this.config);
    } catch (error) {
      return this.markFailed(target.id, target.failure_count, now, actor, error instanceof CloudflareError ? error.publicMessage : '凭据解密失败，请检查主密钥配置');
    }

    try {
      const live = await this.cloudflare.getRecord(integrationToken, target.zone_id, target.record_id);
      if (live.type !== target.record_type) {
        throw new CloudflareError('Cloudflare 上的记录类型与目标配置不一致，请重新编辑并保存该目标', 409, null);
      }
      const liveValue = normalizeSafe(target.record_type, live.content);

      if (liveValue !== desired.value) {
        const patched = await this.cloudflare.patchRecord(integrationToken, target.zone_id, target.record_id, {
          type: target.record_type,
          name: target.record_name,
          content: desired.value,
          ttl: target.proxied === 1 ? 1 : target.ttl,
          proxied: target.proxied === 1,
        });
        const finalValue = normalizeSafe(target.record_type, patched.content || desired.value);
        this.db.prepare(
          `UPDATE targets SET last_value = ?, last_checked_at = ?, last_applied_at = ?, last_error = NULL,
           failure_count = 0, next_retry_at = 0 WHERE id = ?`,
        ).run(finalValue, now, now, target.id);
        const ruleText = desired.source === 'rule' && desired.ruleLabel ? `（规则：${desired.ruleLabel}）` : '（兜底值）';
        this.audit.log({
          actor,
          action: 'dns.updated',
          resourceType: 'target',
          resourceId: target.id,
          summary: `${target.record_name} 已更新为 ${finalValue} ${ruleText}`.trim(),
          metadata: {
            targetId: target.id,
            recordName: target.record_name,
            recordType: target.record_type,
            from: liveValue,
            to: finalValue,
            source: desired.source,
            ruleId: desired.ruleId,
            ruleLabel: desired.ruleLabel,
            trigger: force ? 'manual' : 'schedule',
          },
        });
        return { targetId, status: 'updated', desired: desired.value, value: finalValue, ruleLabel: desired.ruleLabel };
      }

      this.db.prepare(
        `UPDATE targets SET last_value = ?, last_checked_at = ?, last_error = NULL, failure_count = 0, next_retry_at = 0 WHERE id = ?`,
      ).run(liveValue, now, target.id);
      if (target.last_error) {
        this.audit.log({
          actor,
          action: 'dns.recovered',
          resourceType: 'target',
          resourceId: target.id,
          summary: `${target.record_name} 已恢复正常，Cloudflare 当前值 ${liveValue} 与期望一致`,
          metadata: { targetId: target.id, value: liveValue },
        });
      }
      return { targetId, status: 'unchanged', desired: desired.value, value: liveValue, ruleLabel: desired.ruleLabel };
    } catch (error) {
      const message = error instanceof CloudflareError ? error.publicMessage : '同步过程中发生未知错误，请稍后重试';
      if (!(error instanceof CloudflareError)) {
        console.error('[scheduler] unexpected sync error', error instanceof Error ? error.name : 'unknown');
      }
      return this.markFailed(target.id, target.failure_count, now, actor, message);
    }
  }

  private markFailed(targetId: string, previousFailures: number, now: number, actor: string, message: string): SyncResult {
    const failureCount = previousFailures + 1;
    const backoff = Math.min(300_000, 15_000 * 2 ** Math.min(5, failureCount - 1));
    this.db.prepare(
      `UPDATE targets SET last_error = ?, failure_count = ?, next_retry_at = ?, last_checked_at = ? WHERE id = ?`,
    ).run(message, failureCount, now + backoff, now, targetId);
    this.audit.log({
      actor,
      action: 'dns.failed',
      resourceType: 'target',
      resourceId: targetId,
      summary: `DNS 同步失败：${message}`,
      metadata: { targetId, attempt: failureCount, retryInSeconds: Math.round(backoff / 1000) },
    });
    return { targetId, status: 'failed', error: message };
  }
}

function normalizeSafe(type: string, value: string): string {
  try {
    return normalizeRecordValue(type, value);
  } catch {
    return value;
  }
}
