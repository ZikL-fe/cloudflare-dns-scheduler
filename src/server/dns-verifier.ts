import { normalizeRecordValue } from './targets.js';

type FetchLike = typeof fetch;

export interface DohResolver {
  name: string;
  endpoint: string;
  accept: string;
}

export interface ResolverCheck {
  resolver: string;
  endpoint: string;
  passed: boolean;
  observed: string[];
  error: string | null;
}

export interface DnsVerificationResult {
  passed: boolean;
  checkedAt: number;
  recordName: string;
  recordType: string;
  proxied: boolean;
  queryType: string;
  expected: string;
  resolvers: ResolverCheck[];
}

export interface DnsVerificationTarget {
  recordName: string;
  recordType: string;
  expectedValue: string;
  proxied: boolean;
}

/**
 * Public recursive resolvers offering a JSON DNS-over-HTTPS API.
 * Cloudflare returns application/dns-json, Google's endpoint returns application/json.
 */
export const DEFAULT_DOH_RESOLVERS: readonly DohResolver[] = [
  { name: 'Cloudflare 1.1.1.1', endpoint: 'https://cloudflare-dns.com/dns-query', accept: 'application/dns-json' },
  { name: 'Google Public DNS', endpoint: 'https://dns.google/resolve', accept: 'application/json' },
];

const DNS_TYPE_CODES: Record<string, number> = { A: 1, CNAME: 5, AAAA: 28 };

interface DohAnswer {
  name?: string;
  type?: number;
  TTL?: number;
  data?: string;
}

interface DohResponse {
  Status?: number;
  Answer?: DohAnswer[];
}

function normalizeObserved(type: string, data: string): string {
  try {
    return normalizeRecordValue(type, data);
  } catch {
    return data.trim().toLowerCase().replace(/\.$/, '');
  }
}

function safeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'DNS 查询请求超时';
    if (error.message && error.message.length <= 180) return `DNS 查询失败：${error.message}`;
  }
  return 'DNS 查询请求失败';
}

export class DnsVerifier {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly resolvers: readonly DohResolver[];

  constructor(options: { fetchImpl?: FetchLike; timeoutMs?: number; resolvers?: readonly DohResolver[] } = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.resolvers = options.resolvers ?? DEFAULT_DOH_RESOLVERS;
  }

  async verify(target: DnsVerificationTarget, checkedAt: number = Date.now()): Promise<DnsVerificationResult> {
    const expected = target.proxied
      ? target.expectedValue
      : (() => {
          try {
            return normalizeRecordValue(target.recordType, target.expectedValue);
          } catch {
            return target.expectedValue;
          }
        })();
    // Orange-cloud records are flattened by Cloudflare to edge A/AAAA answers, so only
    // public reachability can be tested there. Grey-cloud records must match the exact target value.
    const queryType = target.proxied ? (target.recordType === 'AAAA' ? 'AAAA' : 'A') : target.recordType;
    const checks = await Promise.all(this.resolvers.map((resolver) => this.checkResolver(resolver, target.recordName, queryType, expected, target.proxied)));
    return {
      passed: checks.length > 0 && checks.every((check) => check.passed),
      checkedAt,
      recordName: target.recordName,
      recordType: target.recordType,
      proxied: target.proxied,
      queryType,
      expected,
      resolvers: checks,
    };
  }

  private async checkResolver(resolver: DohResolver, recordName: string, queryType: string, expected: string, proxied: boolean): Promise<ResolverCheck> {
    const base: ResolverCheck = { resolver: resolver.name, endpoint: resolver.endpoint, passed: false, observed: [], error: null };
    try {
      const url = new URL(resolver.endpoint);
      url.searchParams.set('name', recordName);
      url.searchParams.set('type', queryType);
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: { Accept: resolver.accept, 'User-Agent': 'TempoDNS/1.1' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await response.text();
      let data: DohResponse | null = null;
      try {
        data = JSON.parse(text) as DohResponse;
      } catch {
        data = null;
      }
      if (!response.ok) {
        return { ...base, error: `DNS 查询返回 HTTP ${response.status}` };
      }
      if (!data || typeof data.Status !== 'number') {
        return { ...base, error: 'DNS 响应格式无效' };
      }
      if (data.Status !== 0) {
        return { ...base, error: `DNS 返回错误状态 ${data.Status}` };
      }
      const typeCode = DNS_TYPE_CODES[queryType];
      const rawValues = (Array.isArray(data.Answer) ? data.Answer : [])
        .filter((answer) => answer.type === typeCode && typeof answer.data === 'string')
        .map((answer) => answer.data as string);
      const observed = [...new Set(rawValues.map((value) => (proxied ? value.trim() : normalizeObserved(queryType, value))))];
      const passed = proxied ? observed.length > 0 : observed.includes(expected);
      return { ...base, passed, observed, error: observed.length === 0 ? '没有返回任何解析结果' : null };
    } catch (error) {
      return { ...base, error: safeError(error) };
    }
  }
}
