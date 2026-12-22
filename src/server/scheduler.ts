import { CloudflareClient, CloudflareError } from './cloudflare.js';
import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import { maskToWeekdays } from './db.js';
import type { AuditLogger } from './audit.js';
import type { BarkMessage, BarkNotifier } from './bark.js';
import type { DnsVerificationResult, DnsVerifier } from './dns-verifier.js';
import { computeDesired, findNextTransition, type ScheduleRuleLike, type DesiredState } from '../shared/schedule.js';
import { decryptIntegrationToken, getIntegration, getRules, getTarget, normalizeSafe, type RuleRow, type TargetRow } from './targets.js';
import type { SwitchLogRow } from './switch-logs.js';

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

export interface VerificationOutcome {
  logId: number;
  passed: boolean;
  verifyStatus: 'passed' | 'failed';
  barkStatus: string;
}

interface FailureContext {
  desiredValue: string;
  previousValue: string | null;
  trigger: 'schedule' | 'manual';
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

export function desiredForTarget(
  db: Db,
  target: { id: string; default_value: string; timezone: string },
  now: Date = new Date(),
  rules?: RuleRow[],
): DesiredState {
  return computeDesired(target.default_value, ruleRowsToSchedule(rules ?? getRules(db, target.id)), target.timezone, now);
}

export function nextTransitionForTarget(
  db: Db,
  target: { id: string; default_value: string; timezone: string },
  from: Date = new Date(),
  rules?: RuleRow[],
): ReturnType<typeof findNextTransition> {
  return findNextTransition(target.default_value, ruleRowsToSchedule(rules ?? getRules(db, target.id)), target.timezone, from);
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
    private readonly bark: BarkNotifier,
    private readonly verifier: DnsVerifier,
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
      // Verification of an already-applied switch is never skipped by pausing automation.
      await this.processDueVerifications(started);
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
    const trigger: 'schedule' | 'manual' = force ? 'manual' : 'schedule';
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

    let previousValue: string | null = target.last_value;
    let integrationToken: string;
    try {
      const integration = getIntegration(this.db, target.integration_id);
      if (!integration) {
        throw new CloudflareError('关联的 Cloudflare 凭据已被删除，请重新配置解析目标');
      }
      integrationToken = decryptIntegrationToken(integration, this.config);
    } catch (error) {
      return this.markFailed(target, target.failure_count, now, actor, error instanceof CloudflareError ? error.publicMessage : '凭据解密失败，请检查主密钥配置', { desiredValue: desired.value, previousValue, trigger });
    }

    try {
      const live = await this.cloudflare.getRecord(integrationToken, target.zone_id, target.record_id);
      if (live.type !== target.record_type) {
        throw new CloudflareError('Cloudflare 上的记录类型与目标配置不一致，请重新编辑并保存该目标', 409, null);
      }
      const liveValue = normalizeSafe(target.record_type, live.content);
      previousValue = liveValue;

      if (liveValue !== desired.value) {
        return await this.applyDesiredValue(target, integrationToken, liveValue, desired, trigger, actor, now);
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
      return this.markFailed(target, target.failure_count, now, actor, message, { desiredValue: desired.value, previousValue, trigger });
    }
  }

  private async applyDesiredValue(
    target: TargetRow,
    integrationToken: string,
    liveValue: string,
    desired: DesiredState,
    trigger: 'schedule' | 'manual',
    actor: string,
    now: number,
  ): Promise<SyncResult> {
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
    const switchLogId = this.recordSuccessfulSwitch(target, desired.value, liveValue, finalValue, trigger, now);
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
        trigger,
        verifyInSeconds: Math.round(this.config.dnsVerifyDelayMs / 1000),
      },
    });
    try {
      const delivery = await this.sendAlert('success', {
        title: 'TempoDNS · DNS 切换成功',
        body: this.successBody(target, liveValue, finalValue, trigger, now),
      }, 'switch_success', switchLogId);
      if (switchLogId !== null) {
        this.db.prepare('UPDATE switch_logs SET bark_status = ?, bark_error = ?, updated_at = ? WHERE id = ?')
          .run(delivery.status, delivery.error, now, switchLogId);
      }
    } catch (error) {
      console.error('[scheduler] failed to persist success notification status', error instanceof Error ? error.name : 'unknown');
    }
    return { targetId: target.id, status: 'updated', desired: desired.value, value: finalValue, ruleLabel: desired.ruleLabel };
  }

  private recordSuccessfulSwitch(
    target: TargetRow,
    desiredValue: string,
    previousValue: string,
    finalValue: string,
    trigger: 'schedule' | 'manual',
    now: number,
  ): number | null {
    try {
      const tx = this.db.transaction(() => {
        // A newer successful change supersedes any older not-yet-due verification for this target.
        this.db.prepare("UPDATE switch_logs SET verify_status = 'superseded', updated_at = ? WHERE target_id = ? AND verify_status = 'pending'")
          .run(now, target.id);
        const info = this.db.prepare(
          `INSERT INTO switch_logs (target_id, target_name, record_name, record_type, proxied, trigger, previous_value, desired_value, final_value,
             update_status, error_message, created_at, verify_status, verify_due_at, verified_at, verify_detail, bark_status, bark_error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'success', NULL, ?, 'pending', ?, NULL, NULL, NULL, NULL, ?)`,
        ).run(
          target.id, target.name, target.record_name, target.record_type, target.proxied, trigger, previousValue, desiredValue, finalValue,
          now, now + this.config.dnsVerifyDelayMs, now,
        );
        return Number(info.lastInsertRowid);
      });
      return tx();
    } catch (error) {
      console.error('[scheduler] failed to persist switch log', error instanceof Error ? error.name : 'unknown');
      return null;
    }
  }

  private async markFailed(
    target: TargetRow,
    previousFailures: number,
    now: number,
    actor: string,
    message: string,
    context: FailureContext,
  ): Promise<SyncResult> {
    const failureCount = previousFailures + 1;
    const backoff = Math.min(300_000, 15_000 * 2 ** Math.min(5, failureCount - 1));
    this.db.prepare(
      `UPDATE targets SET last_error = ?, failure_count = ?, next_retry_at = ?, last_checked_at = ? WHERE id = ?`,
    ).run(message, failureCount, now + backoff, now, target.id);
    this.audit.log({
      actor,
      action: 'dns.failed',
      resourceType: 'target',
      resourceId: target.id,
      summary: `DNS 同步失败：${message}`,
      metadata: { targetId: target.id, attempt: failureCount, retryInSeconds: Math.round(backoff / 1000), desiredValue: context.desiredValue, trigger: context.trigger },
    });

    let logId: number | null = null;
    try {
      const info = this.db.prepare(
        `INSERT INTO switch_logs (target_id, target_name, record_name, record_type, proxied, trigger, previous_value, desired_value, final_value,
           update_status, error_message, created_at, verify_status, verify_due_at, verified_at, verify_detail, bark_status, bark_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'failed', ?, ?, 'skipped', NULL, NULL, NULL, NULL, NULL, ?)`,
      ).run(
        target.id, target.name, target.record_name, target.record_type, target.proxied, context.trigger, context.previousValue,
        context.desiredValue, message, now, now,
      );
      logId = Number(info.lastInsertRowid);
    } catch (error) {
      console.error('[scheduler] failed to persist failed switch log', error instanceof Error ? error.name : 'unknown');
    }

    let barkStatus = 'not_required';
    let barkError: string | null = null;
    if (previousFailures === 0) {
      const delivery = await this.sendAlert('failure', {
        title: 'TempoDNS · DNS 切换失败',
        body: this.failureBody(target, context, message, now),
      }, 'switch_failure', logId);
      barkStatus = delivery.status;
      barkError = delivery.error;
    } else {
      // Repeated attempts in the same failure streak stay in the log, but do not spam the phone.
      barkStatus = 'suppressed';
    }
    if (logId !== null) {
      try {
        this.db.prepare('UPDATE switch_logs SET bark_status = ?, bark_error = ?, updated_at = ? WHERE id = ?').run(barkStatus, barkError, now, logId);
      } catch (error) {
        console.error('[scheduler] failed to persist failure notification status', error instanceof Error ? error.name : 'unknown');
      }
    }
    return { targetId: target.id, status: 'failed', error: message };
  }

  private async sendAlert(
    kind: 'success' | 'failure',
    message: BarkMessage,
    auditKind: 'switch_success' | 'switch_failure' | 'verification_failure',
    logId: number | null,
  ): Promise<{ status: string; error: string | null }> {
    try {
      const settings = this.bark.getSettings();
      const level = kind === 'success' ? settings.successLevel : settings.failureLevel;
      const delivery = await this.bark.send({ ...message, level }, { kind });
      if (delivery.status === 'failed') {
        this.audit.log({
          actor: 'system',
          action: 'bark.failed',
          resourceType: 'switch_log',
          resourceId: logId === null ? null : String(logId),
          summary: `Bark 告警发送失败：${delivery.error ?? '未知错误'}`,
          metadata: { kind: auditKind, switchLogId: logId },
        });
      }
      return { status: delivery.status, error: delivery.error ?? null };
    } catch {
      this.audit.log({
        actor: 'system',
        action: 'bark.failed',
        resourceType: 'switch_log',
        resourceId: logId === null ? null : String(logId),
        summary: 'Bark 告警发送失败：未知错误',
        metadata: { kind: auditKind, switchLogId: logId },
      });
      return { status: 'failed', error: 'Bark 发送异常' };
    }
  }

  private successBody(
    target: TargetRow,
    previousValue: string | null,
    finalValue: string,
    trigger: 'schedule' | 'manual',
    now: number,
  ): string {
    const verifyInSeconds = Math.round(this.config.dnsVerifyDelayMs / 1000);
    return [
      `目标：${target.name}`,
      `记录：${target.record_name}（${target.record_type}）`,
      ...(previousValue ? [`原值：${previousValue}`] : []),
      `新值：${finalValue}`,
      `触发：${trigger === 'manual' ? '手动立即同步' : '自动调度'}`,
      `预计验证：${verifyInSeconds}s 后验证`,
      `时间：${new Date(now).toISOString()}`,
    ].join('\n');
  }

  private failureBody(target: TargetRow, context: FailureContext, message: string, now: number): string {
    return [
      `目标：${target.name}`,
      `记录：${target.record_name}（${target.record_type}）`,
      `期望值：${context.desiredValue}`,
      ...(context.previousValue ? [`当前值：${context.previousValue}`] : []),
      `错误：${message}`,
      `触发：${context.trigger === 'manual' ? '手动立即同步' : '自动调度'}`,
      `时间：${new Date(now).toISOString()}`,
    ].join('\n');
  }

  /** Runs every pending post-switch check whose due time has arrived. Called by each scheduler tick. */
  async processDueVerifications(now: number = Date.now()): Promise<VerificationOutcome[]> {
    const rows = this.db.prepare(
      "SELECT * FROM switch_logs WHERE verify_status = 'pending' AND verify_due_at IS NOT NULL AND verify_due_at <= ? ORDER BY verify_due_at ASC, id ASC LIMIT 50",
    ).all(now) as SwitchLogRow[];
    const outcomes: VerificationOutcome[] = [];
    for (const row of rows) {
      outcomes.push(await this.verifySwitchLog(row, now));
    }
    return outcomes;
  }

  private async verifySwitchLog(row: SwitchLogRow, now: number): Promise<VerificationOutcome> {
    const expected = row.final_value ?? row.desired_value;
    let result: DnsVerificationResult;
    try {
      result = await this.verifier.verify(
        { recordName: row.record_name, recordType: row.record_type, expectedValue: expected, proxied: row.proxied === 1 },
        now,
      );
    } catch (error) {
      result = {
        passed: false, checkedAt: now, recordName: row.record_name, recordType: row.record_type, proxied: row.proxied === 1,
        queryType: row.record_type, expected,
        resolvers: [{ resolver: 'DNS 验证器', endpoint: '', passed: false, observed: [], error: error instanceof Error ? error.message.slice(0, 180) : '验证执行异常' }],
      };
    }
    const passed = result.passed;
    const failureDescription = this.describeResolverFailures(result);
    let barkStatus = 'not_required';
    let barkError: string | null = null;
    if (!passed) {
      const delivery = await this.sendAlert('failure', {
        title: 'TempoDNS · DNS 切换后验证异常',
        body: this.verificationBody(row, result, failureDescription, now),
      }, 'verification_failure', row.id);
      barkStatus = delivery.status;
      barkError = delivery.error;
    } else if (row.bark_status !== null) {
      // Preserve the delivery status recorded when the successful DNS change notification was sent.
      barkStatus = row.bark_status;
      barkError = row.bark_error;
    }
    if (passed && row.bark_status !== null) {
      this.db.prepare(
        `UPDATE switch_logs SET verify_status = ?, verified_at = ?, verify_detail = ?, updated_at = ? WHERE id = ?`,
      ).run('passed', now, JSON.stringify(result), now, row.id);
    } else {
      this.db.prepare(
        `UPDATE switch_logs SET verify_status = ?, verified_at = ?, verify_detail = ?, bark_status = ?, bark_error = ?, updated_at = ? WHERE id = ?`,
      ).run(passed ? 'passed' : 'failed', now, JSON.stringify(result), barkStatus, barkError, now, row.id);
    }
    this.audit.log({
      actor: 'scheduler',
      action: passed ? 'dns.verify_passed' : 'dns.verify_failed',
      resourceType: 'switch_log',
      resourceId: String(row.id),
      summary: passed
        ? `${row.record_name} 切换后 DNS 验证通过，期望值 ${result.expected} 已在公网解析中生效`
        : `${row.record_name} 切换后 DNS 验证异常：期望 ${result.expected}，${failureDescription}`,
      metadata: { switchLogId: row.id, targetId: row.target_id, recordName: row.record_name, recordType: row.record_type, expected: result.expected, observed: result.resolvers.map((r) => ({ resolver: r.resolver, passed: r.passed, observed: r.observed, error: r.error })) },
    });
    return { logId: row.id, passed, verifyStatus: passed ? 'passed' : 'failed', barkStatus };
  }

  private describeResolverFailures(result: DnsVerificationResult): string {
    const failed = result.resolvers.filter((r) => !r.passed);
    if (failed.length === 0) return '全部解析器均通过';
    return failed.map((r) => {
      if (r.error) return `${r.resolver}：${r.error}`;
      return `${r.resolver} 返回 ${r.observed.length > 0 ? r.observed.join('、') : '无结果'}`;
    }).join('；');
  }

  private verificationBody(row: SwitchLogRow, result: DnsVerificationResult, failureDescription: string, now: number): string {
    return [
      `目标：${row.target_name}`,
      `记录：${row.record_name}（${row.record_type}）`,
      `期望值：${result.expected}`,
      `异常：${failureDescription}`,
      `切换时间：${new Date(row.created_at).toISOString()}`,
      `验证时间：${new Date(now).toISOString()}`,
    ].join('\n');
  }
}
