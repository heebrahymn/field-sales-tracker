import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { TablePagination } from '@/components/ui/table-pagination';
import { PhotoLightboxModal, LightboxPhoto } from '@/components/ui/photo-lightbox-modal';
import { useAuth } from '@/context/AuthContext';
import { managementService } from '@/services/managementService';
import { calculateHaversineDistanceMeters } from '@/services/visitService';
import {
  locationAuditService,
  ClientLocationAuditRecord,
  AiLocationVerdict,
} from '@/services/locationAuditService';
import { formatMarketTime, getMarketWorkDate } from '@/services/attendanceService';
import { emitBadgeCountsChanged, isLocationAuditActionRequired } from '@/utils/badgeSync';
import { formatUserFriendlyError } from '@/utils/errorMessages';
import {
  MapPin,
  Search,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  AlertOctagon,
  ShieldCheck,
  RefreshCw,
  Loader2,
  X,
  MessageSquarePlus,
  Ban,
  RotateCcw,
  Camera,
  Eye,
  Compass,
  Clock,
  Navigation,
} from 'lucide-react';

function formatCoordPair(lat: number, lng: number): string {
  const latHem = lat >= 0 ? 'N' : 'S';
  const lngHem = lng >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(5)}° ${latHem}, ${Math.abs(lng).toFixed(5)}° ${lngHem}`;
}

export function formatAuditDistance(distanceM: number | null): string {
  if (distanceM === null || !Number.isFinite(distanceM)) return 'Not computed';
  if (distanceM < 1000) return `${Math.round(distanceM)} m`;
  return `${(distanceM / 1000).toFixed(2)} km`;
}

export function formatPlainAuditSummary(summary: string): string {
  if (!summary) return '';
  return summary
    .replace(/\breverse[\s-]+geocoded\s+address\b/gi, 'street address on the map')
    .replace(/\breverse[\s-]+geocoded\s+to\b/gi, 'matched on the map to')
    .replace(/\breverse[\s-]+geocodes\s+to\b/gi, 'points on the map to')
    .replace(/\breverse[\s-]+geocode\s+places\s+the\s+pin\s+at\b/gi, 'the submitted pin points to')
    .replace(/\breverse[\s-]+geocoded?\b/gi, 'map-matched')
    .replace(/\bHaversine\s+distances?\b/gi, 'straight-line distance')
    .replace(/\bmap\s+lookup\s+resolved\b/gi, 'Google Maps found')
    .replace(/\bpublicly\s+indexed\s+on\s+map\s+services\b/gi, 'listed on Google Maps')
    .replace(/\bsubmitted\s+coordinates\b/gi, 'submitted GPS pin')
    .replace(/\broad\s+centerline\b/gi, 'main road');
}

export function getAiVerdictBadgeMeta(verdict: AiLocationVerdict) {
  if (verdict === 'genuine_match') {
    return {
      label: 'Likely Genuine',
      badgeClass: 'bg-emerald-50 text-emerald-900 border-emerald-300',
      Icon: CheckCircle2,
      iconClass: 'text-emerald-600',
    };
  }
  if (verdict === 'flagged_mismatch') {
    return {
      label: 'Flagged Mismatch',
      badgeClass: 'bg-rose-50 text-rose-900 border-rose-300',
      Icon: AlertOctagon,
      iconClass: 'text-rose-600',
    };
  }
  return {
    label: 'Needs Manual Check',
    badgeClass: 'bg-amber-50 text-amber-900 border-amber-300',
    Icon: AlertTriangle,
    iconClass: 'text-amber-600',
  };
}

function getReviewStatusMeta(audit: ClientLocationAuditRecord) {
  switch (audit.reviewStatus) {
    case 'confirmed_genuine':
      return {
        label: 'Verified Genuine',
        badgeClass: 'bg-emerald-50 text-emerald-900 border-emerald-300',
      };
    case 'queried_salesperson':
      return {
        label: 'Query Sent to Rep',
        badgeClass: 'bg-blue-50 text-brand-blue border-blue-200',
      };
    case 'rep_responded':
      return {
        label: 'Rep Proof Submitted',
        badgeClass: 'bg-indigo-50 text-indigo-900 border-indigo-300',
      };
    case 'decommission_requested':
      return {
        label: 'Decommission Requested (HQ)',
        badgeClass: 'bg-orange-50 text-orange-900 border-orange-300',
      };
    case 'decommissioned':
      return {
        label: 'Decommissioned (Inactive)',
        badgeClass: 'bg-slate-200 text-slate-800 border-slate-300',
      };
    case 'reactivation_requested':
      return {
        label: 'Reactivation Requested (HQ)',
        badgeClass: 'bg-purple-50 text-purple-900 border-purple-300',
      };
    case 'reactivated':
      return {
        label: 'Reactivated & Active',
        badgeClass: 'bg-emerald-50 text-emerald-900 border-emerald-300',
      };
    default:
      return {
        label: 'Pending Review',
        badgeClass: 'bg-amber-50 text-amber-900 border-amber-300',
      };
  }
}

export const LocationAuditWorkbench: React.FC = () => {
  const { currentUser } = useAuth();
  const market = currentUser?.marketCode || 'NG';

  const [audits, setAudits] = useState<ClientLocationAuditRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSampling, setIsSampling] = useState(false);
  const [recheckingAuditId, setRecheckingAuditId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'action_needed' | 'queried' | 'lifecycle' | 'verified'
  >('all');
  const [verdictFilter, setVerdictFilter] = useState<'all' | AiLocationVerdict>('all');
  const [pageSize, setPageSize] = useState<number>(10);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [toast, setToast] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(
    null
  );

  // Market salespeople list for routing queries on ERP-imported sites lacking assigned_rep_id
  const [marketReps, setMarketReps] = useState<Array<{ id: string; full_name: string }>>([]);

  // Lightbox for optional premises / rep proof photos
  const [lightboxPhoto, setLightboxPhoto] = useState<LightboxPhoto | null>(null);
  const [loadingPhotoId, setLoadingPhotoId] = useState<string | null>(null);

  // Action Modals
  const [queryTarget, setQueryTarget] = useState<ClientLocationAuditRecord | null>(null);
  const [queryMessage, setQueryMessage] = useState('');
  const [queryRepId, setQueryRepId] = useState('');
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);

  const [lifecycleTarget, setLifecycleTarget] = useState<{
    audit: ClientLocationAuditRecord;
    requestType: 'decommission' | 'reactivate';
  } | null>(null);
  const [lifecycleReason, setLifecycleReason] = useState('');

  const [confirmGenuineTarget, setConfirmGenuineTarget] =
    useState<ClientLocationAuditRecord | null>(null);
  const [confirmGenuineReason, setConfirmGenuineReason] = useState('');

  const showToast = (type: 'success' | 'error' | 'info', text: string) => {
    setToast({ type, text });
  };

  const loadAudits = useCallback(async () => {
    setIsLoading(true);
    try {
      const [{ data, error }, reps] = await Promise.all([
        locationAuditService.getLocationAudits(market),
        managementService.getMarketSalespeople
          ? managementService.getMarketSalespeople(market).catch(() => [])
          : Promise.resolve([]),
      ]);
      if (error) {
        console.warn('[LocationAuditWorkbench] Failed loading location audits:', error.message);
      } else {
        setAudits(data);
      }
      if (Array.isArray(reps)) {
        setMarketReps(reps);
      }
    } catch (err) {
      console.warn('[LocationAuditWorkbench] Unexpected load error:', err);
    } finally {
      setIsLoading(false);
    }
  }, [market]);

  useEffect(() => {
    loadAudits();
  }, [loadAudits]);

  const handleRun5PctSample = async () => {
    setIsSampling(true);
    try {
      const res = await locationAuditService.runWeekly5PercentLocationSample(market);
      if (res.error) throw res.error;

      if (res.sampledCount > 0) {
        showToast(
          'success',
          `Audited ${res.sampledCount} registered client location(s) from ${res.totalUnaudited} un-audited active site(s) in ${market}.`
        );
      } else {
        showToast(
          'info',
          `No un-audited active registered locations remain in ${market}. Queue is up to date.`
        );
      }
      await loadAudits();
      emitBadgeCountsChanged();
    } catch (err: any) {
      console.error('[LocationAuditWorkbench] 5% sampling error:', err);
      showToast('error', formatUserFriendlyError(err, 'review'));
    } finally {
      setIsSampling(false);
    }
  };

  const handleRecheckAudit = async (audit: ClientLocationAuditRecord) => {
    setRecheckingAuditId(audit.id);
    try {
      const { data, error } = await locationAuditService.runSingleAiLocationAudit({
        branchId: audit.branchId,
        pinId: audit.pinId || undefined,
        auditId: audit.id,
        selectionMethod: audit.selectionMethod,
        forceRefresh: true,
      });
      if (error || !data) {
        throw error || new Error('Could not re-check this location right now.');
      }
      showToast('success', `Re-checked location for "${audit.organisationName} — ${audit.branchName}".`);
      await loadAudits();
      emitBadgeCountsChanged();
    } catch (err: any) {
      showToast('error', formatUserFriendlyError(err, 'review'));
    } finally {
      setRecheckingAuditId(null);
    }
  };

  const handleInspectPhoto = async (
    audit: ClientLocationAuditRecord,
    storagePath: string,
    title: string,
    subtitle: string
  ) => {
    setLoadingPhotoId(`${audit.id}-${title}`);
    try {
      const signedUrl = await locationAuditService.getAuditPhotoSignedUrl(storagePath);
      if (signedUrl) {
        setLightboxPhoto({ url: signedUrl, title, subtitle });
      } else {
        showToast('error', 'Unable to load this photograph right now.');
      }
    } finally {
      setLoadingPhotoId(null);
    }
  };

  const handleSubmitQuery = async () => {
    if (!queryTarget) return;
    if (!queryMessage.trim()) {
      showToast('error', 'Please enter a location verification query message for the salesperson.');
      return;
    }
    const targetRep = queryTarget.assignedRepId || queryRepId;
    if (!targetRep) {
      showToast('error', 'Please select a salesperson in this market to route the query.');
      return;
    }

    setIsSubmittingAction(true);
    try {
      const { error } = await locationAuditService.querySalespersonLocation(
        queryTarget.id,
        queryMessage,
        targetRep
      );
      if (error) throw error;
      showToast(
        'success',
        `Query sent to salesperson for ${queryTarget.organisationName} — ${queryTarget.branchName}.`
      );
      setQueryTarget(null);
      setQueryMessage('');
      setQueryRepId('');
      await loadAudits();
      emitBadgeCountsChanged();
    } catch (err: any) {
      showToast('error', formatUserFriendlyError(err, 'review'));
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleSubmitLifecycleRequest = async () => {
    if (!lifecycleTarget) return;
    if (!lifecycleReason.trim()) {
      showToast('error', 'Mandatory reason is required before notifying HQ Admin.');
      return;
    }

    setIsSubmittingAction(true);
    try {
      const { audit, requestType } = lifecycleTarget;
      const { error } = await locationAuditService.requestBranchLifecycleChange(
        audit.id,
        requestType,
        lifecycleReason
      );
      if (error) throw error;
      showToast(
        'success',
        requestType === 'decommission'
          ? `HQ Admin notified to decommission "${audit.organisationName} — ${audit.branchName}".`
          : `HQ Admin notified to reactivate "${audit.organisationName} — ${audit.branchName}".`
      );
      setLifecycleTarget(null);
      setLifecycleReason('');
      await loadAudits();
      emitBadgeCountsChanged();
    } catch (err: any) {
      showToast('error', formatUserFriendlyError(err, 'review'));
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleConfirmGenuine = async () => {
    if (!confirmGenuineTarget) return;
    setIsSubmittingAction(true);
    try {
      const { error } = await locationAuditService.markLocationGenuine(
        confirmGenuineTarget.id,
        confirmGenuineReason.trim() || 'Location confirmed genuine by Country Sales Head'
      );
      if (error) throw error;
      showToast(
        'success',
        `"${confirmGenuineTarget.organisationName} — ${confirmGenuineTarget.branchName}" marked Verified Genuine.`
      );
      setConfirmGenuineTarget(null);
      setConfirmGenuineReason('');
      await loadAudits();
      emitBadgeCountsChanged();
    } catch (err: any) {
      showToast('error', formatUserFriendlyError(err, 'review'));
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const filteredAudits = useMemo(() => {
    return audits.filter((a) => {
      if (verdictFilter !== 'all' && a.aiVerdict !== verdictFilter) return false;

      if (statusFilter === 'action_needed' && !isLocationAuditActionRequired(a)) return false;
      if (
        statusFilter === 'queried' &&
        a.reviewStatus !== 'queried_salesperson' &&
        a.reviewStatus !== 'rep_responded'
      ) {
        return false;
      }
      if (
        statusFilter === 'lifecycle' &&
        a.reviewStatus !== 'decommission_requested' &&
        a.reviewStatus !== 'decommissioned' &&
        a.reviewStatus !== 'reactivation_requested'
      ) {
        return false;
      }
      if (
        statusFilter === 'verified' &&
        a.reviewStatus !== 'confirmed_genuine' &&
        a.reviewStatus !== 'reactivated'
      ) {
        return false;
      }

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          a.organisationName.toLowerCase().includes(q) ||
          a.branchName.toLowerCase().includes(q) ||
          a.submittedAddress.toLowerCase().includes(q) ||
          (a.assignedRepName || '').toLowerCase().includes(q) ||
          (a.resolvedAddress || '').toLowerCase().includes(q) ||
          (a.reverseGeocodedAddress || '').toLowerCase().includes(q) ||
          a.id.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [audits, statusFilter, verdictFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredAudits.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedAudits = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredAudits.slice(start, start + pageSize);
  }, [filteredAudits, safePage, pageSize]);

  useEffect(() => {
    setCurrentPage(1);
  }, [statusFilter, verdictFilter, searchQuery, pageSize]);

  const actionNeededCount = audits.filter(isLocationAuditActionRequired).length;
  const flaggedCount = audits.filter((a) => a.aiVerdict === 'flagged_mismatch').length;

  return (
    <div className="space-y-6">
      {toast && (
        <div
          role={toast.type === 'error' ? 'alert' : 'status'}
          className={`p-4 rounded-xl text-xs flex items-center justify-between shadow-xl border animate-in fade-in duration-200 ${
            toast.type === 'error'
              ? 'bg-rose-950 text-rose-100 border-rose-700'
              : 'bg-slate-900 text-white border-slate-700'
          }`}
        >
          <div className="flex items-center gap-2">
            {toast.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            )}
            <span className="font-semibold">{toast.text}</span>
          </div>
          <button
            onClick={() => setToast(null)}
            className="text-slate-400 hover:text-white font-bold ml-4 text-xs cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Header Banner */}
      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 shadow-xs">
        <div className="flex items-start gap-3">
          <Sparkles className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
          <div className="text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold text-slate-900 text-sm">
                Client Location Audit Workbench
              </h3>
              <span className="text-[11px] font-mono font-semibold text-slate-700 bg-white px-2 py-0.5 rounded border border-emerald-200">
                Market: {market}
              </span>
            </div>
            <p className="text-slate-700 font-medium mt-0.5">
              5% weekly random sampling of un-audited registered client locations using Google Maps Places/Geocoding (no premises photo required). Query salespeople directly in-app or notify HQ Admin to decommission/reactivate disputed locations.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              await loadAudits();
              emitBadgeCountsChanged();
            }}
            disabled={isLoading}
            className="h-8 text-xs font-semibold gap-1.5 bg-white border-emerald-300 text-emerald-900 cursor-pointer"
          >
            {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Refresh
          </Button>

          <Button
            size="sm"
            onClick={handleRun5PctSample}
            disabled={isSampling}
            className="h-8 text-xs font-bold gap-1.5 bg-emerald-700 hover:bg-emerald-800 text-white cursor-pointer"
          >
            {isSampling ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            {isSampling ? 'Running Location Audits...' : 'Run Location Audits'}
          </Button>

          <span className="text-xs font-bold px-3 py-1.5 rounded-lg bg-white border border-emerald-300 text-emerald-900 shadow-2xs">
            {actionNeededCount} Pending Review • {flaggedCount} Flagged
          </span>
        </div>
      </div>

      {/* Filters & Search */}
      <Card className="border-slate-200 shadow-xs">
        <CardContent className="p-4 sm:p-5 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                placeholder="Search by client, branch, address, rep, or audit ID..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 text-xs h-9 bg-slate-50/50 border-slate-200"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-1 text-xs flex-wrap">
                <span className="font-semibold text-slate-500 mr-1">Status:</span>
                {(
                  [
                    ['all', `All (${audits.length})`],
                    ['action_needed', `Action Needed (${actionNeededCount})`],
                    ['queried', 'Queried / Proof'],
                    ['lifecycle', 'HQ Lifecycle'],
                    ['verified', 'Verified'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setStatusFilter(key)}
                    className={`px-2.5 py-1 rounded-md font-bold text-xs cursor-pointer ${
                      statusFilter === key
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1 text-xs border-l border-slate-200 pl-2 flex-wrap">
                <span className="font-semibold text-slate-500 mr-1">Verdict:</span>
                {(
                  [
                    ['all', 'All'],
                    ['flagged_mismatch', 'Flagged'],
                    ['needs_manual_check', 'Needs Check'],
                    ['genuine_match', 'Genuine'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    onClick={() => setVerdictFilter(key)}
                    className={`px-2 py-0.5 rounded font-bold text-[11px] cursor-pointer ${
                      verdictFilter === key
                        ? 'bg-brand-blue text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Queue List */}
      <div className="space-y-4">
        {paginatedAudits.length === 0 ? (
          <Card className="border-dashed border-slate-300 bg-white">
            <CardContent className="p-8 text-center space-y-2 text-xs text-slate-500">
              <Compass className="w-8 h-8 text-slate-400 mx-auto" />
              <p className="font-bold text-slate-800 text-sm">
                No client location audits match your current filters
              </p>
              <p>
                Click <strong>Run Location Audits</strong> above to randomly sample and audit 5% of un-audited registered client locations in {market}.
              </p>
            </CardContent>
          </Card>
        ) : (
          paginatedAudits.map((audit) => {
            const verdictMeta = getAiVerdictBadgeMeta(audit.aiVerdict);
            const VerdictIcon = verdictMeta.Icon;
            const statusMeta = getReviewStatusMeta(audit);
            const isBranchInactive =
              audit.branchOperatingStatus === 'inactive' || audit.reviewStatus === 'decommissioned';
            const hasPendingHqRequest = audit.hqDecisionStatus === 'pending';
            const auditDate = getMarketWorkDate(audit.marketCode, new Date(audit.createdAt));
            const auditTime = formatMarketTime(audit.createdAt, audit.marketCode);
            const proofFromResolvedM =
              audit.repProofLat != null &&
              audit.repProofLng != null &&
              audit.resolvedLat != null &&
              audit.resolvedLng != null
                ? calculateHaversineDistanceMeters(
                    audit.repProofLat,
                    audit.repProofLng,
                    audit.resolvedLat,
                    audit.resolvedLng
                  )
                : null;
            const proofFromSubmittedM =
              audit.repProofLat != null && audit.repProofLng != null
                ? calculateHaversineDistanceMeters(
                    audit.repProofLat,
                    audit.repProofLng,
                    audit.submittedLat,
                    audit.submittedLng
                  )
                : null;

            return (
              <Card
                key={audit.id}
                className={`border transition-all ${
                  audit.aiVerdict === 'flagged_mismatch' && audit.reviewStatus === 'pending_review'
                    ? 'border-rose-300 bg-rose-50/15 shadow-xs'
                    : audit.reviewStatus === 'rep_responded'
                    ? 'border-indigo-300 bg-indigo-50/15 shadow-xs'
                    : 'border-slate-200 bg-white shadow-xs'
                }`}
              >
                <CardContent className="p-5 space-y-4">
                  {/* Top Header */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                          audit.selectionMethod === 'random_5pct'
                            ? 'bg-blue-50 text-brand-blue border-blue-200'
                            : audit.selectionMethod === 'pin_approval_check'
                            ? 'bg-purple-50 text-purple-900 border-purple-200'
                            : 'bg-slate-100 text-slate-700 border-slate-200'
                        }`}
                      >
                        {audit.selectionMethod === 'random_5pct'
                          ? '5% Random Sample'
                          : audit.selectionMethod === 'pin_approval_check'
                          ? 'Pre-Approval Check'
                          : 'Manual Audit'}
                      </span>

                      <span className="text-xs font-mono font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                        #{audit.id.slice(0, 8).toUpperCase()}
                      </span>

                      <span className="text-xs text-slate-700 font-semibold">
                        Rep:{' '}
                        <strong className="text-slate-900">
                          {audit.assignedRepName || 'Unassigned / ERP Import'}
                        </strong>
                      </span>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-mono text-slate-500">
                        {auditDate} • {auditTime}
                      </span>

                      <span
                        className={`text-xs font-bold px-2.5 py-0.5 rounded-full border flex items-center gap-1 whitespace-nowrap ${verdictMeta.badgeClass}`}
                      >
                        <VerdictIcon className={`w-3.5 h-3.5 ${verdictMeta.iconClass}`} />
                        {verdictMeta.label}
                        {audit.aiConfidenceScore != null && ` (${audit.aiConfidenceScore}%)`}
                      </span>

                      <span
                        className={`text-xs font-bold px-2.5 py-0.5 rounded-full border whitespace-nowrap ${statusMeta.badgeClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                  </div>

                  {/* Two-Column Comparison */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
                    {/* Left: Submitted Client Details */}
                    <div className="bg-slate-50 rounded-xl p-3.5 border border-slate-200 space-y-2">
                      <div className="text-[10px] font-black uppercase tracking-wider text-slate-500 flex items-center justify-between">
                        <span>Submitted Client Location</span>
                        <span className="font-mono text-slate-600">
                          {formatCoordPair(audit.submittedLat, audit.submittedLng)}
                        </span>
                      </div>
                      <div>
                        <h4 className="text-sm font-bold text-slate-900">{audit.organisationName}</h4>
                        <p className="text-xs font-semibold text-slate-700">{audit.branchName}</p>
                        <p className="text-xs text-slate-600 flex items-start gap-1 mt-1">
                          <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                          <span>
                            {audit.submittedAddress}
                            {audit.submittedCity ? `, ${audit.submittedCity}` : ''}
                          </span>
                        </p>
                      </div>

                      {audit.premisesPhotoUrl && (
                        <div className="pt-2 border-t border-slate-200 flex items-center justify-between">
                          <span className="text-[11px] text-slate-600 font-medium flex items-center gap-1">
                            <Camera className="w-3.5 h-3.5 text-slate-500" />
                            Optional Reference Photo on File
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={loadingPhotoId === `${audit.id}-Submitted Site Photo`}
                            onClick={() =>
                              handleInspectPhoto(
                                audit,
                                audit.premisesPhotoUrl!,
                                'Submitted Site Photo',
                                `${audit.organisationName} — ${audit.branchName}`
                              )
                            }
                            className="h-7 px-2.5 text-[11px] font-semibold gap-1"
                          >
                            <Eye className="w-3 h-3" />
                            View Photo
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* Right: AI + Google Maps Audit Findings */}
                    <div className="bg-emerald-50/40 rounded-xl p-3.5 border border-emerald-200 space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="text-[10px] font-black uppercase tracking-wider text-emerald-900 flex items-center gap-1">
                          <Sparkles className="w-3.5 h-3.5 text-emerald-700" />
                          Location Check Summary
                        </span>
                        <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-white border border-emerald-200 text-slate-700">
                          Distance Gap: {formatAuditDistance(audit.distanceDiffM)}
                        </span>
                      </div>

                      <p className="text-xs text-slate-800 leading-relaxed font-medium">
                        {formatPlainAuditSummary(audit.aiSummary)}
                      </p>

                      <div className="space-y-1 text-[11px] text-slate-600 pt-1.5 border-t border-emerald-200/70">
                        <div>
                          <strong className="text-slate-800">Map Match:</strong>{' '}
                          {audit.resolvedPlaceName ? `${audit.resolvedPlaceName} — ` : ''}
                          {audit.resolvedAddress || 'No exact listing found'}
                        </div>
                        {audit.reverseGeocodedAddress && (
                          <div>
                            <strong className="text-slate-800">At Submitted Pin:</strong>{' '}
                            {audit.reverseGeocodedAddress}
                          </div>
                        )}
                        <div className="text-[10px] text-slate-500 font-medium">
                          Verified via{' '}
                          {audit.providerMeta?.geocoder === 'google_maps'
                            ? 'Google Maps'
                            : 'OpenStreetMap'}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Sales Head Query & Salesperson Live Proof */}
                  {audit.salesHeadQuery && (
                    <div className="bg-blue-50/70 border border-blue-200 rounded-xl p-3.5 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-brand-blue flex items-center gap-1.5">
                          <MessageSquarePlus className="w-3.5 h-3.5" />
                          Query Sent to {audit.assignedRepName || 'Salesperson'}
                        </span>
                        {audit.queriedAt && (
                          <span className="text-[10px] font-mono text-slate-500">
                            {getMarketWorkDate(audit.marketCode, new Date(audit.queriedAt))} •{' '}
                            {formatMarketTime(audit.queriedAt, audit.marketCode)}
                          </span>
                        )}
                      </div>
                      <p className="text-slate-800">&ldquo;{audit.salesHeadQuery}&rdquo;</p>

                      {audit.repResponseText ? (
                        <div className="bg-white border border-emerald-200 rounded-lg p-3 space-y-2 mt-2">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="font-bold text-emerald-900 flex items-center gap-1.5">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                              Salesperson Live Proof Submitted
                            </span>
                            {audit.repProofLat != null && audit.repProofLng != null && (
                              <span className="text-[10px] font-mono font-bold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 flex items-center gap-1 flex-wrap">
                                <Navigation className="w-3 h-3" />
                                {formatCoordPair(audit.repProofLat, audit.repProofLng)}
                                {audit.repProofAccuracyM != null &&
                                  ` (±${Math.round(audit.repProofAccuracyM)}m)`}
                                {proofFromResolvedM != null
                                  ? ` • ${formatAuditDistance(proofFromResolvedM)} from map match`
                                  : proofFromSubmittedM != null
                                  ? ` • ${formatAuditDistance(proofFromSubmittedM)} from registered pin`
                                  : ''}
                              </span>
                            )}
                          </div>
                          <p className="text-slate-800 italic">&ldquo;{audit.repResponseText}&rdquo;</p>
                          {audit.repProofPhotoUrl && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                handleInspectPhoto(
                                  audit,
                                  audit.repProofPhotoUrl!,
                                  'Salesperson Live Verification Photo',
                                  `${audit.assignedRepName || 'Salesperson'} • ${audit.organisationName} — ${audit.branchName}`
                                )
                              }
                              className="h-7 px-3 text-[11px] font-bold text-brand-blue border-blue-200 bg-blue-50/40 gap-1"
                            >
                              <Camera className="w-3.5 h-3.5" />
                              Inspect Rep Live Proof Photo
                            </Button>
                          )}
                        </div>
                      ) : (
                        <div className="text-[11px] text-amber-800 font-semibold flex items-center gap-1.5">
                          <Clock className="w-3.5 h-3.5" />
                          Awaiting salesperson explanation, live GPS fix, and camera proof...
                        </div>
                      )}
                    </div>
                  )}

                  {/* HQ Lifecycle Governance Banner */}
                  {audit.lifecycleRequestType !== 'none' && (
                    <div className="bg-slate-100 border border-slate-200 rounded-xl p-3 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-bold text-slate-900">
                          HQ Admin Request:{' '}
                          {audit.lifecycleRequestType === 'decommission'
                            ? 'Decommission Client Site'
                            : 'Reactivate Client Site'}
                        </span>
                        <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-white border border-slate-300 text-slate-700">
                          HQ Status: {audit.hqDecisionStatus}
                        </span>
                      </div>
                      {audit.lifecycleRequestReason && (
                        <p className="text-[11px] text-slate-700">
                          <strong>CSH Reason:</strong> {audit.lifecycleRequestReason}
                        </p>
                      )}
                      {audit.hqDecisionReason && (
                        <p className="text-[11px] text-slate-700">
                          <strong>HQ Admin Note:</strong> {audit.hqDecisionReason}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Action Toolbar */}
                  <div className="pt-2 border-t border-slate-100 flex items-center justify-end gap-2 flex-wrap">
                    {!isBranchInactive && audit.reviewStatus === 'pending_review' && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={recheckingAuditId === audit.id}
                        onClick={() => handleRecheckAudit(audit)}
                        className="h-8 text-xs font-bold text-slate-700 border-slate-300 hover:bg-slate-50 gap-1 cursor-pointer"
                        title="Re-run location verification against Google Maps"
                      >
                        {recheckingAuditId === audit.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="w-3.5 h-3.5" />
                        )}
                        {recheckingAuditId === audit.id ? 'Re-checking...' : 'Re-check Location'}
                      </Button>
                    )}

                    {!isBranchInactive &&
                      !hasPendingHqRequest &&
                      audit.reviewStatus !== 'confirmed_genuine' &&
                      audit.reviewStatus !== 'reactivated' && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setConfirmGenuineTarget(audit);
                            setConfirmGenuineReason('');
                          }}
                          className="h-8 text-xs font-bold text-emerald-800 border-emerald-300 hover:bg-emerald-50 gap-1 cursor-pointer"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          Confirm Genuine
                        </Button>
                      )}

                    {!hasPendingHqRequest && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setQueryTarget(audit);
                          setQueryMessage(
                            audit.salesHeadQuery ||
                              `Please visit "${audit.organisationName} — ${audit.branchName}" (${audit.submittedAddress}) and capture a live GPS reading + camera photo to verify the location pin.`
                          );
                          setQueryRepId(audit.assignedRepId || marketReps[0]?.id || '');
                        }}
                        className="h-8 text-xs font-bold text-brand-blue border-blue-200 hover:bg-blue-50 gap-1 cursor-pointer"
                      >
                        <MessageSquarePlus className="w-3.5 h-3.5" />
                        {audit.salesHeadQuery ? 'Re-Query Salesperson' : 'Query Salesperson'}
                      </Button>
                    )}

                    {!isBranchInactive && !hasPendingHqRequest && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setLifecycleTarget({ audit, requestType: 'decommission' });
                          setLifecycleReason(
                            audit.aiSummary ||
                              'Location flagged during AI audit; requesting temporary decommission pending salesperson proof.'
                          );
                        }}
                        className="h-8 text-xs font-bold text-rose-700 border-rose-200 hover:bg-rose-50 gap-1 cursor-pointer"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        Request HQ Decommission
                      </Button>
                    )}

                    {isBranchInactive && !hasPendingHqRequest && (
                      <Button
                        size="sm"
                        onClick={() => {
                          setLifecycleTarget({ audit, requestType: 'reactivate' });
                          setLifecycleReason(
                            audit.repResponseText
                              ? `Salesperson verified site on-site ("${audit.repResponseText.slice(0, 120)}"). Requesting HQ Admin reactivation.`
                              : 'Salesperson proved location is genuine; requesting HQ Admin reactivation.'
                          );
                        }}
                        className="h-8 text-xs font-bold bg-emerald-700 hover:bg-emerald-800 text-white gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Request HQ Reactivation
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })
        )}
      </div>

      {filteredAudits.length > 0 && (
        <TablePagination
          currentPage={safePage}
          pageSize={pageSize}
          totalItems={filteredAudits.length}
          onPageChange={setCurrentPage}
          onPageSizeChange={setPageSize}
          pageSizeOptions={[5, 10, 20, 50]}
          itemName="location audits"
        />
      )}

      {/* Query Salesperson Modal */}
      {queryTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-200">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-blue-50/60">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Query Salesperson on Location</h3>
                <p className="text-[11px] text-slate-600">
                  {queryTarget.organisationName} — {queryTarget.branchName}
                </p>
              </div>
              <button
                onClick={() => setQueryTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3.5 text-xs">
              {!queryTarget.assignedRepId && (
                <div className="space-y-1">
                  <label className="font-bold text-slate-800 block">
                    Assign Query to Salesperson *
                  </label>
                  <select
                    value={queryRepId}
                    onChange={(e) => setQueryRepId(e.target.value)}
                    className="w-full h-9 text-xs rounded-md border border-slate-300 px-2.5 bg-white font-medium text-slate-800"
                  >
                    <option value="">Select salesperson in {market}...</option>
                    {marketReps.map((rep) => (
                      <option key={rep.id} value={rep.id}>
                        {rep.full_name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="space-y-1">
                <label className="font-bold text-slate-800 block">
                  Question / Instruction for Salesperson *
                </label>
                <textarea
                  rows={3}
                  value={queryMessage}
                  onChange={(e) => setQueryMessage(e.target.value)}
                  placeholder="Ask the salesperson to confirm exact landmarks and capture live GPS + camera proof on-site..."
                  className="w-full p-2.5 rounded-lg border border-slate-300 text-xs focus:outline-hidden focus:ring-2 focus:ring-brand-blue"
                />
              </div>
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setQueryTarget(null)} disabled={isSubmittingAction}>
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleSubmitQuery}
                disabled={isSubmittingAction}
                className="bg-brand-blue hover:bg-blue-700 text-white font-bold gap-1.5"
              >
                {isSubmittingAction && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Send Query to Salesperson
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Request HQ Decommission / Reactivation Modal */}
      {lifecycleTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-200">
            <div
              className={`px-5 py-4 border-b flex items-center justify-between ${
                lifecycleTarget.requestType === 'decommission'
                  ? 'bg-rose-50 border-rose-100'
                  : 'bg-emerald-50 border-emerald-100'
              }`}
            >
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  {lifecycleTarget.requestType === 'decommission'
                    ? 'Notify HQ Admin: Decommission Client Location'
                    : 'Notify HQ Admin: Reactivate Client Location'}
                </h3>
                <p className="text-[11px] text-slate-600">
                  {lifecycleTarget.audit.organisationName} — {lifecycleTarget.audit.branchName}
                </p>
              </div>
              <button
                onClick={() => setLifecycleTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs">
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-slate-700 leading-relaxed">
                {lifecycleTarget.requestType === 'decommission'
                  ? 'HQ Admin will receive this request to set the site to Inactive / Decommissioned (hiding it from Salesperson and Country Sales Head lists) until the salesperson proves the location is genuine.'
                  : 'HQ Admin will receive this verification request to reactivate the decommissioned client site and restore it to field and sales head lists.'}
              </div>

              <div className="space-y-1">
                <label className="font-bold text-slate-800 block">
                  Mandatory Justification for HQ Admin *
                </label>
                <textarea
                  rows={3}
                  value={lifecycleReason}
                  onChange={(e) => setLifecycleReason(e.target.value)}
                  className="w-full p-2.5 rounded-lg border border-slate-300 text-xs focus:outline-hidden focus:ring-2 focus:ring-brand-blue"
                />
              </div>
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setLifecycleTarget(null)} disabled={isSubmittingAction}>
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleSubmitLifecycleRequest}
                disabled={isSubmittingAction}
                className={`text-white font-bold gap-1.5 ${
                  lifecycleTarget.requestType === 'decommission'
                    ? 'bg-rose-600 hover:bg-rose-700'
                    : 'bg-emerald-700 hover:bg-emerald-800'
                }`}
              >
                {isSubmittingAction && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Notify HQ Admin
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Genuine Modal */}
      {confirmGenuineTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200">
            <div className="px-5 py-4 border-b bg-emerald-50 border-emerald-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-emerald-950">Confirm Location Genuine</h3>
                <p className="text-[11px] text-emerald-800">
                  {confirmGenuineTarget.organisationName} — {confirmGenuineTarget.branchName}
                </p>
              </div>
              <button
                onClick={() => setConfirmGenuineTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs">
              <label className="font-bold text-slate-800 block">
                Manager Verification Note (Optional)
              </label>
              <textarea
                rows={2}
                value={confirmGenuineReason}
                onChange={(e) => setConfirmGenuineReason(e.target.value)}
                placeholder="e.g. Verified road landmark and salesperson proof match physical depot."
                className="w-full p-2.5 rounded-lg border border-slate-300 text-xs focus:outline-hidden focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirmGenuineTarget(null)} disabled={isSubmittingAction}>
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleConfirmGenuine}
                disabled={isSubmittingAction}
                className="bg-emerald-700 hover:bg-emerald-800 text-white font-bold gap-1.5"
              >
                {isSubmittingAction && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Mark Verified Genuine
              </Button>
            </div>
          </div>
        </div>
      )}

      <PhotoLightboxModal photo={lightboxPhoto} onClose={() => setLightboxPhoto(null)} />
    </div>
  );
};
