BEGIN;

-- Additive migration; deliberately disabled until an independent rollout.
CREATE TABLE public.bess_card_action_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  recovery_heartbeat_at timestamptz
);
INSERT INTO public.bess_card_action_control (singleton, enabled) VALUES (true, false);
CREATE TABLE public.bess_card_action_inbox (
  action_id text PRIMARY KEY CHECK (action_id ~ '^ca_[a-f0-9]{64}$'),
  resource text NOT NULL CHECK (resource ~ '^[a-f0-9]{64}$'),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN
    ('PENDING','RUNNING','SUCCEEDED','FAILED','RECONCILIATION_REQUIRED','EXPIRED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  lease_expires_at timestamptz,
  claim_token uuid,
  completed_at timestamptz,
  error_code text NOT NULL DEFAULT ''
);
CREATE INDEX bess_card_action_pending ON public.bess_card_action_inbox (created_at)
  WHERE status = 'PENDING';
CREATE INDEX bess_card_action_resource ON public.bess_card_action_inbox (resource)
  WHERE status IN ('PENDING','RUNNING','RECONCILIATION_REQUIRED');
CREATE INDEX bess_card_action_running ON public.bess_card_action_inbox (lease_expires_at)
  WHERE status = 'RUNNING';

ALTER TABLE public.bess_card_action_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bess_card_action_control FORCE ROW LEVEL SECURITY;
ALTER TABLE public.bess_card_action_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bess_card_action_inbox FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.bess_card_action_control, public.bess_card_action_inbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.bess_card_action_inbox TO service_role;
GRANT SELECT ON public.bess_card_action_control TO service_role;
GRANT UPDATE (recovery_heartbeat_at) ON public.bess_card_action_control TO service_role;

CREATE FUNCTION public.bess_accept_card_action(p_action_id text, p_resource text,
  p_fingerprint text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '500ms' AS $$
DECLARE v_row public.bess_card_action_inbox; v_now timestamptz := clock_timestamp();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.bess_card_action_control WHERE enabled) THEN
    RAISE EXCEPTION 'CARD_ACTION_DISABLED';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.bess_card_action_control
    WHERE recovery_heartbeat_at >= v_now - interval '6 minutes') THEN
    RAISE EXCEPTION 'CARD_ACTION_RECOVERY_NOT_READY';
  END IF;
  IF p_action_id IS NULL OR p_action_id !~ '^ca_[a-f0-9]{64}$'
    OR p_resource IS NULL OR p_resource !~ '^[a-f0-9]{64}$'
    OR p_fingerprint IS NULL OR p_fingerprint !~ '^[a-f0-9]{64}$'
    OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
    OR octet_length(p_payload::text) > 1048576 THEN
    RAISE EXCEPTION 'CARD_ACTION_INVALID_IDENTITY';
  END IF;
  -- Serialize repeated clicks on the same card/action without a process lock.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_resource, 0));
  SELECT * INTO v_row FROM public.bess_card_action_inbox WHERE action_id = p_action_id FOR UPDATE;
  IF FOUND THEN
    IF v_row.fingerprint <> p_fingerprint OR v_row.resource <> p_resource THEN
      RAISE EXCEPTION 'CARD_ACTION_PAYLOAD_CONFLICT';
    END IF;
  ELSE
    UPDATE public.bess_card_action_inbox SET status = 'EXPIRED', completed_at = v_now,
      error_code = 'CARD_ACTION_NOT_STARTED_EXPIRED'
      WHERE resource = p_resource AND status = 'PENDING' AND expires_at <= v_now;
    SELECT * INTO v_row FROM public.bess_card_action_inbox
      WHERE resource = p_resource AND status IN ('PENDING','RUNNING','RECONCILIATION_REQUIRED')
      ORDER BY created_at LIMIT 1 FOR UPDATE;
    IF FOUND THEN
      -- No replacement of an unresolved submission, even with a fresh event ID.
      IF v_row.fingerprint <> p_fingerprint THEN RAISE EXCEPTION 'CARD_ACTION_RESOURCE_BUSY'; END IF;
    ELSE
      INSERT INTO public.bess_card_action_inbox (action_id, resource, fingerprint, payload, expires_at)
      VALUES (p_action_id, p_resource, p_fingerprint, p_payload,
        least(v_now + interval '15 minutes',
          ((v_now AT TIME ZONE 'Asia/Shanghai')::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai'))
      RETURNING * INTO v_row;
    END IF;
  END IF;
  RETURN jsonb_build_object('action_id',v_row.action_id,'status',v_row.status);
END $$;

CREATE FUNCTION public.bess_claim_card_action(p_action_id text, p_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_row public.bess_card_action_inbox; v_now timestamptz := clock_timestamp();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.bess_card_action_control WHERE enabled) THEN
    RAISE EXCEPTION 'CARD_ACTION_DISABLED';
  END IF;
  IF p_token IS NULL THEN RAISE EXCEPTION 'CARD_ACTION_INVALID_FENCE'; END IF;
  SELECT * INTO v_row FROM public.bess_card_action_inbox WHERE action_id = p_action_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CARD_ACTION_NOT_FOUND'; END IF;
  IF v_row.status = 'RUNNING' AND v_row.lease_expires_at <= v_now THEN
    UPDATE public.bess_card_action_inbox SET status = 'RECONCILIATION_REQUIRED', claim_token = NULL,
      error_code = 'CARD_ACTION_LEASE_EXPIRED' WHERE action_id = p_action_id RETURNING * INTO v_row;
  END IF;
  IF v_row.status = 'PENDING' AND v_row.expires_at <= v_now THEN
    UPDATE public.bess_card_action_inbox SET status = 'EXPIRED', completed_at = v_now,
      error_code = 'CARD_ACTION_NOT_STARTED_EXPIRED' WHERE action_id = p_action_id RETURNING * INTO v_row;
  END IF;
  IF v_row.status <> 'PENDING' THEN
    RETURN jsonb_build_object('outcome','HELD','status',v_row.status);
  END IF;
  UPDATE public.bess_card_action_inbox SET status = 'RUNNING', claim_token = p_token,
    lease_expires_at = v_now + interval '6 minutes' WHERE action_id = p_action_id RETURNING * INTO v_row;
  RETURN jsonb_build_object('outcome','CLAIMED','payload',v_row.payload);
END $$;

CREATE FUNCTION public.bess_complete_card_action(p_action_id text, p_token uuid,
  p_status text, p_error_code text DEFAULT '') RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_row public.bess_card_action_inbox;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('SUCCEEDED','FAILED','RECONCILIATION_REQUIRED') THEN
    RAISE EXCEPTION 'CARD_ACTION_INVALID_STATUS';
  END IF;
  SELECT * INTO v_row FROM public.bess_card_action_inbox WHERE action_id = p_action_id FOR UPDATE;
  IF NOT FOUND OR v_row.claim_token IS DISTINCT FROM p_token OR p_token IS NULL
    OR v_row.lease_expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'CARD_ACTION_FENCE_LOST'; END IF;
  -- Idempotent receipt retry is safe; changing an existing conclusion is not.
  IF v_row.status = p_status THEN RETURN jsonb_build_object('status', v_row.status); END IF;
  IF v_row.status <> 'RUNNING' THEN RAISE EXCEPTION 'CARD_ACTION_FENCE_LOST'; END IF;
  UPDATE public.bess_card_action_inbox SET status = p_status, completed_at = clock_timestamp(),
    error_code = left(coalesce(p_error_code,''),96) WHERE action_id = p_action_id;
  RETURN jsonb_build_object('status',p_status);
END $$;

CREATE FUNCTION public.bess_scan_card_actions() RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_rows jsonb; v_now timestamptz := clock_timestamp();
BEGIN
  UPDATE public.bess_card_action_control SET recovery_heartbeat_at = v_now WHERE singleton;
  IF NOT EXISTS (SELECT 1 FROM public.bess_card_action_control WHERE enabled) THEN RETURN '[]'::jsonb; END IF;
  UPDATE public.bess_card_action_inbox SET status = 'RECONCILIATION_REQUIRED', claim_token = NULL,
    error_code = 'CARD_ACTION_LEASE_EXPIRED'
    WHERE status = 'RUNNING' AND lease_expires_at <= v_now;
  UPDATE public.bess_card_action_inbox SET status = 'EXPIRED', completed_at = v_now,
    error_code = 'CARD_ACTION_NOT_STARTED_EXPIRED' WHERE status = 'PENDING' AND expires_at <= v_now;
  SELECT coalesce(jsonb_agg(jsonb_build_object('action_id', candidate.action_id)), '[]'::jsonb) INTO v_rows
    FROM (SELECT action_id FROM public.bess_card_action_inbox WHERE status = 'PENDING'
      ORDER BY created_at LIMIT 10) candidate;
  RETURN v_rows;
END $$;

REVOKE ALL ON FUNCTION public.bess_accept_card_action(text,text,text,jsonb),
  public.bess_claim_card_action(text,uuid), public.bess_complete_card_action(text,uuid,text,text),
  public.bess_scan_card_actions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bess_accept_card_action(text,text,text,jsonb),
  public.bess_claim_card_action(text,uuid), public.bess_complete_card_action(text,uuid,text,text),
  public.bess_scan_card_actions() TO service_role;
COMMIT;
