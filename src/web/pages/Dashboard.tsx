import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  ArrowRight,
  Clock,
  Globe2,
  History,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { api } from '../api';
import { auditMeta } from '../auditMeta';
import { colorsFor, Timeline } from '../components/Timeline';
import { formatCountdown, formatDateLong, formatDateTime, formatTime, formatTimeWithSeconds, localTimeZone, relativeTime } from '../format';
import type { AuditEntry, Navigate, StatusResponse } from '../types';

export function StateBadge({ state, paused }: { state: string; paused?: boolean }) {
  const map: Record<string, { label: string; cls: string }> = paused
    ? {}
    : {
        synced: { label: '已同步', cls: 'badge-success' },
        pending: { label: '等待同步', cls: 'badge-info' },
        error: { label: '同步异常', cls: 'badge-danger' },
        disabled: { label: '已停用', cls: 'badge-neutral' },
      };
  const item = paused ? { label: '自动调度暂停', cls: 'badge-warn' } : map[state] ?? { label: state, cls: 'badge-neutral' };
  return <span className={`status-badge ${item.cls}`}><i aria-hidden="true" />{item.label}</span>;
}

export function Dashboard({
  status,
  navigate,
  onToggleScheduler,
  togglingScheduler,
}: {
  status: StatusResponse;
  navigate: Navigate;
  onToggleScheduler: (paused: boolean) => Promise<void> | void;
  togglingScheduler: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [recent, setRecent] = useState<AuditEntry[]>([]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadRecent = useCallback(async () => {
    try {
      const data = await api<{ entries: AuditEntry[] }>('GET', '/api/audit?limit=6&offset=0');
      setRecent(data.entries);
    } catch {
      /* dashboard remains usable if activity feed is temporarily unavailable */
    }
  }, []);

  useEffect(() => {
    void loadRecent();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadRecent();
    }, 12000);
    return () => window.clearInterval(timer);
  }, [loadRecent, status.stats.updatesLast24h]);

  const tz = localTimeZone();
  const { scheduler, stats } = status;
  const next = status.nextTransition;
  const nextTarget = next ? status.targets.find((t) => t.id === next.targetId) : undefined;
  const minuteNow = Math.floor(now / 60_000) * 60_000;

  return (
    <div className="dashboard-page">
      {scheduler.paused ? (
        <div className="banner banner-warn" role="status">
          <div className="banner-icon"><Pause size={19} aria-hidden="true" /></div>
          <div className="banner-text">
            <strong>自动调度已暂停</strong>
            <span>Cloudflare 解析记录将保持不变；手动“立即同步”仍然可用。</span>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void onToggleScheduler(false)} disabled={togglingScheduler}>
            {togglingScheduler ? null : <Play size={15} aria-hidden="true" />} 恢复自动调度
          </button>
        </div>
      ) : null}
      {scheduler.lastTickError ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-icon"><RefreshCw size={19} aria-hidden="true" /></div>
          <div className="banner-text"><strong>调度器上一轮执行异常</strong><span>系统会自动重试；如持续出现，请检查容器日志。</span></div>
        </div>
      ) : null}

      <section className="metrics-grid" aria-label="关键指标">
        <article className="metric-card tone-blue">
          <div className="metric-top"><span>解析目标</span><div className="metric-icon"><Globe2 size={19} aria-hidden="true" /></div></div>
          <div className="metric-value">{stats.enabledTargets}<small> / {stats.totalTargets}</small></div>
          <div className="metric-foot">已启用目标 / 全部配置</div>
        </article>
        <article className={`metric-card ${stats.errorTargets > 0 ? 'tone-danger' : 'tone-teal'}`}>
          <div className="metric-top"><span>同步状态</span><div className="metric-icon"><ShieldCheck size={19} aria-hidden="true" /></div></div>
          <div className="metric-value">{stats.errorTargets > 0 ? `${stats.errorTargets} 个异常` : stats.enabledTargets > 0 ? `${stats.syncedTargets} / ${stats.enabledTargets}` : '待配置'}</div>
          <div className="metric-foot">{stats.errorTargets > 0 ? '请检查目标错误信息或 Cloudflare 凭据' : stats.enabledTargets > 0 ? '与当前时段的期望值保持一致' : '添加解析目标后开始自动同步'}</div>
        </article>
        <article className="metric-card tone-violet">
          <div className="metric-top"><span>最近 24 小时更新</span><div className="metric-icon"><RefreshCw size={19} aria-hidden="true" /></div></div>
          <div className="metric-value">{stats.updatesLast24h}<small> 次</small></div>
          <div className="metric-foot">由调度器或管理员触发的 Cloudflare 写入</div>
        </article>
        <article className="metric-card tone-amber">
          <div className="metric-top"><span>下一个切换</span><div className="metric-icon"><Clock size={19} aria-hidden="true" /></div></div>
          {next ? (
            <>
              <div className="metric-value metric-value-time">{formatCountdown(next.at - now)}<small> 后</small></div>
              <div className="metric-foot">
                <code>{formatDateTime(next.at, nextTarget?.timezone)}</code> · {next.recordName} → {next.value}
              </div>
            </>
          ) : (
            <>
              <div className="metric-value metric-value-time muted">暂无计划</div>
              <div className="metric-foot">未来 7 天没有基于规则的 DNS 切换</div>
            </>
          )}
        </article>
      </section>

      <div className="dashboard-grid">
        <section className="panel schedule-panel">
          <header className="panel-head">
            <div>
              <h2>未来 24 小时调度</h2>
              <p>滚动时间窗 · 每 5 分钟采样 · 按各目标 IANA 时区显示</p>
            </div>
            <span className="live-chip"><i className="pulse-dot" aria-hidden="true" /> 实时预览</span>
          </header>
          {status.targets.length === 0 ? (
            <div className="empty-state">
              <div className="empty-orbit" aria-hidden="true"><span /><span /><Globe2 size={36} /></div>
              <h3>还没有配置解析目标</h3>
              <p>先保存 Cloudflare API Token，然后选择要调度的 DNS 记录，为它设置分时规则与兜底值。</p>
              <div className="empty-actions">
                <button type="button" className="btn btn-primary" onClick={() => navigate('/integrations')}><Sparkles size={17} aria-hidden="true" /> 添加 Cloudflare 凭据</button>
                <button type="button" className="btn btn-secondary" onClick={() => navigate('/targets')}><Plus size={17} aria-hidden="true" /> 配置解析目标</button>
              </div>
            </div>
          ) : (
            <div className="schedule-list">
              {status.targets.map((target) => {
                const colors = colorsFor(target.defaultValue, target.rules);
                const color = colors.get(target.desired.value) ?? '#94a3b8';
                const nt = target.nextTransition;
                return (
                  <article key={target.id} className={`schedule-row ${target.enabled ? '' : 'is-disabled'}`}>
                    <div className="schedule-row-top">
                      <div className="schedule-record">
                        <span className="type-chip">{target.recordType}</span>
                        <code className="record-name">{target.recordName}</code>
                        <span className="target-alias">{target.name}</span>
                      </div>
                      <div className="schedule-current">
                        <span className="current-label">{target.enabled ? (target.desired.source === 'rule' ? (target.desired.ruleLabel || '分时规则') : '兜底值') : '自动调度停用'}</span>
                        <code className="value-chip" style={{ '--chip-color': color } as CSSProperties}>{target.desired.value}</code>
                      </div>
                    </div>
                    <Timeline defaultValue={target.defaultValue} rules={target.rules} timezone={target.timezone} now={minuteNow} />
                    <div className="schedule-row-foot">
                      <span className="tz-label"><Globe2 size={13} aria-hidden="true" /> {target.timezone}</span>
                      <span className="schedule-next">
                        {!target.enabled ? '已停用，不会自动写入 Cloudflare' : nt ? <>下次切换 <strong>{formatCountdown(nt.at - now)} 后</strong> · {formatTime(nt.at, target.timezone)} → {nt.value}</> : '无后续切换，长期使用同一值'}
                      </span>
                    </div>
                    {target.lastError ? <div className="inline-error" role="status">最近错误：{target.lastError}</div> : null}
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <aside className="side-stack">
          <section className="panel upcoming-panel">
            <header className="panel-head compact">
              <div><h2>接下来</h2><p>即将发生的解析切换</p></div>
              <Clock size={18} className="panel-head-icon" aria-hidden="true" />
            </header>
            {status.targets.filter((t) => t.enabled && t.nextTransition).length === 0 ? (
              <div className="mini-empty"><Clock size={22} aria-hidden="true" /><span>未来 7 天没有计划切换</span></div>
            ) : (
              <ol className="upcoming-list">
                {status.targets
                  .filter((t) => t.enabled && t.nextTransition)
                  .sort((a, b) => (a.nextTransition!.at - b.nextTransition!.at))
                  .slice(0, 6)
                  .map((target) => {
                    const nt = target.nextTransition!;
                    const colors = colorsFor(target.defaultValue, target.rules);
                    return (
                      <li key={target.id} className="upcoming-item">
                        <div className="upcoming-time">
                          <strong>{formatTime(nt.at, target.timezone)}</strong>
                          <span>{formatDateTime(nt.at, target.timezone).split(' ')[0].replace(/^\d{4}\//, '')}</span>
                        </div>
                        <div className="upcoming-main">
                          <code>{target.recordName}</code>
                          <span>切换至 <code className="value-inline" style={{ color: colors.get(nt.value) }}>{nt.value}</code></span>
                        </div>
                        <span className="countdown-pill">{formatCountdown(nt.at - now)}后</span>
                      </li>
                    );
                  })}
              </ol>
            )}
          </section>

          <section className="panel recent-panel">
            <header className="panel-head compact">
              <div><h2>最近动态</h2><p>来自审计日志的最新事件</p></div>
              <History size={18} className="panel-head-icon" aria-hidden="true" />
            </header>
            {recent.length === 0 ? (
              <div className="mini-empty"><History size={22} aria-hidden="true" /><span>暂无活动记录</span></div>
            ) : (
              <ul className="recent-list">
                {recent.map((entry) => {
                  const meta = auditMeta(entry.action);
                  return (
                    <li key={entry.id} className="recent-item">
                      <i className={`activity-dot tone-${meta.tone}`} aria-hidden="true" />
                      <div className="recent-main">
                        <span>{entry.summary}</span>
                        <small>{entry.actor === 'scheduler' ? '自动调度' : entry.actor === 'system' ? '系统' : entry.actor} · {relativeTime(entry.ts, now)}</small>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            <button type="button" className="panel-link" onClick={() => navigate('/activity')}>查看全部审计记录 <ArrowRight size={14} aria-hidden="true" /></button>
          </section>

          <section className="clock-strip panel">
            <div>
              <span className="clock-label">当前时间</span>
              <strong className="clock-digits">{formatTimeWithSeconds(new Date(now), tz)}</strong>
              <span className="clock-date">{formatDateLong(new Date(now), tz)}</span>
            </div>
            <span className="clock-zone">{tz}</span>
          </section>
        </aside>
      </div>
    </div>
  );
}
