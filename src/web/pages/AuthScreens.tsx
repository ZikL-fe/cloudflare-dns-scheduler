import { useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Fingerprint,
  Lock,
  QrCode,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { BrandMark, CopyButton, ErrorAlert, PasswordInput, RecoveryCodes, Spinner } from '../components/ui';
import { Checkbox } from '../components/ui/checkbox';
import { api, ApiError, errorMessage } from '../api';
import type { EnrollmentBundle } from '../types';

function AuthShell({ children }: { children: ReactNode }) {
  return (
    <div className="auth-shell">
      <section className="auth-visual" aria-label="TempoDNS 产品介绍">
        <div className="visual-grid" aria-hidden="true" />
        <div className="visual-glow visual-glow-a" aria-hidden="true" />
        <div className="visual-glow visual-glow-b" aria-hidden="true" />
        <div className="auth-brand">
          <BrandMark size={42} />
          <div>
            <strong>TempoDNS</strong>
            <span>Cloudflare 定时解析控制台</span>
          </div>
        </div>
        <div className="auth-hero">
          <div className="eyebrow-line"><span className="pulse-dot" /> TEMPORAL DNS CONTROL PLANE</div>
          <h1>让 DNS，<br />跟随你的<span className="gradient-text">时间表。</span></h1>
          <p>按星期与 IANA 时区编排 Cloudflare 解析记录，在多个源站之间自动、可审计地切换。</p>
        </div>
        <div className="auth-schedule-preview" aria-hidden="true">
          <div className="preview-top">
            <div>
              <span className="preview-kicker">LIVE SCHEDULE</span>
              <code>app.example.com <span className="type-chip">A</span></code>
            </div>
            <span className="preview-zone">Asia/Shanghai</span>
          </div>
          <div className="preview-track">
            <div className="preview-seg seg-night" style={{ width: '33.333%' }}><span>B · 夜间</span></div>
            <div className="preview-seg seg-day" style={{ width: '33.334%' }}><span>A · 白天</span></div>
            <div className="preview-seg seg-night" style={{ width: '33.333%' }}><span>B · 夜间</span></div>
          </div>
          <div className="preview-times"><span>00:00</span><span>08:00</span><span>16:00</span><span>24:00</span></div>
          <div className="preview-legend">
            <span><i className="dot-amber" /> 203.0.113.10</span>
            <span><i className="dot-teal" /> 198.51.100.20</span>
            <span className="preview-auto">自动切换 · TTL 60s</span>
          </div>
        </div>
        <div className="auth-trust">
          <div><ShieldCheck size={18} aria-hidden="true" /><span><strong>Argon2id</strong>密码派生</span></div>
          <div><Fingerprint size={18} aria-hidden="true" /><span><strong>强制 TOTP</strong>双因素验证</span></div>
          <div><Lock size={18} aria-hidden="true" /><span><strong>AES-256-GCM</strong>密钥加密</span></div>
        </div>
      </section>
      <section className="auth-panel">
        <div className="auth-mobile-brand">
          <BrandMark size={34} />
          <strong>TempoDNS</strong>
        </div>
        <div className="auth-card">{children}</div>
        <p className="auth-footnote">受保护的管理控制台 · 所有操作均记录审计日志</p>
      </section>
    </div>
  );
}

function PasswordChecklist({ password }: { password: string }) {
  const checks = [
    { ok: password.length >= 12, label: '至少 12 个字符' },
    { ok: [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length >= 3, label: '包含大小写、数字、符号中的三类' },
  ];
  return (
    <ul className="password-checks" aria-label="密码要求">
      {checks.map((item) => (
        <li key={item.label} className={item.ok ? 'ok' : ''}>
          {item.ok ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
          {item.label}
        </li>
      ))}
    </ul>
  );
}

export function LoginScreen({
  onAuthenticated,
  onEnrollmentPending,
}: {
  onAuthenticated: () => Promise<void> | void;
  onEnrollmentPending: () => Promise<void> | void;
}) {
  const [step, setStep] = useState<'password' | 'mfa'>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setLoading(true);
    setError('');
    try {
      await api<{ mfaRequired: boolean; username: string }>('POST', '/api/auth/login', { body: { username: username.trim(), password } });
      setStep('mfa');
      setCode('');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'enrollment_pending') {
        setError('管理员尚未完成双因素认证绑定，正在转入初始化向导…');
        await onEnrollmentPending();
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setLoading(false);
    }
  };

  const submitMfa = async (event: FormEvent) => {
    event.preventDefault();
    if (!code.trim()) {
      setError(recoveryMode ? '请输入恢复码' : '请输入 6 位动态验证码');
      return;
    }
    setLoading(true);
    setError('');
    try {
      await api('POST', '/api/auth/mfa', { body: { code: code.trim() } });
      await onAuthenticated();
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiError && err.code === 'mfa_expired') {
        setStep('password');
        setCode('');
      }
    } finally {
      setLoading(false);
    }
  };

  if (step === 'mfa') {
    return (
      <AuthShell>
        <div className="auth-card-inner">
          <div className="auth-icon-ring"><Fingerprint size={26} aria-hidden="true" /></div>
          <p className="auth-eyebrow">SECOND FACTOR</p>
          <h2>验证你的身份</h2>
          <p className="auth-lead">已确认密码。请输入认证器中为 <strong>{username}</strong> 生成的动态验证码。</p>
          {error ? <ErrorAlert>{error}</ErrorAlert> : null}
          <form onSubmit={submitMfa} className="form-stack" noValidate>
            <div className="field">
              <label htmlFor="mfa-code">{recoveryMode ? '一次性恢复码' : '6 位动态验证码'}</label>
              {recoveryMode ? (
                <input
                  id="mfa-code"
                  className="mono-input"
                  type="text"
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                  autoComplete="one-time-code"
                  autoFocus
                  spellCheck={false}
                  disabled={loading}
                />
              ) : (
                <input
                  id="mfa-code"
                  className="otp-input"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  autoComplete="one-time-code"
                  autoFocus
                  disabled={loading}
                />
              )}
            </div>
            <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={loading}>
              {loading ? <Spinner size={18} /> : <ShieldCheck size={18} aria-hidden="true" />}
              {loading ? '正在验证…' : '验证并进入控制台'}
            </button>
          </form>
          <div className="auth-links-row">
            <button type="button" className="link-btn" onClick={() => { setRecoveryMode((v) => !v); setCode(''); setError(''); }}>
              {recoveryMode ? '使用认证器动态码' : '使用恢复码登录'}
            </button>
            <button type="button" className="link-btn muted" onClick={() => { setStep('password'); setError(''); setCode(''); }}>
              <ArrowLeft size={14} aria-hidden="true" /> 返回密码登录
            </button>
          </div>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <div className="auth-card-inner">
        <div className="auth-icon-ring"><Lock size={26} aria-hidden="true" /></div>
        <p className="auth-eyebrow">SECURE ACCESS</p>
        <h2>欢迎回来</h2>
        <p className="auth-lead">登录 TempoDNS 管理控制台，管理你的定时解析策略。</p>
        {error ? <ErrorAlert>{error}</ErrorAlert> : null}
        <form onSubmit={submitPassword} className="form-stack" noValidate>
          <div className="field">
            <label htmlFor="login-username">用户名</label>
            <input
              id="login-username"
              name="username"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              placeholder="admin"
              autoFocus
              disabled={loading}
              spellCheck={false}
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">密码</label>
            <PasswordInput id="login-password" value={password} onChange={setPassword} placeholder="输入管理员密码" autoComplete="current-password" disabled={loading} />
          </div>
          <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={loading}>
            {loading ? <Spinner size={18} /> : <ArrowRight size={18} aria-hidden="true" />}
            {loading ? '正在验证…' : '继续登录'}
          </button>
        </form>
        <div className="auth-security-note">
          <ShieldCheck size={15} aria-hidden="true" />
          <span>受 Argon2id、TOTP 双因素与登录限流保护</span>
        </div>
      </div>
    </AuthShell>
  );
}

export function SetupWizard({
  mode,
  onComplete,
}: {
  mode: 'fresh' | 'resume';
  onComplete: () => Promise<void> | void;
}) {
  const [step, setStep] = useState<'credentials' | 'mfa' | 'recovery'>('credentials');
  const [bootstrapToken, setBootstrapToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [bundle, setBundle] = useState<EnrollmentBundle | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);

  const submitCredentials = async (event: FormEvent) => {
    event.preventDefault();
    if (mode === 'fresh' && !bootstrapToken.trim()) {
      setError('请输入服务器 .env 中配置的 BOOTSTRAP_TOKEN');
      return;
    }
    if (!username.trim() || !password) {
      setError('请填写用户名和密码');
      return;
    }
    if (mode === 'fresh' && password !== confirm) {
      setError('两次输入的密码不一致');
      return;
    }
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
    if (mode === 'fresh' && (password.length < 12 || classes < 3)) {
      setError('密码需至少 12 个字符，并包含大小写字母、数字、特殊符号中的至少三类');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const data = mode === 'fresh'
        ? await api<EnrollmentBundle>('POST', '/api/setup', { body: { bootstrapToken: bootstrapToken.trim(), username: username.trim(), password } })
        : await api<EnrollmentBundle>('POST', '/api/setup/resume', { body: { username: username.trim(), password } });
      setBundle(data);
      setStep('mfa');
      setPassword('');
      setConfirm('');
      setTotpCode('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const submitMfa = async (event: FormEvent) => {
    event.preventDefault();
    if (!bundle) return;
    if (!/^\d{6}$/.test(totpCode)) {
      setError('请输入认证器生成的 6 位数字验证码');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const data = await api<{ recoveryCodes: string[] }>('POST', '/api/setup/confirm', { body: { enrollmentToken: bundle.enrollmentToken, code: totpCode } });
      setRecoveryCodes(data.recoveryCodes);
      setSaved(false);
      setStep('recovery');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const finish = async () => {
    setLoading(true);
    try {
      await onComplete();
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell>
      <div className="auth-card-inner setup-inner">
        <div className="setup-steps" aria-label="初始化步骤">
          <div className={`setup-step ${step === 'credentials' ? 'active' : 'done'}`}><span>{step === 'credentials' ? '1' : <Check size={13} />}</span>管理员账户</div>
          <i />
          <div className={`setup-step ${step === 'mfa' ? 'active' : step === 'recovery' ? 'done' : ''}`}><span>{step === 'recovery' ? <Check size={13} /> : '2'}</span>双因素认证</div>
          <i />
          <div className={`setup-step ${step === 'recovery' ? 'active' : ''}`}><span>3</span>恢复码</div>
        </div>

        {step === 'credentials' ? (
          <>
            <p className="auth-eyebrow">{mode === 'fresh' ? 'FIRST-RUN SETUP' : 'RESUME ENROLLMENT'}</p>
            <h2>{mode === 'fresh' ? '创建管理员账户' : '继续绑定双因素认证'}</h2>
            <p className="auth-lead">
              {mode === 'fresh'
                ? '这是首次启动。使用部署时生成的引导令牌完成管理员初始化，系统不会预设任何默认密码。'
                : '账户已创建但尚未完成 TOTP 绑定。验证密码后继续扫描二维码并绑定认证器。'}
            </p>
            {error ? <ErrorAlert>{error}</ErrorAlert> : null}
            <form onSubmit={submitCredentials} className="form-stack" noValidate>
              {mode === 'fresh' ? (
                <div className="field">
                  <label htmlFor="setup-bootstrap">初始化引导令牌</label>
                  <input
                    id="setup-bootstrap"
                    className="mono-input"
                    type="password"
                    value={bootstrapToken}
                    onChange={(e) => setBootstrapToken(e.target.value)}
                    placeholder="BOOTSTRAP_TOKEN"
                    autoComplete="off"
                    autoFocus
                    disabled={loading}
                    spellCheck={false}
                  />
                  <span className="field-help">位于服务器项目目录的 <code>.env</code> 文件中，仅首次初始化时有效。</span>
                </div>
              ) : null}
              <div className="field">
                <label htmlFor="setup-username">管理员用户名</label>
                <input
                  id="setup-username"
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin"
                  autoComplete="username"
                  autoFocus={mode === 'resume'}
                  disabled={loading || mode === 'resume'}
                  spellCheck={false}
                />
              </div>
              <div className="field">
                <label htmlFor="setup-password">管理员密码</label>
                <PasswordInput id="setup-password" value={password} onChange={setPassword} placeholder={mode === 'fresh' ? '至少 12 位强密码' : '输入已设置的密码'} autoComplete="new-password" disabled={loading} />
                {mode === 'fresh' ? <PasswordChecklist password={password} /> : null}
              </div>
              {mode === 'fresh' ? (
                <div className="field">
                  <label htmlFor="setup-confirm">确认密码</label>
                  <PasswordInput id="setup-confirm" value={confirm} onChange={setConfirm} placeholder="再次输入密码" autoComplete="new-password" disabled={loading} />
                </div>
              ) : null}
              <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={loading}>
                {loading ? <Spinner size={18} /> : <Sparkles size={18} aria-hidden="true" />}
                {loading ? '正在准备…' : '继续绑定认证器'}
              </button>
            </form>
          </>
        ) : null}

        {step === 'mfa' && bundle ? (
          <>
            <p className="auth-eyebrow">ENROLL AUTHENTICATOR</p>
            <h2>绑定双因素认证</h2>
            <p className="auth-lead">使用任意 TOTP 认证器（Google Authenticator、1Password、Bitwarden 等）扫描二维码，然后输入 6 位验证码完成绑定。</p>
            {error ? <ErrorAlert>{error}</ErrorAlert> : null}
            <div className="enroll-grid">
              <div className="qr-frame">
                <img src={bundle.qrDataUrl} alt="TOTP 双因素认证绑定二维码" width={190} height={190} />
                <span><QrCode size={13} aria-hidden="true" /> 扫描添加到认证器</span>
              </div>
              <div className="enroll-secret">
                <span className="field-help">无法扫码？手动输入密钥</span>
                <code className="secret-box">{bundle.secret}</code>
                <CopyButton text={bundle.secret} label="复制密钥" />
                <p>二维码与密钥仅在本次绑定会话中展示。绑定成功后，每次登录都需要动态验证码。</p>
              </div>
            </div>
            <form onSubmit={submitMfa} className="form-stack" noValidate>
              <div className="field">
                <label htmlFor="setup-code">认证器验证码</label>
                <input
                  id="setup-code"
                  className="otp-input"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  autoComplete="one-time-code"
                  autoFocus
                  disabled={loading}
                />
                <span className="field-help">验证码每 30 秒刷新。提交后将生成一次性恢复码。</span>
              </div>
              <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={loading}>
                {loading ? <Spinner size={18} /> : <ShieldCheck size={18} aria-hidden="true" />}
                {loading ? '正在验证…' : '验证并启用双因素认证'}
              </button>
            </form>
          </>
        ) : null}

        {step === 'recovery' ? (
          <>
            <div className="auth-icon-ring success"><ShieldCheck size={26} aria-hidden="true" /></div>
            <p className="auth-eyebrow">RECOVERY KIT</p>
            <h2>保存你的恢复码</h2>
            <p className="auth-lead">如果丢失认证器，每个恢复码可代替动态验证码登录一次。<strong>它们只显示这一次</strong>，请离线保存于安全位置。</p>
            <RecoveryCodes codes={recoveryCodes} />
            <div className="checkbox-row">
              <Checkbox id="saved-recovery-codes" checked={saved} onCheckedChange={(checked) => setSaved(checked === true)} />
              <label htmlFor="saved-recovery-codes">我已将恢复码保存在安全的位置，并理解丢失认证器和恢复码将导致无法登录。</label>
            </div>
            <button type="button" className="btn btn-primary btn-block btn-lg" disabled={!saved || loading} onClick={() => void finish()}>
              {loading ? <Spinner size={18} /> : <ArrowRight size={18} aria-hidden="true" />}
              {loading ? '正在进入…' : '完成初始化，进入控制台'}
            </button>
          </>
        ) : null}
      </div>
    </AuthShell>
  );
}
