import { supabase } from '@/lib/supabase';
import { MarketCode } from '@/context/AuthContext';
import {
  managementService,
  sanitizeCsvCell,
  fetchAllPaginatedRows,
} from '@/services/managementService';
import { adminService } from '@/services/adminService';
import { locationAuditService } from '@/services/locationAuditService';
import {
  formatMarketTime,
  getMarketWorkDate,
  formatExceptionSubmissionLag,
} from '@/services/attendanceService';

export type HqReportTypeId =
  | 'attendance_master'
  | 'visit_activity_master'
  | 'country_performance_comparison'
  | 'exceptions_and_disputes'
  | 'device_inventory_mdm'
  | 'system_admin_audit';

export type HqReportTimeframe = 'today' | 'this_week' | 'this_month' | 'quarter' | 'custom';

export interface HqReportDefinition {
  id: HqReportTypeId;
  name: string;
  desc: string;
  category: string;
  timeframeNote?: string;
}

export const HQ_REPORT_DEFINITIONS: HqReportDefinition[] = [
  {
    id: 'attendance_master',
    name: 'Consolidated Attendance & Work Schedule Report',
    desc: 'Daily start/end workday timestamps, GPS accuracy, selfie status, offline flags, and approved/pending non-visit days.',
    category: 'Operational Personnel',
  },
  {
    id: 'visit_activity_master',
    name: 'Physical Visit Activity & Verification Audit',
    desc: 'Complete check-in/out logs, geofence outcomes, premises photo flags, and meeting log narratives (no commercial values).',
    category: 'Field Operations',
  },
  {
    id: 'country_performance_comparison',
    name: 'Tri-Market Country Performance & Coverage Rollup',
    desc: 'Nigeria, Zambia, and Malawi period KPIs: attendance, unique branches, verified share, log completion, offline rates, and devices.',
    category: 'Executive Oversight',
  },
  {
    id: 'exceptions_and_disputes',
    name: 'Exceptions, Risk Flags & Client Location Audits',
    desc: 'Manager Approved — Location Unverified exceptions, automated risk flags, and client location verification & lifecycle audits.',
    category: 'Governance & Risk',
  },
  {
    id: 'device_inventory_mdm',
    name: 'Company Handset Fleet & Custody Assignment',
    desc: 'Asset tags, serial numbers, IMEIs, battery health %, assigned custodians, and replacement RMA status by market.',
    category: 'Hardware & MDM',
    timeframeNote: 'Exports complete handset fleet for the market; RMA request counts reflect the selected period.',
  },
  {
    id: 'system_admin_audit',
    name: 'System Administration Audit Ledger',
    desc: 'Governance approval audit trail, system logs, client master ERP import batches, and historical CSV export access records.',
    category: 'Compliance & Audit',
  },
];

export const EXPORT_TYPE_LABELS: Record<string, string> = {
  ...Object.fromEntries(HQ_REPORT_DEFINITIONS.map((r) => [r.id, r.name])),
  country_visits_csv: 'Country Visits & Meeting Logs CSV (Sales Head)',
};

export interface ExportHistoryRecord {
  id: string;
  exportType: string;
  reportName: string;
  marketCode: MarketCode | 'ALL';
  marketName: string;
  requestedBy: string;
  requestedByRole: string;
  downloadedAtIso: string;
  timestampDisplay: string;
  status: 'Ready';
  fileType: string;
  fileSizeLabel?: string;
  rowCount: number;
  formulaEscaped: boolean;
}

export interface HqExportResult {
  reportId: HqReportTypeId;
  reportName: string;
  filename: string;
  marketCode: MarketCode | 'ALL';
  marketName: string;
  startDate: string;
  endDate: string;
  rowCount: number;
  byteSize: number;
  fileSizeLabel: string;
  csvContent: string;
  exportJobId: string | null;
  auditPersisted: boolean;
  error: Error | null;
}

export function getMarketDisplayName(code: string | null | undefined): string {
  if (!code || code === 'ALL') return 'Tri-Market Regional';
  if (code === 'NG') return 'Nigeria (Lagos)';
  if (code === 'ZM') return 'Zambia (Lusaka)';
  if (code === 'MW') return 'Malawi (Blantyre)';
  return code;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function buildSanitizedCsv(headers: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const lines = [
    headers.map(sanitizeCsvCell).join(','),
    ...rows.map((row) => row.map(sanitizeCsvCell).join(',')),
  ];
  return lines.join('\r\n');
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export function resolveReportDateRange(
  timeframe: HqReportTimeframe,
  marketCode: MarketCode | 'ALL',
  customStart?: string,
  customEnd?: string,
  referenceDate: Date = new Date()
): { startDate: string; endDate: string } {
  const tzMarket = marketCode === 'ALL' ? 'NG' : marketCode;
  const todayStr = getMarketWorkDate(tzMarket, referenceDate);

  if (timeframe === 'custom') {
    const start = (customStart || todayStr).slice(0, 10);
    const end = (customEnd || todayStr).slice(0, 10);
    return start <= end ? { startDate: start, endDate: end } : { startDate: end, endDate: start };
  }

  if (timeframe === 'today') {
    return { startDate: todayStr, endDate: todayStr };
  }

  if (timeframe === 'this_week') {
    return { startDate: shiftIsoDate(todayStr, -6), endDate: todayStr };
  }

  if (timeframe === 'this_month') {
    return { startDate: `${todayStr.slice(0, 7)}-01`, endDate: todayStr };
  }

  // quarter: first day of current calendar quarter through today
  const year = Number(todayStr.slice(0, 4));
  const monthIdx = Number(todayStr.slice(5, 7)) - 1;
  const qStartMonth = Math.floor(monthIdx / 3) * 3 + 1;
  const qStartStr = `${year}-${String(qStartMonth).padStart(2, '0')}-01`;
  return { startDate: qStartStr, endDate: todayStr };
}

function extractMarketDate(isoTimestamp: string | null | undefined, marketCode: string): string {
  if (!isoTimestamp) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoTimestamp)) return isoTimestamp;
  const dt = new Date(isoTimestamp);
  if (Number.isNaN(dt.getTime())) return isoTimestamp.slice(0, 10);
  return getMarketWorkDate(marketCode || 'NG', dt);
}

function formatLocalTimestamp(isoTimestamp: string | null | undefined, marketCode: string): string {
  if (!isoTimestamp) return 'N/A';
  const dt = new Date(isoTimestamp);
  if (Number.isNaN(dt.getTime())) return isoTimestamp;
  const d = getMarketWorkDate(marketCode || 'NG', dt);
  const t = formatMarketTime(isoTimestamp, marketCode || 'NG');
  return `${d} ${t}`;
}

function inDateRange(dateStr: string, startDate: string, endDate: string): boolean {
  if (!dateStr) return false;
  return dateStr >= startDate && dateStr <= endDate;
}

function formatRoleLabel(role?: string | null): string {
  if (!role) return 'User';
  if (role === 'hq_admin') return 'HQ Admin';
  if (role === 'country_sales_head') return 'Country Sales Head';
  if (role === 'salesperson') return 'Salesperson';
  return role;
}

async function generateAttendanceMasterCsv(
  marketCode: MarketCode | 'ALL',
  startDate: string,
  endDate: string,
  exportTimestamp: string
): Promise<{ headers: string[]; rows: string[][] }> {
  const [attRes, absRes] = await Promise.all([
    fetchAllPaginatedRows(() => {
      let q = supabase
        .from('attendance_days')
        .select(`
          id,
          user_id,
          device_id,
          market_code,
          work_date,
          started_at,
          ended_at,
          start_accuracy_m,
          end_accuracy_m,
          start_selfie_url,
          status,
          captured_offline,
          profiles:user_id (full_name, email, role),
          devices:device_id (asset_tag, model)
        `)
        .gte('work_date', startDate)
        .lte('work_date', endDate);
      if (marketCode !== 'ALL') {
        q = q.eq('market_code', marketCode);
      }
      return q.order('work_date', { ascending: false }).order('started_at', { ascending: false });
    }),
    fetchAllPaginatedRows(() => {
      let q = supabase
        .from('absence_requests')
        .select(`
          id,
          user_id,
          market_code,
          absence_date,
          category,
          justification,
          status,
          rejection_reason,
          reviewed_at,
          profiles:user_id (full_name, email),
          reviewer:reviewed_by (full_name)
        `)
        .gte('absence_date', startDate)
        .lte('absence_date', endDate);
      if (marketCode !== 'ALL') {
        q = q.eq('market_code', marketCode);
      }
      return q.order('absence_date', { ascending: false });
    }),
  ]);

  if (attRes.error) {
    throw new Error(`Unable to fetch attendance records: ${attRes.error.message}`);
  }
  if (absRes.error) {
    throw new Error(`Unable to fetch non-visit/absence records: ${absRes.error.message}`);
  }

  const headers = [
    'Export Timestamp (UTC)',
    'Record Category',
    'Record ID',
    'Market',
    'Work Date',
    'Salesperson Name',
    'Salesperson Email',
    'Status',
    'Start Time (Local)',
    'End Time (Local)',
    'Start GPS Accuracy (M)',
    'End GPS Accuracy (M)',
    'Assigned Device Tag',
    'Start Selfie Attached',
    'Captured Offline (Provisional)',
    'Non-Visit Category / Justification',
    'Review Notes',
    'Formula Escaped (CWE-1236)',
  ];

  const rows: string[][] = [];

  for (const row of attRes.data || []) {
    const mkt = row.market_code || 'NG';
    const prof = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
    const dev = Array.isArray(row.devices) ? row.devices[0] : row.devices;
    rows.push([
      exportTimestamp,
      'Attendance Day',
      row.id,
      mkt,
      row.work_date || '',
      prof?.full_name || 'Carbon Salesperson',
      prof?.email || '',
      row.status || 'started',
      row.started_at ? formatMarketTime(row.started_at, mkt) : 'N/A',
      row.ended_at ? formatMarketTime(row.ended_at, mkt) : 'Open / Not Ended',
      row.start_accuracy_m != null ? String(Math.round(Number(row.start_accuracy_m))) : 'N/A',
      row.end_accuracy_m != null ? String(Math.round(Number(row.end_accuracy_m))) : 'N/A',
      dev?.asset_tag || 'Unassigned',
      row.start_selfie_url ? 'Yes' : 'No',
      row.captured_offline ? 'Yes (Provisional)' : 'No (Live Synced)',
      'N/A',
      'N/A',
      'TRUE',
    ]);
  }

  for (const req of absRes.data || []) {
    const mkt = req.market_code || 'NG';
    const prof = Array.isArray(req.profiles) ? req.profiles[0] : req.profiles;
    const reviewer = Array.isArray(req.reviewer) ? req.reviewer[0] : req.reviewer;
    rows.push([
      exportTimestamp,
      'Non-Visit / Absence Request',
      req.id,
      mkt,
      req.absence_date || '',
      prof?.full_name || 'Carbon Salesperson',
      prof?.email || '',
      `absence_${req.status || 'pending'}`,
      'N/A',
      'N/A',
      'N/A',
      'N/A',
      'N/A',
      'N/A',
      'No',
      `${(req.category || '').replace(/_/g, ' ')}: ${req.justification || ''}`.trim(),
      req.rejection_reason
        ? `${req.rejection_reason}${reviewer?.full_name ? ` (by ${reviewer.full_name})` : ''}`
        : reviewer?.full_name
        ? `Reviewed by ${reviewer.full_name}`
        : 'Pending review',
      'TRUE',
    ]);
  }

  // Sort combined attendance + non-visit rows chronologically descending by work date
  rows.sort((a, b) => (b[4] || '').localeCompare(a[4] || ''));

  return { headers, rows };
}

async function generateVisitActivityMasterCsv(
  marketCode: MarketCode | 'ALL',
  startDate: string,
  endDate: string,
  exportTimestamp: string
): Promise<{ headers: string[]; rows: string[][] }> {
  const { data: visits, error } = await managementService.getCountryVisits(marketCode);
  if (error) {
    throw error;
  }

  const filtered = (visits || []).filter((v) => {
    const mkt = v.marketCode || 'NG';
    const visitDate = v.checkInAt ? extractMarketDate(v.checkInAt, mkt) : v.workDate;
    return inDateRange(visitDate, startDate, endDate);
  });

  const headers = [
    'Export Timestamp (UTC)',
    'Market',
    'Visit ID',
    'Salesperson Name',
    'Client Organisation',
    'Branch Name',
    'Branch Address',
    'Visit Date',
    'Check-In Time (Local)',
    'Check-Out Time (Local)',
    'Duration (Mins)',
    'Verification Status',
    'Geofence Threshold (M)',
    'Distance to Pin (M)',
    'Check-In GPS Accuracy (M)',
    'Premises Photo Attached',
    'Captured Offline (Provisional)',
    'Meeting Purpose',
    'Contact Met',
    'Contact Role',
    'Products Discussed',
    'Fleet Size / Volume',
    'Outcome Narrative',
    'Next Step (Free Text)',
    'Formula Escaped (CWE-1236)',
  ];

  const rows = filtered.map((v) => {
    const mkt = v.marketCode || 'NG';
    const visitDate = v.checkInAt ? extractMarketDate(v.checkInAt, mkt) : v.workDate;
    return [
      exportTimestamp,
      mkt,
      v.id,
      v.repName,
      v.organisationName,
      v.branchName,
      v.branchAddress,
      visitDate,
      v.checkInAt ? formatMarketTime(v.checkInAt, mkt) : 'N/A',
      v.checkOutAt ? formatMarketTime(v.checkOutAt, mkt) : 'In Progress',
      v.durationMinutes !== null ? String(v.durationMinutes) : 'N/A',
      v.verificationStatus,
      String(v.geofenceRadiusM > 0 ? v.geofenceRadiusM : 200),
      v.distanceMeters !== null ? String(v.distanceMeters) : 'N/A',
      v.checkInAccuracyM != null ? String(Math.round(v.checkInAccuracyM)) : 'N/A',
      v.premisesPhotoPath ? 'Yes' : 'No',
      v.capturedOffline ? 'Provisional (Offline Captured)' : 'Live Synced',
      v.meetingLog?.visitPurpose || 'Missing Log',
      v.meetingLog?.contactName || 'N/A',
      v.meetingLog?.contactRole || 'N/A',
      v.meetingLog?.productsDiscussed?.join(', ') || 'N/A',
      v.meetingLog?.fleetSizeOrVolume != null ? String(v.meetingLog.fleetSizeOrVolume) : 'N/A',
      v.meetingLog?.outcomeNarrative || 'N/A',
      v.meetingLog?.nextStepText || 'N/A',
      'TRUE',
    ];
  });

  return { headers, rows };
}

async function generateCountryPerformanceRollupCsv(
  marketCode: MarketCode | 'ALL',
  startDate: string,
  endDate: string,
  exportTimestamp: string
): Promise<{ headers: string[]; rows: string[][] }> {
  const targetMarkets: MarketCode[] = marketCode === 'ALL' ? ['NG', 'ZM', 'MW'] : [marketCode];

  const [profilesRes, attRes, absRes, visitsRes, excsRes, flagsRes, locAuditsRes, devicesRes] =
    await Promise.all([
      supabase.from('profiles').select('id, role, market_code, is_active').eq('role', 'salesperson'),
      fetchAllPaginatedRows(() => {
        let q = supabase
          .from('attendance_days')
          .select('id, market_code, work_date, status')
          .gte('work_date', startDate)
          .lte('work_date', endDate);
        if (marketCode !== 'ALL') q = q.eq('market_code', marketCode);
        return q;
      }),
      fetchAllPaginatedRows(() => {
        let q = supabase
          .from('approved_absences')
          .select('id, market_code, absence_date, category')
          .gte('absence_date', startDate)
          .lte('absence_date', endDate);
        if (marketCode !== 'ALL') q = q.eq('market_code', marketCode);
        return q;
      }),
      managementService.getCountryVisits(marketCode),
      managementService.getCountryExceptions(marketCode, 'all'),
      fetchAllPaginatedRows(() => {
        let q = supabase
          .from('verification_flags')
          .select('id, market_code, status, created_at');
        if (marketCode !== 'ALL') q = q.eq('market_code', marketCode);
        return q;
      }),
      locationAuditService.getLocationAudits(marketCode),
      adminService.getHqDevices(marketCode === 'ALL' ? undefined : marketCode),
    ]);

  const allProfiles = profilesRes.data || [];
  const allAttendance = attRes.data || [];
  const allAbsences = absRes.data || [];
  const periodVisits = (visitsRes.data || []).filter((v) =>
    inDateRange(v.checkInAt ? extractMarketDate(v.checkInAt, v.marketCode || 'NG') : v.workDate, startDate, endDate)
  );
  const periodExceptions = (excsRes.data || []).filter((e) =>
    inDateRange(extractMarketDate(e.claimedCheckInTime || e.submittedAt, e.marketCode || 'NG'), startDate, endDate)
  );
  const periodFlags = (flagsRes.data || []).filter((f: any) =>
    inDateRange(extractMarketDate(f.created_at, f.market_code || 'NG'), startDate, endDate)
  );
  const periodLocAudits = (locAuditsRes.data || []).filter((a) =>
    inDateRange(extractMarketDate(a.createdAt, a.marketCode || 'NG'), startDate, endDate)
  );
  const allDevices = devicesRes.data || [];

  const headers = [
    'Export Timestamp (UTC)',
    'Period Start',
    'Period End',
    'Market Code',
    'Market Name',
    'Active Salespeople',
    'Attendance Days Logged',
    'Approved Non-Visit / Leave Days',
    'Total Visits',
    'Location Verified Visits',
    'Manager Approved Unverified Visits',
    'Verified Visit Share (%)',
    'Unique Client Locations Visited',
    'Meeting Log Completion (%)',
    'Offline Captured Visits (%)',
    'Exceptions Submitted (In Period)',
    'Pending Exceptions (In Period)',
    'Verification Flags (In Period)',
    'Location Audits Completed (In Period)',
    'Pending HQ Lifecycle Requests',
    'Assigned Handsets',
    'Available Spare Handsets',
    'Formula Escaped (CWE-1236)',
  ];

  const computeRow = (code: MarketCode | 'ALL') => {
    const isAll = code === 'ALL';
    const reps = allProfiles.filter((p: any) => p.is_active !== false && (isAll || p.market_code === code));
    const atts = allAttendance.filter((a: any) => isAll || a.market_code === code);
    const abs = allAbsences.filter((a: any) => isAll || a.market_code === code);
    const vis = periodVisits.filter((v) => isAll || v.marketCode === code);
    const verified = vis.filter((v) => v.verificationStatus === 'location_verified');
    const unverified = vis.filter((v) => v.verificationStatus === 'manager_approved_unverified');
    const uniqueBranches = new Set(vis.map((v) => `${v.organisationName}||${v.branchName}`)).size;
    const withLogs = vis.filter((v) => Boolean(v.meetingLog));
    const offline = vis.filter((v) => v.capturedOffline);
    const excs = periodExceptions.filter((e) => isAll || e.marketCode === code);
    const pendingExcs = excs.filter((e) => e.status === 'pending_review');
    const flgs = periodFlags.filter((f: any) => isAll || f.market_code === code);
    const locAuds = periodLocAudits.filter((a) => isAll || a.marketCode === code);
    const pendingHqReqs = (locAuditsRes.data || []).filter(
      (a) => a.hqDecisionStatus === 'pending' && (isAll || a.marketCode === code)
    );
    const devs = allDevices.filter((d) => isAll || d.marketCode === code);
    const assignedDevs = devs.filter((d) => d.inventoryStatus === 'assigned').length;
    const spareDevs = devs.filter(
      (d) => d.inventoryStatus === 'available' || d.inventoryStatus === 'returned'
    ).length;

    const pct = (num: number, den: number) => (den > 0 ? `${Math.round((num / den) * 100)}%` : '0%');

    return [
      exportTimestamp,
      startDate,
      endDate,
      code,
      getMarketDisplayName(code),
      String(reps.length),
      String(atts.length),
      String(abs.length),
      String(vis.length),
      String(verified.length),
      String(unverified.length),
      pct(verified.length, vis.length),
      String(uniqueBranches),
      pct(withLogs.length, vis.length),
      pct(offline.length, vis.length),
      String(excs.length),
      String(pendingExcs.length),
      String(flgs.length),
      String(locAuds.length),
      String(pendingHqReqs.length),
      String(assignedDevs),
      String(spareDevs),
      'TRUE',
    ];
  };

  const rows = targetMarkets.map((code) => computeRow(code));
  if (marketCode === 'ALL') {
    rows.push(computeRow('ALL'));
  }

  return { headers, rows };
}

async function generateExceptionsFlagsAndAuditsCsv(
  marketCode: MarketCode | 'ALL',
  startDate: string,
  endDate: string,
  exportTimestamp: string
): Promise<{ headers: string[]; rows: string[][] }> {
  const [excsRes, flagsRes, locAuditsRes] = await Promise.all([
    managementService.getCountryExceptions(marketCode, 'all'),
    fetchAllPaginatedRows(() => {
      let q = supabase
        .from('verification_flags')
        .select(`
          id,
          market_code,
          flag_code,
          severity,
          status,
          details,
          reviewer_notes,
          created_at,
          profiles:user_id (full_name)
        `);
      if (marketCode !== 'ALL') q = q.eq('market_code', marketCode);
      return q.order('created_at', { ascending: false });
    }),
    locationAuditService.getLocationAudits(marketCode),
  ]);

  if (excsRes.error) throw excsRes.error;
  if (flagsRes.error) throw new Error(flagsRes.error.message);
  if (locAuditsRes.error) throw locAuditsRes.error;

  const headers = [
    'Export Timestamp (UTC)',
    'Record Source',
    'Record ID',
    'Market',
    'Event Date',
    'Salesperson / Assigned Rep',
    'Client Organisation',
    'Branch Name',
    'Category / Code',
    'Status / Outcome',
    'Event Time (Local)',
    'Lag / Distance Signal',
    'Narrative / Summary',
    'Manager / HQ Decision Notes',
    'Formula Escaped (CWE-1236)',
  ];

  const rows: string[][] = [];

  for (const exc of excsRes.data || []) {
    const mkt = exc.marketCode || 'NG';
    const d = extractMarketDate(exc.claimedCheckInTime || exc.submittedAt, mkt);
    if (!inDateRange(d, startDate, endDate)) continue;

    const statusLabel =
      exc.status === 'approved'
        ? 'Manager Approved — Location Unverified'
        : exc.status === 'rejected'
        ? 'Rejected'
        : exc.status === 'escalated'
        ? 'Escalated to HQ'
        : 'Pending Review';

    rows.push([
      exportTimestamp,
      'Field Exception',
      exc.id,
      mkt,
      d,
      exc.repName,
      exc.organisationName,
      exc.branchName,
      exc.exceptionType === 'device_depletion' ? 'new_client_approval_delay' : exc.exceptionType,
      statusLabel,
      formatLocalTimestamp(exc.claimedCheckInTime, mkt),
      formatExceptionSubmissionLag(exc.claimedCheckInTime, exc.actualSubmissionTime || exc.submittedAt),
      exc.failureReason,
      exc.decisionReason || 'Awaiting review',
      'TRUE',
    ]);
  }

  for (const flg of flagsRes.data || []) {
    const mkt = flg.market_code || 'NG';
    const d = extractMarketDate(flg.created_at, mkt);
    if (!inDateRange(d, startDate, endDate)) continue;
    const prof = Array.isArray(flg.profiles) ? flg.profiles[0] : flg.profiles;
    const detailSummary =
      flg.details && typeof flg.details === 'object'
        ? JSON.stringify(flg.details)
        : String(flg.details || '');

    rows.push([
      exportTimestamp,
      'Verification Risk Flag',
      flg.id,
      mkt,
      d,
      prof?.full_name || 'Field Salesperson',
      'N/A',
      'N/A',
      `${flg.flag_code} (${flg.severity})`,
      flg.status,
      formatLocalTimestamp(flg.created_at, mkt),
      `Severity: ${flg.severity}`,
      detailSummary,
      flg.reviewer_notes || 'Pending review',
      'TRUE',
    ]);
  }

  for (const aud of locAuditsRes.data || []) {
    const mkt = aud.marketCode || 'NG';
    const d = extractMarketDate(aud.createdAt, mkt);
    if (!inDateRange(d, startDate, endDate)) continue;

    const distSignal =
      aud.distanceDiffM != null
        ? aud.distanceDiffM < 1000
          ? `${Math.round(aud.distanceDiffM)} m gap`
          : `${(aud.distanceDiffM / 1000).toFixed(2)} km gap`
        : 'Distance not computed';

    const decisionNotes = [
      aud.salesHeadQuery ? `CSH Query: ${aud.salesHeadQuery}` : '',
      aud.repResponseText ? `Rep Proof: ${aud.repResponseText}` : '',
      aud.lifecycleRequestType !== 'none'
        ? `HQ Request (${aud.lifecycleRequestType} / ${aud.hqDecisionStatus}): ${aud.lifecycleRequestReason || ''}`
        : '',
      aud.hqDecisionReason ? `HQ Note: ${aud.hqDecisionReason}` : '',
    ]
      .filter(Boolean)
      .join(' | ');

    rows.push([
      exportTimestamp,
      'Client Location Audit',
      aud.id,
      mkt,
      d,
      aud.assignedRepName || 'Unassigned / ERP Import',
      aud.organisationName,
      aud.branchName,
      `${aud.selectionMethod} (${aud.aiVerdict})`,
      aud.reviewStatus,
      formatLocalTimestamp(aud.createdAt, mkt),
      distSignal,
      aud.aiSummary,
      decisionNotes || 'No decision notes yet',
      'TRUE',
    ]);
  }

  rows.sort((a, b) => (b[4] || '').localeCompare(a[4] || ''));
  return { headers, rows };
}

async function generateDeviceInventoryMdmCsv(
  marketCode: MarketCode | 'ALL',
  startDate: string,
  endDate: string,
  exportTimestamp: string
): Promise<{ headers: string[]; rows: string[][] }> {
  const [devRes, rmaRes] = await Promise.all([
    adminService.getHqDevices(marketCode === 'ALL' ? undefined : marketCode),
    adminService.getHqDeviceReplacements(marketCode === 'ALL' ? undefined : marketCode),
  ]);

  if (devRes.error) throw devRes.error;
  if (rmaRes.error) throw rmaRes.error;

  const rmasByDevice = new Map<string, typeof rmaRes.data>();
  for (const rma of rmaRes.data || []) {
    const mkt = rma.marketCode || 'NG';
    const submittedDate = extractMarketDate(rma.submittedAt, mkt);
    if (!inDateRange(submittedDate, startDate, endDate)) continue;
    const list = rmasByDevice.get(rma.currentDeviceId) || [];
    list.push(rma);
    rmasByDevice.set(rma.currentDeviceId, list);
  }

  const headers = [
    'Export Timestamp (UTC)',
    'RMA Period Scope',
    'Market',
    'Asset Tag',
    'Make',
    'Model',
    'Serial Number',
    'IMEI',
    'OS Version',
    'Inventory Status',
    'Battery Health (%)',
    'Assigned Custodian',
    'Custodian Email',
    'Assigned Date (Local)',
    'Purchase Date',
    'Warranty Expiry',
    'Supplier',
    'RMA Requests (In Period)',
    'Latest RMA Status',
    'Latest RMA Issue Category',
    'Latest RMA Tracking Ref',
    'Device Notes',
    'Formula Escaped (CWE-1236)',
  ];

  const rows = (devRes.data || []).map((d) => {
    const mkt = d.marketCode || 'NG';
    const rmas = rmasByDevice.get(d.id) || [];
    const latestRma = rmas[0];
    return [
      exportTimestamp,
      `${startDate} to ${endDate}`,
      mkt,
      d.assetTag,
      d.make,
      d.model,
      d.serialNumber,
      d.imei || 'N/A',
      d.osVersion || 'N/A',
      d.inventoryStatus,
      d.batteryHealth != null ? String(d.batteryHealth) : 'N/A',
      d.assignedTo?.fullName || 'Unassigned (Depot)',
      d.assignedTo?.email || 'N/A',
      d.assignedTo?.assignedAt ? formatLocalTimestamp(d.assignedTo.assignedAt, mkt) : 'N/A',
      d.purchaseDate || 'N/A',
      d.warrantyExpiryDate || 'N/A',
      d.supplier || 'N/A',
      String(rmas.length),
      latestRma?.status || 'None',
      latestRma?.issueCategory || 'N/A',
      latestRma?.courierTrackingRef || 'N/A',
      d.notes || '',
      'TRUE',
    ];
  });

  return { headers, rows };
}

async function generateSystemAdminAuditCsv(
  marketCode: MarketCode | 'ALL',
  startDate: string,
  endDate: string,
  exportTimestamp: string
): Promise<{ headers: string[]; rows: string[][] }> {
  const [approvalRes, sysLogsRes, importsRes, exportsRes] = await Promise.all([
    fetchAllPaginatedRows(() =>
      supabase
        .from('approval_audit')
        .select(`
          id,
          entity_type,
          entity_id,
          actor_id,
          action,
          previous_state,
          new_state,
          mandatory_reason,
          timestamp,
          profiles:actor_id (full_name, role, market_code)
        `)
        .order('timestamp', { ascending: false })
    ),
    fetchAllPaginatedRows(() =>
      supabase
        .from('system_audit_logs')
        .select(`
          id,
          timestamp,
          actor_role,
          market_code,
          action,
          target_entity,
          target_id,
          diff_summary,
          security_severity,
          profiles:actor_id (full_name)
        `)
        .order('timestamp', { ascending: false })
    ),
    fetchAllPaginatedRows(() =>
      supabase
        .from('import_batches')
        .select(`
          id,
          market_code,
          filename,
          total_rows,
          valid_rows,
          location_pending_rows,
          error_rows,
          created_at,
          profiles:imported_by (full_name, role)
        `)
        .order('created_at', { ascending: false })
    ),
    fetchAllPaginatedRows(() =>
      supabase
        .from('export_jobs')
        .select(`
          id,
          export_type,
          market_code,
          row_count,
          formula_escaped,
          downloaded_at,
          profiles:downloaded_by (full_name, role)
        `)
        .order('downloaded_at', { ascending: false })
    ),
  ]);

  if (approvalRes.error) throw new Error(approvalRes.error.message);

  const headers = [
    'Export Timestamp (UTC)',
    'Audit Stream',
    'Audit ID',
    'Event Date',
    'Timestamp (Local)',
    'Market',
    'Actor Name',
    'Actor Role',
    'Action',
    'Target Entity',
    'Target ID',
    'Previous State',
    'New State',
    'Mandatory Reason / Summary',
    'Formula Escaped (CWE-1236)',
  ];

  const rows: string[][] = [];

  for (const row of approvalRes.data || []) {
    const prof = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
    const mkt = prof?.market_code || 'HQ';
    if (marketCode !== 'ALL' && mkt !== marketCode) continue;
    const d = extractMarketDate(row.timestamp, mkt === 'HQ' ? 'NG' : mkt);
    if (!inDateRange(d, startDate, endDate)) continue;

    rows.push([
      exportTimestamp,
      'Approval & Governance Audit',
      row.id,
      d,
      formatLocalTimestamp(row.timestamp, mkt === 'HQ' ? 'NG' : mkt),
      mkt,
      prof?.full_name || 'System / Admin',
      formatRoleLabel(prof?.role),
      row.action,
      row.entity_type,
      row.entity_id,
      row.previous_state || 'N/A',
      row.new_state || 'N/A',
      row.mandatory_reason || '',
      'TRUE',
    ]);
  }

  for (const row of sysLogsRes.data || []) {
    const mkt = row.market_code || 'HQ';
    if (marketCode !== 'ALL' && mkt !== marketCode) continue;
    const d = extractMarketDate(row.timestamp, mkt === 'HQ' ? 'NG' : mkt);
    if (!inDateRange(d, startDate, endDate)) continue;
    const prof = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;

    rows.push([
      exportTimestamp,
      'System Audit Log',
      row.id,
      d,
      formatLocalTimestamp(row.timestamp, mkt === 'HQ' ? 'NG' : mkt),
      mkt,
      prof?.full_name || 'System',
      formatRoleLabel(row.actor_role),
      row.action,
      row.target_entity,
      row.target_id,
      'N/A',
      row.security_severity || 'info',
      row.diff_summary || '',
      'TRUE',
    ]);
  }

  for (const batch of importsRes.data || []) {
    const mkt = batch.market_code || 'NG';
    if (marketCode !== 'ALL' && mkt !== marketCode) continue;
    const d = extractMarketDate(batch.created_at, mkt);
    if (!inDateRange(d, startDate, endDate)) continue;
    const prof = Array.isArray(batch.profiles) ? batch.profiles[0] : batch.profiles;

    rows.push([
      exportTimestamp,
      'Client Master Import Batch',
      batch.id,
      d,
      formatLocalTimestamp(batch.created_at, mkt),
      mkt,
      prof?.full_name || 'HQ Admin',
      formatRoleLabel(prof?.role),
      'CLIENT_MASTER_IMPORT',
      'import_batches',
      batch.filename,
      `Total: ${batch.total_rows}`,
      `Valid: ${batch.valid_rows}, Pending Pin: ${batch.location_pending_rows}, Errors: ${batch.error_rows}`,
      `Imported file ${batch.filename}`,
      'TRUE',
    ]);
  }

  for (const job of exportsRes.data || []) {
    const mkt = job.market_code || 'ALL';
    if (marketCode !== 'ALL' && mkt !== marketCode) continue;
    const d = extractMarketDate(job.downloaded_at, mkt === 'ALL' ? 'NG' : mkt);
    if (!inDateRange(d, startDate, endDate)) continue;
    const prof = Array.isArray(job.profiles) ? job.profiles[0] : job.profiles;

    rows.push([
      exportTimestamp,
      'Data Export Access',
      job.id,
      d,
      formatLocalTimestamp(job.downloaded_at, mkt === 'ALL' ? 'NG' : mkt),
      mkt,
      prof?.full_name || 'Administrator',
      formatRoleLabel(prof?.role),
      'CSV_EXPORT_DOWNLOAD',
      'export_jobs',
      job.export_type,
      'N/A',
      `${job.row_count} rows (Escaped: ${job.formula_escaped ? 'Yes' : 'No'})`,
      EXPORT_TYPE_LABELS[job.export_type] || job.export_type,
      'TRUE',
    ]);
  }

  rows.sort((a, b) => (b[4] || '').localeCompare(a[4] || ''));
  return { headers, rows };
}

export const hqReportingService = {
  /**
   * Loads persisted CSV export jobs from public.export_jobs across all markets (HQ Admin).
   */
  async getExportHistory(
    limit: number = 100
  ): Promise<{ data: ExportHistoryRecord[]; error: Error | null }> {
    try {
      const { data, error } = await supabase
        .from('export_jobs')
        .select(`
          id,
          export_type,
          market_code,
          row_count,
          formula_escaped,
          downloaded_by,
          downloaded_at,
          profiles:downloaded_by (
            full_name,
            role,
            email
          )
        `)
        .order('downloaded_at', { ascending: false })
        .limit(limit);

      if (error) {
        return { data: [], error: new Error(error.message) };
      }

      const records: ExportHistoryRecord[] = (data || []).map((row: any) => {
        const prof = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles;
        const mkt = (row.market_code || 'ALL') as MarketCode | 'ALL';
        const tzMarket = mkt === 'ALL' ? 'NG' : mkt;
        const roleLabel = formatRoleLabel(prof?.role);
        const actorName = prof?.full_name || prof?.email || 'Administrator';
        return {
          id: row.id,
          exportType: row.export_type,
          reportName: EXPORT_TYPE_LABELS[row.export_type] || row.export_type,
          marketCode: mkt,
          marketName: getMarketDisplayName(mkt),
          requestedBy: `${actorName} (${roleLabel})`,
          requestedByRole: roleLabel,
          downloadedAtIso: row.downloaded_at,
          timestampDisplay: formatLocalTimestamp(row.downloaded_at, tzMarket),
          status: 'Ready',
          fileType: row.formula_escaped
            ? 'CSV (RFC 4180 / CWE-1236 Escaped)'
            : 'CSV (RFC 4180)',
          rowCount: Number(row.row_count ?? 0),
          formulaEscaped: Boolean(row.formula_escaped),
        };
      });

      return { data: records, error: null };
    } catch (err: any) {
      return { data: [], error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Executes the live Supabase query for the selected HQ report type, sanitizes every cell
   * per CWE-1236, triggers a browser CSV download, and logs the job to public.export_jobs.
   */
  async generateAndDownloadHqReport(params: {
    reportId: HqReportTypeId;
    marketCode: MarketCode | 'ALL';
    timeframe: HqReportTimeframe;
    customStartDate?: string;
    customEndDate?: string;
    triggerDownload?: boolean;
  }): Promise<HqExportResult> {
    const reportDef =
      HQ_REPORT_DEFINITIONS.find((r) => r.id === params.reportId) || HQ_REPORT_DEFINITIONS[0];
    const { startDate, endDate } = resolveReportDateRange(
      params.timeframe,
      params.marketCode,
      params.customStartDate,
      params.customEndDate
    );
    const exportTimestamp = new Date().toISOString();
    const filename = `Carbon_${params.reportId}_${params.marketCode}_${startDate}_to_${endDate}.csv`;

    try {
      let result: { headers: string[]; rows: string[][] };

      switch (params.reportId) {
        case 'attendance_master':
          result = await generateAttendanceMasterCsv(
            params.marketCode,
            startDate,
            endDate,
            exportTimestamp
          );
          break;
        case 'visit_activity_master':
          result = await generateVisitActivityMasterCsv(
            params.marketCode,
            startDate,
            endDate,
            exportTimestamp
          );
          break;
        case 'country_performance_comparison':
          result = await generateCountryPerformanceRollupCsv(
            params.marketCode,
            startDate,
            endDate,
            exportTimestamp
          );
          break;
        case 'exceptions_and_disputes':
          result = await generateExceptionsFlagsAndAuditsCsv(
            params.marketCode,
            startDate,
            endDate,
            exportTimestamp
          );
          break;
        case 'device_inventory_mdm':
          result = await generateDeviceInventoryMdmCsv(
            params.marketCode,
            startDate,
            endDate,
            exportTimestamp
          );
          break;
        case 'system_admin_audit':
          result = await generateSystemAdminAuditCsv(
            params.marketCode,
            startDate,
            endDate,
            exportTimestamp
          );
          break;
      }

      const csvContent = buildSanitizedCsv(result.headers, result.rows);
      const byteSize =
        typeof TextEncoder !== 'undefined'
          ? new TextEncoder().encode(csvContent).length
          : csvContent.length;
      const fileSizeLabel = formatByteSize(byteSize);

      if (params.triggerDownload !== false && typeof document !== 'undefined' && typeof URL !== 'undefined') {
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', filename);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
      }

      // Persist immutable export audit entry into public.export_jobs
      let exportJobId: string | null = null;
      let auditPersisted = false;
      try {
        const { data: userResp } = await supabase.auth.getUser();
        const currentUserId = userResp?.user?.id;
        if (currentUserId) {
          const { data: insertedJob, error: jobErr } = await supabase
            .from('export_jobs')
            .insert({
              export_type: params.reportId,
              market_code: params.marketCode === 'ALL' ? null : params.marketCode,
              row_count: result.rows.length,
              formula_escaped: true,
              downloaded_by: currentUserId,
              downloaded_at: exportTimestamp,
            })
            .select('id')
            .single();

          if (!jobErr && insertedJob?.id) {
            exportJobId = insertedJob.id;
            auditPersisted = true;
          } else if (jobErr) {
            console.warn('[hqReportingService] Failed to log export job:', jobErr.message);
          }
        }
      } catch (auditErr) {
        console.warn('[hqReportingService] Export job audit insert note:', auditErr);
      }

      return {
        reportId: params.reportId,
        reportName: reportDef.name,
        filename,
        marketCode: params.marketCode,
        marketName: getMarketDisplayName(params.marketCode),
        startDate,
        endDate,
        rowCount: result.rows.length,
        byteSize,
        fileSizeLabel,
        csvContent,
        exportJobId,
        auditPersisted,
        error: null,
      };
    } catch (err: any) {
      return {
        reportId: params.reportId,
        reportName: reportDef.name,
        filename,
        marketCode: params.marketCode,
        marketName: getMarketDisplayName(params.marketCode),
        startDate,
        endDate,
        rowCount: 0,
        byteSize: 0,
        fileSizeLabel: '0 B',
        csvContent: '',
        exportJobId: null,
        auditPersisted: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },
};
