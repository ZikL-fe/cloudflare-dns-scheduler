import type { Db } from './db.js';

export interface AuditInput {
  actor?: string;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  summary: string;
  metadata?: Record<string, unknown> | null;
  ip?: string | null;
}

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  summary: string;
  metadata: Record<string, unknown> | null;
  ip: string | null;
}

export class AuditLogger {
  constructor(private readonly db: Db) {}

  log(input: AuditInput): void {
    try {
      const metadata = input.metadata ? JSON.stringify(input.metadata).slice(0, 4000) : null;
      this.db.prepare(
        `INSERT INTO audit_logs (ts, actor, action, resource_type, resource_id, summary, metadata, ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        Date.now(),
        (input.actor ?? 'system').slice(0, 80),
        input.action.slice(0, 80),
        input.resourceType ?? null,
        input.resourceId ?? null,
        input.summary.slice(0, 500),
        metadata,
        input.ip ?? null,
      );
    } catch (error) {
      // Audit logging must never crash the scheduler or expose request details.
      console.error('[audit] failed to persist audit entry', error instanceof Error ? error.name : 'unknown');
    }
  }

  private rowToEntry(row: Record<string, unknown>): AuditEntry {
    let metadata: Record<string, unknown> | null = null;
    if (typeof row.metadata === 'string') {
      try {
        metadata = JSON.parse(row.metadata) as Record<string, unknown>;
      } catch {
        metadata = null;
      }
    }
    return {
      id: Number(row.id),
      ts: Number(row.ts),
      actor: String(row.actor),
      action: String(row.action),
      resourceType: row.resource_type === null ? null : String(row.resource_type),
      resourceId: row.resource_id === null ? null : String(row.resource_id),
      summary: String(row.summary),
      metadata,
      ip: row.ip === null ? null : String(row.ip),
    };
  }

  list(options: { limit?: number; offset?: number; actionPrefix?: string | null } = {}): { entries: AuditEntry[]; total: number } {
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const prefix = options.actionPrefix ? `${options.actionPrefix}%` : null;
    let rows: Record<string, unknown>[];
    let totalRow: { c: number } | undefined;
    if (options.actionPrefix) {
      // Prefix filters are user input: escape LIKE metacharacters and keep underscores intact.
      const escaped = options.actionPrefix.replace(/[!%_]/g, (ch) => `!${ch}`);
      const pattern = `${escaped}%`;
      rows = this.db.prepare("SELECT * FROM audit_logs WHERE action LIKE ? ESCAPE '!' ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?")
        .all(pattern, limit, offset) as Record<string, unknown>[];
      totalRow = this.db.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action LIKE ? ESCAPE '!'")
        .get(pattern) as { c: number } | undefined;
    } else {
      rows = this.db.prepare('SELECT * FROM audit_logs ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?')
        .all(limit, offset) as Record<string, unknown>[];
      totalRow = this.db.prepare('SELECT COUNT(*) AS c FROM audit_logs').get() as { c: number } | undefined;
    }
    return { entries: rows.map((r) => this.rowToEntry(r)), total: Number(totalRow?.c ?? 0) };
  }

  countSince(action: string, sinceMs: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND ts >= ?')
      .get(action, sinceMs) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }
}
