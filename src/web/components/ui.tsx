import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { toast } from 'sonner';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  LoaderCircle,
  X,
} from 'lucide-react';
import type { Notify } from '../types';
import { Button } from './ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Toaster } from './ui/sonner';
import { Switch } from './ui/switch';

// ---------- Toasts (shadcn/ui Sonner) ----------
const ToastContext = createContext<Notify>(() => undefined);
export const useToast = (): Notify => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const notify = useCallback<Notify>((type, message) => {
    const options = { duration: type === 'error' ? 6000 : 4200 };
    if (type === 'success') toast.success(message, options);
    else if (type === 'error') toast.error(message, options);
    else toast.info(message, options);
  }, []);

  return (
    <ToastContext.Provider value={notify}>
      {children}
      <Toaster closeButton position="bottom-right" containerAriaLabel="系统通知" />
    </ToastContext.Provider>
  );
}

// ---------- Brand ----------
export function BrandMark({ size = 40 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="brandGradient" x1="4" y1="4" x2="44" y2="44" gradientUnits="userSpaceOnUse">
          <stop stopColor="#5eead4" />
          <stop offset="1" stopColor="#38bdf8" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="44" height="44" rx="13" fill="#0c1b2a" stroke="rgba(94,234,212,0.35)" />
      <circle cx="24" cy="24" r="13" stroke="url(#brandGradient)" strokeWidth="2.4" opacity="0.95" />
      <path d="M24 14.5V24l6.3 4" stroke="url(#brandGradient)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24" cy="24" r="2.2" fill="#fbbf24" />
      <path d="M24 6.5v3M41.5 24h-3M24 41.5v-3M6.5 24h3" stroke="#5eead4" strokeWidth="2" strokeLinecap="round" opacity="0.7" />
    </svg>
  );
}

// ---------- Small controls ----------
export function Spinner({ size = 18, className = '' }: { size?: number; className?: string }) {
  return <LoaderCircle size={size} className={`spin ${className}`} aria-hidden="true" />;
}

/** Accessible on/off switch powered by the shadcn/ui Switch (Radix). */
export function Toggle({
  checked,
  onChange,
  disabled = false,
  label,
  id,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
  id?: string;
}) {
  return (
    <Switch
      id={id}
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={label}
    />
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/**
 * TempoDNS select field on top of the shadcn/ui Select (Radix). Radix renders
 * the trigger/listbox in a portal, so it also works inside the target editor
 * Dialog without clipping. An empty value displays the placeholder.
 */
export function SelectField({
  id,
  value,
  onChange,
  options,
  placeholder = '请选择',
  disabled = false,
  className = '',
  ariaLabel,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <Select value={value === '' ? undefined : value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} className={className} aria-label={ariaLabel}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function PasswordInput({
  id,
  value,
  onChange,
  placeholder,
  autoComplete = 'current-password',
  autoFocus = false,
  disabled = false,
  ariaDescribedBy,
  name,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoComplete?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  ariaDescribedBy?: string;
  name?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="input-with-action">
      <input
        id={id}
        name={name}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-describedby={ariaDescribedBy}
        spellCheck={false}
      />
      <button
        type="button"
        className="input-action"
        aria-label={visible ? '隐藏密码' : '显示密码'}
        aria-pressed={visible}
        onClick={() => setVisible((v) => !v)}
        tabIndex={0}
      >
        {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
      </button>
    </div>
  );
}

export function CopyButton({ text, label = '复制', className = '' }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Button type="button" variant="ghost" size="sm" className={className} onClick={() => void copy()} aria-label={copied ? '已复制' : label}>
      {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
      <span>{copied ? '已复制' : label}</span>
    </Button>
  );
}

// ---------- Modal (shadcn/ui Dialog) ----------
export function Modal({
  title,
  subtitle,
  onClose,
  children,
  wide = false,
  busy = false,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  busy?: boolean;
}) {
  // Keep callbacks in refs so parent polling/clock renders never restart Radix's
  // open-focus lifecycle or pull focus away from a field being edited.
  const onCloseRef = useRef(onClose);
  const busyRef = useRef(busy);
  // Capture the opener before Radix moves focus into the dialog. Radix normally
  // restores it on close; doing it on unmount as well covers parents that
  // remove the dialog immediately (for example after a successful save).
  const openerRef = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  onCloseRef.current = onClose;
  busyRef.current = busy;

  useEffect(() => () => {
    const opener = openerRef.current;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  }, []);

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busyRef.current) onCloseRef.current();
      }}
    >
      <DialogContent
        className={`modal-card ${wide ? 'modal-wide' : ''}`}
        showCloseButton={false}
        onEscapeKeyDown={(event) => {
          if (busyRef.current) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busyRef.current) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          // Prefer the editor's first field (or explicit autofocus target) over
          // the header close button. Radix still traps Tab and restores focus.
          const content = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>('.modal-content');
          if (!content) return;
          const target = content.querySelector<HTMLElement>('[data-autofocus="true"]:not([disabled])')
            ?? Array.from(content.querySelectorAll<HTMLElement>('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])'))
              .find((node) => node.offsetParent !== null);
          if (target) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
      >
        <header className="modal-head">
          <div>
            <DialogTitle>{title}</DialogTitle>
            {subtitle ? <DialogDescription>{subtitle}</DialogDescription> : null}
          </div>
          <DialogClose asChild>
            <button type="button" className="icon-btn" disabled={busy} aria-label="关闭对话框">
              <X size={20} aria-hidden="true" />
            </button>
          </DialogClose>
        </header>
        <div className="modal-content">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel = '确认',
  danger = false,
  busy = false,
  onCancel,
  onConfirm,
}: {
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal title={title} onClose={onCancel} busy={busy}>
      <div className="confirm-body">
        <div className={`confirm-icon ${danger ? 'danger' : ''}`}>
          <AlertTriangle size={22} aria-hidden="true" />
        </div>
        <div className="confirm-text">{description}</div>
      </div>
      <div className="modal-actions">
        <Button type="button" variant="secondary" onClick={onCancel} disabled={busy}>取消</Button>
        <Button type="button" variant={danger ? 'destructive' : 'default'} onClick={onConfirm} disabled={busy}>
          {busy ? <Spinner size={17} /> : null}
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

// ---------- Recovery codes ----------
export function RecoveryCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  const download = () => {
    const content = [
      'TempoDNS recovery codes',
      'Each code can be used once. Store them offline and separately from your password.',
      '',
      ...codes,
      '',
      `Generated: ${new Date().toISOString()}`,
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'tempodns-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="recovery-block">
      <div className="recovery-grid" aria-label="恢复码列表">
        {codes.map((code, index) => (
          <code key={`${code}-${index}`}>{code}</code>
        ))}
      </div>
      <div className="recovery-actions">
        <Button type="button" variant="secondary" size="sm" onClick={() => void copyAll()}>
          {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
          {copied ? '已复制全部' : '复制全部'}
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={download}>
          <Download size={15} aria-hidden="true" /> 下载 TXT
        </Button>
      </div>
    </div>
  );
}

export function ErrorAlert({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <div className="alert alert-error" role="alert" id={id}>
      <AlertCircle size={18} aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}

export function isStrongPassword(password: string): boolean {
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  return password.length >= 12 && classes >= 3;
}

export function PasswordChecklist({ password, ariaLabel = '密码要求' }: { password: string; ariaLabel?: string }) {
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  const items = [
    { ok: password.length >= 12, label: '至少 12 个字符' },
    { ok: classes >= 3, label: '包含大小写字母、数字、特殊符号中的至少三类' },
  ];
  return (
    <ul className="password-checks" aria-label={ariaLabel}>
      {items.map((item) => (
        <li key={item.label} className={item.ok ? 'ok' : ''}>
          {item.ok ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
          {item.label}
        </li>
      ))}
    </ul>
  );
}
