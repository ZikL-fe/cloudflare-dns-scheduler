import { HttpError } from '../errors.js';
import { switchRowToDto, type SwitchLogRow } from '../switch-logs.js';
import { parsePagination, type RouteContext } from './common.js';

const SWITCH_FILTERS: Record<string, string> = {
  all: '',
  failed: "WHERE update_status = 'failed'",
  pending: "WHERE verify_status = 'pending'",
  passed: "WHERE verify_status = 'passed'",
  verify_failed: "WHERE verify_status = 'failed'",
};

export function registerLogRoutes(ctx: RouteContext): void {
  const {
    app,
    services: { db, audit },
    protectedRoute,
  } = ctx;

  app.get('/api/audit', protectedRoute, async (req) => {
    const query = req.query as Record<string, string | undefined>;
    const { limit, offset } = parsePagination(query, 200);
    let prefix: string | null = null;
    if (query.action) {
      if (!/^[a-z_.]{1,32}$/.test(query.action)) throw new HttpError(400, 'action 过滤条件无效', 'validation_error');
      prefix = query.action;
    }
    return audit.list({ limit, offset, actionPrefix: prefix });
  });

  app.get('/api/switches', protectedRoute, async (req) => {
    const query = req.query as Record<string, string | undefined>;
    const filter = query.filter ?? 'all';
    if (!(filter in SWITCH_FILTERS)) throw new HttpError(400, 'filter 过滤条件无效', 'validation_error');
    const { limit, offset } = parsePagination(query, 100);
    const where = SWITCH_FILTERS[filter];
    const rows = db.prepare(`SELECT * FROM switch_logs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(limit, offset) as SwitchLogRow[];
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
}
