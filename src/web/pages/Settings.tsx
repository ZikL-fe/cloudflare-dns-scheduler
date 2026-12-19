import { useEffect, useState, type FormEvent } from 'react';
import {
  BellRing,
  Check,
  Fingerprint,
  KeyRound,
  Lock,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  UserRound,
  X,
} from 'lucide-react';
import { api, errorMessage } from '../api';
import { ErrorAlert, PasswordInput, RecoveryCodes, SelectField, Spinner, Toggle, useToast } from '../components/ui';
import type { BarkLevel, BarkSettings } from '../types';

const SECURITY_BASELINE = [
  { icon: Lock, title: 'Argon2id 密码哈希', text: '64 MiB 内存 · 3 次迭代 · 每账户独立盐值' },
  { icon: Fingerprint, title: '强制 TOTP 双因素认证', text: 'RFC 6238 · 防重放时间步校验 · 一次性恢复码' },
  { icon: KeyRound, title: 'Cloudflare Token 加密存储', text: 'AES-256-GCM · 随机 96-bit IV · 绑定记录的 AAD' },
  { icon: ShieldCheck, title: '浏览器会话加固', text: 'HttpOnly · Secure · SameSite=Strict · 空闲超时' },
  { icon: Server, title: '请求边界防护', text: 'CSRF Token · Origin 校验 · 登录限流 · 严格 CSP/HSTS' },
];

function PolicyHints({ password }: { password: string }) {
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  const items = [
    { ok: password.length >= 12, label: '至少 12 个字符' },
    { ok: classes >= 3, label: '至少三类字符（大小写 / 数字 / 符号）' },
  ];
  return (
    <ul className="password-checks" aria-label="新密码要求">
      {items.map((item) => (
        <li key={item.label} className={item.ok ? 'ok' : ''}>
          {item.ok ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
          {item.label}
        </li>
      ))}
    </ul>
  );
}

const BARK_LEVEL_OPTIONS: Array<{ value: BarkLevel; label: string }> = [
  { value: 'active', label: 'active · 立即显示（默认）' },
  { value: 'timeSensitive', label: 'timeSensitive · 时效性通知' },
  { value: 'passive', label: 'passive · 仅加入通知列表' },
  { value: 'critical', label: 'critical · 重要警告（需 Bark 授权）' },
];

function BarkSettingsCard({ csrf }: { csrf: string }) {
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

export function SettingsPage({
  user,
  csrf,
  onLoggedOut,
}: {
  user: { username: string };
  csrf: string;
  onLoggedOut: () => void;
}) {
  const notify = useToast();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwLoading, setPwLoading] = useState(false);
  const [pwError, setPwError] = useState('');

  const [recoveryPassword, setRecoveryPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [recoveryError, setRecoveryError] = useState('');
  const [newCodes, setNewCodes] = useState<string[] | null>(null);

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    setPwError('');
    if (!currentPassword || !newPassword || !confirmPassword) return setPwError('请完整填写当前密码、新密码与确认密码');
    if (newPassword !== confirmPassword) return setPwError('两次输入的新密码不一致');
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(newPassword)).length;
    if (newPassword.length < 12 || classes < 3) return setPwError('新密码至少需要 12 个字符，并包含大小写字母、数字、特殊符号中的至少三类');
    if (newPassword === currentPassword) return setPwError('新密码不能与当前密码相同');
    setPwLoading(true);
    try {
      await api('POST', '/api/auth/change-password', { body: { currentPassword, newPassword }, csrf });
      notify('success', '密码已修改，全部会话已注销，请使用新密码重新登录');
      onLoggedOut();
    } catch (err) {
      setPwError(errorMessage(err));
    } finally {
      setPwLoading(false);
    }
  };

  const submitRecovery = async (event: FormEvent) => {
    event.preventDefault();
    setRecoveryError('');
    if (!recoveryPassword) return setRecoveryError('请输入当前密码');
    if (!/^\d{6}$/.test(recoveryCode)) return setRecoveryError('请输入认证器当前显示的 6 位动态验证码');
    setRecoveryLoading(true);
    try {
      const data = await api<{ recoveryCodes: string[] }>('POST', '/api/auth/recovery-codes', { body: { password: recoveryPassword, code: recoveryCode }, csrf });
      setNewCodes(data.recoveryCodes);
      setRecoveryPassword('');
      setRecoveryCode('');
      notify('success', '已生成新的恢复码，旧的恢复码全部失效');
    } catch (err) {
      setRecoveryError(errorMessage(err));
    } finally {
      setRecoveryLoading(false);
    }
  };

  return (
    <div className="settings-page">
      <div className="page-toolbar">
        <div>
          <p className="toolbar-kicker">SECURITY & ACCOUNT</p>
          <h2>账户与安全设置</h2>
          <p>管理管理员密码与应急恢复码，并查看当前安全基线。</p>
        </div>
      </div>

      <section className="panel account-card">
        <div className="account-avatar"><UserRound size={26} aria-hidden="true" /></div>
        <div className="account-main">
          <h3>{user.username}</h3>
          <p>系统管理员 · 唯一管理账户</p>
        </div>
        <div className="account-badges">
          <span className="status-badge badge-success"><i aria-hidden="true" />TOTP 已启用</span>
          <span className="status-badge badge-info"><i aria-hidden="true" />MFA 强制</span>
        </div>
      </section>

      <div className="settings-grid">
        <div className="settings-column">
          <section className="panel settings-card">
            <header className="settings-head">
              <div className="settings-icon"><Lock size={20} aria-hidden="true" /></div>
              <div><h3>修改管理员密码</h3><p>修改后所有已登录会话立即失效，需要使用新密码重新完成双因素验证。</p></div>
            </header>
            {pwError ? <ErrorAlert>{pwError}</ErrorAlert> : null}
            <form onSubmit={submitPassword} className="form-stack" noValidate>
              <div className="field">
                <label htmlFor="settings-current-password">当前密码</label>
                <PasswordInput id="settings-current-password" value={currentPassword} onChange={setCurrentPassword} placeholder="输入当前管理员密码" autoComplete="current-password" disabled={pwLoading} />
              </div>
              <div className="field">
                <label htmlFor="settings-new-password">新密码</label>
                <PasswordInput id="settings-new-password" value={newPassword} onChange={setNewPassword} placeholder="至少 12 位强密码" autoComplete="new-password" disabled={pwLoading} />
                <PolicyHints password={newPassword} />
              </div>
              <div className="field">
                <label htmlFor="settings-confirm-password">确认新密码</label>
                <PasswordInput id="settings-confirm-password" value={confirmPassword} onChange={setConfirmPassword} placeholder="再次输入新密码" autoComplete="new-password" disabled={pwLoading} />
              </div>
              <div className="settings-actions">
                <button type="submit" className="btn btn-primary" disabled={pwLoading}>
                  {pwLoading ? <Spinner size={17} /> : <Lock size={16} aria-hidden="true" />}
                  {pwLoading ? '正在更新…' : '更新密码并注销所有会话'}
                </button>
              </div>
            </form>
          </section>

          <section className="panel settings-card">
            <header className="settings-head">
              <div className="settings-icon violet"><KeyRound size={20} aria-hidden="true" /></div>
              <div><h3>重新生成恢复码</h3><p>恢复码用于在丢失认证器时登录，每个只能使用一次。重新生成后旧恢复码立即全部作废。</p></div>
            </header>
            {recoveryError ? <ErrorAlert>{recoveryError}</ErrorAlert> : null}
            {newCodes ? (
              <div className="recovery-result">
                <div className="recovery-result-head"><Check size={17} aria-hidden="true" /><strong>新的恢复码已生成，仅显示这一次</strong></div>
                <RecoveryCodes codes={newCodes} />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNewCodes(null)}>我已保存，隐藏恢复码</button>
              </div>
            ) : (
              <form onSubmit={submitRecovery} className="form-stack" noValidate>
                <div className="form-grid two">
                  <div className="field">
                    <label htmlFor="recovery-password">当前密码</label>
                    <PasswordInput id="recovery-password" value={recoveryPassword} onChange={setRecoveryPassword} placeholder="验证身份" autoComplete="current-password" disabled={recoveryLoading} />
                  </div>
                  <div className="field">
                    <label htmlFor="recovery-totp">认证器动态码</label>
                    <input
                      id="recovery-totp"
                      className="otp-input compact"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      value={recoveryCode}
                      onChange={(e) => setRecoveryCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="000000"
                      autoComplete="one-time-code"
                      disabled={recoveryLoading}
                    />
                  </div>
                </div>
                <div className="settings-actions">
                  <button type="submit" className="btn btn-secondary" disabled={recoveryLoading}>
                    {recoveryLoading ? <Spinner size={17} /> : <RefreshCw size={16} aria-hidden="true" />}
                    {recoveryLoading ? '正在生成…' : '生成新的恢复码'}
                  </button>
                </div>
              </form>
            )}
          </section>
        </div>

        <aside className="settings-column">
          <BarkSettingsCard csrf={csrf} />
          <section className="panel settings-card baseline-card">
            <header className="settings-head">
              <div className="settings-icon teal"><ShieldCheck size={20} aria-hidden="true" /></div>
              <div><h3>安全基线</h3><p>控制台默认启用的纵深防护措施。</p></div>
            </header>
            <ul className="baseline-list">
              {SECURITY_BASELINE.map((item) => {
                const Icon = item.icon;
                return (
                  <li key={item.title}>
                    <div className="baseline-icon"><Icon size={17} aria-hidden="true" /></div>
                    <div><strong>{item.title}</strong><span>{item.text}</span></div>
                    <Check size={16} className="baseline-check" aria-label="已启用" />
                  </li>
                );
              })}
            </ul>
            <div className="baseline-foot">
              <Lock size={14} aria-hidden="true" />
              <span>密钥仅通过服务器环境变量注入，不存数据库、不出现在 API 响应或日志中。</span>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
