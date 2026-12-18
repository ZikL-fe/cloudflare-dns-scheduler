export interface AppConfig {
  env: 'production' | 'development' | 'test';
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  masterKey: Buffer;
  bootstrapToken: string;
  cookieSecure: boolean;
  trustProxy: boolean;
  sessionTtlMs: number;
  sessionIdleMs: number;
  schedulerIntervalMs: number;
  driftCheckMs: number;
  cfApiBase: string;
  cfTimeoutMs: number;
  dnsVerifyDelayMs: number;
  barkTimeoutMs: number;
  publicOrigin: string | null;
  logLevel: string;
  staticDir: string | null;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`配置项 ${key} 必须是 ${min} 到 ${max} 之间的数字`);
  }
  return parsed;
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (['true', '1', 'yes'].includes(raw.toLowerCase())) return true;
  if (['false', '0', 'no'].includes(raw.toLowerCase())) return false;
  throw new Error(`配置项 ${key} 必须是 true 或 false`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawKey = (env.MASTER_ENCRYPTION_KEY ?? '').trim();
  if (!rawKey) {
    throw new Error('缺少 MASTER_ENCRYPTION_KEY。请生成 32 字节随机密钥：openssl rand -base64 32');
  }
  let masterKey: Buffer;
  try {
    masterKey = Buffer.from(rawKey, 'base64');
  } catch {
    throw new Error('MASTER_ENCRYPTION_KEY 不是有效的 Base64 字符串');
  }
  if (masterKey.length !== 32) {
    throw new Error('MASTER_ENCRYPTION_KEY 解码后必须正好是 32 字节');
  }

  const bootstrapToken = (env.BOOTSTRAP_TOKEN ?? '').trim();
  if (bootstrapToken.length < 24) {
    throw new Error('BOOTSTRAP_TOKEN 至少需要 24 个字符，建议使用 openssl rand -base64 32 生成');
  }

  const nodeEnv = env.NODE_ENV === 'test' || env.APP_ENV === 'test'
    ? 'test'
    : env.NODE_ENV === 'development' || env.APP_ENV === 'development'
      ? 'development'
      : 'production';

  const dataDir = env.DATA_DIR?.trim() || './data';
  const isProd = nodeEnv === 'production';
  const cookieSecure = bool(env, 'COOKIE_SECURE', isProd);
  const trustProxy = bool(env, 'TRUST_PROXY', isProd);

  let publicOrigin: string | null = null;
  if (env.PUBLIC_ORIGIN?.trim()) {
    let url: URL;
    try {
      url = new URL(env.PUBLIC_ORIGIN.trim());
    } catch {
      throw new Error('PUBLIC_ORIGIN 必须是合法的 URL，例如 https://cfdns.zikl.dev');
    }
    if (isProd && url.protocol !== 'https:') {
      throw new Error('生产环境的 PUBLIC_ORIGIN 必须使用 https');
    }
    publicOrigin = url.origin;
  }
  if (isProd && !cookieSecure) {
    throw new Error('生产环境必须启用 COOKIE_SECURE=true，通过 HTTPS 访问控制台');
  }

  return {
    env: nodeEnv,
    host: env.HOST?.trim() || '0.0.0.0',
    port: num(env, 'PORT', 8080, 1, 65535),
    dataDir,
    dbPath: env.DB_PATH?.trim() || `${dataDir}/tempo.sqlite`,
    masterKey,
    bootstrapToken,
    cookieSecure,
    trustProxy,
    sessionTtlMs: num(env, 'SESSION_TTL_HOURS', 12, 1, 168) * 3_600_000,
    sessionIdleMs: num(env, 'SESSION_IDLE_MINUTES', 30, 5, 1440) * 60_000,
    schedulerIntervalMs: num(env, 'SCHEDULER_INTERVAL_SECONDS', 20, 5, 3600) * 1000,
    driftCheckMs: num(env, 'DRIFT_CHECK_SECONDS', 300, 30, 86400) * 1000,
    cfApiBase: (env.CF_API_BASE?.trim() || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, ''),
    cfTimeoutMs: num(env, 'CF_API_TIMEOUT_MS', 12000, 1000, 60000),
    dnsVerifyDelayMs: num(env, 'DNS_VERIFY_DELAY_SECONDS', 60, 1, 3600) * 1000,
    barkTimeoutMs: num(env, 'BARK_TIMEOUT_MS', 8000, 1000, 60000),
    publicOrigin,
    logLevel: env.LOG_LEVEL?.trim() || (nodeEnv === 'test' ? 'silent' : 'info'),
    staticDir: null,
  };
}
