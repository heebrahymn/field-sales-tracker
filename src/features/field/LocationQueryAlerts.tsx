import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import {
  locationAuditService,
  ClientLocationAuditRecord,
} from '@/services/locationAuditService';
import { LocationAuditProofModal } from '@/features/field/LocationAuditProofModal';
import { emitBadgeCountsChanged } from '@/utils/badgeSync';
import { MapPin, AlertTriangle, CheckCircle2, Clock } from 'lucide-react';

interface LocationQueryAlertsProps {
  onProofSubmittedNotice?: (message: string) => void;
}

export const LocationQueryAlerts: React.FC<LocationQueryAlertsProps> = ({
  onProofSubmittedNotice,
}) => {
  const [queries, setQueries] = useState<ClientLocationAuditRecord[]>([]);
  const [activeAuditForModal, setActiveAuditForModal] =
    useState<ClientLocationAuditRecord | null>(null);

  const loadQueries = useCallback(async () => {
    try {
      const { data } = await locationAuditService.getMyQueriedLocationAudits();
      setQueries(data || []);
    } catch {
      // Quietly handle when offline
    }
  }, []);

  useEffect(() => {
    loadQueries();
  }, [loadQueries]);

  const actionableQueries = queries.filter(
    (q) =>
      q.reviewStatus === 'queried_salesperson' ||
      (q.reviewStatus === 'decommissioned' && Boolean(q.salesHeadQuery))
  );
  const submittedProofs = queries.filter((q) => q.reviewStatus === 'rep_responded');

  if (actionableQueries.length === 0 && submittedProofs.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2.5">
      {actionableQueries.map((q) => {
        const isDecommissioned =
          q.branchOperatingStatus === 'inactive' || q.reviewStatus === 'decommissioned';
        return (
          <div
            key={q.id}
            className={`p-3.5 rounded-xl border border-l-4 text-xs space-y-2 shadow-2xs ${
              isDecommissioned
                ? 'bg-rose-50/90 border-rose-200 border-l-rose-500 text-rose-950'
                : 'bg-amber-50/90 border-amber-200 border-l-amber-500 text-amber-950'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <div
                className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
                  isDecommissioned
                    ? 'bg-rose-100 text-rose-700'
                    : 'bg-amber-100 text-amber-700'
                }`}
              >
                <AlertTriangle className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-bold leading-snug">
                    Location Query: {q.organisationName} — {q.branchName}
                  </span>
                  {isDecommissioned && (
                    <span className="text-[10px] font-bold bg-rose-100 text-rose-900 border border-rose-300 px-1.5 py-0.5 rounded">
                      Temporarily Decommissioned
                    </span>
                  )}
                </div>
                <p className="text-[11px] opacity-90 flex items-center gap-1">
                  <MapPin className="w-3 h-3 shrink-0" />
                  <span>{q.submittedAddress}</span>
                </p>
                <p className="text-[11px] font-medium bg-white/80 rounded-lg p-2 border border-black/5">
                  &ldquo;{q.salesHeadQuery}&rdquo;
                </p>
              </div>
            </div>

            <Button
              size="sm"
              onClick={() => setActiveAuditForModal(q)}
              className="w-full sm:w-auto text-xs font-bold h-9 bg-brand-blue hover:bg-blue-700 text-white"
            >
              Submit GPS &amp; Photo Proof
            </Button>
          </div>
        );
      })}

      {submittedProofs.map((q) => (
        <div
          key={q.id}
          className="p-3 rounded-xl border border-indigo-200 border-l-4 border-l-indigo-500 bg-indigo-50/70 text-xs flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-indigo-600 shrink-0" />
            <div className="min-w-0">
              <p className="font-bold text-indigo-950 truncate">
                Proof Submitted: {q.organisationName} — {q.branchName}
              </p>
              <p className="text-[11px] text-indigo-800 flex items-center gap-1">
                <Clock className="w-3 h-3 shrink-0" />
                Awaiting Country Sales Head &amp; HQ review
              </p>
            </div>
          </div>
        </div>
      ))}

      <LocationAuditProofModal
        audit={activeAuditForModal}
        isOpen={Boolean(activeAuditForModal)}
        onClose={() => setActiveAuditForModal(null)}
        onSubmitted={async () => {
          const submittedTarget = activeAuditForModal;
          await loadQueries();
          emitBadgeCountsChanged();
          if (onProofSubmittedNotice && submittedTarget) {
            onProofSubmittedNotice(
              `Location proof for "${submittedTarget.organisationName} — ${submittedTarget.branchName}" sent to Country Sales Head.`
            );
          }
        }}
      />
    </div>
  );
};
