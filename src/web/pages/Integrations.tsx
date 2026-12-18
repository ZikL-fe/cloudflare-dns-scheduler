import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Cloud,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api, errorMessage } from '../api';
import { ConfirmDialog, ErrorAlert, Modal, PasswordInput, Spinner, useToast } from '../components/ui';
import { formatDateTime, relativeTime } from '../format';
import type { Integration, Navigate } from '../types';

function IntegrationModal({
  integration,
  csrf,
  onClose,
  onSaved,
}: {
  integration: Integration | null;
  csrf: string;
  onClose: () => void;
  onSaved: (message: string) => Promise<void> | void;
}) {
  const isEdit = integration !== null;
  const [name, setName] = useState(integration?.name ?? '');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    if (!name.trim()) return setError('请填写凭据名称');
    if (!isEdit && token.trim().length < 20) return setError('请输入有效的 Cloudflare API Token');
    setSaving(true);
    try {
      if (isEdit) {
        const body: { name: string; token?: string } = { name: name.trim() };
        if (token.trim()) body.token = token.trim();
        await api('PATCH', `/api/integrations/${integration.id}`, { body, csrf });
        await onSaved(token.trim() ? `已更新凭据「${name.trim()}」并轮换 API Token` : `已将凭据重命名为「${name.trim()}」`);
      } else {
        await api('POST', '/api/integrations', { body: { name: name.trim(), token: token.trim() }, csrf });
        await onSaved(`Cloudflare 凭据「${name.trim()}」已通过校验并加密保存`);
      }
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };

  return (
    <Modal
      title={isEdit ? '编辑 Cloudflare 凭据' : '添加 Cloudflare 凭据'}
      subtitle={isEdit ? '更改名称或轮换 API Token' : 'Token 会先通过 Cloudflare 实时校验，再加密保存'}
      onClose={onClose}
      busy={saving}
    >
      <form onSubmit={submit} noValidate className="form-stack">
        {error ? <ErrorAlert>{error}</ErrorAlert> : null}
        <div className="field">
          <label htmlFor="integration-name">凭据名称</label>
          <input id="integration-name" type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：生产环境 Cloudflare" maxLength={60} autoComplete="off" data-autofocus="true" disabled={saving} />
          <span className="field-help">用于在解析目标中识别这组凭据，不会发送给 Cloudflare。</span>
        </div>
        <div className="field">
          <label htmlFor="integration-token">{isEdit ? '新的 API Token（可选）' : 'Cloudflare API Token'}</label>
          <PasswordInput id="integration-token" value={token} onChange={setToken} placeholder={isEdit ? '留空则保持现有 Token 不变' : '粘贴仅含 Zone:Read 与 DNS:Edit 的 Token'} autoComplete="new-password" disabled={saving} />
          <span className="field-help">
            {isEdit ? '填写新 Token 会先在线验证，成功后原子替换旧 Token；旧 Token 不会保留。' : '权限最小化：Zone → Zone → Read，以及 Zone → DNS → Edit；Zone Resources 仅选择需要的域名。'}
          </span>
        </div>
        <div className="token-safety-note">
          <Lock size={16} aria-hidden="true" />
          <span>令牌使用 AES-256-GCM 与随机 IV 加密后存入 SQLite。保存后任何接口都不会再返回明文，仅显示末 4 位。</span>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? <Spinner size={17} /> : <ShieldCheck size={17} aria-hidden="true" />}
            {saving ? '正在向 Cloudflare 校验…' : isEdit ? '保存更改' : '校验并保存凭据'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function IntegrationsPage({
  csrf,
  navigate,
  refreshStatus,
}: {
  csrf: string;
  navigate: Navigate;
  refreshStatus: () => Promise<void>;
}) {
  const notify = useToast();
  const [items, setItems] = useState<Integration[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<Integration | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Integration | null>(null);
  const [busyDelete, setBusyDelete] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [now] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const data = await api<{ integrations: Integration[] }>('GET', '/api/integrations');
      setItems(data.integrations);
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const closeEditor = useCallback(() => setEditing(null), []);
  const cancelDelete = useCallback(() => setDeleting(null), []);

  useEffect(() => { void load(); }, [load]);

  const test = async (item: Integration) => {
    setTestingId(item.id);
    try {
      const data = await api<{ ok: boolean; zoneCount: number }>('POST', `/api/integrations/${item.id}/test`, { body: {}, csrf });
      const message = `连接正常，可访问 ${data.zoneCount} 个 Zone`;
      setTestResults((prev) => ({ ...prev, [item.id]: { ok: true, message } }));
      notify('success', message);
    } catch (err) {
      const message = errorMessage(err);
      setTestResults((prev) => ({ ...prev, [item.id]: { ok: false, message } }));
      notify('error', message);
    } finally {
      setTestingId(null);
    }
  };

  const tryDelete = (item: Integration) => {
    if (item.targetCount > 0) {
      notify('info', `凭据「${item.name}」正在被 ${item.targetCount} 个解析目标使用，请先移除或更换关联目标`);
      return;
    }
    setDeleting(item);
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setBusyDelete(true);
    try {
      await api('DELETE', `/api/integrations/${deleting.id}`, { body: {}, csrf });
      notify('success', `已删除凭据「${deleting.name}」`);
      setDeleting(null);
      await load();
      await refreshStatus();
    } catch (err) {
      notify('error', errorMessage(err));
    } finally {
      setBusyDelete(false);
    }
  };

  return (
    <div className="integrations-page">
      <div className="page-toolbar">
        <div>
          <p className="toolbar-kicker">CLOUDFLARE INTEGRATIONS</p>
          <h2>Cloudflare API 凭据</h2>
          <p>使用最小权限的 API Token 访问 Cloudflare。凭据加密保存，明文永不出库、不回显。</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setEditing('new')}><Plus size={17} aria-hidden="true" /> 添加凭据</button>
      </div>

      <section className="guide-panel panel">
        <div className="guide-item">
          <span className="guide-num">1</span>
          <div><strong>创建最小权限 Token</strong><p>Cloudflare Dashboard → My Profile → API Tokens → Create Custom Token。</p></div>
        </div>
        <div className="guide-item">
          <span className="guide-num">2</span>
          <div><strong>仅授予两项权限</strong><p><code>Zone · Zone · Read</code> 与 <code>Zone · DNS · Edit</code>，Zone Resources 限定到实际域名。</p></div>
        </div>
        <div className="guide-item">
          <span className="guide-num">3</span>
          <div><strong>粘贴、校验、开始调度</strong><p>TempoDNS 会立即验证 Token 有效性及 Zone 读取权限，成功后才写入数据库。</p></div>
        </div>
      </section>

      {loadError ? <ErrorAlert>{loadError}</ErrorAlert> : null}

      {loading ? (
        <div className="panel loading-panel"><Spinner size={22} /> 正在加载凭据…</div>
      ) : items.length === 0 ? (
        <section className="panel empty-state large">
          <div className="empty-orbit small" aria-hidden="true"><Cloud size={36} /></div>
          <h3>还没有 Cloudflare 凭据</h3>
          <p>添加一个 API Token 后，即可在 Web 页面中浏览可访问的 Zone 和 DNS 记录，并为它们配置定时切换规则。</p>
          <div className="empty-actions"><button type="button" className="btn btn-primary" onClick={() => setEditing('new')}><KeyRound size={17} aria-hidden="true" /> 添加第一个凭据</button></div>
        </section>
      ) : (
        <div className="integration-grid">
          {items.map((item) => {
            const result = testResults[item.id];
            const testing = testingId === item.id;
            return (
              <article key={item.id} className="panel integration-card">
                <header className="integration-head">
                  <div className="integration-icon"><Cloud size={23} aria-hidden="true" /></div>
                  <div className="integration-title">
                    <h3>{item.name}</h3>
                    <span className={`status-badge ${result ? (result.ok ? 'badge-success' : 'badge-danger') : 'badge-info'}`}><i aria-hidden="true" />{testing ? '测试中…' : result ? (result.ok ? '连接正常' : '连接失败') : '加密存储'}</span>
                  </div>
                  <div className="integration-actions">
                    <button type="button" className="icon-btn sm" onClick={() => setEditing(item)} aria-label={`编辑凭据 ${item.name}`}><Pencil size={16} aria-hidden="true" /></button>
                    <button type="button" className="icon-btn sm danger" onClick={() => tryDelete(item)} aria-label={`删除凭据 ${item.name}`}><Trash2 size={16} aria-hidden="true" /></button>
                  </div>
                </header>
                <div className="token-mask">
                  <Lock size={15} aria-hidden="true" />
                  <code>•••• •••• •••• {item.tokenLast4}</code>
                  <span>AES-256-GCM</span>
                </div>
                {result ? <div className={`test-result ${result.ok ? 'ok' : 'fail'}`}>{result.ok ? <CheckCircle2 size={15} aria-hidden="true" /> : null}<span>{result.message}</span></div> : null}
                <dl className="integration-stats">
                  <div><dt>关联目标</dt><dd>{item.targetCount} 个</dd></div>
                  <div><dt>更新于</dt><dd title={formatDateTime(item.updatedAt)}>{relativeTime(item.updatedAt, now)}</dd></div>
                  <div><dt>创建于</dt><dd>{formatDateTime(item.createdAt).split(' ')[0]}</dd></div>
                </dl>
                <footer className="integration-foot">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void test(item)} disabled={testing}>
                    {testing ? <Spinner size={15} /> : <RefreshCw size={15} aria-hidden="true" />} {testing ? '正在测试…' : '测试连接'}
                  </button>
                  {item.targetCount > 0 ? (
                    <button type="button" className="link-btn" onClick={() => navigate('/targets')}>查看关联目标 <span aria-hidden="true">→</span></button>
                  ) : <span className="muted small">尚未被任何目标使用</span>}
                </footer>
              </article>
            );
          })}
        </div>
      )}

      {editing !== null ? (
        <IntegrationModal
          integration={editing === 'new' ? null : editing}
          csrf={csrf}
          onClose={closeEditor}
          onSaved={async (message) => {
            setEditing(null);
            notify('success', message);
            await load();
            await refreshStatus();
          }}
        />
      ) : null}

      {deleting ? (
        <ConfirmDialog
          title="删除 Cloudflare 凭据"
          danger
          busy={busyDelete}
          confirmLabel="删除凭据"
          description={<><p>确定删除凭据 <strong>「{deleting.name}」</strong> 吗？</p><p>加密保存的 API Token 会从数据库中永久移除。此操作不会影响 Cloudflare 上的任何 DNS 记录或 Token 本身。</p></>}
          onCancel={cancelDelete}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}
    </div>
  );
}
