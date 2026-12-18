export interface CloudflareRecord {
  id: string;
  zone_id: string;
  zone_name?: string;
  name: string;
  type: string;
  content: string;
  proxied: boolean;
  ttl: number;
  comment?: string | null;
  modified_on?: string;
}

export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
  plan?: { name?: string };
}

interface CfEnvelope<T> {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
  result_info?: { page?: number; total_pages?: number; count?: number; total_count?: number };
}

export class CloudflareError extends Error {
  readonly publicMessage: string;
  readonly statusCode: number;
  readonly cfCode: number | null;

  constructor(publicMessage: string, statusCode = 0, cfCode: number | null = null) {
    super(publicMessage);
    this.name = 'CloudflareError';
    this.publicMessage = publicMessage;
    this.statusCode = statusCode;
    this.cfCode = cfCode;
  }
}

export interface PatchRecordPayload {
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
}

type FetchLike = typeof fetch;

export class CloudflareClient {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: { fetchImpl?: FetchLike; baseUrl?: string; timeoutMs?: number } = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.baseUrl = (options.baseUrl ?? 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 12_000;
  }

  private async request<T>(token: string, method: string, path: string, body?: unknown): Promise<CfEnvelope<T>> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          'User-Agent': 'TempoDNS/1.0',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new CloudflareError('Cloudflare API 请求超时，请检查服务器网络后重试', 0, null);
      }
      throw new CloudflareError('无法连接 Cloudflare API，请检查服务器网络后重试', 0, null);
    }

    const text = await response.text();
    let data: CfEnvelope<T> | null = null;
    try {
      data = JSON.parse(text) as CfEnvelope<T>;
    } catch {
      data = null;
    }

    if (!response.ok || !data || data.success !== true) {
      const first = data?.errors?.[0];
      const cfCode = first?.code ?? null;
      let message: string;
      if (response.status === 401 || cfCode === 10000 || cfCode === 9109) {
        message = 'Cloudflare API Token 无效或已过期';
      } else if (response.status === 403 || cfCode === 10000) {
        message = 'Cloudflare API Token 权限不足，需要 Zone:Read 与 DNS:Edit';
      } else if (response.status === 404) {
        message = 'Cloudflare 上未找到对应的 Zone 或 DNS 记录，请检查 ID 与 Token 权限';
      } else if (response.status === 429) {
        message = 'Cloudflare API 请求过于频繁，请稍后重试';
      } else if (first?.message) {
        message = `Cloudflare API 错误：${String(first.message).slice(0, 240)}`;
      } else {
        message = `Cloudflare API 请求失败（HTTP ${response.status}）`;
      }
      throw new CloudflareError(message, response.status, cfCode);
    }
    return data;
  }

  async verifyToken(token: string): Promise<{ id?: string; status: string }> {
    const data = await this.request<{ id?: string; status: string }>(token, 'GET', '/user/tokens/verify');
    if (!data.result || data.result.status !== 'active') {
      throw new CloudflareError('Cloudflare API Token 未处于 active 状态', 401, null);
    }
    return data.result;
  }

  async listZones(token: string): Promise<CloudflareZone[]> {
    const zones: CloudflareZone[] = [];
    for (let page = 1; page <= 10; page++) {
      const data = await this.request<CloudflareZone[]>(token, 'GET', `/zones?per_page=50&page=${page}&status=active`);
      const batch = data.result ?? [];
      zones.push(...batch);
      const totalPages = data.result_info?.total_pages ?? 1;
      if (page >= totalPages || batch.length === 0) break;
    }
    return zones.map((z) => ({ id: z.id, name: z.name, status: z.status, plan: z.plan }));
  }

  async listRecords(token: string, zoneId: string): Promise<CloudflareRecord[]> {
    const records: CloudflareRecord[] = [];
    for (let page = 1; page <= 10; page++) {
      const data = await this.request<CloudflareRecord[]>(
        token,
        'GET',
        `/zones/${zoneId}/dns_records?per_page=100&page=${page}`,
      );
      const batch = data.result ?? [];
      records.push(...batch);
      const totalPages = data.result_info?.total_pages ?? 1;
      if (page >= totalPages || batch.length === 0) break;
    }
    return records.map((r) => ({
      id: r.id,
      zone_id: r.zone_id,
      zone_name: r.zone_name,
      name: r.name,
      type: r.type,
      content: r.content,
      proxied: r.proxied,
      ttl: r.ttl,
      proxiable: (r as CloudflareRecord & { proxiable?: boolean }).proxiable,
    }));
  }

  async getRecord(token: string, zoneId: string, recordId: string): Promise<CloudflareRecord> {
    const data = await this.request<CloudflareRecord>(
      token,
      'GET',
      `/zones/${zoneId}/dns_records/${recordId}`,
    );
    if (!data.result) throw new CloudflareError('Cloudflare 返回了空的记录数据', 502, null);
    return data.result;
  }

  async patchRecord(
    token: string,
    zoneId: string,
    recordId: string,
    payload: PatchRecordPayload,
  ): Promise<CloudflareRecord> {
    const data = await this.request<CloudflareRecord>(
      token,
      'PATCH',
      `/zones/${zoneId}/dns_records/${recordId}`,
      payload,
    );
    if (!data.result) throw new CloudflareError('Cloudflare 返回了空的更新结果', 502, null);
    return data.result;
  }
}
