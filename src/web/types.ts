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
