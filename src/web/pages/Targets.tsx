import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  Globe2,
  Info,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api, errorMessage } from '../api';
import { TargetFormModal } from '../components/TargetFormModal';
import { colorsFor, Timeline } from '../components/Timeline';
import { ConfirmDialog, Spinner, Toggle } from '../components/ui';
import { formatCountdown, formatDateTime, relativeTime, shortId } from '../format';
import type { Integration, Navigate, StatusResponse, TargetStatus } from '../types';
import { StateBadge } from './Dashboard';

function targetToPayload(target: TargetStatus, overrides: Record<string, unknown> = {}) {
  return {
    name: target.name,
    integrationId: target.integrationId,
    zoneId: target.zoneId,
    recordId: target.recordId,
    timezone: target.timezone,
    defaultValue: target.defaultValue,
    ttl: target.ttl >= 60 ? target.ttl : 60,
    proxied: target.proxied,
    enabled: target.enabled,
    rules: target.rules.map((r) => ({ label: r.label, value: r.value, start: r.start, end: r.end, weekdays: r.weekdays, enabled: r.enabled })),
    ...overrides,
  };
}

export function TargetsPage({
  status,
  csrf,
  refreshStatus,
  navigate,
}: {
  status: StatusResponse;
  csrf: string;
  refreshStatus: () => Promise<void>;
  navigate: Navigate;
}) {
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [editing, setEditing] = useState<TargetStatus | 'new' | null>(null);
  const [deleting, setDeleting] = useState<TargetStatus | null>(null);
  const [busyDelete, setBusyDelete] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [notice, setNotice] = useState('');

  const loadIntegrations = useCallback(async () => {
    try {
      const data = await api<{ integrations: Integration[] }>('GET', '/api/integrations');
      setIntegrations(data.integrations);
    } catch {
      /* the editor surfaces API errors when an integration is required */
    }
  }, []);

  const closeEditor = useCallback(() => setEditing(null), []);
  const cancelDelete = useCallback(() => setDeleting(null), []);

  useEffect(() => { void loadIntegrations(); }, [loadIntegrations]);
  useEffect(() => {
    // No need to tick the page behind a dialog; freezing it avoids pointless re-renders of the form.
    if (editing !== null || deleting !== null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [editing, deleting]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const openNew = () => {
    if (integrations.length === 0) {
      navigate('/integrations');
      return;
    }
    setEditing('new');
  };

  const applyNow = async (target: TargetStatus) => {
    setApplyingId(target.id);
    setNotice('');
    try {
      const data = await api<{ ok: boolean; result: { status: string; value?: string; error?: string } }>('POST', `/api/targets/${target.id}/apply`, { body: {}, csrf });
      if (data.result.status === 'updated') setNotice(`${target.recordName} 已更新为 ${data.result.value}`);
      else setNotice(`${target.recordName} 的 Cloudflare 当前值与期望一致`);
    } catch (err) {
      setNotice(`同步失败：${errorMessage(err)}`);
    } finally {
      setApplyingId(null);
      await refreshStatus();
    }
  };

  const toggleEnabled = async (target: TargetStatus, next: boolean) => {
    setTogglingId(target.id);
    setNotice('');
    try {
      await api('PATCH', `/api/targets/${target.id}`, { body: targetToPayload(target, { enabled: next }), csrf });
      setNotice(next ? `已启用 ${target.recordName} 的自动调度` : `已停用 ${target.recordName} 的自动调度`);
      await refreshStatus();
    } catch (err) {
      setNotice(`操作失败：${errorMessage(err)}`);
    } finally {
      setTogglingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setBusyDelete(true);
    try {
      await api('DELETE', `/api/targets/${deleting.id}`, { body: {}, csrf });
      setNotice(`已删除解析目标「${deleting.name}」，Cloudflare 上的记录未被修改`);
      setDeleting(null);
      await refreshStatus();
      await loadIntegrations();
    } catch (err) {
      setNotice(`删除失败：${errorMessage(err)}`);
    } finally {
      setBusyDelete(false);
    }
  };

  const minuteNow = Math.floor(now / 60_000) * 60_000;
  const targets = status.targets;

  return (
    <div className="targets-page">
      {notice ? <div className="inline-toast" role="status"><Check size={16} aria-hidden="true" />{notice}</div> : null}
      <div className="page-toolbar">
        <div>
          <p className="toolbar-kicker">DNS TARGETS</p>
          <h2>{targets.length > 0 ? `${targets.length} 个解析目标` : '尚未配置解析目标'}</h2>
          <p>每条目标对应 Cloudflare 上的一条 A / AAAA / CNAME 记录，并拥有独立的时区与分时规则。</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={openNew}><Plus size={17} aria-hidden="true" /> 添加解析目标</button>
      </div>

      {targets.length === 0 ? (
        <div className="panel empty-state large">
          <div className="empty-orbit" aria-hidden="true"><span /><span /><Globe2 size={38} /></div>
          <h3>{integrations.length === 0 ? '先连接你的 Cloudflare 账户' : '创建第一个定时切换策略'}</h3>
          <p>
            {integrations.length === 0
              ? '准备一个仅授予所需 Zone 的 API Token（Zone:Read + DNS:Edit）。保存后令牌会使用 AES-256-GCM 加密存储，页面永不明文回显。'
              : '选择一条现有记录作为兜底值，再添加分时规则。例如每天 08:00–16:00 切到服务器 A，其余时间自动回落服务器 B。'}
          </p>
          <div className="empty-steps">
            <span className={integrations.length > 0 ? 'done' : 'active'}>{integrations.length > 0 ? <Check size={14} /> : '1'} 保存 Cloudflare 凭据</span>
            <ArrowRight size={15} aria-hidden="true" />
            <span className={integrations.length > 0 ? 'active' : ''}>2 添加解析目标与规则</span>
          </div>
          <div className="empty-actions">
            {integrations.length === 0 ? (
              <button type="button" className="btn btn-primary" onClick={() => navigate('/integrations')}><Plus size={17} aria-hidden="true" /> 添加 Cloudflare 凭据</button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={openNew}><Plus size={17} aria-hidden="true" /> 添加解析目标</button>
            )}
            {integrations.length > 0 ? <button type="button" className="btn btn-secondary" onClick={() => navigate('/integrations')}>管理凭据</button> : null}
          </div>
        </div>
      ) : (
        <div className="target-list">
          {targets.map((target) => {
            const colors = colorsFor(target.defaultValue, target.rules);
            const desiredColor = colors.get(target.desired.value) ?? '#94a3b8';
            const liveColor = target.lastValue ? colors.get(target.lastValue) ?? '#94a3b8' : '#94a3b8';
            const applying = applyingId === target.id;
            const toggling = togglingId === target.id;
            return (
              <article key={target.id} className={`panel target-card ${target.enabled ? '' : 'is-disabled'}`}>
                <header className="target-head">
                  <div className="target-identity">
                    <div className="target-icon"><Globe2 size={21} aria-hidden="true" /></div>
                    <div>
                      <div className="target-title-row">
                        <h3>{target.name}</h3>
                        <StateBadge state={target.state} paused={status.scheduler.paused && target.enabled} />
                        <span className="type-chip">{target.recordType}</span>
                      </div>
                      <div className="target-record"><code>{target.recordName}</code><span>{target.zoneName ?? shortId(target.zoneId)}</span></div>
                    </div>
                  </div>
                  <div className="target-switch">
                    <span>{toggling ? '保存中…' : target.enabled ? '自动调度' : '已停用'}</span>
                    <Toggle checked={target.enabled} onChange={(next) => void toggleEnabled(target, next)} disabled={toggling || status.scheduler.paused} label={`${target.enabled ? '停用' : '启用'} ${target.name}`} />
                  </div>
                </header>

                <div className="target-values">
                  <div className="value-panel">
                    <span className="value-label">当前时段期望 <em>{target.enabled ? (target.desired.source === 'rule' ? target.desired.ruleLabel || '分时规则' : '兜底值') : '已停用'}</em></span>
                    <code className="big-value" style={{ '--chip-color': desiredColor } as CSSProperties}>{target.desired.value}</code>
                  </div>
                  <div className="value-flow" aria-hidden="true"><ArrowRight size={18} /></div>
                  <div className="value-panel">
                    <span className="value-label">Cloudflare 实际值 <em>{target.lastCheckedAt ? `检查于 ${relativeTime(target.lastCheckedAt, now)}` : '尚未检查'}</em></span>
                    <code className="big-value" style={{ '--chip-color': liveColor } as CSSProperties}>{target.lastValue ?? '—'}</code>
                  </div>
                  <div className="target-meta">
                    <div><span>时区</span><strong>{target.timezone}</strong></div>
                    <div><span>规则</span><strong>{target.rules.filter((r) => r.enabled).length} 条启用 / {target.rules.length} 条</strong></div>
                    <div><span>凭据</span><strong>{target.integrationName}</strong></div>
                  </div>
                </div>

                {target.lastError ? (
                  <div className="target-error" role="alert"><AlertTriangle size={17} aria-hidden="true" /><div><strong>最近一次同步失败</strong><span>{target.lastError}</span></div></div>
                ) : null}

                <div className="target-timeline">
                  <Timeline defaultValue={target.defaultValue} rules={target.rules} timezone={target.timezone} now={minuteNow} />
                </div>

                <footer className="target-foot">
                  <div className="target-next">
                    {!target.enabled ? (
                      <span className="muted">已停用，调度器不会自动修改此记录</span>
                    ) : target.nextTransition ? (
                      <><CalendarClock size={15} aria-hidden="true" /><span>下次切换 <strong>{formatCountdown(target.nextTransition.at - now)} 后</strong> · {formatDateTime(target.nextTransition.at, target.timezone)} → <code style={{ color: colors.get(target.nextTransition.value) }}>{target.nextTransition.value}</code></span></>
                    ) : (
                      <><Info size={15} aria-hidden="true" /><span>没有后续值切换，将长期保持 <code>{target.desired.value}</code></span></>
                    )}
                  </div>
                  <div className="target-actions">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void applyNow(target)} disabled={applying || toggling}>
                      {applying ? <Spinner size={15} /> : <RefreshCw size={15} aria-hidden="true" />}
                      {applying ? '同步中…' : '立即同步'}
                    </button>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(target)} disabled={applying || toggling}>
                      <Pencil size={15} aria-hidden="true" /> 编辑规则
                    </button>
                    <button type="button" className="icon-btn sm danger" onClick={() => setDeleting(target)} aria-label={`删除解析目标 ${target.name}`} disabled={applying || toggling}>
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                </footer>
              </article>
            );
          })}
        </div>
      )}

      {editing !== null ? (
        <TargetFormModal
          key={editing === 'new' ? 'new' : editing.id}
          target={editing === 'new' ? null : editing}
          integrations={integrations}
          csrf={csrf}
          onClose={closeEditor}
          onSaved={async (saved) => {
            setEditing(null);
            setNotice(editing === 'new' ? `已创建解析目标「${saved.name}」，调度器正在协调 Cloudflare 记录` : `已保存「${saved.name}」的配置`);
            await refreshStatus();
            await loadIntegrations();
          }}
        />
      ) : null}

      {deleting ? (
        <ConfirmDialog
          title="删除解析目标"
          danger
          busy={busyDelete}
          confirmLabel="删除目标"
          description={<><p>确定删除 <strong>「{deleting.name}」</strong>（<code>{deleting.recordName}</code>）吗？</p><p>这只会移除 TempoDNS 中的调度配置与历史关联，不会修改或删除 Cloudflare 上的真实 DNS 记录。</p></>}
          onCancel={cancelDelete}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}
    </div>
  );
}
