export const BADGE_COUNTS_CHANGED_EVENT = 'carbon:badge-counts-changed';

export interface AuditActionStatusLike {
  callStatus?: string | null;
  meetingConfirmed?: boolean | null;
  disputeStatus?: string | null;
}

export interface LocationAuditActionStatusLike {
  reviewStatus?: string | null;
  hqDecisionStatus?: string | null;
}

/**
 * Legacy helper retained for compatibility with historical call-audit tests.
 */
export function isClientAuditActionRequired(record: AuditActionStatusLike): boolean {
  if (record.callStatus === 'pending_call') return true;
  if (record.disputeStatus === 'under_investigation') return true;
  if (
    record.callStatus === 'connected' &&
    record.meetingConfirmed === false &&
    record.disputeStatus !== 'resolved_cleared' &&
    record.disputeStatus !== 'resolved_violation'
  ) {
    return true;
  }
  return false;
}

/**
 * Shared predicate for Country Sales Head AI Location Audits badges:
 * counts locations awaiting Sales Head triage (`pending_review`) or
 * where a salesperson has submitted proof (`rep_responded`).
 */
export function isLocationAuditActionRequired(record: LocationAuditActionStatusLike): boolean {
  return record.reviewStatus === 'pending_review' || record.reviewStatus === 'rep_responded';
}

/**
 * Broadcasts that a managerial review, visit, or queue refresh occurred so
 * navigation badges across DesktopSidebar, SalesHeadDashboardPreview, and
 * NotificationsMenu stay synchronized.
 */
export function emitBadgeCountsChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(BADGE_COUNTS_CHANGED_EVENT));
  }
}
