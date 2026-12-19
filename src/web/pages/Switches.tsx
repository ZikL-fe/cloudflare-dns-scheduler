import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRight,
  Bell,
  BellRing,
  CircleCheck,
  CircleX,
  Clock,
  RefreshCw,
  Timer,
  TriangleAlert,
} from 'lucide-react';
import { api, errorMessage } from '../api';
import { ErrorAlert, Spinner } from '../components/ui';
import { Tabs, TabsList, TabsTrigger } from '../components/ui/tabs';
import { formatCountdown, formatDateTime, relativeTime } from '../format';
import type { DnsResolverCheck, Navigate, SwitchLogEntry, SwitchSummary } from '../types';

type SwitchFilter = 'all' | 'pending' | 'passed' | 'verify_failed' | 'failed';

const EMPTY_SUMMARY: SwitchSummary = { total: 0, updateFailed: 0, verifyFailed: 0, verifyPending: 0, verifyPassed: 0 };

const FILTER_LABELS: Record<SwitchFilter, string> = {
  all: '全部切换',
  passed: '验证通过',
  pending: '等待验证',
  verify_failed: '验证异常',
  failed: '切换失败',
};

const BARK_META: Record<string, { label: string; cls: string; icon: typeof Bell }> = {
  sent: { label: 'Bark 已通知', cls: 'bark-sent', icon: BellRing },
  failed: { label: 'Bark 通知失败', cls: 'bark-failed', icon: TriangleAlert },
  disabled: { label: 'Bark 未启用', cls: 'bark-muted', icon: Bell },
  not_configured: { label: 'Bark 未配置', cls: 'bark-muted', icon: Bell },
  suppressed: { label: '重复失败，已合并通知', cls: 'bark-muted', icon: Bell },
  not_required: { label: '无需告警', cls: 'bark-muted', icon: Bell },
};

function resolverHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return endpoint;
  }
}

function ResolverResult({ check }: { check: DnsResolverCheck }) {
  const value = check.passed ? check.observed.join('、') : (check.error && check.observed.length === 0 ? check.error : (check.observed.join('、') || check.error || '无结果'));
  return (
    <div className={`resolver-result ${check.passed ? 'ok' : 'fail'}`}>
      <span className="resolver-mark" aria-hidden="true">{check.passed ? <CircleCheck size={16} /> : <CircleX size={16} />}</span>
      <div className="resolver-name">
        <strong>{check.resolver}</strong>
        {check.endpoint ? <small>{resolverHost(check.endpoint)}</small> : null}
      </div>
      <code title={value}>{value}</code>
    </div>
  );
}

function SwitchCard({ entry, now }: { entry: SwitchLogEntry; now: number }) {
  const failedUpdate = entry.updateStatus === 'failed';
  const bark = entry.barkStatus ? BARK_META[entry.barkStatus] : null;
  const BarkIcon = bark?.icon ?? Bell;
  const trigger = entry.trigger === 'manual' ? '手动同步' : '自动调度';

  let verifyTone = 'pending';
  let verifyTitle = '等待 1 分钟后验证';
  let verifyIcon = <Timer size={18} aria-hidden="true" />;
  if (failedUpdate) {
    verifyTone = 'skipped'; verifyTitle = '切换未成功，不执行 DNS 验证'; verifyIcon = <CircleX size={18} aria-hidden="true" />;
  } else if (entry.verifyStatus === 'passed') {
    verifyTone = 'passed'; verifyTitle = '公网 DNS 验证通过'; verifyIcon = <CircleCheck size={18} aria-hidden="true" />;
  } else if (entry.verifyStatus === 'failed') {
    verifyTone = 'failed'; verifyTitle = '公网 DNS 验证异常'; verifyIcon = <TriangleAlert size={18} aria-hidden="true" />;
  } else if (entry.verifyStatus === 'superseded') {
    verifyTone = 'skipped'; verifyTitle = '已被后续切换取代，本次验证取消'; verifyIcon = <Clock size={18} aria-hidden="true" />;
  }

  return (
    <article className={`panel switch-card ${failedUpdate ? 'is-failed' : ''}`}>
      <header className="switch-head">
        <div className="switch-what">
          <span className="type-chip">{entry.recordType}</span>
          <div>
            <h3><code>{entry.recordName}</code></h3>
            <p>{entry.targetName}{entry.proxied ? ' · 橙云代理记录' : ''}</p>
          </div>
        </div>
        <div className="switch-head-right">
          <span className={`trigger-chip ${entry.trigger === 'manual' ? 'manual' : ''}`}>{entry.trigger === 'manual' ? <ArrowLeftRight size={13} aria-hidden="true" /> : <Clock size={13} aria-hidden="true" />}{trigger}</span>
          <span className={`status-badge ${failedUpdate ? 'badge-danger' : 'badge-success'}`}><i aria-hidden="true" />{failedUpdate ? 'Cloudflare 写入失败' : 'Cloudflare 写入成功'}</span>
        </div>
      </header>

      <div className="switch-body">
        <div className="switch-flow">
          <div className="switch-value previous">
            <span>切换前</span>
            <code>{entry.previousValue ?? '—'}</code>
          </div>
          <div className="switch-arrow" aria-hidden="true"><ArrowRight size={18} /></div>
          <div className="switch-value target">
            <span>{failedUpdate ? '期望切换至' : '实际切换至'}</span>
            <code>{entry.finalValue ?? entry.desiredValue}</code>
          </div>
          <div className="switch-when">
            <span><Clock size={13} aria-hidden="true" /> {formatDateTime(entry.createdAt)}</span>
            <small>{relativeTime(entry.createdAt, now)} · 日志 #{entry.id}</small>
          </div>
        </div>

        {failedUpdate ? (
          <div className="switch-error" role="alert">
            <TriangleAlert size={17} aria-hidden="true" />
            <div><strong>Cloudflare 切换失败</strong><span>{entry.errorMessage ?? '未知错误'}</span></div>
          </div>
        ) : null}

        <div className={`verify-box tone-${verifyTone}`}>
          <div className="verify-head">
            <span className="verify-icon">{verifyIcon}</span>
            <div className="verify-title">
              <strong>{verifyTitle}</strong>
              {entry.verifyStatus === 'pending' && entry.verifyDueAt ? (
                <span>计划于 {formatDateTime(entry.verifyDueAt)} 检测 Cloudflare DoH 与 Google Public DNS；{now < entry.verifyDueAt ? `还需等待 ${formatCountdown(entry.verifyDueAt - now)}` : '即将在下一轮调度中执行'}</span>
              ) : entry.verifiedAt ? (
                <span>验证完成于 {formatDateTime(entry.verifiedAt)}</span>
              ) : entry.verifyStatus === 'superseded' ? (
                <span>检测前该目标已发生新的成功切换，旧检测已取消以避免误报</span>
              ) : (
                <span>本次未产生成功的 DNS 切换，因此没有执行后续验证</span>
              )}
            </div>
          </div>
          {entry.verifyDetail ? (
            <div className="resolver-list">
              {entry.verifyDetail.resolvers.map((check, index) => <ResolverResult key={`${entry.id}-${index}`} check={check} />)}
              {entry.verifyDetail.proxied ? <p className="verify-note">橙云记录仅验证公网可解析性；灰云记录要求每个解析器都返回期望值。</p> : null}
              {!entry.verifyDetail.passed ? <p className="verify-expected">期望值：<code>{entry.verifyDetail.expected}</code></p> : null}
            </div>
          ) : null}
        </div>

        <footer className="switch-foot">
          <div className="bark-state-wrap">
            {bark ? (
              <span className={`bark-state ${bark.cls}`} title={entry.barkError ?? undefined}>
                <BarkIcon size={14} aria-hidden="true" /> {bark.label}
              </span>
            ) : (
              <span className="bark-state bark-muted"><Bell size={14} aria-hidden="true" /> 暂无 Bark 通知记录</span>
            )}
            {entry.barkStatus === 'failed' && entry.barkError ? <span className="bark-error-detail">{entry.barkError}</span> : null}
            {entry.barkStatus === 'sent' && entry.barkError === null && !failedUpdate && entry.verifyStatus === 'failed' ? <span className="bark-ok-detail">已向配置的 Bark 设备推送异常告警</span> : null}
          </div>
          <span className="switch-id-foot">期望值 <code>{entry.desiredValue}</code></span>
        </footer>
      </div>
    </article>
  );
}

export function SwitchesPage({ csrf: _csrf, navigate }: { csrf: string; navigate: Navigate }) {
  const [filter, setFilter] = useState<SwitchFilter>('all');
  const [entries, setEntries] = useState<SwitchLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<SwitchSummary>(EMPTY_SUMMARY);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const entriesRef = useRef<SwitchLogEntry[]>([]);
  entriesRef.current = entries;

  const loadFirst = useCallback(async (activeFilter: SwitchFilter, quiet = false) => {
    if (!quiet) setLoading(true);
    if (!quiet) setError('');
    try {
      const data = await api<{ entries: SwitchLogEntry[]; total: number; summary: SwitchSummary }>('GET', `/api/switches?limit=50&offset=0&filter=${activeFilter}`);
      setEntries(data.entries);
      setTotal(data.total);
      setSummary(data.summary);
      setError('');
      if (!quiet) setNow(Date.now());
    } catch (err) {
      if (!quiet) setError(errorMessage(err));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFirst(filter);
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'visible' && entriesRef.current.length <= 50) void loadFirst(filter, true);
    }, 5000);
    return () => window.clearInterval(poll);
  }, [filter, loadFirst]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const data = await api<{ entries: SwitchLogEntry[]; total: number; summary: SwitchSummary }>('GET', `/api/switches?limit=50&offset=${entries.length}&filter=${filter}`);
      setEntries((prev) => [...prev, ...data.entries]);
      setTotal(data.total);
      setSummary(data.summary);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const stats: Array<{ key: SwitchFilter; label: string; value: number; icon: typeof ArrowLeftRight; tone: string }> = [
    { key: 'all', label: '全部切换记录', value: summary.total, icon: ArrowLeftRight, tone: 'blue' },
    { key: 'passed', label: '验证通过', value: summary.verifyPassed, icon: CircleCheck, tone: 'green' },
    { key: 'pending', label: '等待验证', value: summary.verifyPending, icon: Timer, tone: 'amber' },
    { key: 'verify_failed', label: '验证异常', value: summary.verifyFailed, icon: TriangleAlert, tone: 'rose' },
    { key: 'failed', label: '切换失败', value: summary.updateFailed, icon: CircleX, tone: 'red' },
  ];

  return (
    <div className="switches-page">
      <div className="page-toolbar">
        <div>
          <p className="toolbar-kicker">SWITCH HISTORY & DNS VERIFICATION</p>
          <h2>DNS 切换日志</h2>
          <p>每一次真实写入 Cloudflare 的切换都会记录切换前后的值；成功切换 60 秒后通过多个公网 DoH 解析器验证生效情况。DNS 实际变更成功、切换失败或验证异常时按 Bark 配置自动推送通知，成功与失败消息等级可分别设置。</p>
        </div>
        <div className="toolbar-actions">
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/settings')}><BellRing size={16} aria-hidden="true" /> Bark 通知设置</button>
          <button type="button" className="btn btn-secondary" onClick={() => void loadFirst(filter)} disabled={loading}>{loading ? <Spinner size={16} /> : <RefreshCw size={16} aria-hidden="true" />} 刷新日志</button>
        </div>
      </div>

      <Tabs value={filter} onValueChange={(next) => setFilter(next as SwitchFilter)} className="switch-filter-tabs">
        <TabsList className="switch-stats" aria-label="按切换状态筛选">
          {stats.map((item) => {
            const Icon = item.icon;
            return (
              <TabsTrigger key={item.key} value={item.key} className={`switch-stat tone-${item.tone} ${filter === item.key ? 'active' : ''}`}>
                <span className="switch-stat-icon"><Icon size={19} aria-hidden="true" /></span>
                <span className="switch-stat-text"><em>{item.label}</em><strong>{item.value}</strong></span>
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>

      {error ? <ErrorAlert>{error}</ErrorAlert> : null}

      {loading ? (
        <div className="panel loading-panel"><Spinner size={22} /> 正在读取切换日志…</div>
      ) : entries.length === 0 ? (
        <section className="panel empty-state large">
          <div className="empty-orbit small" aria-hidden="true"><ArrowLeftRight size={34} /></div>
          <h3>{filter === 'all' ? '还没有 DNS 切换记录' : `没有“${FILTER_LABELS[filter]}”的记录`}</h3>
          <p>{filter === 'all' ? '当调度器或手动立即同步真正改变 Cloudflare 上的记录值时，这里会出现第一条日志；一分零后自动进行 DNS 验证并展示结果。' : '可以切换其他状态查看，或回到全部切换记录。'}</p>
          {filter !== 'all' ? <div className="empty-actions"><button type="button" className="btn btn-secondary" onClick={() => setFilter('all')}>查看全部记录</button></div> : null}
        </section>
      ) : (
        <>
          <div className="switch-list">
            {entries.map((entry) => <SwitchCard key={entry.id} entry={entry} now={now} />)}
          </div>
          {entries.length < total ? (
            <div className="list-more">
              <span>已显示 {entries.length} / {total} 条</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadMore()} disabled={loadingMore}>{loadingMore ? <Spinner size={15} /> : null}{loadingMore ? '加载中…' : '加载更多'}</button>
            </div>
          ) : (
            <div className="list-end"><span>已显示全部 {entries.length} 条切换记录</span></div>
          )}
        </>
      )}
    </div>
  );
}
