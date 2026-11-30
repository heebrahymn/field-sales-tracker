-- =============================================================================
-- Migration 00032: Fix Numeric Field Overflow on Exception Approval & Widen Distance/Accuracy Columns
-- Carbon Field Sales Tracker (Nigeria, Zambia, Malawi)
-- =============================================================================
-- Root Cause:
-- 1. `public.review_salesperson_exception` inserts an `exception_visit` row with
--    placeholder coordinates (0.0, 0.0) when approving a salesperson exception.
-- 2. `public.trg_validate_visit_location_verification` computed PostGIS ST_Distance
--    between (0.0, 0.0) and the branch's approved pin:
--      - In Malawi (~4,100,000 m) and Zambia (~3,560,000 m), this exceeded
--        `public.visits.distance_to_pin_m NUMERIC(8, 2)` (max 999,999.99 m),
--        raising PostgreSQL 22003 "numeric field overflow" and rolling back
--        both the manager decision and salesperson exception status update.
--
-- Remediation:
-- 1. Widen `distance_to_pin_m` to NUMERIC(12, 2) and GPS accuracy columns to
--    NUMERIC(10, 2) so no valid geographic distance or degraded GPS fix can overflow.
-- 2. Update `trg_validate_visit_location_verification` so `kind = 'exception_visit'`
--    never computes a synthetic PostGIS distance from (0, 0); it always records
--    `distance_to_pin_m = NULL` and `location_classification = 'no_fix'`, while
--    retaining the strict guard that exception visits can never become `location_verified`.
-- 3. Harden `review_salesperson_exception` device/attendance resolution and idempotency.

SET search_path = public, extensions;

-- -----------------------------------------------------------------------------
-- 1. Drop dependent trigger temporarily, then widen distance & accuracy columns
-- -----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_validate_visit_location_verification ON public.visits;

ALTER TABLE public.visits
    ALTER COLUMN distance_to_pin_m TYPE NUMERIC(12, 2),
    ALTER COLUMN check_in_accuracy_m TYPE NUMERIC(10, 2),
    ALTER COLUMN check_out_accuracy_m TYPE NUMERIC(10, 2);

ALTER TABLE public.attendance_days
    ALTER COLUMN start_accuracy_m TYPE NUMERIC(10, 2),
    ALTER COLUMN end_accuracy_m TYPE NUMERIC(10, 2);

ALTER TABLE public.branch_location_pins
    ALTER COLUMN reported_accuracy_m TYPE NUMERIC(10, 2);

-- -----------------------------------------------------------------------------
-- 2. Update Location Verification Trigger to Handle exception_visit Cleanly
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_validate_visit_location_verification()
RETURNS TRIGGER AS $$
DECLARE
    v_user_market VARCHAR(2);
    v_branch_market VARCHAR(2);
    v_rule_market VARCHAR(2);
    v_geofence_radius_m NUMERIC(6, 2) := 200.00;
    v_max_gps_accuracy_m NUMERIC(6, 2) := 100.00;
    v_pin_branch_id UUID;
    v_pin_lat NUMERIC(10, 7);
    v_pin_lng NUMERIC(10, 7);
    v_pin_geom geometry(Point, 4326);
    v_pin_status VARCHAR(32);
    v_pin_active BOOLEAN;
    v_distance_m NUMERIC;
    v_computed_classification public.location_classification;
BEGIN
    -- 1. Ensure branch exists and fetch market
    SELECT market_code INTO v_branch_market
    FROM public.branches
    WHERE id = NEW.branch_id;

    IF v_branch_market IS NULL THEN
        RAISE EXCEPTION 'Cannot associate visit: Branch % does not exist', NEW.branch_id
            USING ERRCODE = '23503';
    END IF;

    -- 1B. Enforce salesperson market isolation against branch market
    SELECT market_code INTO v_user_market
    FROM public.profiles
    WHERE id = NEW.user_id;

    IF v_user_market IS NOT NULL AND v_branch_market != v_user_market THEN
        RAISE EXCEPTION 'Cannot associate visit: Branch market (%) does not match salesperson assigned market (%)',
            v_branch_market, v_user_market
            USING ERRCODE = '23514';
    END IF;

    -- 2. Validate or snapshot market rule version
    IF NEW.rule_version_id IS NULL THEN
        SELECT id, geofence_radius_m, max_visit_gps_accuracy_m
        INTO NEW.rule_version_id, v_geofence_radius_m, v_max_gps_accuracy_m
        FROM public.market_rules
        WHERE market_code = v_branch_market AND is_active = true AND effective_to IS NULL
        ORDER BY created_at DESC
        LIMIT 1;
    ELSE
        SELECT market_code, geofence_radius_m, max_visit_gps_accuracy_m
        INTO v_rule_market, v_geofence_radius_m, v_max_gps_accuracy_m
        FROM public.market_rules
        WHERE id = NEW.rule_version_id;

        IF v_rule_market IS NULL THEN
            RAISE EXCEPTION 'Cannot associate visit: Market rule % does not exist', NEW.rule_version_id
                USING ERRCODE = '23503';
        END IF;

        IF v_rule_market != v_branch_market THEN
            RAISE EXCEPTION 'Cannot associate visit with market rule %: Rule market (%) does not match branch market (%)',
                NEW.rule_version_id, v_rule_market, v_branch_market
                USING ERRCODE = '23514';
        END IF;
    END IF;

    -- 3. Validate or snapshot branch GPS pin
    IF NEW.branch_pin_id IS NULL THEN
        SELECT id, latitude, longitude, geom, status, is_active
        INTO NEW.branch_pin_id, v_pin_lat, v_pin_lng, v_pin_geom, v_pin_status, v_pin_active
        FROM public.branch_location_pins
        WHERE branch_id = NEW.branch_id AND is_active = true AND status = 'approved'
        ORDER BY version_number DESC
        LIMIT 1;
    ELSE
        SELECT branch_id, latitude, longitude, geom, status, is_active
        INTO v_pin_branch_id, v_pin_lat, v_pin_lng, v_pin_geom, v_pin_status, v_pin_active
        FROM public.branch_location_pins
        WHERE id = NEW.branch_pin_id;

        IF v_pin_branch_id IS NULL THEN
            RAISE EXCEPTION 'Cannot associate visit: Branch pin % does not exist', NEW.branch_pin_id
                USING ERRCODE = '23503';
        END IF;

        IF v_pin_branch_id != NEW.branch_id THEN
            RAISE EXCEPTION 'Cannot associate visit with branch pin %: Pin belongs to another branch (%) not %',
                NEW.branch_pin_id, v_pin_branch_id, NEW.branch_id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    -- 4. Validate check-in accuracy and coordinates
    IF NEW.check_in_latitude IS NULL OR NEW.check_in_longitude IS NULL THEN
        RAISE EXCEPTION 'Check-in latitude and longitude are mandatory'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.check_in_accuracy_m IS NULL OR NEW.check_in_accuracy_m <= 0 THEN
        RAISE EXCEPTION 'Check-in horizontal accuracy must be a positive number (reported: %)', NEW.check_in_accuracy_m
            USING ERRCODE = '23514';
    END IF;

    -- 5. Authoritative PostGIS Distance & Classification Calculation
    -- Manager-approved exception visits do not have live GPS check-in coordinates;
    -- never compute a synthetic distance from placeholder (0, 0) coordinates.
    IF NEW.kind = 'exception_visit' THEN
        NEW.distance_to_pin_m := NULL;
        NEW.location_classification := 'no_fix';
        v_computed_classification := 'no_fix';
    ELSIF v_pin_geom IS NOT NULL THEN
        -- Compute precise ellipsoidal distance on WGS84 geography in metres
        v_distance_m := ST_Distance(
            ST_SetSRID(ST_MakePoint(NEW.check_in_longitude, NEW.check_in_latitude), 4326)::geography,
            v_pin_geom::geography
        );
        NEW.distance_to_pin_m := ROUND(v_distance_m::numeric, 2);

        -- Authoritative spatial classification
        IF (v_distance_m + NEW.check_in_accuracy_m) <= v_geofence_radius_m AND NEW.check_in_accuracy_m <= v_max_gps_accuracy_m THEN
            v_computed_classification := 'inside_confident';
        ELSIF v_distance_m <= v_geofence_radius_m THEN
            v_computed_classification := 'uncertain';
        ELSE
            v_computed_classification := 'outside';
        END IF;

        -- Server-authoritative assignment: override client-supplied classification
        NEW.location_classification := v_computed_classification;
    ELSE
        -- No approved pin exists for this branch
        NEW.distance_to_pin_m := NULL;
        NEW.location_classification := 'no_fix';
        v_computed_classification := 'no_fix';
    END IF;

    -- 6. Strict Location Verified Integrity Guard
    IF NEW.verification_status = 'location_verified' THEN
        IF NEW.kind = 'exception_visit' THEN
            RAISE EXCEPTION 'Cannot mark an exception visit as location_verified; it must remain manager_approved_unverified'
                USING ERRCODE = '23514';
        END IF;

        IF NEW.branch_pin_id IS NULL THEN
            RAISE EXCEPTION 'Cannot mark visit as location_verified: Branch has no approved GPS pin reference'
                USING ERRCODE = '23514';
        END IF;

        IF v_pin_status IS NULL OR v_pin_status != 'approved' OR v_pin_active IS NOT TRUE THEN
            RAISE EXCEPTION 'Cannot mark visit as location_verified: Associated branch GPS pin (%) is not approved and active (status: %, active: %)',
                NEW.branch_pin_id, COALESCE(v_pin_status, 'missing'), COALESCE(v_pin_active::text, 'false')
                USING ERRCODE = '23514';
        END IF;

        IF v_computed_classification != 'inside_confident' THEN
            RAISE EXCEPTION 'Cannot mark visit as location_verified: Authoritative PostGIS distance (% m) + accuracy (% m) does not meet inside_confident threshold (% m) against pin % (computed classification is %)',
                NEW.distance_to_pin_m, NEW.check_in_accuracy_m, v_geofence_radius_m, NEW.branch_pin_id, v_computed_classification::text
                USING ERRCODE = '23514';
        END IF;

        IF NEW.premises_photo_url IS NULL OR length(trim(NEW.premises_photo_url)) = 0 THEN
            RAISE EXCEPTION 'Cannot mark visit as location_verified: Live premises photo is mandatory for location verification'
                USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp;

REVOKE EXECUTE ON FUNCTION public.trg_validate_visit_location_verification() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.trg_validate_visit_location_verification() TO authenticated, service_role;

CREATE TRIGGER trg_validate_visit_location_verification
    BEFORE INSERT OR UPDATE OF verification_status, branch_id, branch_pin_id, rule_version_id, check_in_latitude, check_in_longitude, check_in_accuracy_m, location_classification, premises_photo_url ON public.visits
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_validate_visit_location_verification();

-- -----------------------------------------------------------------------------
-- 3. Harden review_salesperson_exception RPC
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.review_salesperson_exception(
    p_exception_id UUID,
    p_status public.exception_review_status,
    p_reason TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_actor_id UUID := auth.uid();
    v_exc RECORD;
    v_visit_id UUID := NULL;
    v_att_id UUID := NULL;
    v_dev_id UUID := NULL;
    v_user_market VARCHAR(2);
BEGIN
    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthenticated request';
    END IF;

    IF NOT (public.is_hq() OR public.auth_role() = 'country_sales_head') THEN
        RAISE EXCEPTION 'Only Country Sales Heads or HQ Administrators can review exceptions';
    END IF;

    SELECT * INTO v_exc FROM public.exceptions WHERE id = p_exception_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Exception % not found', p_exception_id;
    END IF;

    SELECT market_code INTO v_user_market FROM public.profiles WHERE id = v_exc.user_id;

    IF NOT public.is_hq() AND v_user_market <> public.auth_market() THEN
        RAISE EXCEPTION 'Unauthorized: Country Sales Head cannot review exceptions outside assigned market (%)', public.auth_market();
    END IF;

    v_visit_id := v_exc.resulting_visit_id;

    IF p_status = 'approved' THEN
        -- Approved missing-GPS/delay/missed-visit exception records remain
        -- 'manager_approved_unverified' and are NEVER promoted to 'location_verified'.
        IF v_exc.branch_id IS NOT NULL AND v_visit_id IS NULL THEN
            -- Resolve attendance_day_id for the claimed work date
            v_att_id := v_exc.attendance_day_id;
            IF v_att_id IS NULL THEN
                SELECT id, device_id INTO v_att_id, v_dev_id
                FROM public.attendance_days
                WHERE user_id = v_exc.user_id AND work_date = v_exc.claimed_visit_time::DATE
                LIMIT 1;
            ELSE
                SELECT device_id INTO v_dev_id
                FROM public.attendance_days
                WHERE id = v_att_id;
            END IF;

            -- Resolve salesperson's current assigned company handset, falling back safely
            IF v_dev_id IS NULL THEN
                SELECT device_id INTO v_dev_id
                FROM public.device_assignments
                WHERE salesperson_id = v_exc.user_id AND is_current = true
                LIMIT 1;
            END IF;

            IF v_dev_id IS NULL THEN
                SELECT device_id INTO v_dev_id
                FROM public.device_assignments
                WHERE salesperson_id = v_exc.user_id
                ORDER BY assigned_at DESC
                LIMIT 1;
            END IF;

            IF v_dev_id IS NULL THEN
                SELECT id INTO v_dev_id
                FROM public.devices
                WHERE market_code = coalesce(v_user_market, 'NG')
                ORDER BY created_at ASC
                LIMIT 1;
            END IF;

            IF v_dev_id IS NULL THEN
                SELECT id INTO v_dev_id
                FROM public.devices
                ORDER BY created_at ASC
                LIMIT 1;
            END IF;

            IF v_att_id IS NULL THEN
                INSERT INTO public.attendance_days (
                    user_id, device_id, market_code, work_date, started_at,
                    start_latitude, start_longitude, start_accuracy_m, start_selfie_url
                ) VALUES (
                    v_exc.user_id,
                    v_dev_id,
                    coalesce(v_user_market, 'NG'),
                    v_exc.claimed_visit_time::DATE,
                    v_exc.claimed_visit_time,
                    0.0, 0.0, 50.0, '/demo/retro-attendance.jpg'
                )
                ON CONFLICT (user_id, work_date) DO NOTHING
                RETURNING id INTO v_att_id;

                IF v_att_id IS NULL THEN
                    SELECT id INTO v_att_id
                    FROM public.attendance_days
                    WHERE user_id = v_exc.user_id AND work_date = v_exc.claimed_visit_time::DATE
                    LIMIT 1;
                END IF;
            END IF;

            INSERT INTO public.visits (
                attendance_day_id, user_id, device_id, branch_id, kind,
                check_in_at, check_out_at, check_in_latitude, check_in_longitude, check_in_accuracy_m,
                distance_to_pin_m, location_classification, verification_status, server_received_at
            ) VALUES (
                v_att_id,
                v_exc.user_id,
                v_dev_id,
                v_exc.branch_id,
                'exception_visit',
                v_exc.claimed_visit_time,
                v_exc.claimed_visit_time + interval '30 minutes',
                0.0,
                0.0,
                999.0,
                NULL,
                'no_fix',
                'manager_approved_unverified',
                now()
            ) RETURNING id INTO v_visit_id;
        END IF;
    END IF;

    UPDATE public.exceptions
    SET status = p_status,
        decided_by = v_actor_id,
        decided_at = now(),
        decision_reason = p_reason,
        resulting_visit_id = v_visit_id
    WHERE id = p_exception_id;

    INSERT INTO public.approval_audit (entity_type, entity_id, actor_id, action, previous_state, new_state, mandatory_reason)
    VALUES ('exception', p_exception_id, v_actor_id, p_status::text, v_exc.status::text, p_status::text, p_reason);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.review_salesperson_exception(UUID, public.exception_review_status, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.review_salesperson_exception(UUID, public.exception_review_status, TEXT) TO authenticated, service_role;
