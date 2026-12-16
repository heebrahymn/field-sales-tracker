import { supabase } from '@/lib/supabase';
import { visitService } from '@/services/visitService';
import { managementService, fetchAllPaginatedRows } from '@/services/managementService';

export type AiLocationVerdict = 'genuine_match' | 'needs_manual_check' | 'flagged_mismatch';
export type LocationAuditSelectionMethod = 'random_5pct' | 'pin_approval_check' | 'manual_check';
export type LocationAuditReviewStatus =
  | 'pending_review'
  | 'confirmed_genuine'
  | 'queried_salesperson'
  | 'rep_responded'
  | 'decommission_requested'
  | 'decommissioned'
  | 'reactivation_requested'
  | 'reactivated';
export type LocationLifecycleRequestType = 'none' | 'decommission' | 'reactivate';
export type LocationHqDecisionStatus = 'none' | 'pending' | 'approved' | 'rejected';

export interface ClientLocationAuditRecord {
  id: string;
  branchId: string;
  pinId: string | null;
  marketCode: string;
  selectionMethod: LocationAuditSelectionMethod;
  assignedRepId: string | null;
  assignedRepName: string | null;
  auditedBy: string | null;
  auditedByName: string | null;

  organisationName: string;
  branchName: string;
  branchOperatingStatus: string | null;
  submittedAddress: string;
  submittedCity: string | null;
  submittedLat: number;
  submittedLng: number;
  premisesPhotoUrl: string | null;

  resolvedPlaceName: string | null;
  resolvedAddress: string | null;
  resolvedLat: number | null;
  resolvedLng: number | null;
  reverseGeocodedAddress: string | null;
  distanceDiffM: number | null;

  aiVerdict: AiLocationVerdict;
  aiConfidenceScore: number | null;
  aiSummary: string;
  aiSignals: {
    companyListedOnMap?: boolean;
    addressAreaAligned?: boolean;
    countryMatched?: boolean;
    keyReason?: string;
  };
  providerMeta: {
    geocoder?: string;
    ai?: string;
    model?: string | null;
    photoRequired?: boolean;
    mapNote?: string | null;
    fallbackReason?: string | null;
  };

  reviewStatus: LocationAuditReviewStatus;
  salesHeadQuery: string | null;
  queriedBy: string | null;
  queriedByName: string | null;
  queriedAt: string | null;

  repResponseText: string | null;
  repProofPhotoUrl: string | null;
  repProofLat: number | null;
  repProofLng: number | null;
  repProofAccuracyM: number | null;
  repRespondedAt: string | null;

  lifecycleRequestType: LocationLifecycleRequestType;
  lifecycleRequestReason: string | null;
  lifecycleRequestedBy: string | null;
  lifecycleRequestedByName: string | null;
  lifecycleRequestedAt: string | null;

  hqDecisionStatus: LocationHqDecisionStatus;
  hqDecisionReason: string | null;
  hqDecidedBy: string | null;
  hqDecidedByName: string | null;
  hqDecidedAt: string | null;

  createdAt: string;
  updatedAt: string;
}

export function mapLocationAuditRow(
  row: any,
  profileNames: Record<string, string> = {}
): ClientLocationAuditRecord {
  const branchInfo = Array.isArray(row.branches) ? row.branches[0] : row.branches;

  return {
    id: row.id,
    branchId: row.branch_id,
    pinId: row.pin_id || null,
    marketCode: row.market_code,
    selectionMethod: (row.selection_method || 'manual_check') as LocationAuditSelectionMethod,
    assignedRepId: row.assigned_rep_id || null,
    assignedRepName: row.assigned_rep_id ? profileNames[row.assigned_rep_id] || null : null,
    auditedBy: row.audited_by || null,
    auditedByName: row.audited_by ? profileNames[row.audited_by] || null : null,

    organisationName: row.organisation_name || 'Client Organisation',
    branchName: row.branch_name || 'Client Location',
    branchOperatingStatus: branchInfo?.operating_status || null,
    submittedAddress: row.submitted_address || '',
    submittedCity: row.submitted_city || null,
    submittedLat: Number(row.submitted_lat),
    submittedLng: Number(row.submitted_lng),
    premisesPhotoUrl: row.premises_photo_url || null,

    resolvedPlaceName: row.resolved_place_name || null,
    resolvedAddress: row.resolved_address || null,
    resolvedLat: row.resolved_lat != null ? Number(row.resolved_lat) : null,
    resolvedLng: row.resolved_lng != null ? Number(row.resolved_lng) : null,
    reverseGeocodedAddress: row.reverse_geocoded_address || null,
    distanceDiffM: row.distance_diff_m != null ? Number(row.distance_diff_m) : null,

    aiVerdict: (row.ai_verdict || 'needs_manual_check') as AiLocationVerdict,
    aiConfidenceScore: row.ai_confidence_score != null ? Number(row.ai_confidence_score) : null,
    aiSummary: row.ai_summary || '',
    aiSignals: (row.ai_signals && typeof row.ai_signals === 'object' ? row.ai_signals : {}) as any,
    providerMeta: (row.provider_meta && typeof row.provider_meta === 'object' ? row.provider_meta : {}) as any,

    reviewStatus: (row.review_status || 'pending_review') as LocationAuditReviewStatus,
    salesHeadQuery: row.sales_head_query || null,
    queriedBy: row.queried_by || null,
    queriedByName: row.queried_by ? profileNames[row.queried_by] || null : null,
    queriedAt: row.queried_at || null,

    repResponseText: row.rep_response_text || null,
    repProofPhotoUrl: row.rep_proof_photo_url || null,
    repProofLat: row.rep_proof_lat != null ? Number(row.rep_proof_lat) : null,
    repProofLng: row.rep_proof_lng != null ? Number(row.rep_proof_lng) : null,
    repProofAccuracyM: row.rep_proof_accuracy_m != null ? Number(row.rep_proof_accuracy_m) : null,
    repRespondedAt: row.rep_responded_at || null,

    lifecycleRequestType: (row.lifecycle_request_type || 'none') as LocationLifecycleRequestType,
    lifecycleRequestReason: row.lifecycle_request_reason || null,
    lifecycleRequestedBy: row.lifecycle_requested_by || null,
    lifecycleRequestedByName: row.lifecycle_requested_by
      ? profileNames[row.lifecycle_requested_by] || null
      : null,
    lifecycleRequestedAt: row.lifecycle_requested_at || null,

    hqDecisionStatus: (row.hq_decision_status || 'none') as LocationHqDecisionStatus,
    hqDecisionReason: row.hq_decision_reason || null,
    hqDecidedBy: row.hq_decided_by || null,
    hqDecidedByName: row.hq_decided_by ? profileNames[row.hq_decided_by] || null : null,
    hqDecidedAt: row.hq_decided_at || null,

    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function resolveProfileNamesForAudits(rows: any[]): Promise<Record<string, string>> {
  const ids = Array.from(
    new Set(
      rows
        .flatMap((r) => [
          r.assigned_rep_id,
          r.audited_by,
          r.queried_by,
          r.lifecycle_requested_by,
          r.hq_decided_by,
        ])
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    )
  );

  if (ids.length === 0) return {};

  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('id, full_name')
      .in('id', ids);

    if (error || !Array.isArray(data)) return {};

    const map: Record<string, string> = {};
    for (const p of data) {
      if (p?.id && p?.full_name) {
        map[p.id] = p.full_name;
      }
    }
    return map;
  } catch {
    return {};
  }
}

export const locationAuditService = {
  /**
   * Loads AI Client Location Audits for Country Sales Head (market-scoped) or HQ Admin ('ALL').
   */
  async getLocationAudits(
    marketCode: string = 'ALL'
  ): Promise<{ data: ClientLocationAuditRecord[]; error: Error | null }> {
    try {
      const { data, error } = await fetchAllPaginatedRows(() => {
        let query = supabase
          .from('client_location_audits')
          .select('*, branches:branch_id (operating_status)');

        if (marketCode && marketCode !== 'ALL') {
          query = query.eq('market_code', marketCode);
        }

        return query.order('created_at', { ascending: false });
      });

      if (error) {
        return { data: [], error: new Error(error.message) };
      }

      const rows = Array.isArray(data) ? data : [];
      const profileNames = await resolveProfileNamesForAudits(rows);
      return {
        data: rows.map((r) => mapLocationAuditRow(r, profileNames)),
        error: null,
      };
    } catch (err: any) {
      return {
        data: [],
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Loads location verification queries assigned to the signed-in salesperson.
   */
  async getMyQueriedLocationAudits(): Promise<{
    data: ClientLocationAuditRecord[];
    error: Error | null;
  }> {
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        return { data: [], error: null };
      }

      const { data, error } = await supabase
        .from('client_location_audits')
        .select('*, branches:branch_id (operating_status)')
        .eq('assigned_rep_id', user.id)
        .not('sales_head_query', 'is', null)
        .order('updated_at', { ascending: false });

      if (error) {
        return { data: [], error: new Error(error.message) };
      }

      const rows = Array.isArray(data) ? data : [];
      const profileNames = await resolveProfileNamesForAudits(rows);
      return {
        data: rows.map((r) => mapLocationAuditRow(r, profileNames)),
        error: null,
      };
    } catch (err: any) {
      return {
        data: [],
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Triggers a server-side hybrid Google Maps + OpenAI location audit for a single branch/pin.
   * Premises photo is never required.
   */
  async runSingleAiLocationAudit(params: {
    branchId?: string;
    pinId?: string;
    auditId?: string;
    selectionMethod?: LocationAuditSelectionMethod;
    forceRefresh?: boolean;
  }): Promise<{ data: ClientLocationAuditRecord | null; error: Error | null }> {
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      if (!accessToken) {
        return {
          data: null,
          error: new Error('Your session has expired. Please sign in again.'),
        };
      }

      const resp = await fetch('/api/audit/location', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          action: 'audit_single',
          branchId: params.branchId,
          pinId: params.pinId,
          auditId: params.auditId,
          selectionMethod: params.selectionMethod || 'pin_approval_check',
          forceRefresh: Boolean(params.forceRefresh),
        }),
      });

      const contentType = resp.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        return {
          data: null,
          error: new Error('The AI location audit service could not be reached. Please try again.'),
        };
      }

      const json = await resp.json();
      if (!resp.ok || !json?.data) {
        return {
          data: null,
          error: new Error(json?.error || 'Failed to run AI location audit.'),
        };
      }

      const profileNames = await resolveProfileNamesForAudits([json.data]);
      return {
        data: mapLocationAuditRow(json.data, profileNames),
        error: null,
      };
    } catch (err: any) {
      return {
        data: null,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Samples 5% of un-audited registered active client locations in the market and runs AI audits.
   */
  async runWeekly5PercentLocationSample(marketCode?: string): Promise<{
    sampledCount: number;
    totalUnaudited: number;
    remainingUnaudited: number;
    data: ClientLocationAuditRecord[];
    error: Error | null;
  }> {
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      if (!accessToken) {
        return {
          sampledCount: 0,
          totalUnaudited: 0,
          remainingUnaudited: 0,
          data: [],
          error: new Error('Your session has expired. Please sign in again.'),
        };
      }

      const resp = await fetch('/api/audit/location', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          action: 'run_5pct_sample',
          marketCode,
        }),
      });

      const contentType = resp.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        return {
          sampledCount: 0,
          totalUnaudited: 0,
          remainingUnaudited: 0,
          data: [],
          error: new Error('The AI location sampling service could not be reached. Please try again.'),
        };
      }

      const json = await resp.json();
      if (!resp.ok) {
        return {
          sampledCount: 0,
          totalUnaudited: 0,
          remainingUnaudited: 0,
          data: [],
          error: new Error(json?.error || 'Failed to sample client locations for AI audit.'),
        };
      }

      const rows = Array.isArray(json.data) ? json.data : [];
      const profileNames = await resolveProfileNamesForAudits(rows);
      return {
        sampledCount: Number(json.sampledCount || rows.length || 0),
        totalUnaudited: Number(json.totalUnaudited || 0),
        remainingUnaudited: Number(json.remainingUnaudited || 0),
        data: rows.map((r: any) => mapLocationAuditRow(r, profileNames)),
        error: null,
      };
    } catch (err: any) {
      return {
        sampledCount: 0,
        totalUnaudited: 0,
        remainingUnaudited: 0,
        data: [],
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Country Sales Head marks an active audited site as verified genuine.
   */
  async markLocationGenuine(
    auditId: string,
    reason?: string
  ): Promise<{ success: boolean; error: Error | null }> {
    try {
      const { error } = await supabase.rpc('mark_location_audit_genuine', {
        p_audit_id: auditId,
        p_reason: reason?.trim() || 'Verified genuine location by Country Sales Head',
      });
      if (error) return { success: false, error: new Error(error.message) };
      return { success: true, error: null };
    } catch (err: any) {
      return {
        success: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Country Sales Head sends an in-app query to the assigned salesperson for proof/clarification.
   */
  async querySalespersonLocation(
    auditId: string,
    queryMessage: string,
    targetRepId?: string
  ): Promise<{ success: boolean; error: Error | null }> {
    if (!queryMessage.trim()) {
      return { success: false, error: new Error('Please enter a query message for the salesperson.') };
    }
    try {
      const { error } = await supabase.rpc('query_salesperson_location_audit', {
        p_audit_id: auditId,
        p_query_message: queryMessage.trim(),
        p_target_rep_id: targetRepId || null,
      });
      if (error) return { success: false, error: new Error(error.message) };
      return { success: true, error: null };
    } catch (err: any) {
      return {
        success: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Salesperson uploads a live camera proof photo and submits explanation + live GPS coordinates.
   */
  async submitSalespersonLocationProof(params: {
    auditId: string;
    userId: string;
    responseText: string;
    photoBlob: Blob;
    proofLat: number;
    proofLng: number;
    proofAccuracyM?: number | null;
  }): Promise<{ success: boolean; error: Error | null }> {
    try {
      if (!params.responseText.trim()) {
        return { success: false, error: new Error('Please explain the location verification details.') };
      }

      const { storagePath, error: uploadErr } = await visitService.uploadPremisesPhoto(
        params.userId,
        `location-audit_${params.auditId}`,
        params.photoBlob
      );

      if (uploadErr || !storagePath) {
        return {
          success: false,
          error: uploadErr || new Error('Could not upload your proof photograph. Please try again.'),
        };
      }

      const { error } = await supabase.rpc('submit_location_audit_proof', {
        p_audit_id: params.auditId,
        p_response_text: params.responseText.trim(),
        p_proof_photo_url: storagePath,
        p_proof_lat: params.proofLat,
        p_proof_lng: params.proofLng,
        p_proof_accuracy_m: params.proofAccuracyM ?? null,
      });

      if (error) return { success: false, error: new Error(error.message) };
      return { success: true, error: null };
    } catch (err: any) {
      return {
        success: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Country Sales Head requests HQ Admin to Decommission or Reactivate a client branch.
   */
  async requestBranchLifecycleChange(
    auditId: string,
    requestType: 'decommission' | 'reactivate',
    reason: string
  ): Promise<{ success: boolean; error: Error | null }> {
    if (!reason.trim()) {
      return {
        success: false,
        error: new Error('A mandatory reason is required to notify HQ Admin.'),
      };
    }
    try {
      const { error } = await supabase.rpc('request_branch_lifecycle_change', {
        p_audit_id: auditId,
        p_request_type: requestType,
        p_reason: reason.trim(),
      });
      if (error) return { success: false, error: new Error(error.message) };
      return { success: true, error: null };
    } catch (err: any) {
      return {
        success: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * HQ Admin approves or rejects a Country Sales Head's Decommission or Reactivation request.
   */
  async resolveBranchLifecycleRequest(
    auditId: string,
    decision: 'approved' | 'rejected',
    reason: string
  ): Promise<{ success: boolean; error: Error | null }> {
    if (!reason.trim()) {
      return {
        success: false,
        error: new Error('Mandatory HQ Admin rationale is required.'),
      };
    }
    try {
      const { error } = await supabase.rpc('resolve_branch_lifecycle_request', {
        p_audit_id: auditId,
        p_decision: decision,
        p_reason: reason.trim(),
      });
      if (error) return { success: false, error: new Error(error.message) };
      return { success: true, error: null };
    } catch (err: any) {
      return {
        success: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Creates a time-limited signed URL for any location audit proof or premises photo.
   */
  async getAuditPhotoSignedUrl(storagePath?: string | null): Promise<string | null> {
    if (!storagePath) return null;
    return managementService.getPremisesPhotoSignedUrl(storagePath);
  },
};
