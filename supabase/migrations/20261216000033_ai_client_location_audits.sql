-- =============================================================================
-- Migration 00033: AI Client Location Audits (5%), Salesperson Query & HQ Lifecycle Governance
-- Carbon Field Sales Tracker (Nigeria, Zambia, Malawi)
-- =============================================================================
-- Replaces manual client visit audit phone calls as the primary 5% weekly audit workflow
-- while retaining historical `client_audit_records` intact for audit trail continuity.
-- Supports:
-- 1. Server-side hybrid Google Maps + OpenAI location verification (without requiring premises photo)
-- 2. Weekly 5% random sampling of un-audited active client locations + optional pin-approval AI checks
-- 3. In-app Country Sales Head -> Salesperson location query & live GPS/photo proof response
-- 4. Request-based Country Sales Head -> HQ Admin branch Decommission & Reactivation workflow

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- 1. Core Table: public.client_location_audits
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.client_location_audits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    pin_id UUID REFERENCES public.branch_location_pins(id) ON DELETE SET NULL,
    market_code VARCHAR(2) NOT NULL REFERENCES public.markets(code) ON DELETE RESTRICT,
    selection_method TEXT NOT NULL CHECK (selection_method IN ('random_5pct', 'pin_approval_check', 'manual_check')),
    assigned_rep_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    audited_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,

    -- Snapshot of salesperson-submitted client location
    organisation_name TEXT NOT NULL,
    branch_name TEXT NOT NULL,
    submitted_address TEXT NOT NULL,
    submitted_city TEXT,
    submitted_lat DOUBLE PRECISION NOT NULL,
    submitted_lng DOUBLE PRECISION NOT NULL,
    premises_photo_url TEXT,

    -- Authoritative Geocoding / Places & OpenAI Verification Result
    resolved_place_name TEXT,
    resolved_address TEXT,
    resolved_lat DOUBLE PRECISION,
    resolved_lng DOUBLE PRECISION,
    reverse_geocoded_address TEXT,
    distance_diff_m NUMERIC(12, 2),
    ai_verdict TEXT NOT NULL CHECK (ai_verdict IN ('genuine_match', 'needs_manual_check', 'flagged_mismatch')),
    ai_confidence_score SMALLINT CHECK (ai_confidence_score IS NULL OR (ai_confidence_score >= 0 AND ai_confidence_score <= 100)),
    ai_summary TEXT NOT NULL,
    ai_signals JSONB NOT NULL DEFAULT '{}'::jsonb,
    provider_meta JSONB NOT NULL DEFAULT '{}'::jsonb,

    -- Country Sales Head Query & Salesperson Proof Response
    review_status TEXT NOT NULL DEFAULT 'pending_review' CHECK (
        review_status IN (
            'pending_review',
            'confirmed_genuine',
            'queried_salesperson',
            'rep_responded',
            'decommission_requested',
            'decommissioned',
            'reactivation_requested',
            'reactivated'
        )
    ),
    sales_head_query TEXT,
    queried_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    queried_at TIMESTAMPTZ,

    rep_response_text TEXT,
    rep_proof_photo_url TEXT,
    rep_proof_lat DOUBLE PRECISION,
    rep_proof_lng DOUBLE PRECISION,
    rep_proof_accuracy_m NUMERIC(10, 2),
    rep_responded_at TIMESTAMPTZ,

    -- Request-Based HQ Admin Decommission / Reactivation Governance
    lifecycle_request_type TEXT NOT NULL DEFAULT 'none' CHECK (lifecycle_request_type IN ('none', 'decommission', 'reactivate')),
    lifecycle_request_reason TEXT,
    lifecycle_requested_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    lifecycle_requested_at TIMESTAMPTZ,
    hq_decision_status TEXT NOT NULL DEFAULT 'none' CHECK (hq_decision_status IN ('none', 'pending', 'approved', 'rejected')),
    hq_decision_reason TEXT,
    hq_decided_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    hq_decided_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Indexes for CSH workbench filters, rep notifications, and HQ oversight queue
CREATE INDEX IF NOT EXISTS idx_client_location_audits_market_created
    ON public.client_location_audits (market_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_client_location_audits_branch
    ON public.client_location_audits (branch_id);

CREATE INDEX IF NOT EXISTS idx_client_location_audits_rep_status
    ON public.client_location_audits (assigned_rep_id, review_status)
    WHERE assigned_rep_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_client_location_audits_hq_pending
    ON public.client_location_audits (hq_decision_status, lifecycle_request_type)
    WHERE hq_decision_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_client_location_audits_verdict
    ON public.client_location_audits (ai_verdict);

-- -----------------------------------------------------------------------------
-- 2. Row-Level Security (Strict Market Isolation & Role Boundaries)
-- -----------------------------------------------------------------------------
ALTER TABLE public.client_location_audits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "client_location_audits_select" ON public.client_location_audits;
CREATE POLICY "client_location_audits_select" ON public.client_location_audits
    FOR SELECT TO authenticated USING (
        public.is_hq()
        OR (public.auth_role() = 'country_sales_head' AND market_code = public.auth_market())
        OR (
            public.auth_role() = 'salesperson'
            AND assigned_rep_id = public.auth_uid()
            AND sales_head_query IS NOT NULL
        )
    );

DROP POLICY IF EXISTS "client_location_audits_manage_managers" ON public.client_location_audits;
CREATE POLICY "client_location_audits_manage_managers" ON public.client_location_audits
    FOR ALL TO authenticated
    USING (
        public.is_hq()
        OR (public.auth_role() = 'country_sales_head' AND market_code = public.auth_market())
    )
    WITH CHECK (
        public.is_hq()
        OR (public.auth_role() = 'country_sales_head' AND market_code = public.auth_market())
    );

-- -----------------------------------------------------------------------------
-- 3. Authoritative Workflow RPCs (SECURITY DEFINER)
-- -----------------------------------------------------------------------------

-- 3A. Country Sales Head / HQ marks audited location as verified genuine
CREATE OR REPLACE FUNCTION public.mark_location_audit_genuine(
    p_audit_id UUID,
    p_reason TEXT DEFAULT 'Verified genuine location by Country Sales Head'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor_id UUID := auth.uid();
    v_rec RECORD;
    v_reason TEXT := COALESCE(NULLIF(trim(p_reason), ''), 'Verified genuine location by Country Sales Head');
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthenticated request';
    END IF;

    IF NOT (public.is_hq() OR public.auth_role() = 'country_sales_head') THEN
        RAISE EXCEPTION 'Only Country Sales Heads or HQ Admin can confirm audited client locations';
    END IF;

    SELECT * INTO v_rec FROM public.client_location_audits WHERE id = p_audit_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Location audit record % not found', p_audit_id;
    END IF;

    IF NOT public.is_hq() AND v_rec.market_code <> public.auth_market() THEN
        RAISE EXCEPTION 'Unauthorized: Cannot review location audits outside assigned market (%)', public.auth_market();
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.branches WHERE id = v_rec.branch_id AND operating_status = 'inactive'
    ) THEN
        RAISE EXCEPTION 'This site is currently Decommissioned. Use Request HQ Reactivation instead so HQ Admin can restore it.';
    END IF;

    UPDATE public.client_location_audits
    SET review_status = 'confirmed_genuine',
        lifecycle_request_type = CASE WHEN hq_decision_status = 'pending' THEN 'none' ELSE lifecycle_request_type END,
        hq_decision_status = CASE WHEN hq_decision_status = 'pending' THEN 'none' ELSE hq_decision_status END,
        updated_at = now()
    WHERE id = p_audit_id;

    INSERT INTO public.approval_audit (
        entity_type, entity_id, actor_id, action, previous_state, new_state, mandatory_reason
    ) VALUES (
        'client_location_audit', p_audit_id, v_actor_id, 'confirm_location_genuine',
        v_rec.review_status, 'confirmed_genuine', v_reason
    );
END;
$$;

-- 3B. Country Sales Head / HQ sends an in-app location verification query to salesperson
CREATE OR REPLACE FUNCTION public.query_salesperson_location_audit(
    p_audit_id UUID,
    p_query_message TEXT,
    p_target_rep_id UUID DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor_id UUID := auth.uid();
    v_rec RECORD;
    v_query TEXT := trim(COALESCE(p_query_message, ''));
    v_resolved_rep_id UUID;
    v_rep_market VARCHAR(2);
    v_rep_active BOOLEAN;
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthenticated request';
    END IF;

    IF NOT (public.is_hq() OR public.auth_role() = 'country_sales_head') THEN
        RAISE EXCEPTION 'Only Country Sales Heads or HQ Admin can query salespeople on location audits';
    END IF;

    IF v_query = '' THEN
        RAISE EXCEPTION 'Query message to salesperson is required';
    END IF;

    SELECT * INTO v_rec FROM public.client_location_audits WHERE id = p_audit_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Location audit record % not found', p_audit_id;
    END IF;

    IF NOT public.is_hq() AND v_rec.market_code <> public.auth_market() THEN
        RAISE EXCEPTION 'Unauthorized: Cannot query salespeople outside assigned market (%)', public.auth_market();
    END IF;

    v_resolved_rep_id := COALESCE(p_target_rep_id, v_rec.assigned_rep_id);
    IF v_resolved_rep_id IS NULL THEN
        RAISE EXCEPTION 'No assigned salesperson was recorded for this client site. Select a market salesperson to route this query.';
    END IF;

    SELECT market_code, is_active INTO v_rep_market, v_rep_active
    FROM public.profiles
    WHERE id = v_resolved_rep_id;

    IF v_rep_market IS NULL OR v_rep_active IS NOT TRUE THEN
        RAISE EXCEPTION 'Selected salesperson profile is inactive or unavailable.';
    END IF;

    IF v_rep_market <> v_rec.market_code THEN
        RAISE EXCEPTION 'Selected salesperson (%) belongs to market %, expected %',
            v_resolved_rep_id, v_rep_market, v_rec.market_code;
    END IF;

    UPDATE public.client_location_audits
    SET assigned_rep_id = v_resolved_rep_id,
        review_status = 'queried_salesperson',
        sales_head_query = v_query,
        queried_by = v_actor_id,
        queried_at = now(),
        updated_at = now()
    WHERE id = p_audit_id;

    INSERT INTO public.approval_audit (
        entity_type, entity_id, actor_id, action, previous_state, new_state, mandatory_reason
    ) VALUES (
        'client_location_audit', p_audit_id, v_actor_id, 'query_salesperson',
        v_rec.review_status, 'queried_salesperson', v_query
    );
END;
$$;

-- 3C. Salesperson submits live on-site proof (explanation + fresh GPS + live photo) in response to query
CREATE OR REPLACE FUNCTION public.submit_location_audit_proof(
    p_audit_id UUID,
    p_response_text TEXT,
    p_proof_photo_url TEXT,
    p_proof_lat DOUBLE PRECISION,
    p_proof_lng DOUBLE PRECISION,
    p_proof_accuracy_m NUMERIC DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor_id UUID := auth.uid();
    v_rec RECORD;
    v_response TEXT := trim(COALESCE(p_response_text, ''));
    v_photo TEXT := trim(COALESCE(p_proof_photo_url, ''));
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthenticated request';
    END IF;

    IF public.auth_role() <> 'salesperson' THEN
        RAISE EXCEPTION 'Only assigned field salespeople can submit location verification proof';
    END IF;

    SELECT * INTO v_rec FROM public.client_location_audits WHERE id = p_audit_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Location audit query % not found', p_audit_id;
    END IF;

    IF v_rec.assigned_rep_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'Unauthorized: This location audit query is assigned to another salesperson';
    END IF;

    IF v_rec.sales_head_query IS NULL THEN
        RAISE EXCEPTION 'No active verification query exists for this location';
    END IF;

    IF v_response = '' THEN
        RAISE EXCEPTION 'Please provide a written explanation confirming the client location';
    END IF;

    IF v_photo = '' THEN
        RAISE EXCEPTION 'Live camera proof photo is required to substantiate this location';
    END IF;

    IF p_proof_lat IS NULL OR p_proof_lng IS NULL OR p_proof_lat < -90 OR p_proof_lat > 90 OR p_proof_lng < -180 OR p_proof_lng > 180 THEN
        RAISE EXCEPTION 'Valid live GPS coordinates are required';
    END IF;

    UPDATE public.client_location_audits
    SET review_status = 'rep_responded',
        rep_response_text = v_response,
        rep_proof_photo_url = v_photo,
        rep_proof_lat = p_proof_lat,
        rep_proof_lng = p_proof_lng,
        rep_proof_accuracy_m = p_proof_accuracy_m,
        rep_responded_at = now(),
        updated_at = now()
    WHERE id = p_audit_id;

    INSERT INTO public.approval_audit (
        entity_type, entity_id, actor_id, action, previous_state, new_state, mandatory_reason
    ) VALUES (
        'client_location_audit', p_audit_id, v_actor_id, 'submit_location_proof',
        v_rec.review_status, 'rep_responded', v_response
    );
END;
$$;

-- 3D. Country Sales Head notifies HQ Admin to Decommission or Reactivate a client location
CREATE OR REPLACE FUNCTION public.request_branch_lifecycle_change(
    p_audit_id UUID,
    p_request_type TEXT,
    p_reason TEXT
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor_id UUID := auth.uid();
    v_rec RECORD;
    v_branch_status TEXT;
    v_reason TEXT := trim(COALESCE(p_reason, ''));
    v_next_review_status TEXT;
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthenticated request';
    END IF;

    IF NOT (public.is_hq() OR public.auth_role() = 'country_sales_head') THEN
        RAISE EXCEPTION 'Only Country Sales Heads or HQ Admin can submit client lifecycle change requests';
    END IF;

    IF p_request_type NOT IN ('decommission', 'reactivate') THEN
        RAISE EXCEPTION 'Invalid lifecycle request type: %', p_request_type;
    END IF;

    IF v_reason = '' THEN
        RAISE EXCEPTION 'Mandatory reason is required when notifying HQ Admin';
    END IF;

    SELECT * INTO v_rec FROM public.client_location_audits WHERE id = p_audit_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Location audit record % not found', p_audit_id;
    END IF;

    IF NOT public.is_hq() AND v_rec.market_code <> public.auth_market() THEN
        RAISE EXCEPTION 'Unauthorized: Cannot submit lifecycle requests outside assigned market (%)', public.auth_market();
    END IF;

    SELECT operating_status::text INTO v_branch_status
    FROM public.branches
    WHERE id = v_rec.branch_id;

    IF p_request_type = 'decommission' AND v_branch_status = 'inactive' THEN
        RAISE EXCEPTION 'Client site is already inactive / decommissioned';
    END IF;

    IF p_request_type = 'reactivate' AND v_branch_status <> 'inactive' THEN
        RAISE EXCEPTION 'Only an inactive / decommissioned client site can be requested for reactivation';
    END IF;

    v_next_review_status := CASE
        WHEN p_request_type = 'decommission' THEN 'decommission_requested'
        ELSE 'reactivation_requested'
    END;

    UPDATE public.client_location_audits
    SET review_status = v_next_review_status,
        lifecycle_request_type = p_request_type,
        lifecycle_request_reason = v_reason,
        lifecycle_requested_by = v_actor_id,
        lifecycle_requested_at = now(),
        hq_decision_status = 'pending',
        hq_decision_reason = NULL,
        hq_decided_by = NULL,
        hq_decided_at = NULL,
        updated_at = now()
    WHERE id = p_audit_id;

    INSERT INTO public.approval_audit (
        entity_type, entity_id, actor_id, action, previous_state, new_state, mandatory_reason
    ) VALUES (
        'client_location_audit', p_audit_id, v_actor_id,
        CASE WHEN p_request_type = 'decommission' THEN 'request_decommission' ELSE 'request_reactivation' END,
        v_rec.review_status, v_next_review_status, v_reason
    );
END;
$$;

-- 3E. HQ Admin approves or rejects Decommission / Reactivation request atomically
CREATE OR REPLACE FUNCTION public.resolve_branch_lifecycle_request(
    p_audit_id UUID,
    p_decision TEXT,
    p_reason TEXT
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor_id UUID := auth.uid();
    v_actor_active BOOLEAN;
    v_rec RECORD;
    v_branch_prev_status TEXT;
    v_reason TEXT := trim(COALESCE(p_reason, ''));
    v_next_review_status TEXT;
    v_next_branch_status public.branch_operating_status;
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthenticated request';
    END IF;

    SELECT is_active INTO v_actor_active FROM public.profiles WHERE id = v_actor_id;
    IF NOT public.is_hq() OR v_actor_active IS NOT TRUE THEN
        RAISE EXCEPTION 'Forbidden: Only active HQ Administrators can approve or reject site decommission/reactivation requests';
    END IF;

    IF p_decision NOT IN ('approved', 'rejected') THEN
        RAISE EXCEPTION 'Invalid HQ decision: %', p_decision;
    END IF;

    IF v_reason = '' THEN
        RAISE EXCEPTION 'Mandatory HQ Admin audit rationale is required';
    END IF;

    SELECT * INTO v_rec FROM public.client_location_audits WHERE id = p_audit_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Location audit record % not found', p_audit_id;
    END IF;

    IF v_rec.hq_decision_status <> 'pending' OR v_rec.lifecycle_request_type NOT IN ('decommission', 'reactivate') THEN
        RAISE EXCEPTION 'No pending decommission or reactivation request exists for this audit record';
    END IF;

    SELECT operating_status::text INTO v_branch_prev_status
    FROM public.branches
    WHERE id = v_rec.branch_id;

    IF p_decision = 'approved' THEN
        IF v_rec.lifecycle_request_type = 'decommission' THEN
            v_next_branch_status := 'inactive';
            v_next_review_status := 'decommissioned';
        ELSE
            v_next_branch_status := 'active';
            v_next_review_status := 'reactivated';
        END IF;

        UPDATE public.branches
        SET operating_status = v_next_branch_status,
            updated_at = now()
        WHERE id = v_rec.branch_id;

        INSERT INTO public.approval_audit (
            entity_type, entity_id, actor_id, action, previous_state, new_state, mandatory_reason
        ) VALUES (
            'branches', v_rec.branch_id, v_actor_id,
            CASE WHEN v_rec.lifecycle_request_type = 'decommission' THEN 'branch_deactivated' ELSE 'branch_reactivated' END,
            v_branch_prev_status, v_next_branch_status::text, v_reason
        );
    ELSE
        -- Rejected: preserve branch current operating status and return audit to appropriate review state
        IF v_rec.lifecycle_request_type = 'reactivate' AND v_branch_prev_status = 'inactive' THEN
            v_next_review_status := 'decommissioned';
        ELSIF v_rec.rep_responded_at IS NOT NULL THEN
            v_next_review_status := 'rep_responded';
        ELSE
            v_next_review_status := 'pending_review';
        END IF;
    END IF;

    UPDATE public.client_location_audits
    SET review_status = v_next_review_status,
        hq_decision_status = p_decision,
        hq_decision_reason = v_reason,
        hq_decided_by = v_actor_id,
        hq_decided_at = now(),
        updated_at = now()
    WHERE id = p_audit_id;

    INSERT INTO public.approval_audit (
        entity_type, entity_id, actor_id, action, previous_state, new_state, mandatory_reason
    ) VALUES (
        'client_location_audit', p_audit_id, v_actor_id,
        'hq_resolve_' || v_rec.lifecycle_request_type || '_' || p_decision,
        v_rec.review_status, v_next_review_status, v_reason
    );
END;
$$;

-- Tighten function execution grants
REVOKE EXECUTE ON FUNCTION public.mark_location_audit_genuine(UUID, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.mark_location_audit_genuine(UUID, TEXT) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.query_salesperson_location_audit(UUID, TEXT, UUID) FROM public;
GRANT EXECUTE ON FUNCTION public.query_salesperson_location_audit(UUID, TEXT, UUID) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.submit_location_audit_proof(UUID, TEXT, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC) FROM public;
GRANT EXECUTE ON FUNCTION public.submit_location_audit_proof(UUID, TEXT, TEXT, DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.request_branch_lifecycle_change(UUID, TEXT, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.request_branch_lifecycle_change(UUID, TEXT, TEXT) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.resolve_branch_lifecycle_request(UUID, TEXT, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.resolve_branch_lifecycle_request(UUID, TEXT, TEXT) TO authenticated;
