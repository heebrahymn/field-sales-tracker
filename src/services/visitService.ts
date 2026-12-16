/**
 * Carbon Field Sales Tracker — Client Visit, Geofencing, Photo Evidence & Meeting Log Service
 * Stage 3C: Real Database Integration & Device API Service
 *
 * Implements PRD §2, §6.1, §7.1, §7.2, §7.3, §8.3, §8.4 / Acceptance Tests AT-03, AT-04, AT-05.
 * Strictly adheres to MVP boundaries: Zero quotation, ordering, invoicing, revenue or commercial entities.
 */

import { supabase } from '@/lib/supabase';
import { Database } from '@/types/database.types';
import { formatUserFriendlyError } from '@/utils/errorMessages';

export type VisitKind = Database['public']['Enums']['visit_kind'];
export type LocationClassification = Database['public']['Enums']['location_classification'];
export type VisitVerificationStatus = Database['public']['Enums']['visit_verification_status'];
export type VisitPurpose = Database['public']['Enums']['visit_purpose'];

export interface DatabaseBranchWithDetails {
  id: string;
  branch_name: string;
  category: string;
  city: string;
  street_address: string;
  switchboard_phone: string;
  estimated_fleet_size: number | null;
  market_code: string;
  operating_status?: string;
  organisation_id: string;
  organisations?: {
    id: string;
    name: string;
    market_code: string;
  } | null;
  client_contacts?: Array<{
    id: string;
    full_name: string;
    designation: string;
    phone_number: string;
    email: string | null;
    is_primary: boolean;
  }>;
  branch_location_pins?: Array<{
    id: string;
    latitude: number;
    longitude: number;
    reported_accuracy_m: number;
    status: string;
    is_active: boolean;
    version_number: number;
    decision_reason?: string | null;
    reviewed_at?: string | null;
    reviewed_by?: string | null;
    premises_photo_url?: string | null;
  }>;
}

export interface GeofenceCalculationResult {
  distanceMeters: number;
  reportedAccuracyMeters: number;
  geofenceRadiusMeters: number;
  maxAccuracyMeters: number;
  classification: LocationClassification;
  isInsideConfident: boolean;
  isUncertain: boolean;
  isOutside: boolean;
}

export interface LiveGpsCoordinate {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: number;
}

export interface CheckInVisitParams {
  visitId?: string;
  userId: string;
  deviceId: string;
  attendanceDayId: string;
  branchId: string;
  branchPinId?: string | null;
  ruleVersionId?: string | null;
  latitude: number;
  longitude: number;
  accuracy: number;
  premisesPhotoUrl: string;
  premisesPhotoHash?: string | null;
  verificationStatus: VisitVerificationStatus;
  locationClassification?: LocationClassification;
}

export interface CheckOutVisitParams {
  visitId: string;
  userId: string;
  latitude?: number | null;
  longitude?: number | null;
  accuracy?: number | null;
}

export interface SubmitMeetingLogParams {
  visitId: string;
  contactId?: string | null;
  purpose: VisitPurpose;
  productsDiscussed: string[];
  outcomeNarrative: string;
  nextStepText: string;
  fleetSizeVolume?: number | null;
  businessCardPhotoUrl?: string | null;
  isLate?: boolean;
}

export interface PersistedVisitRecord {
  id: string;
  attendance_day_id: string;
  user_id: string;
  device_id: string;
  branch_id: string;
  branch_pin_id: string | null;
  rule_version_id: string | null;
  kind: VisitKind;
  check_in_at: string;
  check_in_latitude: number;
  check_in_longitude: number;
  check_in_accuracy_m: number;
  check_out_at: string | null;
  check_out_latitude: number | null;
  check_out_longitude: number | null;
  check_out_accuracy_m: number | null;
  distance_to_pin_m: number | null;
  location_classification: LocationClassification;
  verification_status: VisitVerificationStatus;
  premises_photo_url: string | null;
  captured_offline: boolean;
  branches?: {
    id: string;
    branch_name: string;
    street_address: string;
    city: string;
    organisation_id: string;
    organisations?: {
      id: string;
      name: string;
    } | null;
  } | null;
  branch_location_pins?: {
    id: string;
    latitude: number;
    longitude: number;
    status: string;
  } | null;
  meeting_logs?: {
    id: string;
    purpose: string;
    outcome_narrative: string;
    next_step_text: string;
    submitted_at: string;
  } | null;
}

/**
 * Calculates great-circle distance between two GPS coordinates using the Haversine formula (WGS84 sphere approximation).
 * R = 6371000 metres.
 */
export function calculateHaversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371000; // metres
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

/**
 * Evaluates geofence classification per PRD §7.1 & Migration 00027:
 * - inside_confident: (distance + accuracy <= radius) AND (accuracy <= max_accuracy)
 * - uncertain: (distance <= radius) OR ((distance + accuracy <= radius) AND accuracy > max_accuracy)
 * - outside: distance > radius
 */
export function evaluateGeofenceClassification(
  distanceMeters: number,
  accuracyMeters: number,
  geofenceRadiusMeters: number = 200,
  maxAccuracyMeters: number = 100
): GeofenceCalculationResult {
  let classification: LocationClassification;

  if (distanceMeters + accuracyMeters <= geofenceRadiusMeters && accuracyMeters <= maxAccuracyMeters) {
    classification = 'inside_confident';
  } else if (distanceMeters <= geofenceRadiusMeters) {
    classification = 'uncertain';
  } else {
    classification = 'outside';
  }

  return {
    distanceMeters,
    reportedAccuracyMeters: accuracyMeters,
    geofenceRadiusMeters,
    maxAccuracyMeters,
    classification,
    isInsideConfident: classification === 'inside_confident',
    isUncertain: classification === 'uncertain',
    isOutside: classification === 'outside',
  };
}

export const visitService = {
  /**
   * Captures live device geolocation with high accuracy, timeout protection, and explicit error states.
   */
  async getCurrentLocation(options?: PositionOptions): Promise<LiveGpsCoordinate> {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      throw new Error('Geolocation is not supported by this browser/device.');
    }

    return new Promise((resolve, reject) => {
      const defaultOptions: PositionOptions = {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 0,
        ...options,
      };

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          resolve({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: Math.round(pos.coords.accuracy * 10) / 10,
            timestamp: pos.timestamp || Date.now(),
          });
        },
        (err) => {
          let message = 'Failed to acquire device location.';
          switch (err.code) {
            case err.PERMISSION_DENIED:
              message = 'Location access was denied. Please enable location permissions in browser/device settings.';
              break;
            case err.POSITION_UNAVAILABLE:
              message = 'GPS signal is currently unavailable. Move to an area with clear sky view and retry.';
              break;
            case err.TIMEOUT:
              message = 'Location request timed out. Please retry.';
              break;
          }
          reject(new Error(message));
        },
        defaultOptions
      );
    });
  },

  /**
   * Fetches authorised organisations and physical client branches from Supabase with contacts and pins.
   * Scoped by salesperson market via RLS.
   */
  async getClientsAndBranches(marketCode?: string): Promise<{
    data: DatabaseBranchWithDetails[];
    error: Error | null;
  }> {
    try {
      const PAGE_SIZE = 1000;
      const allRows: DatabaseBranchWithDetails[] = [];
      let from = 0;

      while (true) {
        let query = supabase
          .from('branches')
          .select(`
            id,
            branch_name,
            category,
            city,
            street_address,
            switchboard_phone,
            estimated_fleet_size,
            market_code,
            operating_status,
            organisation_id,
            organisations (
              id,
              name,
              market_code
            ),
            client_contacts (
              id,
              full_name,
              designation,
              phone_number,
              email,
              is_primary
            ),
            branch_location_pins (
              id,
              latitude,
              longitude,
              reported_accuracy_m,
              status,
              is_active,
              version_number,
              decision_reason,
              reviewed_at,
              reviewed_by,
              premises_photo_url
            )
          `)
          .order('branch_name', { ascending: true });

        if (marketCode) {
          query = query.eq('market_code', marketCode);
        }

        // Exclude decommissioned/inactive client locations from field & sales head operational lists
        if (typeof (query as any)?.neq === 'function') {
          query = (query as any).neq('operating_status', 'inactive');
        }

        const supportsRange = typeof (query as any)?.range === 'function';
        const pagedQuery = supportsRange
          ? (query as any).range(from, from + PAGE_SIZE - 1)
          : query;

        const { data, error } = await pagedQuery;

        if (error) {
          console.error('[visitService] Error loading clients/branches:', error);
          return { data: [], error: new Error(error.message) };
        }

        const chunk = (data as unknown as DatabaseBranchWithDetails[]) || [];
        allRows.push(...chunk.filter((b) => b.operating_status !== 'inactive'));

        if (!supportsRange || chunk.length < PAGE_SIZE) {
          break;
        }
        from += PAGE_SIZE;
      }

      return { data: allRows, error: null };
    } catch (err: any) {
      console.error('[visitService] getClientsAndBranches caught exception:', err);
      return { data: [], error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Loads lightweight company/branch/address identifiers for duplicate registration checks,
   * intentionally including HQ-decommissioned ('inactive') locations so salespeople cannot
   * re-register deactivated sites while still keeping them hidden from operational lists.
   */
  async getMarketDuplicateIndex(marketCode: string): Promise<
    Array<{
      id: string;
      companyName: string;
      branchName: string;
      streetAddress: string;
      operatingStatus: string;
    }>
  > {
    try {
      const branchesTable = supabase.from('branches') as any;
      if (typeof branchesTable?.select !== 'function') return [];

      let query = branchesTable
        .select('id, branch_name, street_address, operating_status, organisations (id, name)')
        .eq('market_code', marketCode);

      if (typeof query?.neq === 'function') {
        query = query.neq('operating_status', 'rejected');
      }

      const PAGE_SIZE = 1000;
      const supportsRange = typeof query?.range === 'function';
      const rows: any[] = [];
      let from = 0;

      while (true) {
        const paged = supportsRange ? query.range(from, from + PAGE_SIZE - 1) : query;
        const { data, error } = await paged;
        if (error || !Array.isArray(data)) break;
        rows.push(...data);
        if (!supportsRange || data.length < PAGE_SIZE) break;
        from += PAGE_SIZE;
      }

      return rows
        .filter((r) => r?.operating_status !== 'rejected')
        .map((r) => {
          const orgName = Array.isArray(r.organisations)
            ? r.organisations[0]?.name
            : r.organisations?.name;
          return {
            id: r.id,
            companyName: orgName || 'Registered Client',
            branchName: r.branch_name || '',
            streetAddress: r.street_address || '',
            operatingStatus: r.operating_status || 'active',
          };
        });
    } catch {
      return [];
    }
  },

  /**
   * Registers a new branch under an organisation in Supabase, inserts contact person,
   * and proposes an initial GPS location pin for Country Sales Head approval.
   */
  async registerClientBranch(params: {
    organisationId?: string;
    organisationName: string;
    branchName: string;
    category: string;
    city: string;
    streetAddress: string;
    switchboardPhone: string;
    marketCode: string;
    contactName: string;
    contactRole: string;
    contactPhone: string;
    contactEmail?: string;
    estimatedFleetSize?: number;
    latitude: number;
    longitude: number;
    accuracyM: number;
    premisesPhotoPath: string;
    registrationMode?: 'new' | 'existing';
  }): Promise<{ data: DatabaseBranchWithDetails | null; error: Error | null }> {
    try {
      // 1. Authoritative Server-Side Registration Endpoint (Vite Dev & Vercel Serverless)
      if (typeof window !== 'undefined' && typeof fetch === 'function') {
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          const token = sessionData?.session?.access_token;
          if (token) {
            const resp = await fetch('/api/client/register', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(params),
            });

            const contentType = resp.headers?.get?.('content-type') || '';
            const isJsonResp = contentType.includes('application/json');

            if (resp.ok && isJsonResp) {
              const resData = await resp.json();
              if (resData.success && resData.branch) {
                return { data: resData.branch as DatabaseBranchWithDetails, error: null };
              }
            } else if (isJsonResp && [400, 401, 403, 409].includes(resp.status)) {
              const errData = await resp.json().catch(() => null);
              if (errData?.error) {
                return {
                  data: null,
                  error: new Error(formatUserFriendlyError(errData.error, 'client_registration')),
                };
              }
            } else {
              console.warn(
                `[visitService] /api/client/register unavailable (${resp.status}, content-type: ${contentType}); trying direct registration.`
              );
            }
          }
        } catch (fetchErr) {
          console.warn('[visitService] /api/client/register endpoint note:', fetchErr);
        }
      }

      // 2. Direct Supabase Client Fallback (e.g. Unit Tests or Direct RLS Fallback)
      const normalizeValue = (val: string) => val.trim().replace(/\s+/g, ' ').toLowerCase();
      let orgId = params.organisationId;
      let resolvedOrgName = params.organisationName.trim();
      if (!orgId) {
        // Resolve organisation in market
        const { data: orgs } = await supabase
          .from('organisations')
          .select('id, name')
          .eq('market_code', params.marketCode);

        const matched = orgs?.find(
          (o) => normalizeValue(o.name) === normalizeValue(params.organisationName)
        );
        if (matched) {
          orgId = matched.id;
          resolvedOrgName = matched.name;
        }
      }

      if (orgId) {
        // Prevent duplicate client/branch submissions while still allowing new branches for existing clients
        const branchesTable = supabase.from('branches') as any;
        if (typeof branchesTable?.select === 'function') {
          const { data: existingBranches } = await branchesTable
            .select('id, branch_name, street_address, operating_status')
            .eq('organisation_id', orgId)
            .eq('market_code', params.marketCode);

          const nonRejected = (existingBranches || []).filter(
            (b: any) => b?.operating_status !== 'rejected'
          );

          const duplicateBranch = nonRejected.find(
            (b: any) =>
              (b?.branch_name && normalizeValue(b.branch_name) === normalizeValue(params.branchName)) ||
              (b?.street_address &&
                normalizeValue(b.street_address) === normalizeValue(params.streetAddress))
          );

          if (duplicateBranch) {
            const isDecommissioned = duplicateBranch.operating_status === 'inactive';
            const isPending =
              duplicateBranch.operating_status === 'pending_approval' ||
              duplicateBranch.operating_status === 'location_pending';
            return {
              data: null,
              error: new Error(
                isDecommissioned
                  ? `Duplicate / Decommissioned location: "${resolvedOrgName} — ${duplicateBranch.branch_name}" already exists in your market and has been decommissioned by HQ Admin. Re-registration is not permitted; ask your Country Sales Head or HQ Admin if this site should be reactivated.`
                  : isPending
                  ? `Duplicate client submission: "${resolvedOrgName} — ${duplicateBranch.branch_name}" has already been submitted and is currently awaiting Country Sales Head approval. To add a different branch for this client, select "Existing Client Location" and enter the new branch name and address.`
                  : `Duplicate client location: "${resolvedOrgName} — ${duplicateBranch.branch_name}" is already registered and approved in your market. To add another branch for this client, select "Existing Client Location" and enter a distinct branch name and address.`
              ),
            };
          }

          if (params.registrationMode === 'new' && nonRejected.length > 0) {
            const hasOnlyDecommissioned = nonRejected.every(
              (b: any) => b?.operating_status === 'inactive'
            );
            const hasPendingOnly = nonRejected.every(
              (b: any) =>
                b?.operating_status === 'pending_approval' ||
                b?.operating_status === 'location_pending'
            );
            return {
              data: null,
              error: new Error(
                hasOnlyDecommissioned
                  ? `Duplicate client: "${resolvedOrgName}" already exists in your market with a decommissioned location. You cannot re-register a decommissioned site; switch to "Existing Client Location" only if adding a separate new branch.`
                  : hasPendingOnly
                  ? `Duplicate new client: "${resolvedOrgName}" has already been submitted for approval. To add another branch for this client, switch to "Existing Client Location" and select "${resolvedOrgName}".`
                  : `Duplicate new client: "${resolvedOrgName}" is already registered in your market. To add a new branch for this client, switch to "Existing Client Location" and select "${resolvedOrgName}".`
              ),
            };
          }
        }
      } else {
        // Attempt insert with current session
        const { data: newOrg, error: orgInsertErr } = await supabase
          .from('organisations')
          .insert({
            name: params.organisationName.trim(),
            market_code: params.marketCode,
          })
          .select('id')
          .single();

        if (newOrg?.id) {
          orgId = newOrg.id;
        } else {
          console.warn('[visitService] Organisation insert error:', orgInsertErr);
          return {
            data: null,
            error: new Error(
              formatUserFriendlyError(
                orgInsertErr,
                'client_registration',
                `Could not register client "${params.organisationName.trim()}" right now. Please try again or contact your Country Sales Head.`
              )
            ),
          };
        }
      }

      // Map category to allowed enum
      const validCategories = ['fleet_operator', 'workshop', 'dealer', 'distributor', 'retail', 'logistics'];
      let safeCategory: any = 'logistics';
      const catLower = params.category.toLowerCase();
      if (catLower.includes('fleet')) safeCategory = 'fleet_operator';
      else if (catLower.includes('workshop')) safeCategory = 'workshop';
      else if (catLower.includes('dealer')) safeCategory = 'dealer';
      else if (catLower.includes('distributor')) safeCategory = 'distributor';
      else if (catLower.includes('retail')) safeCategory = 'retail';
      else if (validCategories.includes(catLower)) safeCategory = catLower;

      const { data: authUserData } = await supabase.auth.getUser().catch(() => ({ data: { user: null } }));
      const createdById = authUserData?.user?.id || null;

      // 1. Insert Branch into public.branches
      const { data: newBranch, error: branchErr } = await supabase
        .from('branches')
        .insert({
          organisation_id: orgId,
          branch_name: params.branchName.trim(),
          category: safeCategory,
          city: params.city.trim() || 'Commercial Hub',
          street_address: params.streetAddress.trim(),
          switchboard_phone: params.switchboardPhone.trim(),
          estimated_fleet_size: params.estimatedFleetSize || null,
          market_code: params.marketCode,
          operating_status: 'pending_approval',
          ...(createdById ? { created_by: createdById } : {}),
        })
        .select('*')
        .single();

      if (branchErr || !newBranch) {
        console.warn('[visitService] Branch insert error:', branchErr);
        return {
          data: null,
          error: new Error(
            formatUserFriendlyError(
              branchErr,
              'client_registration',
              'Could not save this client location right now. Please check your entries and try again.'
            )
          ),
        };
      }

      // 2. Insert Contact into public.client_contacts
      if (params.contactName.trim()) {
        await supabase.from('client_contacts').insert({
          branch_id: newBranch.id,
          organisation_id: orgId,
          full_name: params.contactName.trim(),
          designation: params.contactRole.trim() || 'Operations Lead',
          phone_number: params.contactPhone.trim() || params.switchboardPhone.trim(),
          email: params.contactEmail?.trim() || null,
          is_primary: true,
        });
      }

      // 3. Propose Location Pin via RPC propose_branch_location_pin
      let proposedPinId: string | null = null;
      if (params.latitude && params.longitude) {
        const { data: pinData, error: pinErr } = await supabase.rpc('propose_branch_location_pin', {
          p_branch_id: newBranch.id,
          p_latitude: params.latitude,
          p_longitude: params.longitude,
          p_accuracy_m: params.accuracyM || 15,
          p_photo_url: params.premisesPhotoPath || 'visit-premises-photos/pending_proposal.jpg',
        });
        if (!pinErr) {
          proposedPinId = pinData as string;
        }
      }

      // 4. Fetch full branch record with relations
      const { data: fetchedBranches } = await this.getClientsAndBranches(params.marketCode);
      const createdWithDetails = fetchedBranches.find((b) => b.id === newBranch.id);

      return {
        data: createdWithDetails || {
          ...newBranch,
          client_contacts: [
            {
              id: 'temp-c',
              full_name: params.contactName,
              designation: params.contactRole,
              phone_number: params.contactPhone,
              email: params.contactEmail || null,
              is_primary: true,
            },
          ],
          branch_location_pins: proposedPinId
            ? [
                {
                  id: proposedPinId,
                  latitude: params.latitude,
                  longitude: params.longitude,
                  reported_accuracy_m: params.accuracyM,
                  status: 'pending_approval',
                  is_active: false,
                  version_number: 1,
                },
              ]
            : [],
        },
        error: null,
      };
    } catch (err: any) {
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Submits a salesperson-authored field visit exception directly to Supabase.
   * Enforces PRD §2 sole-author boundary: Salesperson authors exception, Country Sales Head reviews.
   */
  async submitSalespersonException(params: {
    branchId: string;
    exceptionType: 'gps_failure' | 'camera_failure' | 'device_depletion' | 'missed_visit' | 'non_visit_day';
    claimedVisitTime: string;
    reason: string;
    attendanceDayId?: string;
    supportingEvidenceUrl?: string;
  }): Promise<{ data: any; error: Error | null }> {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        return { data: null, error: new Error('User must be authenticated to submit an exception') };
      }

      const { data, error } = await supabase
        .from('exceptions')
        .insert({
          user_id: user.id,
          branch_id: params.branchId,
          exception_type: params.exceptionType,
          claimed_visit_time: params.claimedVisitTime,
          reason: params.reason,
          attendance_day_id: params.attendanceDayId || null,
          supporting_evidence_url: params.supportingEvidenceUrl || null,
          status: 'pending_review',
        })
        .select('*')
        .single();

      if (error) {
        return { data: null, error: new Error(error.message) };
      }

      return { data, error: null };
    } catch (err: any) {
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Retrieves the active approved GPS pin for a specific branch.
   */
  async getBranchApprovedPin(branchId: string): Promise<{
    data: {
      id: string;
      latitude: number;
      longitude: number;
      reported_accuracy_m: number;
      status: string;
      is_active: boolean;
      version_number: number;
    } | null;
    error: Error | null;
  }> {
    try {
      const { data, error } = await supabase
        .from('branch_location_pins')
        .select('id, latitude, longitude, reported_accuracy_m, status, is_active, version_number')
        .eq('branch_id', branchId)
        .eq('is_active', true)
        .eq('status', 'approved')
        .order('version_number', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        return { data: null, error: new Error(error.message) };
      }

      return { data, error: null };
    } catch (err: any) {
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Retrieves active market rules (geofence radius, max GPS accuracy) for a market code.
   */
  async getActiveMarketRules(marketCode: string): Promise<{
    data: {
      id: string;
      market_code: string;
      geofence_radius_m: number;
      max_visit_gps_accuracy_m: number;
      max_pin_gps_accuracy_m: number;
      version_tag: string;
    } | null;
    error: Error | null;
  }> {
    try {
      const { data, error } = await supabase
        .from('market_rules')
        .select('id, market_code, geofence_radius_m, max_visit_gps_accuracy_m, max_pin_gps_accuracy_m, version_tag')
        .eq('market_code', marketCode)
        .eq('is_active', true)
        .is('effective_to', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        return { data: null, error: new Error(error.message) };
      }

      return { data, error: null };
    } catch (err: any) {
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Uploads rear camera live premises photo to private 'visit-premises-photos' bucket.
   * Path: `${userId}/${visitId}_premises_${timestamp}.jpg`.
   * Enforces non-overwriting path and authenticated ownership.
   */
  async uploadPremisesPhoto(
    userId: string,
    visitId: string,
    photoBlob: Blob
  ): Promise<{ storagePath: string | null; error: Error | null }> {
    try {
      const timestamp = Date.now();
      const storagePath = `${userId}/${visitId}_premises_${timestamp}.jpg`;

      const { error: uploadError } = await supabase.storage
        .from('visit-premises-photos')
        .upload(storagePath, photoBlob, {
          contentType: 'image/jpeg',
          upsert: false,
        });

      if (uploadError) {
        console.error('[visitService] Premises photo upload failed:', uploadError);
        return {
          storagePath: null,
          error: new Error(`Failed to upload premises photo: ${uploadError.message}`),
        };
      }

      return { storagePath, error: null };
    } catch (err: any) {
      console.error('[visitService] uploadPremisesPhoto caught error:', err);
      return {
        storagePath: null,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Uploads optional business card photo to private 'business-cards' bucket.
   * Path: `${userId}/${visitId}_card_${timestamp}.jpg`.
   */
  async uploadBusinessCard(
    userId: string,
    visitId: string,
    cardBlob: Blob
  ): Promise<{ storagePath: string | null; error: Error | null }> {
    try {
      const timestamp = Date.now();
      const storagePath = `${userId}/${visitId}_card_${timestamp}.jpg`;

      const { error: uploadError } = await supabase.storage
        .from('business-cards')
        .upload(storagePath, cardBlob, {
          contentType: 'image/jpeg',
          upsert: false,
        });

      if (uploadError) {
        console.error('[visitService] Business card upload failed:', uploadError);
        return {
          storagePath: null,
          error: new Error(`Failed to upload business card photo: ${uploadError.message}`),
        };
      }

      return { storagePath, error: null };
    } catch (err: any) {
      return {
        storagePath: null,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Uploads optional picture evidence for a salesperson-submitted exception
   * to the private 'exception-evidence' bucket (`<userId>/<exceptionId>_evidence_<ts>.<ext>`).
   */
  async uploadExceptionEvidencePhoto(
    userId: string,
    exceptionId: string,
    photoBlob: Blob
  ): Promise<{ storagePath: string | null; error: Error | null }> {
    try {
      const contentType = photoBlob.type && photoBlob.type.startsWith('image/') ? photoBlob.type : 'image/jpeg';
      const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
      const storagePath = `${userId}/${exceptionId}_evidence_${Date.now()}.${ext}`;

      const { error: uploadError } = await supabase.storage
        .from('exception-evidence')
        .upload(storagePath, photoBlob, {
          contentType,
          upsert: false,
        });

      if (uploadError) {
        console.error('[visitService] Exception evidence photo upload failed:', uploadError);
        return {
          storagePath: null,
          error: new Error(`Failed to upload exception picture evidence: ${uploadError.message}`),
        };
      }

      return { storagePath, error: null };
    } catch (err: any) {
      return {
        storagePath: null,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  },

  /**
   * Checks in a new client visit in public.visits.
   * - Trigger validates workday status is 'started' (takes FOR SHARE lock on attendance).
   * - Trigger independently recalculates PostGIS distance and overrides location_classification.
   * - Enforces single open normal visit per salesperson via uq_single_open_visit_per_rep.
   */
  async checkInVisit(params: CheckInVisitParams): Promise<{
    data: PersistedVisitRecord | null;
    error: Error | null;
  }> {
    try {
      // Validate premises photo Storage ownership and visit association (PRD §7.1)
      if (params.verificationStatus === 'location_verified' || params.premisesPhotoUrl) {
        const photoPath = (params.premisesPhotoUrl || '').trim();
        if (
          !photoPath ||
          photoPath.startsWith('/demo/') ||
          photoPath.startsWith('http://') ||
          photoPath.startsWith('https://') ||
          photoPath.startsWith('data:') ||
          photoPath.startsWith('blob:') ||
          !photoPath.startsWith(`${params.userId}/`) ||
          (params.visitId && !photoPath.includes(`${params.visitId}_premises_`))
        ) {
          return {
            data: null,
            error: new Error(
              'Invalid premises photo reference: Storage path must belong to the authenticated salesperson and associated visit in visit-premises-photos.'
            ),
          };
        }
      }

      const visitPayload: Database['public']['Tables']['visits']['Insert'] = {
        ...(params.visitId ? { id: params.visitId } : {}),
        user_id: params.userId,
        device_id: params.deviceId,
        attendance_day_id: params.attendanceDayId,
        branch_id: params.branchId,
        branch_pin_id: params.branchPinId || null,
        rule_version_id: params.ruleVersionId || null,
        kind: 'normal',
        check_in_at: new Date().toISOString(),
        check_in_latitude: params.latitude,
        check_in_longitude: params.longitude,
        check_in_accuracy_m: params.accuracy,
        location_classification: params.locationClassification || 'uncertain',
        verification_status: params.verificationStatus,
        premises_photo_url: params.premisesPhotoUrl,
        premises_photo_hash: params.premisesPhotoHash || null,
        captured_offline: false,
      };

      const { data, error } = await supabase
        .from('visits')
        .insert(visitPayload)
        .select(`
          *,
          branches (
            id,
            branch_name,
            street_address,
            city,
            organisation_id,
            organisations (
              id,
              name
            )
          ),
          branch_location_pins (
            id,
            latitude,
            longitude,
            status
          )
        `)
        .single();

      if (error) {
        console.error('[visitService] checkInVisit error:', error);
        return { data: null, error: new Error(error.message) };
      }

      return { data: data as unknown as PersistedVisitRecord, error: null };
    } catch (err: any) {
      console.error('[visitService] checkInVisit caught exception:', err);
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Authoritative Active Visit Restoration.
   * Queries Supabase for an active normal visit (check_out_at IS NULL).
   * Restores session state reliably across browser reloads and re-logins.
   */
  async getActiveVisit(userId: string): Promise<{
    data: PersistedVisitRecord | null;
    error: Error | null;
  }> {
    try {
      const { data, error } = await supabase
        .from('visits')
        .select(`
          *,
          branches (
            id,
            branch_name,
            street_address,
            city,
            organisation_id,
            organisations (
              id,
              name
            )
          ),
          branch_location_pins (
            id,
            latitude,
            longitude,
            status
          )
        `)
        .eq('user_id', userId)
        .eq('kind', 'normal')
        .is('check_out_at', null)
        .order('check_in_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        console.warn('[visitService] getActiveVisit query error:', error.message);
        return { data: null, error: new Error(error.message) };
      }

      return { data: (data as unknown as PersistedVisitRecord) || null, error: null };
    } catch (err: any) {
      console.warn('[visitService] getActiveVisit caught exception:', err);
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Removes an uncommitted premises photo from private storage if the visit database insert fails.
   */
  async removePremisesPhoto(storagePath: string): Promise<void> {
    try {
      await supabase.storage.from('visit-premises-photos').remove([storagePath]);
    } catch (err) {
      console.warn('[visitService] removePremisesPhoto cleanup warning:', err);
    }
  },

  /**
   * Checks out an active client visit in public.visits.
   * Records checkout timestamp and coordinates while preserving original check-in evidence.
   * Reconciles with database state on retries or uncertain network outcomes (PRD §7.2).
   */
  async checkOutVisit(params: CheckOutVisitParams): Promise<{
    data: PersistedVisitRecord | null;
    error: Error | null;
  }> {
    try {
      const checkoutPayload: Database['public']['Tables']['visits']['Update'] = {
        check_out_at: new Date().toISOString(),
        check_out_latitude: params.latitude !== undefined ? params.latitude : null,
        check_out_longitude: params.longitude !== undefined ? params.longitude : null,
        check_out_accuracy_m: params.accuracy !== undefined ? params.accuracy : null,
      };

      const { data, error } = await supabase
        .from('visits')
        .update(checkoutPayload)
        .eq('id', params.visitId)
        .eq('user_id', params.userId)
        .is('check_out_at', null)
        .select(`
          *,
          branches (
            id,
            branch_name,
            street_address,
            city,
            organisation_id,
            organisations (
              id,
              name
            )
          ),
          branch_location_pins (
            id,
            latitude,
            longitude,
            status
          )
        `)
        .maybeSingle();

      if (error) {
        console.error('[visitService] checkOutVisit error:', error);
        return { data: null, error: new Error(error.message) };
      }

      if (data) {
        return { data: data as unknown as PersistedVisitRecord, error: null };
      }

      // Reconcile with database if update returned 0 rows (e.g. retry after prior checkout succeeded)
      const { data: existingVisit, error: reconcileErr } = await supabase
        .from('visits')
        .select(`
          *,
          branches (
            id,
            branch_name,
            street_address,
            city,
            organisation_id,
            organisations (
              id,
              name
            )
          ),
          branch_location_pins (
            id,
            latitude,
            longitude,
            status
          )
        `)
        .eq('id', params.visitId)
        .eq('user_id', params.userId)
        .maybeSingle();

      if (!reconcileErr && existingVisit && existingVisit.check_out_at) {
        return { data: existingVisit as unknown as PersistedVisitRecord, error: null };
      }

      return { data: null, error: new Error(reconcileErr?.message || 'Active visit record not found for checkout.') };
    } catch (err: any) {
      console.error('[visitService] checkOutVisit caught exception:', err);
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Persists meeting log into public.meeting_logs.
   * Strictly adheres to MVP boundaries: Free-text next steps only, zero commercial quotations/orders.
   * Reconciles idempotently on retry if the log was already persisted for this visit_id.
   */
  async submitMeetingLog(params: SubmitMeetingLogParams): Promise<{
    data: Database['public']['Tables']['meeting_logs']['Row'] | null;
    error: Error | null;
  }> {
    try {
      const payload: Database['public']['Tables']['meeting_logs']['Insert'] = {
        visit_id: params.visitId,
        contact_id: params.contactId || null,
        purpose: params.purpose,
        products_discussed: params.productsDiscussed,
        outcome_narrative: params.outcomeNarrative,
        next_step_text: params.nextStepText,
        fleet_size_volume: params.fleetSizeVolume || null,
        business_card_photo_url: params.businessCardPhotoUrl || null,
        is_late: params.isLate || false,
        submitted_at: new Date().toISOString(),
      };

      const { data, error } = await supabase
        .from('meeting_logs')
        .insert(payload)
        .select()
        .single();

      if (error) {
        // Reconcile if duplicate key (23505) on retry after network interruption
        if ((error as any).code === '23505' || error.message.includes('duplicate key')) {
          const { data: existingLog } = await supabase
            .from('meeting_logs')
            .select()
            .eq('visit_id', params.visitId)
            .maybeSingle();
          if (existingLog) {
            return { data: existingLog, error: null };
          }
        }
        console.error('[visitService] submitMeetingLog error:', error);
        return { data: null, error: new Error(error.message) };
      }

      return { data, error: null };
    } catch (err: any) {
      console.error('[visitService] submitMeetingLog caught exception:', err);
      return { data: null, error: err instanceof Error ? err : new Error(String(err)) };
    }
  },

  /**
   * Fetches today's completed visits for the current salesperson.
   */
  async getTodayCompletedVisits(userId: string, workDate: string): Promise<{
    data: PersistedVisitRecord[];
    error: Error | null;
  }> {
    try {
      // Find visits created today with non-null check_out_at
      const startOfDay = `${workDate}T00:00:00.000Z`;
      const endOfDay = `${workDate}T23:59:59.999Z`;

      const { data, error } = await supabase
        .from('visits')
        .select(`
          *,
          branches (
            id,
            branch_name,
            street_address,
            city,
            organisation_id,
            organisations (
              id,
              name
            )
          ),
          branch_location_pins (
            id,
            latitude,
            longitude,
            status
          ),
          meeting_logs (
            id,
            purpose,
            outcome_narrative,
            next_step_text,
            submitted_at
          )
        `)
        .eq('user_id', userId)
        .eq('kind', 'normal')
        .not('check_out_at', 'is', null)
        .gte('check_in_at', startOfDay)
        .lte('check_in_at', endOfDay)
        .order('check_in_at', { ascending: false });

      if (error) {
        console.warn('[visitService] getTodayCompletedVisits error:', error);
        return { data: [], error: new Error(error.message) };
      }

      return { data: (data as unknown as PersistedVisitRecord[]) || [], error: null };
    } catch (err: any) {
      return { data: [], error: err instanceof Error ? err : new Error(String(err)) };
    }
  },
};
