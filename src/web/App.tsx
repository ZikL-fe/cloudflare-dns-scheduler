import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeftRight,
  Globe2,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Pause,
  Play,
  ScrollText,
  Settings,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api, errorMessage, setUnauthorizedHandler } from './api';
import { BrandMark, Spinner, ToastProvider, useToast } from './components/ui';
import { formatTime, formatTimeWithSeconds } from './format';
import { LoginScreen, SetupWizard } from './pages/AuthScreens';
import { Dashboard } from './pages/Dashboard';
import { TargetsPage } from './pages/Targets';
import { IntegrationsPage } from './pages/Integrations';
import { ActivityPage } from './pages/Activity';
import { SwitchesPage } from './pages/Switches';
import { SettingsPage } from './pages/Settings';
import type { AuthStatus, Navigate, StatusResponse } from './types';

const NAV = [
  { path: '/', label: '运行总览', icon: LayoutDashboard, title: '运行总览', subtitle: '实时掌握每个解析目标的当前状态、同步健康度与下一次切换。' },
  { path: '/targets', label: '解析目标', icon: Globe2, title: '解析目标', subtitle: '为 Cloudflare DNS 记录编排按时区与星期重复的分时切换策略。' },
  { path: '/integrations', label: 'Cloudflare 凭据', icon: KeyRound, title: 'Cloudflare 凭据', subtitle: '安全管理加密存储的 Cloudflare API Token，并测试连通性。' },
  { path: '/switches', label: '切换日志', icon: ArrowLeftRight, title: '切换日志', subtitle: '查看每次 DNS 切换记录、60 秒后的公网解析验证结果与 Bark 通知状态。' },
  { path: '/activity', label: '操作审计', icon: ScrollText, title: '操作审计', subtitle: '查看登录、配置变更与每一次 DNS 写入的完整审计轨迹。' },
  { path: '/settings', label: '安全设置', icon: Settings, title: '安全设置', subtitle: '管理管理员密码、恢复码、Bark 通知，并确认纵深安全基线。' },
];

function metaFor(path: string) {
  return NAV.find((item) => item.path === path) ?? NAV[0];
}

/**
 * Isolated one-second clock. Keeping this ticker in its own leaf component prevents the
 * entire authenticated application (including open editor forms) from re-rendering every second.
 */
function TopbarClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => { if (document.visibilityState !== 'hidden') setNow(Date.now()); };
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);
  return (
    <div className="topbar-clock" title="浏览器本地时间">
      <strong>{formatTimeWithSeconds(new Date(now))}</strong>
      <span>{formatTime(now)} · 本地</span>
    </div>
  );
}

function Sidebar({
  route,
  navigate,
  username,
  open,
  onClose,
  onLogout,
  loggingOut,
}: {
  route: string;
  navigate: Navigate;
  username: string;
  open: boolean;
  onClose: () => void;
  onLogout: () => void;
  loggingOut: boolean;
}) {
  return (
    <>
      <aside className={`sidebar ${open ? 'is-open' : ''}`} aria-label="主导航">
        <div className="sidebar-brand">
          <BrandMark size={40} />
          <div>
            <strong>TempoDNS</strong>
            <span>DNS CONTROL PLANE</span>
          </div>
          <button type="button" className="icon-btn sidebar-close" onClick={onClose} aria-label="关闭导航菜单"><X size={20} aria-hidden="true" /></button>
        </div>
        <div className="sidebar-kicker">工作台</div>
        <nav className="sidebar-nav">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = route === item.path;
            return (
              <a
                key={item.path}
                href={item.path}
                className={`nav-item ${active ? 'active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  navigate(item.path);
                }}
              >
                <Icon size={19} aria-hidden="true" />
                <span>{item.label}</span>
                {active ? <i className="nav-active-dot" aria-hidden="true" /> : null}
              </a>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-trust">
            <div className="trust-icon"><ShieldCheck size={18} aria-hidden="true" /></div>
            <div><strong>安全会话已启用</strong><span>TOTP · HttpOnly · SameSite=Strict</span></div>
          </div>
          <div className="user-card">
            <div className="user-avatar" aria-hidden="true">{username.slice(0, 1).toUpperCase()}</div>
            <div className="user-meta"><strong>{username}</strong><span>系统管理员</span></div>
            <button type="button" className="icon-btn logout-btn" onClick={onLogout} disabled={loggingOut} aria-label="退出登录" title="退出登录">
              {loggingOut ? <Spinner size={17} /> : <LogOut size={18} aria-hidden="true" />}
            </button>
          </div>
        </div>
      </aside>
      {open ? <div className="sidebar-backdrop" onClick={onClose} aria-hidden="true" /> : null}
    </>
  );
}

function AppInner() {
  const notify = useToast();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState('');
  const [route, setRoute] = useState(() => window.location.pathname || '/');
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [statusError, setStatusError] = useState('');
  const [mobileOpen, setMobileOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [togglingScheduler, setTogglingScheduler] = useState(false);
  const routeRef = useRef(route);
  routeRef.current = route;

  const refreshAuth = useCallback(async () => {
    const data = await api<AuthStatus>('GET', '/api/auth/status');
    setAuth(data);
    setBootError('');
    return data;
  }, []);

  const boot = useCallback(async () => {
    setBooting(true);
    setBootError('');
    try {
      await refreshAuth();
    } catch (err) {
      setBootError(errorMessage(err));
    } finally {
      setBooting(false);
    }
  }, [refreshAuth]);

  useEffect(() => { void boot(); }, [boot]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setStatus(null);
      setStatusError('');
      setAuth((prev) => (prev ? { ...prev, authenticated: false, user: null, csrfToken: null } : prev));
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const navigate = useCallback<Navigate>((to) => {
    if (to !== window.location.pathname) window.history.pushState({}, '', to);
    setRoute(to);
    setMobileOpen(false);
    window.scrollTo({ top: 0, behavior: 'auto' });
    window.setTimeout(() => document.getElementById('main-content')?.focus({ preventScroll: true }), 0);
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const loadStatus = useCallback(async () => {
    const data = await api<StatusResponse>('GET', '/api/status');
    setStatus(data);
    setStatusError('');
    return data;
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      await loadStatus();
    } catch (err) {
      if ((err as { status?: number }).status !== 401) setStatusError(errorMessage(err));
    }
  }, [loadStatus]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    let cancelled = false;
    const tick = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const data = await api<StatusResponse>('GET', '/api/status');
        if (!cancelled) {
          setStatus(data);
          setStatusError('');
        }
      } catch (err) {
        if (!cancelled && (err as { status?: number }).status !== 401) setStatusError(errorMessage(err));
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 7000);
    const onVisible = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [auth?.authenticated]);

  const handleAuthenticated = useCallback(async () => {
    try {
      await refreshAuth();
    } catch {
      /* polling will recover; the session cookie is already set */
    }
    window.history.replaceState({}, '', '/');
    setRoute('/');
  }, [refreshAuth]);

  const handleEnrollmentPending = useCallback(async () => {
    try { await refreshAuth(); } catch { /* ignore */ }
  }, [refreshAuth]);

  const handleLoggedOut = useCallback(() => {
    setAuth((prev) => (prev ? { ...prev, authenticated: false, user: null, csrfToken: null } : prev));
    setStatus(null);
    setStatusError('');
    window.history.replaceState({}, '', '/login');
    setRoute('/login');
  }, []);

  const logout = useCallback(async () => {
    if (!auth?.csrfToken) return;
    setLoggingOut(true);
    try {
      await api('POST', '/api/auth/logout', { body: {}, csrf: auth.csrfToken });
    } catch {
      /* clear local state even if the session already expired */
    } finally {
      setLoggingOut(false);
      handleLoggedOut();
      notify('info', '已安全退出登录');
    }
  }, [auth?.csrfToken, handleLoggedOut, notify]);

  const toggleScheduler = useCallback(async (paused: boolean) => {
    if (!auth?.csrfToken) return;
    setTogglingScheduler(true);
    try {
      await api('POST', '/api/scheduler', { body: { paused }, csrf: auth.csrfToken });
      notify(paused ? 'info' : 'success', paused ? '自动调度已暂停，Cloudflare 记录将保持不变' : '自动调度已恢复');
      await refreshStatus();
    } catch (err) {
      notify('error', errorMessage(err));
    } finally {
      setTogglingScheduler(false);
    }
  }, [auth?.csrfToken, notify, refreshStatus]);

  if (booting) {
    return (
      <div className="boot-screen" role="status">
        <BrandMark size={54} />
        <div className="boot-word">TempoDNS</div>
        <div className="boot-bar"><span /></div>
        <p>正在建立安全连接…</p>
      </div>
    );
  }

  if (bootError || !auth) {
    return (
      <div className="boot-screen error" role="alert">
        <BrandMark size={50} />
        <h1>暂时无法连接 TempoDNS 服务</h1>
        <p>{bootError || '服务未响应，请稍后重试。'}</p>
        <button type="button" className="btn btn-primary" onClick={() => void boot()}>重新加载</button>
      </div>
    );
  }

  if (!auth.initialized) {
    return <SetupWizard mode="fresh" onComplete={handleAuthenticated} />;
  }
  if (auth.enrollmentPending) {
    return <SetupWizard mode="resume" onComplete={handleAuthenticated} />;
  }
  if (!auth.authenticated || !auth.user || !auth.csrfToken) {
    return <LoginScreen onAuthenticated={handleAuthenticated} onEnrollmentPending={handleEnrollmentPending} />;
  }

  const csrf = auth.csrfToken;
  const activeRoute = NAV.some((item) => item.path === route) ? route : '/';
  const meta = metaFor(activeRoute);

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">跳到主要内容</a>
      <Sidebar route={activeRoute} navigate={navigate} username={auth.user.username} open={mobileOpen} onClose={() => setMobileOpen(false)} onLogout={() => void logout()} loggingOut={loggingOut} />
      <div className="app-main">
        <header className="topbar">
          <div className="topbar-left">
            <button type="button" className="icon-btn mobile-menu-btn" onClick={() => setMobileOpen(true)} aria-label="打开导航菜单"><Menu size={21} aria-hidden="true" /></button>
            <div>
              <div className="topbar-crumb"><span>TempoDNS</span><i aria-hidden="true">/</i><span>{meta.label}</span></div>
              <h1>{meta.title}</h1>
              <p>{meta.subtitle}</p>
            </div>
          </div>
          <div className="topbar-right">
            {status ? (
              <>
                <div className={`scheduler-status ${status.scheduler.paused ? 'paused' : 'running'}`}>
                  <i aria-hidden="true" />
                  <div><strong>{status.scheduler.paused ? '自动调度已暂停' : '自动调度运行中'}</strong><span>{status.scheduler.paused ? '不会自动写入 Cloudflare' : `每 ${status.scheduler.intervalSeconds} 秒对账 · 漂移检查 ${Math.round(status.scheduler.driftCheckSeconds / 60)} 分钟`}</span></div>
                </div>
                <button type="button" className="btn btn-secondary btn-sm topbar-control" onClick={() => void toggleScheduler(!status.scheduler.paused)} disabled={togglingScheduler}>
                  {togglingScheduler ? <Spinner size={15} /> : status.scheduler.paused ? <Play size={15} aria-hidden="true" /> : <Pause size={15} aria-hidden="true" />}
                  <span>{status.scheduler.paused ? '恢复调度' : '暂停调度'}</span>
                </button>
              </>
            ) : (
              <div className="scheduler-status connecting"><i aria-hidden="true" /><div><strong>正在连接调度器…</strong><span>读取运行状态</span></div></div>
            )}
            <TopbarClock />
          </div>
        </header>
        <main id="main-content" tabIndex={-1} className="page-main">
          {statusError ? <div className="banner banner-danger status-error" role="alert"><div className="banner-text"><strong>状态刷新失败</strong><span>{statusError}。正在自动重试…</span></div></div> : null}
          {!status ? (
            <div className="panel loading-page"><Spinner size={24} /><div><strong>正在读取调度状态…</strong><span>正在与服务端建立受保护的通信</span></div></div>
          ) : activeRoute === '/' ? (
            <Dashboard status={status} navigate={navigate} onToggleScheduler={toggleScheduler} togglingScheduler={togglingScheduler} />
          ) : activeRoute === '/targets' ? (
            <TargetsPage status={status} csrf={csrf} refreshStatus={refreshStatus} navigate={navigate} />
          ) : activeRoute === '/integrations' ? (
            <IntegrationsPage csrf={csrf} navigate={navigate} refreshStatus={refreshStatus} />
          ) : activeRoute === '/switches' ? (
            <SwitchesPage csrf={csrf} navigate={navigate} />
          ) : activeRoute === '/activity' ? (
            <ActivityPage csrf={csrf} />
          ) : activeRoute === '/settings' ? (
            <SettingsPage user={auth.user} csrf={csrf} onLoggedOut={handleLoggedOut} />
          ) : null}
        </main>
        <footer className="app-footer"><span>TempoDNS v1.1.0</span><span>时间驱动 · 最小权限 · 全链路审计</span></footer>
      </div>
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <AppInner />
    </ToastProvider>
  );
}
