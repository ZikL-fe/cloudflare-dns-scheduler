import { describe, expect, it } from 'vitest';
import { DnsVerifier, type DohResolver } from '../src/server/dns-verifier.js';
import { normalizeBarkServerUrl } from '../src/server/bark.js';

const RESOLVERS: readonly DohResolver[] = [
  { name: 'Fake CF', endpoint: 'https://cf-dns.test/dns-query', accept: 'application/dns-json' },
  { name: 'Fake Google', endpoint: 'https://google-dns.test/resolve', accept: 'application/json' },
];

function fakeDoh(handler: (url: URL) => { answers?: Array<{ type: number; data: string }>; status?: number; httpStatus?: number; fail?: boolean }) {
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const result = handler(url);
    if (result.fail) throw new Error('socket hang up');
    const type = url.searchParams.get('type') === 'A' ? 1 : url.searchParams.get('type') === 'CNAME' ? 5 : 28;
    return new Response(JSON.stringify({ Status: result.status ?? 0, Answer: (result.answers ?? []).map((a) => ({ name: 'x.', type: a.type || type, TTL: 60, data: a.data })) }), { status: result.httpStatus ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

describe('DnsVerifier (post-switch verification)', () => {
  it('passes when every public resolver returns the expected IPv4 address', async () => {
    const verifier = new DnsVerifier({ fetchImpl: fakeDoh((url) => ({ answers: [{ type: 1, data: url.hostname.startsWith('cf') ? '198.51.100.20' : '198.51.100.20' }] })), resolvers: RESOLVERS });
    const result = await verifier.verify({ recordName: 'app.example.com', recordType: 'A', expectedValue: '198.51.100.20', proxied: false }, 1234);
    expect(result.passed).toBe(true);
    expect(result.checkedAt).toBe(1234);
    expect(result.queryType).toBe('A');
    expect(result.resolvers.every((r) => r.passed && r.observed.includes('198.51.100.20'))).toBe(true);
  });

  it('normalises IPv6 and CNAME answers before comparison', async () => {
    const v6 = new DnsVerifier({ fetchImpl: fakeDoh(() => ({ answers: [{ type: 28, data: '2001:db8::1' }] })), resolvers: RESOLVERS });
    const aaaa = await v6.verify({ recordName: 'v6.example.com', recordType: 'AAAA', expectedValue: '2001:0db8:0:0:0:0:0:1', proxied: false });
    expect(aaaa.expected).toBe('2001:db8::1');
    expect(aaaa.passed).toBe(true);

    const cname = new DnsVerifier({ fetchImpl: fakeDoh(() => ({ answers: [{ type: 5, data: 'origin-a.example.com.' }] })), resolvers: RESOLVERS });
    const result = await cname.verify({ recordName: 'www.example.com', recordType: 'CNAME', expectedValue: 'Origin-A.Example.COM', proxied: false });
    expect(result.expected).toBe('origin-a.example.com');
    expect(result.resolvers[0].observed).toEqual(['origin-a.example.com']);
    expect(result.passed).toBe(true);
  });

  it('fails when any resolver is stale, errored, times out-like or returns no answers', async () => {
    const stale = new DnsVerifier({
      fetchImpl: fakeDoh((url) => ({ answers: [{ type: 1, data: url.hostname.startsWith('cf') ? '203.0.113.10' : '198.51.100.20' }] })),
      resolvers: RESOLVERS,
    });
    let result = await stale.verify({ recordName: 'app.example.com', recordType: 'A', expectedValue: '198.51.100.20', proxied: false });
    expect(result.passed).toBe(false);
    expect(result.resolvers.map((r) => r.passed)).toEqual([false, true]);
    expect(result.resolvers[0].observed).toEqual(['203.0.113.10']);

    const broken = new DnsVerifier({ fetchImpl: fakeDoh((url) => (url.hostname.startsWith('google') ? { fail: true } : { answers: [{ type: 1, data: '198.51.100.20' }] })), resolvers: RESOLVERS });
    result = await broken.verify({ recordName: 'app.example.com', recordType: 'A', expectedValue: '198.51.100.20', proxied: false });
    expect(result.passed).toBe(false);
    expect(result.resolvers[1].error).toContain('DNS 查询失败');

    const empty = new DnsVerifier({ fetchImpl: fakeDoh(() => ({ answers: [] })), resolvers: RESOLVERS });
    result = await empty.verify({ recordName: 'app.example.com', recordType: 'A', expectedValue: '198.51.100.20', proxied: false });
    expect(result.passed).toBe(false);
    expect(result.resolvers[0].error).toBe('没有返回任何解析结果');
  });

  it('detects NXDOMAIN and HTTP errors as failures', async () => {
    const nx = new DnsVerifier({ fetchImpl: fakeDoh(() => ({ status: 3 })), resolvers: RESOLVERS });
    let result = await nx.verify({ recordName: 'missing.example.com', recordType: 'A', expectedValue: '198.51.100.20', proxied: false });
    expect(result.passed).toBe(false);
    expect(result.resolvers[0].error).toBe('DNS 返回错误状态 3');
    const httpErr = new DnsVerifier({ fetchImpl: fakeDoh(() => ({ httpStatus: 503 })), resolvers: RESOLVERS });
    result = await httpErr.verify({ recordName: 'app.example.com', recordType: 'A', expectedValue: '198.51.100.20', proxied: false });
    expect(result.passed).toBe(false);
    expect(result.resolvers[0].error).toBe('DNS 查询返回 HTTP 503');
  });

  it('for orange-cloud records only checks that public DNS resolves to an edge address', async () => {
    let queriedType = '';
    const verifier = new DnsVerifier({ fetchImpl: fakeDoh((url) => { queriedType = url.searchParams.get('type') ?? ''; return { answers: [{ type: 1, data: '104.16.0.1' }] }; }), resolvers: RESOLVERS });
    const result = await verifier.verify({ recordName: 'proxied.example.com', recordType: 'CNAME', expectedValue: 'origin-a.example.com', proxied: true });
    expect(queriedType).toBe('A');
    expect(result.queryType).toBe('A');
    expect(result.passed).toBe(true);
    expect(result.resolvers[0].observed).toEqual(['104.16.0.1']);
  });
});

describe('Bark server URL validation', () => {
  it('accepts public API and self-hosted base URLs with an optional path prefix', () => {
    expect(normalizeBarkServerUrl('https://api.day.app')).toBe('https://api.day.app');
    expect(normalizeBarkServerUrl(' https://bark.example.com/bark/ ')).toBe('https://bark.example.com/bark');
    expect(normalizeBarkServerUrl('https://bark.example.com:8443/prefix')).toBe('https://bark.example.com:8443/prefix');
  });

  it('rejects credentials, query strings, non-http schemes and local/private targets', () => {
    for (const bad of ['', 'not a url', 'ftp://api.day.app', 'https://user:pass@api.day.app', 'https://api.day.app/?x=1', 'https://api.day.app/#hash', 'http://localhost:8080', 'http://127.0.0.1:28620', 'http://10.0.0.5', 'http://169.254.169.254', 'http://192.168.1.10', 'http://[::1]:8080', 'http://service.internal']) {
      expect(() => normalizeBarkServerUrl(bad), bad).toThrow();
    }
  });
});
