import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  ChevronRight,
  Info,
  Plus,
  Save,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { parseTimeString } from '../../shared/schedule';
import { api, errorMessage } from '../api';
import { formatWeekdays, shortId } from '../format';
import type { Integration, TargetStatus } from '../types';
import { Timeline } from './Timeline';
import { ErrorAlert, Modal, SelectField, Spinner, Toggle } from './ui';

interface RuleDraft {
  key: string;
  label: string;
  value: string;
  start: string;
  end: string;
  weekdays: number[];
  enabled: boolean;
}

interface ZoneOption { id: string; name: string; status: string }
interface RecordOption { id: string; name: string; type: string; content: string; proxied: boolean; ttl: number; zoneName: string | null }

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];
const TTL_OPTIONS = [
  { value: 60, label: '1 分钟（推荐）' },
  { value: 300, label: '5 分钟' },
  { value: 600, label: '10 分钟' },
  { value: 900, label: '15 分钟' },
  { value: 1800, label: '30 分钟' },
  { value: 3600, label: '1 小时' },
  { value: 7200, label: '2 小时' },
  { value: 18000, label: '5 小时' },
  { value: 43200, label: '12 小时' },
  { value: 86400, label: '1 天' },
];
const TIMEZONE_SUGGESTIONS = ['Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Tokyo', 'Asia/Singapore', 'UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles'];
let ruleKeySeed = 0;
const nextRuleKey = () => `draft-${Date.now()}-${++ruleKeySeed}`;

export function TargetFormModal({
  target,
  integrations,
  csrf,
  onClose,
  onSaved,
}: {
  target: TargetStatus | null;
  integrations: Integration[];
  csrf: string;
  onClose: () => void;
  onSaved: (target: TargetStatus) => Promise<void> | void;
}) {
  const isNew = target === null;
  const [name, setName] = useState(target?.name ?? '');
  const [integrationId, setIntegrationId] = useState(target?.integrationId ?? integrations[0]?.id ?? '');
  const [zoneId, setZoneId] = useState(target?.zoneId ?? '');
  const [recordId, setRecordId] = useState(target?.recordId ?? '');
  const [manualMode, setManualMode] = useState(false);
  const [zones, setZones] = useState<ZoneOption[]>([]);
  const [zonesState, setZonesState] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  const [records, setRecords] = useState<RecordOption[]>([]);
  const [recordsState, setRecordsState] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  const [timezone, setTimezone] = useState(target?.timezone ?? 'Asia/Shanghai');
  const [defaultValue, setDefaultValue] = useState(target?.defaultValue ?? '');
  const [ttl, setTtl] = useState(target?.ttl && target.ttl >= 60 ? target.ttl : 60);
  const [proxied, setProxied] = useState(target?.proxied ?? false);
  const [enabled, setEnabled] = useState(target?.enabled ?? true);
  const [rules, setRules] = useState<RuleDraft[]>(() => (target?.rules ?? []).map((r) => ({ key: nextRuleKey(), label: r.label, value: r.value, start: r.start, end: r.end, weekdays: r.weekdays, enabled: r.enabled })));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    if (!integrationId) {
      setZones([]);
      setZonesState('idle');
      return () => { alive = false; };
    }
    setZonesState('loading');
    api<{ zones: ZoneOption[] }>('GET', `/api/integrations/${integrationId}/zones`)
      .then((data) => {
        if (!alive) return;
        setZones(data.zones);
        setZonesState('ok');
      })
      .catch(() => {
        if (!alive) return;
        setZones([]);
        setZonesState('error');
        setManualMode(true);
      });
    return () => { alive = false; };
  }, [integrationId]);

  useEffect(() => {
    let alive = true;
    if (manualMode || !integrationId || !/^[a-f0-9]{32}$/i.test(zoneId)) {
      setRecords([]);
      setRecordsState('idle');
      return () => { alive = false; };
    }
    setRecordsState('loading');
    api<{ records: RecordOption[] }>('GET', `/api/integrations/${integrationId}/zones/${zoneId}/records`)
      .then((data) => {
        if (!alive) return;
        setRecords(data.records);
        setRecordsState('ok');
      })
      .catch(() => {
        if (!alive) return;
        setRecords([]);
        setRecordsState('error');
      });
    return () => { alive = false; };
  }, [integrationId, zoneId, manualMode]);

  const selectedRecord = records.find((r) => r.id === recordId);
  const selectedZone = zones.find((z) => z.id === zoneId);

  const onZoneSelect = (nextZone: string) => {
    setZoneId(nextZone);
    setRecordId('');
    if (isNew) {
      setDefaultValue('');
      setName('');
    }
  };

  const onRecordSelect = (nextRecord: string) => {
    setRecordId(nextRecord);
    const record = records.find((r) => r.id === nextRecord);
    if (!record) return;
    if (!target || target.recordId !== nextRecord) {
      setDefaultValue(record.content);
      setProxied(record.proxied);
      setTtl(record.ttl >= 60 ? record.ttl : 60);
      if (!name.trim()) setName(record.name);
    }
  };

  const updateRule = (key: string, patch: Partial<RuleDraft>) => {
    setRules((prev) => prev.map((rule) => (rule.key === key ? { ...rule, ...patch } : rule)));
  };
  const moveRule = (index: number, delta: number) => {
    setRules((prev) => {
      const next = [...prev];
      const targetIndex = index + delta;
      if (targetIndex < 0 || targetIndex >= next.length) return prev;
      [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
      return next;
    });
  };
  const addRule = () => {
    setRules((prev) => [...prev, { key: nextRuleKey(), label: '', value: '', start: '08:00', end: '16:00', weekdays: [...ALL_DAYS], enabled: true }]);
  };
  const toggleDay = (rule: RuleDraft, day: number) => {
    const next = rule.weekdays.includes(day) ? rule.weekdays.filter((d) => d !== day) : [...rule.weekdays, day].sort((a, b) => a - b);
    updateRule(rule.key, { weekdays: next });
  };

  const previewRules = useMemo(() => rules.map((r) => ({ value: r.value || '—', label: r.label, start: r.start, end: r.end, weekdays: r.weekdays, enabled: r.enabled })), [rules]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    if (!name.trim()) return setError('请填写目标名称');
    if (!integrationId) return setError('请选择 Cloudflare 凭据');
    if (!/^[a-f0-9]{32}$/i.test(zoneId)) return setError('请选择 Zone，或手动输入 32 位十六进制 Zone ID');
    if (!/^[a-f0-9]{32}$/i.test(recordId)) return setError('请选择要调度的 DNS 记录，或手动输入 32 位 Record ID');
    if (!timezone.trim()) return setError('请填写 IANA 时区，例如 Asia/Shanghai');
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone.trim() }).format(new Date());
    } catch {
      return setError('时区无效，请填写合法的 IANA 时区名称');
    }
    if (!defaultValue.trim()) return setError('请填写兜底值，即未命中任何规则时使用的 DNS 内容');
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (!rule.value.trim()) return setError(`第 ${i + 1} 条规则缺少 DNS 值`);
      if (parseTimeString(rule.start) === null || parseTimeString(rule.end) === null) return setError(`第 ${i + 1} 条规则的时间格式无效`);
      if (rule.start === rule.end) return setError(`第 ${i + 1} 条规则的开始与结束时间不能相同`);
      if (rule.weekdays.length === 0) return setError(`第 ${i + 1} 条规则至少选择一天`);
    }
    setSaving(true);
    const payload = {
      name: name.trim(),
      integrationId,
      zoneId: zoneId.trim().toLowerCase(),
      recordId: recordId.trim().toLowerCase(),
      timezone: timezone.trim(),
      defaultValue: defaultValue.trim(),
      ttl,
      proxied,
      enabled,
      rules: rules.map((r) => ({ label: r.label.trim(), value: r.value.trim(), start: r.start, end: r.end, weekdays: r.weekdays, enabled: r.enabled })),
    };
    try {
      const data = target
        ? await api<{ target: TargetStatus }>('PATCH', `/api/targets/${target.id}`, { body: payload, csrf })
        : await api<{ target: TargetStatus }>('POST', '/api/targets', { body: payload, csrf });
      await onSaved(data.target);
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };

  return (
    <Modal title={isNew ? '添加解析目标' : '编辑解析目标'} subtitle={isNew ? '绑定 Cloudflare DNS 记录并编排按周重复的分时规则' : `${target.recordName} · ${target.recordType}`} onClose={onClose} wide busy={saving}>
      <form onSubmit={submit} noValidate className="target-form">
        {error ? <ErrorAlert>{error}</ErrorAlert> : null}

        <section className="form-section">
          <div className="section-heading">
            <span className="step-badge">01</span>
            <div><h3>Cloudflare 记录</h3><p>从已保存的凭据读取 Zone 与 DNS 记录；保存时会实时向 Cloudflare 校验。</p></div>
          </div>
          <div className="form-grid two">
            <div className="field">
              <label htmlFor="target-name">目标名称</label>
              <input id="target-name" type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：官网白天 / 夜间切换" maxLength={80} disabled={saving} />
            </div>
            <div className="field">
              <label htmlFor="target-integration">Cloudflare 凭据</label>
              <SelectField
                id="target-integration"
                value={integrationId}
                onChange={(next) => { setIntegrationId(next); setZones([]); setZoneId(''); setRecordId(''); }}
                disabled={saving || integrations.length === 0}
                placeholder={integrations.length === 0 ? '暂无可用凭据' : '选择 Cloudflare 凭据'}
                options={integrations.map((integration) => ({ value: integration.id, label: `${integration.name} ·····${integration.tokenLast4}` }))}
              />
            </div>
            <div className="field">
              <div className="label-row">
                <label htmlFor="target-zone">Zone</label>
                {zonesState === 'ok' && zones.length > 0 ? (
                  <button type="button" className="text-btn" onClick={() => { setManualMode((v) => !v); setRecordId(''); setZoneId(''); }}>{manualMode ? '使用列表选择' : '手动输入 ID'}</button>
                ) : null}
              </div>
              {manualMode || zonesState === 'error' ? (
                <input id="target-zone" className="mono-input" type="text" value={zoneId} onChange={(e) => { setZoneId(e.target.value.trim()); setRecordId(''); }} placeholder="32 位 Zone ID" disabled={saving} spellCheck={false} />
              ) : (
                <SelectField
                  id="target-zone"
                  value={zoneId}
                  onChange={onZoneSelect}
                  disabled={saving || zonesState === 'loading' || zonesState !== 'ok'}
                  placeholder={zonesState === 'loading' ? '正在读取 Zone…' : '选择 Zone'}
                  options={[
                    ...(zoneId && !zones.some((z) => z.id === zoneId) ? [{ value: zoneId, label: `${target?.zoneName || shortId(zoneId)}（当前）` }] : []),
                    ...zones.map((zone) => ({ value: zone.id, label: `${zone.name} · ${shortId(zone.id)}` })),
                  ]}
                />
              )}
              {zonesState === 'error' ? <span className="field-help error-text">无法读取 Zone 列表，已切换为手动输入。请确认 Token 具有 Zone:Read 权限。</span> : null}
            </div>
            <div className="field">
              <label htmlFor="target-record">DNS 记录</label>
              {manualMode || zonesState === 'error' || recordsState === 'error' ? (
                <input id="target-record" className="mono-input" type="text" value={recordId} onChange={(e) => setRecordId(e.target.value.trim())} placeholder="32 位 DNS Record ID" disabled={saving} spellCheck={false} />
              ) : (
                <SelectField
                  id="target-record"
                  value={recordId}
                  onChange={onRecordSelect}
                  disabled={saving || !zoneId || recordsState === 'loading'}
                  placeholder={!zoneId ? '请先选择 Zone' : recordsState === 'loading' ? '正在读取解析记录…' : records.length === 0 && recordsState === 'ok' ? '该 Zone 没有可调度记录' : '选择 A / AAAA / CNAME 记录'}
                  options={[
                    ...(target && recordId && !records.some((r) => r.id === recordId) ? [{ value: recordId, label: `${target.recordName} · ${target.recordType}（当前）` }] : []),
                    ...records.map((record) => ({ value: record.id, label: `${record.name} · ${record.type} · ${record.content}` })),
                  ]}
                />
              )}
              {recordsState === 'error' ? <span className="field-help error-text">读取记录列表失败，可手动输入 Record ID。</span> : null}
              {!manualMode && zonesState === 'ok' && zones.length === 0 ? <span className="field-help">该 Token 下没有可访问的活跃 Zone，可手动输入 ID。</span> : null}
            </div>
          </div>
          {(selectedRecord || (!isNew && target)) ? (
            <div className="record-summary">
              <div className="record-summary-main">
                <span className="type-chip">{selectedRecord?.type ?? target?.recordType}</span>
                <code>{selectedRecord?.name ?? target?.recordName}</code>
                {selectedRecord ? <span className="summary-arrow"><ChevronRight size={14} aria-hidden="true" /></span> : null}
                {selectedRecord ? <code className="summary-value">{selectedRecord.content}</code> : null}
              </div>
              <span className="record-summary-meta">{selectedZone?.name ?? target?.zoneName ?? 'Cloudflare Zone'} · ID {shortId(recordId)}</span>
            </div>
          ) : null}
          <div className="form-grid two">
            <div className="field">
              <label htmlFor="target-timezone">调度时区（IANA）</label>
              <input id="target-timezone" className="mono-input" type="text" list="tz-suggestions" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Shanghai" disabled={saving} spellCheck={false} />
              <datalist id="tz-suggestions">{TIMEZONE_SUGGESTIONS.map((z) => <option key={z} value={z} />)}</datalist>
              <span className="field-help">所有规则与“未来 24 小时预览”均在该时区下计算，自动处理夏令时。</span>
            </div>
            <div className="field">
              <label>目标状态</label>
              <div className="toggle-field">
                <Toggle checked={enabled} onChange={setEnabled} label="启用自动调度" disabled={saving} />
                <div><strong>{enabled ? '已启用自动调度' : '已停用'}</strong><span>{enabled ? '调度器会在命中规则时自动写入 Cloudflare。' : '保留配置与手动同步能力，不自动更改记录。'}</span></div>
              </div>
            </div>
          </div>
        </section>

        <section className="form-section">
          <div className="section-heading">
            <span className="step-badge">02</span>
            <div><h3>兜底值与 Cloudflare 写入参数</h3><p>兜底值用于所有规则均未命中的时段，因此计划始终有确定结果。</p></div>
          </div>
          <div className="form-grid two">
            <div className="field">
              <label htmlFor="target-default">兜底值 <span className="label-hint">未命中规则时使用</span></label>
              <input id="target-default" className="mono-input" type="text" value={defaultValue} onChange={(e) => setDefaultValue(e.target.value)} placeholder={target?.recordType === 'AAAA' ? '2001:db8::1' : target?.recordType === 'CNAME' ? 'origin-b.example.com' : '198.51.100.20'} disabled={saving} spellCheck={false} />
              <span className="field-help">例如夜间服务器 B 的 IP。规则自上而下匹配，全部未命中时使用此值。</span>
            </div>
            <div className="field">
              <label htmlFor="target-ttl">TTL（Cloudflare 最低 60 秒）</label>
              <SelectField
                id="target-ttl"
                value={String(ttl)}
                onChange={(next) => setTtl(Number(next))}
                disabled={saving || proxied}
                placeholder="选择 TTL"
                options={TTL_OPTIONS.map((opt) => ({ value: String(opt.value), label: opt.label }))}
              />
              <span className="field-help">{proxied ? '橙云代理记录的 TTL 由 Cloudflare 自动管理。' : '较小的 TTL 能让下游缓存更快跟随切换，推荐 1 分钟。'}</span>
            </div>
          </div>
          <div className={`proxy-option ${proxied ? 'is-proxied' : ''}`}>
            <Toggle checked={proxied} onChange={setProxied} label="通过 Cloudflare 代理（橙云）" disabled={saving} />
            <div>
              <strong><ShieldAlert size={15} aria-hidden="true" /> 通过 Cloudflare 代理（橙云）</strong>
              <p>{proxied ? '开启后客户端解析到 Cloudflare 边缘 IP，定时切换的是 Cloudflare 回源地址；建议保持关闭以实现真正按时间的多 IP 直连。' : '关闭（灰云）时域名直接解析到各规则配置的服务器 IP，这是多节点定时切换的推荐模式。'}</p>
            </div>
          </div>
        </section>

        <section className="form-section">
          <div className="section-heading with-action">
            <div className="section-heading-main">
              <span className="step-badge">03</span>
              <div><h3>分时规则</h3><p>从上到下依次匹配，命中第一条即停止。支持跨午夜；跨午夜规则的星期按开始日计算。</p></div>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={addRule} disabled={saving || rules.length >= 50}><Plus size={15} aria-hidden="true" /> 添加规则</button>
          </div>
          {rules.length === 0 ? (
            <div className="rules-empty">
              <CalendarClock size={22} aria-hidden="true" />
              <div><strong>暂无分时规则</strong><span>当前将始终使用兜底值。添加一条规则即可开始按时间切换，例如每天 08:00 → 16:00 使用服务器 A。</span></div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={addRule}><Plus size={15} aria-hidden="true" /> 添加第一条规则</button>
            </div>
          ) : (
            <div className="rule-list">
              {rules.map((rule, index) => (
                <div key={rule.key} className={`rule-card ${rule.enabled ? '' : 'is-off'}`}>
                  <div className="rule-top">
                    <div className="rule-index"><span>规则 {String(index + 1).padStart(2, '0')}</span><small>优先级 {index + 1}</small></div>
                    <div className="rule-label-wrap">
                      <label htmlFor={`rule-label-${rule.key}`}>规则名称</label>
                      <input id={`rule-label-${rule.key}`} type="text" value={rule.label} onChange={(e) => updateRule(rule.key, { label: e.target.value })} placeholder="例如：白天 · 服务器 A" maxLength={60} disabled={saving} />
                    </div>
                    <div className="rule-controls">
                      <span className="rule-enabled-label">{rule.enabled ? '启用' : '停用'}</span>
                      <Toggle checked={rule.enabled} onChange={(next) => updateRule(rule.key, { enabled: next })} label={`启用规则 ${index + 1}`} disabled={saving} />
                      <button type="button" className="icon-btn sm" onClick={() => moveRule(index, -1)} disabled={saving || index === 0} aria-label={`上移规则 ${index + 1}`}><ArrowUp size={16} aria-hidden="true" /></button>
                      <button type="button" className="icon-btn sm" onClick={() => moveRule(index, 1)} disabled={saving || index === rules.length - 1} aria-label={`下移规则 ${index + 1}`}><ArrowDown size={16} aria-hidden="true" /></button>
                      <button type="button" className="icon-btn sm danger" onClick={() => setRules((prev) => prev.filter((r) => r.key !== rule.key))} disabled={saving} aria-label={`删除规则 ${index + 1}`}><Trash2 size={16} aria-hidden="true" /></button>
                    </div>
                  </div>
                  <div className="rule-grid">
                    <div className="field rule-value-field">
                      <label htmlFor={`rule-value-${rule.key}`}>此时段使用的 DNS 值</label>
                      <input id={`rule-value-${rule.key}`} className="mono-input" type="text" value={rule.value} onChange={(e) => updateRule(rule.key, { value: e.target.value })} placeholder={target?.recordType === 'AAAA' ? '2001:db8::10' : target?.recordType === 'CNAME' ? 'origin-a.example.com' : '203.0.113.10'} disabled={saving} spellCheck={false} />
                    </div>
                    <div className="field">
                      <label htmlFor={`rule-start-${rule.key}`}>开始时间</label>
                      <input id={`rule-start-${rule.key}`} type="time" value={rule.start} onChange={(e) => updateRule(rule.key, { start: e.target.value })} disabled={saving} />
                    </div>
                    <div className="field">
                      <label htmlFor={`rule-end-${rule.key}`}>结束时间</label>
                      <input id={`rule-end-${rule.key}`} type="time" value={rule.end} onChange={(e) => updateRule(rule.key, { end: e.target.value })} disabled={saving} />
                    </div>
                  </div>
                  <div className="rule-days">
                    <div className="days-head">
                      <span>生效星期 <em>{formatWeekdays(rule.weekdays)}{rule.weekdays.length === 0 ? '未选择' : ''}</em></span>
                      <div className="day-presets">
                        <button type="button" onClick={() => updateRule(rule.key, { weekdays: [...ALL_DAYS] })} disabled={saving}>每天</button>
                        <button type="button" onClick={() => updateRule(rule.key, { weekdays: [1, 2, 3, 4, 5] })} disabled={saving}>工作日</button>
                        <button type="button" onClick={() => updateRule(rule.key, { weekdays: [0, 6] })} disabled={saving}>周末</button>
                      </div>
                    </div>
                    <div className="day-pills" role="group" aria-label={`规则 ${index + 1} 生效星期`}>
                      {WEEKDAY_LABELS.map((label, day) => {
                        const active = rule.weekdays.includes(day);
                        return (
                          <button key={day} type="button" className={`day-pill ${active ? 'active' : ''}`} aria-pressed={active} onClick={() => toggleDay(rule, day)} disabled={saving}>
                            周{label}
                          </button>
                        );
                      })}
                    </div>
                    {rule.start && rule.end && rule.start > rule.end ? (
                      <p className="cross-midnight"><Info size={14} aria-hidden="true" /> 跨午夜规则：从所选日期的 {rule.start} 持续到次日 {rule.end}。</p>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="draft-preview">
            <div className="draft-preview-head">
              <div><strong>规则预览</strong><span>未来 24 小时 · {timezone || '时区未填写'}</span></div>
              <span className="legend-hint"><i className="dot-amber" aria-hidden="true" /> 兜底值 <i className="dot-teal" aria-hidden="true" /> 分时规则</span>
            </div>
            {defaultValue.trim() ? (
              <Timeline defaultValue={defaultValue.trim()} rules={previewRules} timezone={timezone || 'UTC'} now={Math.floor(Date.now() / 60_000) * 60_000} />
            ) : (
              <div className="draft-preview-empty">填写兜底值后即可预览未来 24 小时的生效情况</div>
            )}
          </div>
        </section>

        <div className="modal-actions sticky-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? <Spinner size={17} /> : <Save size={17} aria-hidden="true" />}
            {saving ? '正在校验 Cloudflare 记录…' : isNew ? '保存并启用目标' : '保存更改'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
