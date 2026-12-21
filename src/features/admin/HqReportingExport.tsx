import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  FileSpreadsheet,
  Download,
  CheckCircle2,
  Clock,
  ShieldCheck,
  AlertTriangle,
  RefreshCw,
  Loader2,
  Calendar,
  Info,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { MarketCode } from '@/context/AuthContext';
import { TablePagination } from '@/components/ui/table-pagination';
import { formatUserFriendlyError } from '@/utils/errorMessages';
import {
  hqReportingService,
  HQ_REPORT_DEFINITIONS,
  HqReportTypeId,
  HqReportTimeframe,
  ExportHistoryRecord,
  resolveReportDateRange,
} from '@/services/hqReportingService';

export type { ExportHistoryRecord };

export const HqReportingExport: React.FC = () => {
  const [selectedReportId, setSelectedReportId] = useState<HqReportTypeId>('visit_activity_master');
  const [selectedMarket, setSelectedMarket] = useState<MarketCode | 'ALL'>('ALL');
  const [dateRange, setDateRange] = useState<HqReportTimeframe>('this_week');

  const initialWindow = useMemo(
    () => resolveReportDateRange('this_week', 'ALL'),
    []
  );
  const [customStartDate, setCustomStartDate] = useState<string>(initialWindow.startDate);
  const [customEndDate, setCustomEndDate] = useState<string>(initialWindow.endDate);

  const [history, setHistory] = useState<ExportHistoryRecord[]>([]);
  const [sessionFileSizes, setSessionFileSizes] = useState<Record<string, string>>({});
  const [historyMarketFilter, setHistoryMarketFilter] = useState<'ALL' | MarketCode>('ALL');
  const [historyPage, setHistoryPage] = useState<number>(1);
  const [historyPageSize, setHistoryPageSize] = useState<number>(10);
  const [isLoadingHistory, setIsLoadingHistory] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [isExporting, setIsExporting] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  const selectedReport = useMemo(
    () => HQ_REPORT_DEFINITIONS.find((r) => r.id === selectedReportId) || HQ_REPORT_DEFINITIONS[0],
    [selectedReportId]
  );

  const resolvedWindow = useMemo(
    () => resolveReportDateRange(dateRange, selectedMarket, customStartDate, customEndDate),
    [dateRange, selectedMarket, customStartDate, customEndDate]
  );

  const loadExportHistory = useCallback(async () => {
    setIsLoadingHistory(true);
    setHistoryError(null);
    try {
      const { data, error } = await hqReportingService.getExportHistory(100);
      if (error) {
        setHistoryError(
          formatUserFriendlyError(error, 'admin', 'Unable to load export audit history right now.')
        );
      } else {
        setHistory(data || []);
      }
    } catch (err: any) {
      setHistoryError(
        formatUserFriendlyError(err, 'admin', 'Unable to load export audit history right now.')
      );
    } finally {
      setIsLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    loadExportHistory();
  }, [loadExportHistory]);

  const filteredHistory = useMemo(() => {
    if (historyMarketFilter === 'ALL') return history;
    return history.filter((h) => h.marketCode === historyMarketFilter);
  }, [history, historyMarketFilter]);

  useEffect(() => {
    setHistoryPage(1);
  }, [historyMarketFilter]);

  const totalHistoryPages = Math.max(1, Math.ceil(filteredHistory.length / historyPageSize));
  const safeHistoryPage = Math.min(Math.max(1, historyPage), totalHistoryPages);
  const paginatedHistory = useMemo(() => {
    const startIdx = (safeHistoryPage - 1) * historyPageSize;
    return filteredHistory.slice(startIdx, startIdx + historyPageSize);
  }, [filteredHistory, safeHistoryPage, historyPageSize]);

  const handleGenerateExport = async () => {
    if (dateRange === 'custom' && customStartDate && customEndDate && customStartDate > customEndDate) {
      setNotice({
        type: 'error',
        text: 'Start date must be on or before end date for a custom export window.',
      });
      return;
    }

    setIsExporting(true);
    setNotice(null);

    try {
      const res = await hqReportingService.generateAndDownloadHqReport({
        reportId: selectedReportId,
        marketCode: selectedMarket,
        timeframe: dateRange,
        customStartDate: dateRange === 'custom' ? customStartDate : undefined,
        customEndDate: dateRange === 'custom' ? customEndDate : undefined,
      });

      if (res.error) {
        setNotice({
          type: 'error',
          text: formatUserFriendlyError(
            res.error,
            'admin',
            'Unable to generate this CSV report right now. Please try again.'
          ),
        });
        return;
      }

      if (res.exportJobId) {
        setSessionFileSizes((prev) => ({
          ...prev,
          [res.exportJobId!]: res.fileSizeLabel,
        }));
      }

      if (res.rowCount === 0) {
        setNotice({
          type: 'info',
          text: `Downloaded ${res.filename} (${res.fileSizeLabel}) with column headers only — 0 live records matched ${res.marketName} (${res.startDate} to ${res.endDate}).`,
        });
      } else {
        setNotice({
          type: 'success',
          text: `Downloaded ${res.reportName} for ${res.marketName} (${res.startDate} to ${res.endDate}): ${res.rowCount.toLocaleString()} live ${
            res.rowCount === 1 ? 'row' : 'rows'
          } (${res.fileSizeLabel}). All cells sanitized against formula injection${
            res.auditPersisted ? ' and logged to Export Audit Trail.' : '.'
          }`,
        });
      }

      await loadExportHistory();
    } catch (err: any) {
      setNotice({
        type: 'error',
        text: formatUserFriendlyError(
          err,
          'admin',
          'Unable to generate this CSV report right now. Please try again.'
        ),
      });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="space-y-6 select-none">
      {/* Header Banner */}
      <div className="bg-slate-900 text-white rounded-xl p-4 sm:p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-sm border border-slate-800">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-emerald-600/30 border border-emerald-500/40 flex items-center justify-center text-emerald-400">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-bold text-white tracking-tight">
                Enterprise Reporting &amp; Audited Data Exports
              </h2>
              <p className="text-xs text-slate-300 font-medium">
                Live sanitized CSV extracts from Supabase for cross-market operational audits and executive oversight
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[11px] bg-slate-800 border border-slate-700 px-3 py-1 rounded-md text-slate-200 font-mono font-semibold">
            CWE-1236 Sanitization Active
          </span>
        </div>
      </div>

      {/* SECURITY / SANITIZATION NOTICE */}
      <div className="p-3.5 rounded-xl bg-blue-50/80 border border-blue-200 text-slate-800 text-xs flex items-start gap-3">
        <ShieldCheck className="w-4 h-4 text-brand-blue shrink-0 mt-0.5" />
        <div className="space-y-1 leading-relaxed">
          <span className="font-bold text-brand-blue">CWE-1236 Formula Injection Defense &amp; Scope Policy</span>
          <p className="text-slate-600">
            All generated spreadsheet extracts neutralize dynamic execution characters (<code>=</code>, <code>+</code>, <code>-</code>, <code>@</code>, tab, and carriage return) before RFC-4180 quotation and record an audit entry in <code>export_jobs</code>.
            Reports contain operational verification data only and do <strong>NOT</strong> include commercial sales quotas, quotation values, or pipeline metrics.
          </p>
        </div>
      </div>

      {notice && (
        <div
          role={notice.type === 'error' ? 'alert' : 'status'}
          className={cn(
            'p-3.5 rounded-xl border text-xs flex items-center justify-between gap-2',
            notice.type === 'error'
              ? 'bg-rose-50 border-rose-300 text-rose-900'
              : notice.type === 'info'
              ? 'bg-amber-50 border-amber-300 text-amber-950'
              : 'bg-emerald-50 border-emerald-300 text-emerald-900'
          )}
        >
          <div className="flex items-center gap-2">
            {notice.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            ) : notice.type === 'info' ? (
              <Info className="w-4 h-4 text-amber-700 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            )}
            <span className="font-medium">{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-xs font-bold opacity-60 hover:opacity-100 px-1 cursor-pointer"
            aria-label="Dismiss notice"
          >
            ✕
          </button>
        </div>
      )}

      {/* Export Generation Console */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Step 1: Select Report */}
        <Card className="border-slate-200/90 shadow-xs lg:col-span-2">
          <CardHeader className="pb-3 border-b border-slate-100 p-4 sm:p-5">
            <CardTitle className="text-sm font-bold text-slate-900">
              1. Select Standard Operational Report
            </CardTitle>
            <p className="text-[11px] text-slate-500 font-medium">
              Each report pulls live operational data directly from Supabase
            </p>
          </CardHeader>
          <CardContent className="p-4 sm:p-5 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {HQ_REPORT_DEFINITIONS.map((rep) => {
                const isSelected = selectedReportId === rep.id;
                return (
                  <button
                    key={rep.id}
                    type="button"
                    onClick={() => setSelectedReportId(rep.id)}
                    className={cn(
                      'p-3.5 rounded-xl border text-left transition-all flex flex-col justify-between min-h-[115px] cursor-pointer',
                      isSelected
                        ? 'border-brand-blue bg-blue-50/60 ring-2 ring-brand-blue/20'
                        : 'border-slate-200 hover:border-slate-300 bg-white'
                    )}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-1 mb-1">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                          {rep.category}
                        </span>
                        {isSelected && (
                          <span className="w-2 h-2 rounded-full bg-brand-blue shrink-0" />
                        )}
                      </div>
                      <h4 className="font-bold text-slate-900 text-xs leading-snug">{rep.name}</h4>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-2 leading-relaxed">{rep.desc}</p>
                  </button>
                );
              })}
            </div>
          </CardContent>
        </Card>

        {/* Step 2: Scope & Download */}
        <Card className="border-slate-200/90 shadow-xs">
          <CardHeader className="pb-3 border-b border-slate-100 p-4 sm:p-5">
            <CardTitle className="text-sm font-bold text-slate-900">
              2. Filter Scope &amp; Generate
            </CardTitle>
            <p className="text-[11px] text-slate-500 font-medium">
              Specify territory and reporting window
            </p>
          </CardHeader>
          <CardContent className="p-4 sm:p-5 space-y-4 text-xs">
            {/* Territory */}
            <div>
              <label className="block font-bold text-slate-700 mb-1.5 uppercase tracking-wider text-[10px]">
                Regional Market Scope
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {[
                  { code: 'ALL' as const, label: 'All Markets' },
                  { code: 'NG' as const, label: 'Nigeria' },
                  { code: 'ZM' as const, label: 'Zambia' },
                  { code: 'MW' as const, label: 'Malawi' },
                ].map((m) => (
                  <button
                    key={m.code}
                    type="button"
                    onClick={() => setSelectedMarket(m.code)}
                    className={cn(
                      'py-2 px-2.5 rounded-lg font-bold text-xs border text-center transition-all cursor-pointer',
                      selectedMarket === m.code
                        ? 'bg-brand-blue text-white border-brand-blue shadow-xs'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    )}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Date Range */}
            <div>
              <label className="block font-bold text-slate-700 mb-1.5 uppercase tracking-wider text-[10px]">
                Reporting Timeframe
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {[
                  { id: 'today' as const, label: "Today's Activity" },
                  { id: 'this_week' as const, label: 'Last 7 Days' },
                  { id: 'this_month' as const, label: 'Current Month' },
                  { id: 'quarter' as const, label: 'Quarter to Date' },
                ].map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => setDateRange(d.id)}
                    className={cn(
                      'py-2 px-2.5 rounded-lg font-bold text-xs border text-center transition-all cursor-pointer',
                      dateRange === d.id
                        ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    )}
                  >
                    {d.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => setDateRange('custom')}
                className={cn(
                  'mt-1.5 w-full py-2 px-2.5 rounded-lg font-bold text-xs border text-center transition-all flex items-center justify-center gap-1.5 cursor-pointer',
                  dateRange === 'custom'
                    ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                )}
              >
                <Calendar className="w-3.5 h-3.5" />
                Custom Date Range
              </button>

              {dateRange === 'custom' && (
                <div className="mt-2.5 grid grid-cols-2 gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200">
                  <div>
                    <label htmlFor="hq-export-start-date" className="block text-[10px] font-bold text-slate-600 mb-1">
                      From
                    </label>
                    <input
                      id="hq-export-start-date"
                      type="date"
                      value={customStartDate}
                      onChange={(e) => setCustomStartDate(e.target.value)}
                      className="w-full h-8 px-2 text-xs bg-white border border-slate-300 rounded-md font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="hq-export-end-date" className="block text-[10px] font-bold text-slate-600 mb-1">
                      To
                    </label>
                    <input
                      id="hq-export-end-date"
                      type="date"
                      value={customEndDate}
                      onChange={(e) => setCustomEndDate(e.target.value)}
                      className="w-full h-8 px-2 text-xs bg-white border border-slate-300 rounded-md font-mono"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Resolved Window Summary */}
            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600 space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-700">Active Window:</span>
                <span className="font-mono font-bold text-slate-900">
                  {resolvedWindow.startDate} → {resolvedWindow.endDate}
                </span>
              </div>
              {selectedReport.timeframeNote && (
                <p className="text-[10px] text-slate-500 leading-snug">
                  {selectedReport.timeframeNote}
                </p>
              )}
            </div>

            <div className="pt-1">
              <Button
                onClick={handleGenerateExport}
                disabled={isExporting}
                className="w-full bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-xs py-2.5 shadow-xs flex items-center justify-center gap-2 cursor-pointer"
              >
                {isExporting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                {isExporting ? 'Querying & Generating CSV...' : 'Generate & Download CSV'}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Export History Table */}
      <Card className="border-slate-200/90 shadow-xs overflow-hidden">
        <CardHeader className="pb-3 border-b border-slate-100 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-brand-blue" />
            <div>
              <CardTitle className="text-sm font-bold text-slate-900">
                Audit Trail &amp; Download History
              </CardTitle>
              <p className="text-[11px] text-slate-500 font-medium">
                Persisted ledger of HQ Admin &amp; Country Sales Head CSV extractions (<code>export_jobs</code>)
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg text-xs">
              {(['ALL', 'NG', 'ZM', 'MW'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setHistoryMarketFilter(m)}
                  className={cn(
                    'px-2.5 py-1 rounded-md font-bold transition-colors cursor-pointer',
                    historyMarketFilter === m
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  )}
                >
                  {m === 'ALL' ? 'All' : m}
                </button>
              ))}
            </div>

            <Button
              variant="outline"
              size="sm"
              onClick={loadExportHistory}
              disabled={isLoadingHistory}
              className="h-8 text-xs font-semibold gap-1.5 cursor-pointer"
            >
              {isLoadingHistory ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              Refresh
            </Button>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {historyError && (
            <div className="p-4 text-xs text-rose-800 bg-rose-50 border-b border-rose-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{historyError}</span>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full min-w-[840px] text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-bold text-[10px] tracking-wider">
                <tr>
                  <th className="py-3 px-4 whitespace-nowrap">Export ID &amp; Report</th>
                  <th className="py-3 px-4 whitespace-nowrap">Market Territory</th>
                  <th className="py-3 px-4 whitespace-nowrap">Requested By</th>
                  <th className="py-3 px-4 whitespace-nowrap">Rows Extracted</th>
                  <th className="py-3 px-4 whitespace-nowrap">Format Standard</th>
                  <th className="py-3 px-4 text-right whitespace-nowrap">Downloaded At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {paginatedHistory.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-500 text-xs">
                      {isLoadingHistory
                        ? 'Loading export history...'
                        : 'No CSV export jobs recorded for this filter yet. Generate a report above to create an audited extract.'}
                    </td>
                  </tr>
                ) : (
                  paginatedHistory.map((h) => {
                    const sizeLabel = sessionFileSizes[h.id] || h.fileSizeLabel;
                    const roleSuffix = h.requestedByRole ? ` (${h.requestedByRole})` : '';
                    const actorName =
                      roleSuffix && h.requestedBy.endsWith(roleSuffix)
                        ? h.requestedBy.slice(0, -roleSuffix.length)
                        : h.requestedBy;
                    const firstSpaceIdx = h.timestampDisplay.indexOf(' ');
                    const datePart =
                      firstSpaceIdx > 0 ? h.timestampDisplay.slice(0, firstSpaceIdx) : h.timestampDisplay;
                    const timePart =
                      firstSpaceIdx > 0 ? h.timestampDisplay.slice(firstSpaceIdx + 1) : '';

                    return (
                      <tr key={h.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3.5 px-4 align-middle">
                          <div className="space-y-0.5 max-w-[290px]">
                            <p className="font-mono font-bold text-brand-blue text-xs leading-tight">
                              #{h.id.slice(0, 8).toUpperCase()}
                            </p>
                            <p className="text-xs font-semibold text-slate-800 leading-snug">
                              {h.reportName}
                            </p>
                          </div>
                        </td>
                        <td className="py-3.5 px-4 align-middle whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                              {h.marketCode}
                            </span>
                            <span className="font-semibold text-slate-700">{h.marketName}</span>
                          </div>
                        </td>
                        <td className="py-3.5 px-4 align-middle whitespace-nowrap">
                          <div className="space-y-0.5">
                            <p className="font-semibold text-slate-800 leading-tight">{actorName}</p>
                            {h.requestedByRole && (
                              <p className="text-[11px] text-slate-500 leading-tight">
                                {h.requestedByRole}
                              </p>
                            )}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 align-middle whitespace-nowrap">
                          <div className="space-y-0.5">
                            <p className="font-semibold tabular-nums text-slate-800 leading-tight">
                              {h.rowCount.toLocaleString()} {h.rowCount === 1 ? 'row' : 'rows'}
                            </p>
                            {sizeLabel && (
                              <p className="text-[11px] font-mono text-slate-500 leading-tight">
                                {sizeLabel}
                              </p>
                            )}
                          </div>
                        </td>
                        <td className="py-3.5 px-4 align-middle whitespace-nowrap">
                          <span
                            title={h.fileType}
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200"
                          >
                            <ShieldCheck className="w-3 h-3 text-emerald-600 shrink-0" />
                            {h.formulaEscaped ? 'CSV • CWE-1236 Safe' : 'CSV (RFC 4180)'}
                          </span>
                        </td>
                        <td className="py-3.5 px-4 align-middle text-right whitespace-nowrap">
                          <div className="space-y-0.5">
                            <p className="font-mono font-semibold text-slate-800 text-[11px] leading-tight">
                              {datePart}
                            </p>
                            {timePart && (
                              <p className="font-mono text-[11px] text-slate-500 leading-tight">
                                {timePart}
                              </p>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {filteredHistory.length > 0 && (
            <TablePagination
              currentPage={safeHistoryPage}
              pageSize={historyPageSize}
              totalItems={filteredHistory.length}
              onPageChange={setHistoryPage}
              onPageSizeChange={setHistoryPageSize}
              pageSizeOptions={[10, 20, 50]}
              itemName="export jobs"
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
};
