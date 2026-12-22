import { useEffect, useState, type FormEvent } from 'react';
import { BellRing, Send } from 'lucide-react';
import { api, errorMessage } from '../api';
import type { BarkLevel, BarkSettings } from '../types';
import { ErrorAlert, PasswordInput, SelectField, Spinner, Toggle, useToast } from './ui';

const BARK_LEVEL_OPTIONS: Array<{ value: BarkLevel; label: string }> = [
  { value: 'active', label: 'active · 立即显示（默认）' },
  { value: 'timeSensitive', label: 'timeSensitive · 时效性通知' },
  { value: 'passive', label: 'passive · 仅加入通知列表' },
  { value: 'critical', label: 'critical · 重要警告（需 Bark 授权）' },
];

export function BarkSettingsCard({ csrf }: { csrf: string }) {
  const notify = useToast();
  const [settings, setSettings] = useState<BarkSettings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [serverUrl, setServerUrl] = useState('https://api.day.app');
  const [deviceKey, setDeviceKey] = useState('');
  const [group, setGroup] = useState('TempoDNS');
  const [successLevel, setSuccessLevel] = useState<BarkLevel>('active');
  const [failureLevel, setFailureLevel] = useState<BarkLevel>('timeSensitive');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const applySettings = (bark: BarkSettings) => {
    setSettings(bark);
    setEnabled(bark.enabled);
    setServerUrl(bark.serverUrl);
    setGroup(bark.group);
    setSuccessLevel(bark.successLevel ?? 'active');
    setFailureLevel(bark.failureLevel ?? bark.level ?? 'timeSensitive');
    setDeviceKey('');
  };

  useEffect(() => {
    let alive = true;
    api<{ bark: BarkSettings }>('GET', '/api/notifications/bark')
      .then((data) => { if (alive) { applySettings(data.bark); setError(''); } })
      .catch((err) => { if (alive) setError(errorMessage(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setTestResult(null);
    setSaving(true);
    try {
      const data = await api<{ bark: BarkSettings }>('PUT', '/api/notifications/bark', {
        body: { enabled, serverUrl: serverUrl.trim(), deviceKey: deviceKey.trim(), group: group.trim() || 'TempoDNS', successLevel, failureLevel, level: failureLevel },
        csrf,
      });
      applySettings(data.bark);
      notify('success', data.bark.enabled ? 'Bark 通知配置已保存并启用' : 'Bark 通知配置已保存（当前关闭）');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    setError('');
    setTestResult(null);
    setTesting(true);
    try {
      const data = await api<{ ok: boolean; message: string }>('POST', '/api/notifications/bark/test', { body: {}, csrf });
      setTestResult({ ok: true, text: data.message });
      notify('success', data.message);
    } catch (err) {
      const text = errorMessage(err);
      setTestResult({ ok: false, text });
      notify('error', text);
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="panel settings-card bark-card">
      <header className="settings-head">
        <div className="settings-icon amber"><BellRing size={20} aria-hidden="true" /></div>
        <div><h3>Bark 手机通知</h3><p>DNS 记录实际变更成功、切换失败，或切换 1 分钟后公网 DNS 验证异常时，通过 Bark 推送通知；变更成功与变更失败的消息等级可分别设置。</p></div>
      </header>
      {loading ? (
        <div className="bark-loading"><Spinner size={18} /> 正在读取 Bark 配置…</div>
      ) : (
        <form onSubmit={save} className="form-stack" noValidate>
          {error ? <ErrorAlert>{error}</ErrorAlert> : null}
          <div className="bark-enable-row">
            <Toggle checked={enabled} onChange={setEnabled} label="启用 Bark 告警通知" disabled={saving} />
            <div className="bark-enable-text">
              <strong>{enabled ? '已启用 Bark 告警' : 'Bark 告警当前关闭'}</strong>
              <span>关闭后仍可保存配置并发送测试通知，但不会自动推送任何变更通知。</span>
            </div>
            <span className={`status-badge ${settings?.configured ? (enabled ? 'badge-success' : 'badge-neutral') : 'badge-warn'}`}><i aria-hidden="true" />{settings?.configured ? `已配置 ••••${settings.deviceKeyLast4}` : '尚未配置'}</span>
          </div>
          <div className="field">
            <label htmlFor="bark-server-url">Bark 服务器地址</label>
            <input id="bark-server-url" className="mono-input" type="text" inputMode="url" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} placeholder="https://api.day.app" disabled={saving} spellCheck={false} />
            <span className="field-help">官方公共服务器为 <code>https://api.day.app</code>，也支持公网自建 Bark 服务器（可带路径前缀，不能指向本机或私网）。</span>
          </div>
          <div className="field">
            <label htmlFor="bark-device-key">Device Key</label>
            <PasswordInput id="bark-device-key" value={deviceKey} onChange={setDeviceKey} placeholder={settings?.configured ? `已保存 ••••${settings.deviceKeyLast4}，留空保持不变` : '粘贴 Bark App 首页复制的 Device Key'} autoComplete="new-password" disabled={saving} />
            <span className="field-help">在 Bark iOS App 首页可复制推送地址，其中 <code>https://api.day.app/</code> 后面的那段就是 Device Key。密钥使用 AES-256-GCM 加密存储，页面只显示末 4 位。</span>
          </div>
          <div className="field">
            <label htmlFor="bark-group">通知分组</label>
            <input id="bark-group" type="text" value={group} onChange={(e) => setGroup(e.target.value)} placeholder="TempoDNS" maxLength={60} disabled={saving} />
          </div>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="bark-success-level">变更成功消息等级</label>
              <SelectField
                id="bark-success-level"
                value={successLevel}
                onChange={(next) => setSuccessLevel(next as BarkLevel)}
                disabled={saving}
                placeholder="选择变更成功消息等级"
                options={BARK_LEVEL_OPTIONS}
              />
            </div>
            <div className="field">
              <label htmlFor="bark-failure-level">变更失败消息等级</label>
              <SelectField
                id="bark-failure-level"
                value={failureLevel}
                onChange={(next) => setFailureLevel(next as BarkLevel)}
                disabled={saving}
                placeholder="选择变更失败消息等级"
                options={BARK_LEVEL_OPTIONS}
              />
            </div>
          </div>
          <div className="bark-api-note">
            <code>POST {serverUrl.replace(/\/+$/, '') || 'https://api.day.app'}/push</code>
            <span>采用 Bark 官方 V2 JSON 接口，使用 <code>device_key</code>、<code>title</code>、<code>body</code>、<code>group</code>、<code>level</code>、<code>url</code> 字段；变更成功与变更失败分别使用各自的消息等级，点击通知直接打开切换日志。</span>
          </div>
          <div className="settings-actions bark-actions">
            <button type="submit" className="btn btn-primary" disabled={saving}><BellRing size={16} aria-hidden="true" /> {saving ? '正在保存…' : '保存 Bark 配置'}</button>
            <button type="button" className="btn btn-secondary" onClick={() => void sendTest()} disabled={testing || saving || !settings?.configured}>
              {testing ? <Spinner size={16} /> : <Send size={15} aria-hidden="true" />} {testing ? '正在发送…' : '发送测试通知'}
            </button>
          </div>
          {testResult ? <div className={`bark-test-result ${testResult.ok ? 'ok' : 'fail'}`} role={testResult.ok ? 'status' : 'alert'}>{testResult.text}</div> : null}
          {!settings?.configured ? <p className="field-help">首次使用请填写 Device Key 并点击「保存 Bark 配置」，保存成功后才能发送测试通知。</p> : null}
        </form>
      )}
    </section>
  );
}
