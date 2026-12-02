# Durable card callback candidate — not deployed

## Restricted same-database acceptance (requires named test resources)

This is NOT full isolation. For the explicitly authorized two-hour maintenance window,
set `BESS_CARD_ACTION_TEST_MODE=true` and `BESS_CARD_ACTION_TEST_POLICY` to a JSON object
with chatIds, operatorIds, scopes, sheetTargets (sheetUrl + sheetId), a `cbtest_<run>_`
request/batch prefix and an absolute expiresAt at most 2 hours ahead. No credentials in this JSON.
Missing/expired/invalid policy fails closed. Non-test chat/operator is rejected before inbox admission;
the consumer checks normalized targets and authoritative restored form context before any business RPC.
Production scopes and historical request IDs are prohibited. Test sheet access must be independently
verified before setting the policy; do not infer targets from a historical URL alone.

The three-AD-roster status handler is explicitly prohibited in this lane because it targets fixed
production scopes. Its live acceptance remains incomplete, not silently waived. Single/batch and
roster-initialization tests can use explicit isolated profiles or approved test_default resources.
Do not enable the new path globally or change old ledgers. End the window by stopping new test clicks,
draining/reconciling inbox work and then disabling the test path under the rollback procedure below.
No test policy or production settings have been applied by this document.

Base: production/main e05abbbf62f79adbac1a2706449cedf91dfcd726.
Scope: Vercel card actions only. No Aime Skill or card payload contract changes.

## What changed

- Public `/api/lark/callback` retains token + app identity authentication and adds handler-entered,
  authenticated, durable-accepted, ack-ready, response-finished logs. Logs exclude callback bodies,
  names, form values and credentials. `response_finished` is local response flush, **not Feishu receipt**.
- With `BESS_CARD_ACTION_INBOX_ENABLED=true`, one accept RPC persists an immutable callback inbox
  before showing an accepted toast. RPC timeout (800 ms) means **unconfirmed**, never execution fallback.
  Commit may have happened; same event redelivery can find the original action.
- Exact event ID replays are deduplicated. Same event with changed contents is rejected.
  A pending/running/unknown operation blocks replacement submissions on the same card/action.
  Existing business authorization, source-card binding, CAS, sheet manual-value protection and
  assignment ledgers still run in the consumer, not in the accept transaction.
- Queue wakeup carries only the action ID; private existing `bess-dispatch-v2` consumer reads the
  persisted callback. Function count unchanged; consumer maxDuration becomes 300 s (was 60 s).
  **Do not put a queue trigger on the public callback**: queue-triggered functions are private.
- PENDING can be republished safely. Claimed actions have a 6-minute fence and **never auto-reexecute**
  after lease expiry, a business error wrapper, exception or unknown receipt. They pause in
  RECONCILIATION_REQUIRED; business facts must be reconciled independently.
- Inbox SUCCEEDED means the adapter returned and its finalizer completed, not proof of every
  batch item's success. Inspect original batch/assignment/card results for business success.
  Some legacy finalizers suppress UI failures; this change does not claim to fix all UI retries.
- No generic auto-retry for possibly completed roster saves, sheet writes or message sends.
- Removed all lifecycle cleanup calls from single/form/batch interaction paths. Existing authenticated
  maintenance remains responsible for cleanup. Observed old cleanup HTTP 409 is **not fixed or
  attributed to timeout** here; no cascade deletes or FK changes were introduced.

## Required rollout gates (all still pending production approval)

1. Run isolated tests, lint, build and review. Local PGlite is PostgreSQL WASM, **not real Supabase /
   PostgREST or a multi-connection concurrency environment**. Local HTTP fixture mimics PostgREST.
2. Apply `supabase/migrations/20261202031418_durable_card_action_inbox.sql` to an isolated project,
   reload schema, check service_role-only privileges/RLS/FORCE/RPCs. No production migration in this work.
3. Migration inserts `bess_card_action_control.enabled=false`. Keep both DB control and environment
   switch disabled until ready. Migration does not update any existing business tables or historical tasks.
4. Deploy the compatible private consumer BEFORE enabling callback acceptance. Old consumers do not
   understand `bess-card-action/v1`. Verify queue consumer registration and 300 s limit on deployed artifact.
5. Configure a reliable **at most 5-minute** authenticated GET heartbeat to
   `/api/dispatch/card-action-recover` using CRON_SECRET (e.g. Supabase Cron/Vault; no keys in logs).
   This endpoint only scans this new inbox; it never calls Base Pull or replays historical batches.
   Existing daily cron is an additional fallback, **not sufficient for timely inbox recovery**.
   Test kill-after-accept-before-publish with the scheduled heartbeat before enabling this path.
6. In isolation, set the env flag while DB control is still disabled, verify scheduled recovery
   calls update `recovery_heartbeat_at`, then enable DB control using the DBA role. Admission also
   requires a heartbeat within 6 minutes; missing/stale heartbeat fails closed. service_role may update
   only the heartbeat column, not enable the control. Then obtain approval for
   production migration and gradual enablement. No production enablement is performed by this branch.
7. Verify real Feishu roster save, status adjustment, single/batch buttons; replay same callback;
   force RPC response loss, publisher failure, consumer death and delayed finalization.
   Check no duplicate assignment/cursor movement, correct cards and manual-cell protection.
8. Measure both Vercel response-finished and Feishu result. **No guarantee of eliminating 200341**:
   network transit, platform cold start and remote receipt are outside the handler timer.

## Expiry, overload and unknown results

- Not-started tasks expire after 15 minutes or Shanghai midnight, whichever comes first, and never
  execute stale clicks. EXPIRED is visible in SQL, not silently deleted or labeled successful.
- Recovery republishes up to 10 pending tasks per call. Monitor oldest pending age; under backlog
  use additional authorized heartbeat calls before expiry, not a new business batch.
- RUNNING lease expiry seals RECONCILIATION_REQUIRED. No endpoint in this change resets it to pending.
  Inspect ledger, sheet identity/value, roster versions and message receipts; do not delete inbox
  rows to bypass the guard. A separate reviewed repair is needed for any uncertain business outcome.
- Retain inbox evidence and payload with service-role-only access. No automatic deletion policy in
  this candidate; credentials from the verification envelope are stripped. Card update tokens inside
  the event remain sensitive operational data and must not be exported or exposed to anon/authenticated.
- Alert on expired, unknown, age approaching 15 minutes, accept_unconfirmed and publish_pending.
  External alert delivery/configuration is not included or enabled by this branch.

## Rollback / disable

Stop card interactions before rollback. Disable DB acceptance and env flag only after draining
pending/running work and reconciling unknowns; flipping to legacy synchronous callbacks while durable
jobs are outstanding can bypass inbox guards. Preserve new tables/receipts. Do not DROP, truncate,
requeue or remove business ledgers. The migration is additive; rollback of code does not require
destructive SQL. The existing cleanup 409 needs its own FK/dependency audit.

## Evidence boundaries

Automated fixtures prove adapter/SQL behavior, not a real Feishu 3-second guarantee. No historical
batch is replayed, no production permissions changed, no production queue messages published by tests.
Relevant platform references: https://vercel.com/docs/queues/sdk and
https://supabase.com/docs/guides/database/functions .

## Local verification (2026-12-02)

- Full suite: **1171 passed, 0 failed, 0 skipped** (Node test runner).
- New inbox/SQL/HTTP files: 21 tests including SQL subtests.
- ESLint, Vite production build and `git diff --check`: passed.
- Local HTTP callback and RPC adapter use loopback servers; SQL runs in PGlite.
- Death-after-claim is modeled by expiring a RUNNING lease; it is **not an actual OS SIGKILL**.
- Concurrent Promise deliveries in PGlite do not replace multi-connection Postgres load tests.
- Existing form HTTP fixtures now wait for both the rendered card and persisted pending context;
  a valid deadline acknowledgement is not mistaken for synchronous form completion.
- Existing Python contract test launcher now uses Windows `python` (or explicit PYTHON) and UTF-8.
  No Skill source or canonical/hash algorithm was changed.
- Real Supabase/PostgREST migration + permissions/schema reload, real Queue delivery/runtime and
  real Feishu buttons/remote acknowledgement remain release gates. No production mutations performed.
