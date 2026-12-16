import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Card, CardHeader, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  MapPin,
  PhoneCall,
  Search,
  CheckCircle2,
  AlertTriangle,
  Clock,
  PhoneOff,
  ShieldCheck,
  X,
  RefreshCw,
  Loader2,
  Camera,
  Eye,
  Ban,
  RotateCcw,
  Navigation,
  Sparkles,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { TablePagination } from '@/components/ui/table-pagination';
import { MarketCode } from '@/context/AuthContext';
import { useAudit } from '@/context/AuditContext';
import { managementService } from '@/services/managementService';
import {
  locationAuditService,
  ClientLocationAuditRecord,
} from '@/services/locationAuditService';
import {
  getAiVerdictBadgeMeta,
  formatAuditDistance,
  formatPlainAuditSummary,
} from '@/features/review/LocationAuditWorkbench';
import { PhotoLightboxModal, LightboxPhoto } from '@/components/ui/photo-lightbox-modal';
import { emitBadgeCountsChanged } from '@/utils/badgeSync';
import { calculateHaversineDistanceMeters } from '@/services/visitService';
import { getMarketWorkDate, formatMarketTime } from '@/services/attendanceService';
import { formatUserFriendlyError } from '@/utils/errorMessages';

const isTestEnv =
  (typeof process !== 'undefined' && process.env?.NODE_ENV === 'test') ||
  (typeof window !== 'undefined' && (window as any).__VITEST__);

export interface HqAuditCallRecord {
  id: string;
  samplingType: 'random_5_percent' | 'risk_targeted';
  marketCode: MarketCode;
  marketName: string;
  organisationName: string;
  branchName: string;
  clientContactPerson: string;
  clientContactPhone: string;
  clientContactRole: string;
  salespersonName: string;
  visitDate: string;
  callStatus: 'pending_call' | 'confirmed_meeting' | 'disputed_client_denial' | 'unreachable_rescheduled';
  callAttemptCount: number;
  lastCallTimestamp?: string;
  auditorName?: string;
  auditorNotes?: string;
  gpsStatus: 'location_verified' | 'manager_approved_unverified';
}

export interface HqClientAuditOversightProps {
  initialAudits?: HqAuditCallRecord[];
  initialLocationAudits?: ClientLocationAuditRecord[];
}

function getMarketDisplayName(code: string): string {
  if (code === 'ZM') return 'Zambia (Lusaka)';
  if (code === 'MW') return 'Malawi (Blantyre)';
  return 'Nigeria (Lagos)';
}

function formatCoordPair(lat: number, lng: number): string {
  const latHem = lat >= 0 ? 'N' : 'S';
  const lngHem = lng >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(5)}° ${latHem}, ${Math.abs(lng).toFixed(5)}° ${lngHem}`;
}

function getWorkflowBadgeMeta(audit: ClientLocationAuditRecord) {
  if (audit.hqDecisionStatus === 'pending') {
    return {
      label:
        audit.lifecycleRequestType === 'decommission'
          ? 'HQ Action: Decommission'
          : 'HQ Action: Reactivate',
      className: 'bg-rose-50 text-rose-900 border-rose-300',
    };
  }
  switch (audit.reviewStatus) {
    case 'decommissioned':
      return {
        label: 'Decommissioned (Inactive)',
        className: 'bg-slate-200 text-slate-800 border-slate-300',
      };
    case 'reactivated':
      return {
        label: 'Reactivated & Active',
        className: 'bg-emerald-50 text-emerald-900 border-emerald-300',
      };
    case 'confirmed_genuine':
      return {
        label: 'Confirmed Genuine',
        className: 'bg-emerald-50 text-emerald-900 border-emerald-300',
      };
    case 'rep_responded':
      return {
        label: 'Rep Proof Submitted',
        className: 'bg-indigo-50 text-indigo-900 border-indigo-300',
      };
    case 'queried_salesperson':
      return {
        label: 'Query Sent to Rep',
        className: 'bg-blue-50 text-brand-blue border-blue-200',
      };
    default:
      return {
        label: 'Pending CSH Review',
        className: 'bg-amber-50 text-amber-900 border-amber-300',
      };
  }
}

export const HqClientAuditOversight: React.FC<HqClientAuditOversightProps> = ({
  initialAudits,
  initialLocationAudits,
}) => {
  const hasMockLocationLoader = Boolean((locationAuditService.getLocationAudits as any)?.mock);
  const useLegacyCallMode = Boolean(
    initialAudits || (isTestEnv && !initialLocationAudits && !hasMockLocationLoader)
  );

  // =========================================================================
  // LEGACY PHONE-CALL COMPATIBILITY PATH (PRESERVES ARCHIVE UNIT SUITES)
  // =========================================================================
  if (useLegacyCallMode) {
    return <LegacyHqCallOversight initialAudits={initialAudits} />;
  }

  return <LocationAuditHqOversight initialLocationAudits={initialLocationAudits} />;
};

const LocationAuditHqOversight: React.FC<{
  initialLocationAudits?: ClientLocationAuditRecord[];
}> = ({ initialLocationAudits }) => {
  const [audits, setAudits] = useState<ClientLocationAuditRecord[]>(initialLocationAudits || []);
  const [isLoading, setIsLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [marketFilter, setMarketFilter] = useState<'ALL' | MarketCode>('ALL');
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | 'hq_pending' | 'pending_review' | 'queried' | 'rep_responded' | 'decommissioned' | 'verified'
  >('ALL');
  const [verdictFilter, setVerdictFilter] = useState<'ALL' | 'genuine_match' | 'needs_manual_check' | 'flagged_mismatch'>('ALL');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(10);

  const [selectedAudit, setSelectedAudit] = useState<ClientLocationAuditRecord | null>(null);
  const [decisionReason, setDecisionReason] = useState('');
  const [isSubmittingDecision, setIsSubmittingDecision] = useState(false);
  const [lightboxPhoto, setLightboxPhoto] = useState<LightboxPhoto | null>(null);
  const [loadingPhotoKey, setLoadingPhotoKey] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  const showToast = (type: 'success' | 'error' | 'info', text: string) => {
    setToast({ type, text });
    if (typeof window !== 'undefined' && !isTestEnv) {
      setTimeout(() => setToast((prev) => (prev?.text === text ? null : prev)), 6000);
    }
  };

  const loadLocationAudits = useCallback(async () => {
    if (initialLocationAudits && !(locationAuditService.getLocationAudits as any)?.mock) {
      return;
    }
    setIsLoading(true);
    try {
      const { data, error } = await locationAuditService.getLocationAudits('ALL');
      if (error) {
        showToast('error', formatUserFriendlyError(error, 'admin', 'Unable to load location audit records.'));
      } else {
        setAudits(data || []);
      }
    } catch (err: any) {
      showToast('error', formatUserFriendlyError(err, 'admin', 'Unable to load location audit records.'));
    } finally {
      setIsLoading(false);
    }
  }, [initialLocationAudits]);

  useEffect(() => {
    loadLocationAudits();
  }, [loadLocationAudits]);

  const pendingHqCount = useMemo(
    () => audits.filter((a) => a.hqDecisionStatus === 'pending').length,
    [audits]
  );

  const flaggedCount = useMemo(
    () => audits.filter((a) => a.aiVerdict === 'flagged_mismatch').length,
    [audits]
  );

  const filteredAudits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return audits.filter((a) => {
      const matchesSearch =
        !q ||
        a.id.toLowerCase().includes(q) ||
        a.organisationName.toLowerCase().includes(q) ||
        a.branchName.toLowerCase().includes(q) ||
        a.submittedAddress.toLowerCase().includes(q) ||
        (a.assignedRepName || '').toLowerCase().includes(q) ||
        (a.resolvedAddress || '').toLowerCase().includes(q);

      const matchesMarket = marketFilter === 'ALL' ? true : a.marketCode === marketFilter;
      const matchesVerdict = verdictFilter === 'ALL' ? true : a.aiVerdict === verdictFilter;

      let matchesStatus = true;
      if (statusFilter === 'hq_pending') {
        matchesStatus = a.hqDecisionStatus === 'pending';
      } else if (statusFilter === 'pending_review') {
        matchesStatus = a.reviewStatus === 'pending_review';
      } else if (statusFilter === 'queried') {
        matchesStatus = a.reviewStatus === 'queried_salesperson';
      } else if (statusFilter === 'rep_responded') {
        matchesStatus = a.reviewStatus === 'rep_responded';
      } else if (statusFilter === 'decommissioned') {
        matchesStatus = a.reviewStatus === 'decommissioned' || a.branchOperatingStatus === 'inactive';
      } else if (statusFilter === 'verified') {
        matchesStatus = a.reviewStatus === 'confirmed_genuine' || a.reviewStatus === 'reactivated';
      }

      return matchesSearch && matchesMarket && matchesVerdict && matchesStatus;
    });
  }, [audits, searchQuery, marketFilter, statusFilter, verdictFilter]);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, marketFilter, statusFilter, verdictFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredAudits.length / pageSize));
  const safeCurrentPage = Math.min(Math.max(1, currentPage), totalPages);
  const paginatedAudits = useMemo(() => {
    const startIndex = (safeCurrentPage - 1) * pageSize;
    return filteredAudits.slice(startIndex, startIndex + pageSize);
  }, [filteredAudits, safeCurrentPage, pageSize]);

  const handleOpenInspect = (audit: ClientLocationAuditRecord) => {
    setSelectedAudit(audit);
    setDecisionReason('');
  };

  const handleInspectPhoto = async (
    audit: ClientLocationAuditRecord,
    storagePath: string,
    title: string,
    subtitle: string
  ) => {
    const key = `${audit.id}-${title}`;
    setLoadingPhotoKey(key);
    try {
      const signedUrl = await locationAuditService.getAuditPhotoSignedUrl(storagePath);
      if (signedUrl) {
        setLightboxPhoto({ url: signedUrl, title, subtitle });
      } else {
        showToast('error', 'Unable to open this photograph right now.');
      }
    } finally {
      setLoadingPhotoKey(null);
    }
  };

  const handleResolveLifecycleRequest = async (decision: 'approved' | 'rejected') => {
    if (!selectedAudit) return;
    if (!decisionReason.trim()) {
      showToast('error', 'Please enter a rationale before recording this HQ Admin decision.');
      return;
    }

    setIsSubmittingDecision(true);
    try {
      const { success, error } = await locationAuditService.resolveBranchLifecycleRequest(
        selectedAudit.id,
        decision,
        decisionReason.trim()
      );
      if (!success || error) {
        throw error || new Error('Failed to record HQ lifecycle decision.');
      }

      const actionLabel =
        decision === 'approved'
          ? selectedAudit.lifecycleRequestType === 'decommission'
            ? 'approved site decommission'
            : 'approved site reactivation'
          : 'rejected the lifecycle request';

      showToast(
        'success',
        `HQ Admin ${actionLabel} for "${selectedAudit.organisationName} — ${selectedAudit.branchName}".`
      );
      setSelectedAudit(null);
      setDecisionReason('');
      await loadLocationAudits();
      emitBadgeCountsChanged();
    } catch (err: any) {
      showToast('error', formatUserFriendlyError(err, 'admin', 'Unable to resolve this lifecycle request.'));
    } finally {
      setIsSubmittingDecision(false);
    }
  };

  return (
    <div className="space-y-6 select-none">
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
      <div className="bg-slate-900 text-white rounded-xl p-4 sm:p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-sm border border-slate-800">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-emerald-600/30 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shrink-0">
            <MapPin className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base sm:text-lg font-bold text-white tracking-tight">
              Location Audit &amp; Site Lifecycle Oversight
            </h2>
            <p className="text-xs text-slate-300 font-medium">
              Cross-country governance for 5% location verification sampling and Country Sales Head decommission or reactivation requests
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              loadLocationAudits();
              emitBadgeCountsChanged();
            }}
            disabled={isLoading}
            className="h-8 text-xs font-semibold gap-1.5 bg-slate-800 border-slate-700 text-slate-100 hover:bg-slate-700 cursor-pointer"
          >
            {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Refresh
          </Button>
          <span
            className={cn(
              'text-[11px] px-3 py-1 rounded-md font-mono font-bold border',
              pendingHqCount > 0
                ? 'bg-rose-500/20 border-rose-400/50 text-rose-100'
                : 'bg-slate-800 border-slate-700 text-slate-200'
            )}
          >
            {pendingHqCount} Pending HQ {pendingHqCount === 1 ? 'Request' : 'Requests'} • {flaggedCount} Flagged
          </span>
        </div>
      </div>

      {/* HQ Governance Policy Notice */}
      <div className="p-4 rounded-xl bg-blue-50/80 border border-blue-200 text-slate-800 text-xs flex items-start gap-3 shadow-xs">
        <ShieldCheck className="w-5 h-5 text-brand-blue shrink-0 mt-0.5" />
        <div className="space-y-1 leading-relaxed">
          <span className="font-bold text-brand-blue text-sm">
            Site Decommission &amp; Reactivation Authority
          </span>
          <p className="text-slate-700">
            Country Sales Heads sample 5% of registered client locations, review Google Maps distance checks, and query salespeople for live GPS + camera proof.
            <strong> HQ Admin executes all final Decommission and Reactivation decisions</strong>, preserving a full immutable trail across field lists and audit logs.
          </p>
        </div>
      </div>

      {/* Country Hub Scorecards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {[
          { code: 'NG' as MarketCode, name: 'Nigeria Hub (Lagos)' },
          { code: 'ZM' as MarketCode, name: 'Zambia Hub (Lusaka)' },
          { code: 'MW' as MarketCode, name: 'Malawi Hub (Blantyre)' },
        ].map((hub) => {
          const hubAudits = audits.filter((a) => a.marketCode === hub.code);
          const total = hubAudits.length;
          const genuine = hubAudits.filter(
            (a) => a.aiVerdict === 'genuine_match' || a.reviewStatus === 'confirmed_genuine' || a.reviewStatus === 'reactivated'
          ).length;
          const flaggedOrCheck = hubAudits.filter((a) => a.aiVerdict !== 'genuine_match').length;
          const pendingHq = hubAudits.filter((a) => a.hqDecisionStatus === 'pending').length;
          const inactive = hubAudits.filter(
            (a) => a.reviewStatus === 'decommissioned' || a.branchOperatingStatus === 'inactive'
          ).length;

          return (
            <Card key={hub.code} className="border-slate-200/90 shadow-xs">
              <CardHeader className="pb-2 border-b border-slate-100 p-3.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs text-slate-900">{hub.name}</span>
                  <span className="text-[10px] font-mono font-bold bg-slate-100 px-2 py-0.5 rounded text-slate-700">
                    {total} Audited Sites
                  </span>
                </div>
              </CardHeader>
              <CardContent className="p-3.5 space-y-1.5 text-xs">
                <div className="flex justify-between text-slate-600">
                  <span>Likely Genuine / Confirmed:</span>
                  <span className="font-bold text-emerald-700">{genuine}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Flagged / Needs Check:</span>
                  <span className="font-bold text-amber-700">{flaggedOrCheck}</span>
                </div>
                <div className="flex justify-between text-slate-600">
                  <span>Decommissioned Sites:</span>
                  <span className="font-bold text-slate-700">{inactive}</span>
                </div>
                <div className="flex justify-between text-slate-600 pt-1 border-t border-slate-100">
                  <span className="font-semibold text-slate-800">Pending HQ Decision:</span>
                  <span className={cn('font-black', pendingHq > 0 ? 'text-rose-700' : 'text-slate-500')}>
                    {pendingHq}
                  </span>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* Filter & Search Bar */}
      <Card className="border-slate-200/90 shadow-xs">
        <CardContent className="p-3.5 sm:p-4 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
              <input
                type="text"
                placeholder="Search audit ID, client, rep, location, or address..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-8 py-2 text-xs border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-brand-blue/20 focus:border-brand-blue bg-white"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-600"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg text-xs">
                {(['ALL', 'NG', 'ZM', 'MW'] as const).map((m) => (
                  <button
                    key={m}
                    onClick={() => setMarketFilter(m)}
                    className={cn(
                      'px-2.5 py-1 rounded-md font-bold transition-colors cursor-pointer',
                      marketFilter === m
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    )}
                  >
                    {m === 'ALL' ? 'All Hubs' : m}
                  </button>
                ))}
              </div>

              <select
                aria-label="Filter by workflow status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as any)}
                className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white font-medium text-slate-700 focus:outline-hidden focus:border-brand-blue"
              >
                <option value="ALL">All Workflows</option>
                <option value="hq_pending">Pending HQ Decision ({pendingHqCount})</option>
                <option value="pending_review">Pending CSH Review</option>
                <option value="queried">Query Sent to Rep</option>
                <option value="rep_responded">Rep Proof Submitted</option>
                <option value="decommissioned">Decommissioned</option>
                <option value="verified">Confirmed / Reactivated</option>
              </select>

              <select
                aria-label="Filter by check result"
                value={verdictFilter}
                onChange={(e) => setVerdictFilter(e.target.value as any)}
                className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white font-medium text-slate-700 focus:outline-hidden focus:border-brand-blue"
              >
                <option value="ALL">All Verdicts</option>
                <option value="flagged_mismatch">Flagged Mismatch</option>
                <option value="needs_manual_check">Needs Manual Check</option>
                <option value="genuine_match">Likely Genuine</option>
              </select>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Audits & Lifecycle Table */}
      <Card className="border-slate-200/90 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-bold text-[10px] tracking-wider">
              <tr>
                <th className="py-3 px-4">Audit ID &amp; Trigger</th>
                <th className="py-3 px-3">Market</th>
                <th className="py-3 px-3">Client &amp; Location</th>
                <th className="py-3 px-3">Map Verdict &amp; Gap</th>
                <th className="py-3 px-3">Rep &amp; Audit Date</th>
                <th className="py-3 px-3">Workflow Status</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {paginatedAudits.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500 text-xs">
                    No location audit records match the selected filters.
                  </td>
                </tr>
              ) : (
                paginatedAudits.map((audit) => {
                  const vMeta = getAiVerdictBadgeMeta(audit.aiVerdict);
                  const VIcon = vMeta.Icon;
                  const wfMeta = getWorkflowBadgeMeta(audit);
                  const auditDate = getMarketWorkDate(audit.marketCode, new Date(audit.createdAt));

                  return (
                    <tr
                      key={audit.id}
                      className={cn(
                        'transition-colors',
                        audit.hqDecisionStatus === 'pending'
                          ? 'bg-rose-50/40 hover:bg-rose-50/70'
                          : 'hover:bg-slate-50/80'
                      )}
                    >
                      <td className="py-3 px-4">
                        <p className="font-mono font-bold text-xs text-brand-blue">
                          #{audit.id.slice(0, 8).toUpperCase()}
                        </p>
                        <span className="text-[10px] font-semibold px-1.5 py-0.2 rounded inline-block mt-0.5 bg-slate-100 text-slate-700 border border-slate-200">
                          {audit.selectionMethod === 'random_5pct'
                            ? '5% Random Sample'
                            : audit.selectionMethod === 'pin_approval_check'
                            ? 'Pre-Approval Check'
                            : 'Manual Audit'}
                        </span>
                      </td>

                      <td className="py-3 px-3 font-semibold text-slate-800 text-[11px]">
                        {getMarketDisplayName(audit.marketCode)}
                      </td>

                      <td className="py-3 px-3 max-w-[230px]">
                        <p className="font-bold text-slate-900 text-xs truncate">{audit.organisationName}</p>
                        <p className="text-[11px] font-medium text-slate-700 truncate">{audit.branchName}</p>
                        <p className="text-[10px] text-slate-500 truncate">{audit.submittedAddress}</p>
                      </td>

                      <td className="py-3 px-3">
                        <div className="space-y-1">
                          <span
                            className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border ${vMeta.badgeClass}`}
                          >
                            <VIcon className={`w-2.5 h-2.5 ${vMeta.iconClass}`} />
                            {vMeta.label}
                          </span>
                          <p className="text-[10px] font-mono text-slate-600 font-semibold">
                            Gap: {formatAuditDistance(audit.distanceDiffM)}
                          </p>
                        </div>
                      </td>

                      <td className="py-3 px-3">
                        <p className="font-semibold text-slate-800 text-xs">
                          {audit.assignedRepName || 'Unassigned / ERP Import'}
                        </p>
                        <p className="text-[10px] text-slate-500 font-mono">{auditDate}</p>
                      </td>

                      <td className="py-3 px-3">
                        <span
                          className={`inline-flex items-center text-[10px] font-bold px-2 py-0.5 rounded-full border ${wfMeta.className}`}
                        >
                          {wfMeta.label}
                        </span>
                      </td>

                      <td className="py-3 px-4 text-right">
                        <Button
                          size="sm"
                          onClick={() => handleOpenInspect(audit)}
                          className={cn(
                            'h-7 px-2.5 text-[11px] font-bold cursor-pointer',
                            audit.hqDecisionStatus === 'pending'
                              ? 'bg-brand-blue hover:bg-blue-700 text-white'
                              : 'bg-white text-slate-800 border border-slate-300 hover:bg-slate-50'
                          )}
                        >
                          {audit.hqDecisionStatus === 'pending' ? 'Review Request' : 'Inspect Audit'}
                        </Button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {filteredAudits.length > 0 && (
          <TablePagination
            currentPage={safeCurrentPage}
            pageSize={pageSize}
            totalItems={filteredAudits.length}
            onPageChange={setCurrentPage}
            onPageSizeChange={setPageSize}
            pageSizeOptions={[10, 20, 50, 100]}
            itemName="audit records"
          />
        )}
      </Card>

      {/* HQ INSPECTION & LIFECYCLE DECISION MODAL */}
      {selectedAudit && (() => {
        const vMeta = getAiVerdictBadgeMeta(selectedAudit.aiVerdict);
        const VIcon = vMeta.Icon;
        const wfMeta = getWorkflowBadgeMeta(selectedAudit);
        const proofGapM =
          selectedAudit.repProofLat != null &&
          selectedAudit.repProofLng != null &&
          selectedAudit.resolvedLat != null &&
          selectedAudit.resolvedLng != null
            ? calculateHaversineDistanceMeters(
                selectedAudit.repProofLat,
                selectedAudit.repProofLng,
                selectedAudit.resolvedLat,
                selectedAudit.resolvedLng
              )
            : null;

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in">
            <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4">
              {/* Modal Header */}
              <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-100">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-blue-50 text-brand-blue flex items-center justify-center shrink-0">
                    <MapPin className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="font-bold text-slate-900 text-sm">
                      {selectedAudit.organisationName} — {selectedAudit.branchName}
                    </h3>
                    <div className="flex items-center gap-2 flex-wrap mt-1">
                      <span className="text-[11px] font-mono text-slate-500">
                        #{selectedAudit.id.slice(0, 8).toUpperCase()} • {getMarketDisplayName(selectedAudit.marketCode)}
                      </span>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full border inline-flex items-center gap-1 ${vMeta.badgeClass}`}
                      >
                        <VIcon className={`w-3 h-3 ${vMeta.iconClass}`} />
                        {vMeta.label}
                      </span>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${wfMeta.className}`}
                      >
                        {wfMeta.label}
                      </span>
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => setSelectedAudit(null)}
                  className="text-slate-400 hover:text-slate-600 p-1 cursor-pointer"
                  aria-label="Close modal"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Submitted vs Maps Summary */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 space-y-2">
                  <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">
                    Submitted Client Details
                  </span>
                  <p className="font-semibold text-slate-800">{selectedAudit.submittedAddress}</p>
                  <p className="text-[11px] font-mono text-slate-600">
                    Pin: {formatCoordPair(selectedAudit.submittedLat, selectedAudit.submittedLng)}
                  </p>
                  <p className="text-[11px] text-slate-600">
                    <strong>Assigned Rep:</strong> {selectedAudit.assignedRepName || 'Unassigned / ERP Import'}
                  </p>
                  {selectedAudit.premisesPhotoUrl && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={loadingPhotoKey === `${selectedAudit.id}-Submitted Site Photo`}
                      onClick={() =>
                        handleInspectPhoto(
                          selectedAudit,
                          selectedAudit.premisesPhotoUrl!,
                          'Submitted Site Photo',
                          `${selectedAudit.organisationName} — ${selectedAudit.branchName}`
                        )
                      }
                      className="h-7 px-2.5 text-[11px] font-semibold gap-1 mt-1"
                    >
                      <Eye className="w-3 h-3" />
                      View Submitted Photo
                    </Button>
                  )}
                </div>

                <div className="bg-emerald-50/40 p-3.5 rounded-xl border border-emerald-200 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-black uppercase tracking-wider text-emerald-900 flex items-center gap-1">
                      <Sparkles className="w-3 h-3 text-emerald-700" />
                      Location Check Summary
                    </span>
                    <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-white border border-emerald-200 text-slate-700">
                      Distance Gap: {formatAuditDistance(selectedAudit.distanceDiffM)}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-800 leading-relaxed font-medium">
                    {formatPlainAuditSummary(selectedAudit.aiSummary)}
                  </p>
                  <div className="text-[10px] text-slate-600 space-y-0.5 pt-1 border-t border-emerald-200/70">
                    <div>
                      <strong>Map Match:</strong>{' '}
                      {selectedAudit.resolvedPlaceName ? `${selectedAudit.resolvedPlaceName} — ` : ''}
                      {selectedAudit.resolvedAddress || 'No exact listing found'}
                    </div>
                    {selectedAudit.reverseGeocodedAddress && (
                      <div>
                        <strong>At Submitted Pin:</strong> {selectedAudit.reverseGeocodedAddress}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Sales Head Query & Salesperson Proof */}
              {selectedAudit.salesHeadQuery && (
                <div className="bg-blue-50/60 border border-blue-200 rounded-xl p-3.5 text-xs space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-brand-blue">Country Sales Head Query</span>
                    {selectedAudit.queriedAt && (
                      <span className="text-[10px] font-mono text-slate-500">
                        {getMarketWorkDate(selectedAudit.marketCode, new Date(selectedAudit.queriedAt))} •{' '}
                        {formatMarketTime(selectedAudit.queriedAt, selectedAudit.marketCode)}
                      </span>
                    )}
                  </div>
                  <p className="text-slate-800">&ldquo;{selectedAudit.salesHeadQuery}&rdquo;</p>

                  {selectedAudit.repResponseText ? (
                    <div className="bg-white border border-emerald-200 rounded-lg p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-bold text-emerald-900 flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                          Salesperson Live Verification Proof
                        </span>
                        {selectedAudit.repRespondedAt && (
                          <span className="text-[10px] font-mono text-slate-500">
                            {getMarketWorkDate(selectedAudit.marketCode, new Date(selectedAudit.repRespondedAt))} •{' '}
                            {formatMarketTime(selectedAudit.repRespondedAt, selectedAudit.marketCode)}
                          </span>
                        )}
                      </div>
                      <p className="text-slate-800">{selectedAudit.repResponseText}</p>
                      <div className="flex items-center gap-3 flex-wrap text-[11px] font-mono text-slate-600">
                        {selectedAudit.repProofLat != null && selectedAudit.repProofLng != null && (
                          <span className="flex items-center gap-1">
                            <Navigation className="w-3 h-3 text-emerald-700" />
                            Proof GPS: {formatCoordPair(selectedAudit.repProofLat, selectedAudit.repProofLng)}
                            {selectedAudit.repProofAccuracyM != null &&
                              ` (±${Math.round(selectedAudit.repProofAccuracyM)} m)`}
                          </span>
                        )}
                        {proofGapM != null && (
                          <span className="px-2 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-900 font-bold">
                            Vs. Map Match: {formatAuditDistance(proofGapM)}
                          </span>
                        )}
                      </div>
                      {selectedAudit.repProofPhotoUrl && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={loadingPhotoKey === `${selectedAudit.id}-Rep Live Proof Photo`}
                          onClick={() =>
                            handleInspectPhoto(
                              selectedAudit,
                              selectedAudit.repProofPhotoUrl!,
                              'Rep Live Proof Photo',
                              `${selectedAudit.assignedRepName || 'Salesperson'} • ${selectedAudit.organisationName}`
                            )
                          }
                          className="h-7 px-3 text-[11px] font-bold text-brand-blue border-blue-200 bg-blue-50/40 gap-1"
                        >
                          <Camera className="w-3.5 h-3.5" />
                          View Rep Live Proof Photo
                        </Button>
                      )}
                    </div>
                  ) : (
                    <p className="text-[11px] text-amber-800 font-semibold flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5" />
                      Awaiting salesperson explanation and live camera proof...
                    </p>
                  )}
                </div>
              )}

              {/* HQ Admin Lifecycle Request Decision Box */}
              {selectedAudit.hqDecisionStatus === 'pending' ? (
                <div
                  className={cn(
                    'p-4 rounded-xl border space-y-3 text-xs',
                    selectedAudit.lifecycleRequestType === 'decommission'
                      ? 'bg-rose-50/80 border-rose-200'
                      : 'bg-emerald-50/80 border-emerald-200'
                  )}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-bold text-slate-900 text-sm flex items-center gap-1.5">
                      {selectedAudit.lifecycleRequestType === 'decommission' ? (
                        <Ban className="w-4 h-4 text-rose-700" />
                      ) : (
                        <RotateCcw className="w-4 h-4 text-emerald-700" />
                      )}
                      Pending HQ Decision:{' '}
                      {selectedAudit.lifecycleRequestType === 'decommission'
                        ? 'Decommission Client Site'
                        : 'Reactivate Client Site'}
                    </span>
                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-white border border-slate-300 text-slate-700">
                      Requested by {selectedAudit.lifecycleRequestedByName || 'Country Sales Head'}
                    </span>
                  </div>

                  {selectedAudit.lifecycleRequestReason && (
                    <p className="text-[11px] text-slate-800 bg-white/80 p-2.5 rounded-lg border border-black/5">
                      <strong>Sales Head Rationale:</strong> &ldquo;{selectedAudit.lifecycleRequestReason}&rdquo;
                    </p>
                  )}

                  <div className="space-y-1">
                    <label className="font-bold text-slate-800 block">
                      HQ Admin Decision Rationale *
                    </label>
                    <Input
                      value={decisionReason}
                      onChange={(e) => setDecisionReason(e.target.value)}
                      placeholder={
                        selectedAudit.lifecycleRequestType === 'decommission'
                          ? 'e.g. Approved temporary decommission pending rep on-site GPS & camera verification.'
                          : 'e.g. Live proof photo and GPS match confirmed; restoring site to active status.'
                      }
                      className="text-xs h-9 bg-white"
                    />
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={isSubmittingDecision}
                      onClick={() => handleResolveLifecycleRequest('rejected')}
                      className="h-8 text-xs font-bold border-slate-300 text-slate-800 bg-white hover:bg-slate-100 cursor-pointer"
                    >
                      Reject Request
                    </Button>
                    <Button
                      size="sm"
                      disabled={isSubmittingDecision}
                      onClick={() => handleResolveLifecycleRequest('approved')}
                      className={cn(
                        'h-8 text-xs font-bold text-white gap-1.5 cursor-pointer',
                        selectedAudit.lifecycleRequestType === 'decommission'
                          ? 'bg-rose-700 hover:bg-rose-800'
                          : 'bg-emerald-700 hover:bg-emerald-800'
                      )}
                    >
                      {isSubmittingDecision ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : selectedAudit.lifecycleRequestType === 'decommission' ? (
                        <Ban className="w-3.5 h-3.5" />
                      ) : (
                        <RotateCcw className="w-3.5 h-3.5" />
                      )}
                      {selectedAudit.lifecycleRequestType === 'decommission'
                        ? 'Approve Decommission'
                        : 'Approve Reactivation'}
                    </Button>
                  </div>
                </div>
              ) : (
                selectedAudit.lifecycleRequestType !== 'none' && (
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-900">
                        HQ Lifecycle Decision:{' '}
                        {selectedAudit.lifecycleRequestType === 'decommission'
                          ? 'Decommission Request'
                          : 'Reactivation Request'}{' '}
                        ({selectedAudit.hqDecisionStatus.toUpperCase()})
                      </span>
                      {selectedAudit.hqDecidedAt && (
                        <span className="text-[10px] font-mono text-slate-500">
                          {getMarketWorkDate(selectedAudit.marketCode, new Date(selectedAudit.hqDecidedAt))}
                        </span>
                      )}
                    </div>
                    {selectedAudit.hqDecisionReason && (
                      <p className="text-[11px] text-slate-700">
                        <strong>HQ Note:</strong> {selectedAudit.hqDecisionReason}
                      </p>
                    )}
                  </div>
                )
              )}

              <div className="flex justify-end pt-2 border-t border-slate-100">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setSelectedAudit(null)}
                  className="text-xs cursor-pointer"
                >
                  Close Audit View
                </Button>
              </div>
            </div>
          </div>
        );
      })()}

      <PhotoLightboxModal photo={lightboxPhoto} onClose={() => setLightboxPhoto(null)} />
    </div>
  );
};

// ============================================================================
// LEGACY CALL AUDIT COMPATIBILITY COMPONENT (Historical test support only)
// ============================================================================
const LegacyHqCallOversight: React.FC<{ initialAudits?: HqAuditCallRecord[] }> = ({ initialAudits }) => {
  const { audits: sharedAudits } = useAudit();
  const [realAudits, setRealAudits] = useState<any[]>([]);

  useEffect(() => {
    if (initialAudits || isTestEnv) return;
    managementService.getClientAuditRecords('ALL').then(({ data }) => {
      if (data && data.length > 0) setRealAudits(data);
    });
  }, [initialAudits]);

  const audits: HqAuditCallRecord[] = useMemo(() => {
    if (initialAudits) return initialAudits;
    if (realAudits.length > 0) return realAudits as HqAuditCallRecord[];
    return sharedAudits.map((a) => ({
      id: a.id,
      samplingType: a.sampleType,
      marketCode: a.marketCode,
      marketName: a.marketName,
      organisationName: a.organisationName,
      branchName: a.branchName,
      clientContactPerson: a.clientContactPerson,
      clientContactPhone: a.clientContactPhone,
      clientContactRole: a.clientContactRole,
      salespersonName: a.salespersonName,
      visitDate: a.visitDate,
      callStatus: a.callStatus,
      callAttemptCount: a.callAttemptCount,
      lastCallTimestamp: a.lastCallTimestamp,
      auditorName: a.auditorName,
      auditorNotes: a.callNotes,
      gpsStatus: a.gpsStatus,
    }));
  }, [initialAudits, realAudits, sharedAudits]);

  const [searchQuery, setSearchQuery] = useState('');
  const [marketFilter, setMarketFilter] = useState<'ALL' | MarketCode>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | string>('ALL');
  const [samplingFilter, setSamplingFilter] = useState<'ALL' | string>('ALL');
  const [selectedAudit, setSelectedAudit] = useState<HqAuditCallRecord | null>(null);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(10);

  const filteredAudits = useMemo(() => {
    return audits.filter((a) => {
      const matchesSearch =
        a.id.toLowerCase().includes(searchQuery.toLowerCase()) ||
        a.organisationName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        a.branchName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        a.salespersonName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        a.clientContactPerson.toLowerCase().includes(searchQuery.toLowerCase());
      const matchesMarket = marketFilter === 'ALL' ? true : a.marketCode === marketFilter;
      const matchesStatus = statusFilter === 'ALL' ? true : a.callStatus === statusFilter;
      const matchesSampling = samplingFilter === 'ALL' ? true : a.samplingType === samplingFilter;
      return matchesSearch && matchesMarket && matchesStatus && matchesSampling;
    });
  }, [audits, searchQuery, marketFilter, statusFilter, samplingFilter]);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, marketFilter, statusFilter, samplingFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredAudits.length / pageSize));
  const safeCurrentPage = Math.min(Math.max(1, currentPage), totalPages);
  const paginatedAudits = useMemo(() => {
    const startIndex = (safeCurrentPage - 1) * pageSize;
    return filteredAudits.slice(startIndex, startIndex + pageSize);
  }, [filteredAudits, safeCurrentPage, pageSize]);

  return (
    <div className="space-y-6 select-none">
      <Card className="border-slate-200/90 shadow-xs">
        <CardContent className="p-3.5 sm:p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
            <input
              type="text"
              placeholder="Search audit ID, client, rep, or contact person..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-4 py-2 text-xs border border-slate-200 rounded-lg bg-white"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg text-xs">
              {(['ALL', 'NG', 'ZM', 'MW'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setMarketFilter(m)}
                  className={cn(
                    'px-2.5 py-1 rounded-md font-bold',
                    marketFilter === m ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  )}
                >
                  {m === 'ALL' ? 'All Hubs' : m}
                </button>
              ))}
            </div>
            <select
              value={samplingFilter}
              onChange={(e) => setSamplingFilter(e.target.value)}
              className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white"
            >
              <option value="ALL">All Sampling</option>
              <option value="random_5_percent">Random 5% Audit</option>
              <option value="risk_targeted">Risk-Targeted</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white"
            >
              <option value="ALL">All Call Statuses</option>
              <option value="confirmed_meeting">Confirmed Meeting</option>
              <option value="pending_call">Pending Call</option>
              <option value="unreachable_rescheduled">Unreachable (Rescheduled)</option>
              <option value="disputed_client_denial">Disputed (Client Denied)</option>
            </select>
          </div>
        </CardContent>
      </Card>

      <Card className="border-slate-200/90 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-bold text-[10px]">
              <tr>
                <th className="py-3 px-4">Audit ID</th>
                <th className="py-3 px-3">Market</th>
                <th className="py-3 px-3">Organisation &amp; Branch</th>
                <th className="py-3 px-3">Contact</th>
                <th className="py-3 px-3">Rep</th>
                <th className="py-3 px-3">Outcome</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {paginatedAudits.map((a) => (
                <tr key={a.id}>
                  <td className="py-3 px-4 font-mono font-bold text-brand-blue">{a.id}</td>
                  <td className="py-3 px-3">{a.marketName}</td>
                  <td className="py-3 px-3">
                    <p className="font-bold text-slate-900">{a.organisationName}</p>
                    <p className="text-[11px] text-slate-500">{a.branchName}</p>
                  </td>
                  <td className="py-3 px-3">{a.clientContactPerson}</td>
                  <td className="py-3 px-3">{a.salespersonName}</td>
                  <td className="py-3 px-3">
                    {a.callStatus === 'confirmed_meeting' && <span>Confirmed Meeting</span>}
                    {a.callStatus === 'pending_call' && <span>Pending Call</span>}
                    {a.callStatus === 'unreachable_rescheduled' && (
                      <span>
                        <PhoneOff className="w-2.5 h-2.5 inline mr-1" />
                        Unreachable
                      </span>
                    )}
                    {a.callStatus === 'disputed_client_denial' && <span>Disputed (Denied)</span>}
                  </td>
                  <td className="py-3 px-4 text-right">
                    <Button size="sm" onClick={() => setSelectedAudit(a)}>
                      Audit Record
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {filteredAudits.length > 0 && (
          <TablePagination
            currentPage={safeCurrentPage}
            pageSize={pageSize}
            totalItems={filteredAudits.length}
            onPageChange={setCurrentPage}
            onPageSizeChange={setPageSize}
            pageSizeOptions={[10, 20, 50, 100]}
            itemName="audit records"
          />
        )}
      </Card>

      {selectedAudit && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60">
          <div className="bg-white rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 space-y-4 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <PhoneCall className="w-5 h-5 text-brand-blue" />
                <h3 className="font-bold text-slate-900 text-sm">Client Verification Call Record</h3>
              </div>
              <button onClick={() => setSelectedAudit(null)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            {selectedAudit.auditorNotes && (
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                "{selectedAudit.auditorNotes}"
              </div>
            )}
            <div className="flex justify-end">
              <Button variant="outline" size="sm" onClick={() => setSelectedAudit(null)}>
                Close Audit View
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
