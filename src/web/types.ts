export interface AuthStatus {
  initialized: boolean;
  enrollmentPending: boolean;
  authenticated: boolean;
  user: { username: string } | null;
  csrfToken: string | null;
}

export interface RuleDto {
  id: string;
  label: string;
  value: string;
  start: string;
  end: string;
  weekdays: number[];
  enabled: boolean;
  sortOrder: number;
}

export interface NextTransition {
  at: number;
  value: string;
  ruleId: string | null;
  ruleLabel: string | null;
}

export interface TargetStatus {
  id: string;
  name: string;
  integrationId: string;
  integrationName: string;
  zoneId: string;
  zoneName: string | null;
  recordId: string;
  recordName: string;
  recordType: string;
  timezone: string;
  defaultValue: string;
  ttl: number;
  proxied: boolean;
  enabled: boolean;
  lastValue: string | null;
  lastCheckedAt: number | null;
  lastAppliedAt: number | null;
  lastError: string | null;
  failureCount: number;
  createdAt: number;
  updatedAt: number;
  rules: RuleDto[];
  desired: { value: string; source: 'rule' | 'default'; ruleId: string | null; ruleLabel: string | null };
  inSync: boolean;
  state: 'synced' | 'pending' | 'error' | 'disabled';
  nextTransition: NextTransition | null;
}

export interface UpcomingTransition {
  targetId: string;
  targetName: string;
  recordName: string;
  at: number;
  value: string;
  ruleLabel: string | null;
}

export interface StatusResponse {
  serverTime: number;
  scheduler: {
    paused: boolean;
    running: boolean;
    intervalSeconds: number;
    driftCheckSeconds: number;
    lastTickAt: number | null;
    lastTickDurationMs: number;
    lastTickError: string | null;
  };
  stats: {
    totalTargets: number;
    enabledTargets: number;
    syncedTargets: number;
    errorTargets: number;
    updatesLast24h: number;
  };
  nextTransition: UpcomingTransition | null;
  targets: TargetStatus[];
}

export interface Integration {
  id: string;
  name: string;
  tokenLast4: string;
  targetCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  summary: string;
  metadata: Record<string, unknown> | null;
  ip: string | null;
}

export type Notify = (type: 'success' | 'error' | 'info', message: string) => void;
export type Navigate = (to: string) => void;

export interface EnrollmentBundle {
  enrollmentToken: string;
  secret: string;
  otpauthUri: string;
  qrDataUrl: string;
}

export type BarkLevel = 'active' | 'timeSensitive' | 'passive' | 'critical';

export interface BarkSettings {
  configured: boolean;
  enabled: boolean;
  serverUrl: string;
  deviceKeyLast4: string | null;
  group: string;
  level?: BarkLevel;
  successLevel: BarkLevel;
  failureLevel: BarkLevel;
  updatedAt: number | null;
}

export interface DnsResolverCheck {
  resolver: string;
  endpoint: string;
  passed: boolean;
  observed: string[];
  error: string | null;
}

export interface DnsVerificationDetail {
  passed: boolean;
  checkedAt: number;
  recordName: string;
  recordType: string;
  proxied: boolean;
  queryType: string;
  expected: string;
  resolvers: DnsResolverCheck[];
}

export interface SwitchLogEntry {
  id: number;
  targetId: string;
  targetName: string;
  recordName: string;
  recordType: string;
  proxied: boolean;
  trigger: 'schedule' | 'manual' | string;
  previousValue: string | null;
  desiredValue: string;
  finalValue: string | null;
  updateStatus: 'success' | 'failed' | string;
  errorMessage: string | null;
  createdAt: number;
  verifyStatus: 'pending' | 'passed' | 'failed' | 'skipped' | 'superseded' | string;
  verifyDueAt: number | null;
  verifiedAt: number | null;
  verifyDetail: DnsVerificationDetail | null;
  barkStatus: string | null;
  barkError: string | null;
  updatedAt: number;
}

export interface SwitchSummary {
  total: number;
  updateFailed: number;
  verifyFailed: number;
  verifyPending: number;
  verifyPassed: number;
}
