import type { DnsVerificationResult } from './dns-verifier.js';

export interface SwitchLogRow {
  id: number;
  target_id: string;
  target_name: string;
  record_name: string;
  record_type: string;
  proxied: number;
  trigger: string;
  previous_value: string | null;
  desired_value: string;
  final_value: string | null;
  update_status: string;
  error_message: string | null;
  created_at: number;
  verify_status: string;
  verify_due_at: number | null;
  verified_at: number | null;
  verify_detail: string | null;
  bark_status: string | null;
  bark_error: string | null;
  updated_at: number;
}

export interface SwitchLogDto {
  id: number;
  targetId: string;
  targetName: string;
  recordName: string;
  recordType: string;
  proxied: boolean;
  trigger: string;
  previousValue: string | null;
  desiredValue: string;
  finalValue: string | null;
  updateStatus: string;
  errorMessage: string | null;
  createdAt: number;
  verifyStatus: string;
  verifyDueAt: number | null;
  verifiedAt: number | null;
  verifyDetail: DnsVerificationResult | null;
  barkStatus: string | null;
  barkError: string | null;
  updatedAt: number;
}

export function switchRowToDto(row: SwitchLogRow): SwitchLogDto {
  let verifyDetail: DnsVerificationResult | null = null;
  if (row.verify_detail) {
    try {
      verifyDetail = JSON.parse(row.verify_detail) as DnsVerificationResult;
    } catch {
      verifyDetail = null;
    }
  }
  return {
    id: row.id,
    targetId: row.target_id,
    targetName: row.target_name,
    recordName: row.record_name,
    recordType: row.record_type,
    proxied: row.proxied === 1,
    trigger: row.trigger,
    previousValue: row.previous_value,
    desiredValue: row.desired_value,
    finalValue: row.final_value,
    updateStatus: row.update_status,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    verifyStatus: row.verify_status,
    verifyDueAt: row.verify_due_at,
    verifiedAt: row.verified_at,
    verifyDetail,
    barkStatus: row.bark_status,
    barkError: row.bark_error,
    updatedAt: row.updated_at,
  };
}
