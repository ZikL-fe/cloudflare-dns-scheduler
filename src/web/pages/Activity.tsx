import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Info,
  RefreshCw,
  ScrollText,
} from 'lucide-react';
import { api, errorMessage } from '../api';
import { auditMeta, type AuditTone } from '../auditMeta';
import { ErrorAlert, Spinner } from '../components/ui';
import { Tabs, TabsList, TabsTrigger } from '../components/ui/tabs';
import { formatDateTime, relativeTime } from '../format';
import type { AuditEntry } from '../types';

const FILTERS = [
  { value: '', label: '全部事件' },
  { value: 'dns.', label: 'DNS 同步' },
  { value: 'auth.', label: '登录与安全' },
  { value: 'target.', label: '解析目标' },
  { value: 'integration.', label: 'Cloudflare 凭据' },
  { value: 'scheduler.', label: '调度器' },
  { value: 'bark.', label: 'Bark 通知' },
];

function ToneIcon({ tone }: { tone: AuditTone }) {
  if (tone === 'success') return <CheckCircle2 size={17} aria-hidden="true" />;
  if (tone === 'danger') return <AlertCircle size={17} aria-hidden="true" />;
  if (tone === 'warn') return <AlertTriangle size={17} aria-hidden="true" />;
  if (tone === 'info') return <Info size={17} aria-hidden="true" />;
  return <Clock size={17} aria-hidden="true" />;
}

export function ActivityPage({ csrf: _csrf }: { csrf: string }) {
  const [filter, setFilter] = useState('');
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());

  const loadFirst = useCallback(async (activeFilter: string) => {
    setLoading(true);
    setError('');
    try {
      const query = activeFilter ? `&action=${encodeURIComponent(activeFilter)}` : '';
      const data = await api<{ entries: AuditEntry[]; total: number }>('GET', `/api/audit?limit=50&offset=0${query}`);
      setEntries(data.entries);
      setTotal(data.total);
      setNow(Date.now());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadFirst(filter); }, [filter, loadFirst]);

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const query = filter ? `&action=${encodeURIComponent(filter)}` : '';
      const data = await api<{ entries: AuditEntry[]; total: number }>('GET', `/api/audit?limit=50&offset=${entries.length}${query}`);
      setEntries((prev) => [...prev, ...data.entries]);
      setTotal(data.total);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <div className="activity-page">
      <div className="page-toolbar">
        <div>
          <p className="toolbar-kicker">AUDIT TRAIL</p>
          <h2>操作审计日志</h2>
          <p>登录、配置变更与每一次 Cloudflare DNS 写入都会被记录；令牌、密码、TOTP 密钥与恢复码不会写入日志。</p>
        </div>
        <button type="button" className="btn btn-secondary" onClick={() => void loadFirst(filter)} disabled={loading}>
          {loading ? <Spinner size={16} /> : <RefreshCw size={16} aria-hidden="true" />} 刷新日志
        </button>
      </div>

      <Tabs
        value={filter || 'all'}
        onValueChange={(next) => setFilter(next === 'all' ? '' : next)}
        className="filter-bar"
      >
        <TabsList className="filter-tabs-list" aria-label="按事件类型筛选">
          {FILTERS.map((item) => (
            <TabsTrigger key={item.value || 'all'} value={item.value || 'all'} className={`filter-chip ${filter === item.value ? 'active' : ''}`}>
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <span className="filter-count">共 {total} 条</span>
      </Tabs>

      {error ? <ErrorAlert>{error}</ErrorAlert> : null}

      <section className="panel audit-panel">
        {loading ? (
          <div className="loading-panel"><Spinner size={22} /> 正在读取审计日志…</div>
        ) : entries.length === 0 ? (
          <div className="empty-state compact">
            <div className="empty-orbit small" aria-hidden="true"><ScrollText size={32} /></div>
            <h3>暂无匹配的审计事件</h3>
            <p>尝试切换上方筛选条件，或在完成一次登录、配置修改后再次刷新。</p>
          </div>
        ) : (
          <>
            <div className="audit-head" aria-hidden="true">
              <span>时间</span><span>事件</span><span>操作者</span><span>来源 IP</span>
            </div>
            <ul className="audit-list">
              {entries.map((entry) => {
                const meta = auditMeta(entry.action);
                return (
                  <li key={entry.id} className="audit-row">
                    <div className="audit-time">
                      <strong>{formatDateTime(entry.ts)}</strong>
                      <span>{relativeTime(entry.ts, now)}</span>
                    </div>
                    <div className="audit-event">
                      <span className={`audit-icon tone-${meta.tone}`}><ToneIcon tone={meta.tone} /></span>
                      <div>
                        <div className="audit-event-title"><span className={`audit-tag tone-${meta.tone}`}>{meta.label}</span></div>
                        <p>{entry.summary}</p>
                      </div>
                    </div>
                    <div className="audit-actor" data-label="操作者">
                      <span className={`actor-chip ${entry.actor === 'scheduler' ? 'system' : ''}`}>{entry.actor === 'scheduler' ? '自动调度' : entry.actor === 'system' ? '系统' : entry.actor}</span>
                    </div>
                    <div className="audit-ip" data-label="来源 IP"><code>{entry.ip ?? '—'}</code></div>
                  </li>
                );
              })}
            </ul>
            {entries.length < total ? (
              <div className="audit-more">
                <span>已显示 {entries.length} / {total} 条</span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? <Spinner size={15} /> : null} {loadingMore ? '加载中…' : '加载更多'}
                </button>
              </div>
            ) : (
              <div className="audit-end"><span>已显示全部 {entries.length} 条记录</span></div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
