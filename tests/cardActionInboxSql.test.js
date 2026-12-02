import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { cardActionIdentity, processCardAction, CARD_ACTION_KIND } from '../lib/dispatch/card-action-inbox.js';

test('isolated PostgreSQL: migration, ACL, dedupe, fencing, lost receipts and recovery', async (t) => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  await db.exec(await readFile(new URL('../supabase/migrations/20261202031418_durable_card_action_inbox.sql', import.meta.url), 'utf8'));
  const scalar = async (sql, params = []) => (await db.query(sql, params)).rows[0].result;
  const fixture = (n) => cardActionIdentity({ header: { app_id: 'cli_test', event_id: `event${n}` },
    event: { operator: { open_id: 'ou_test' }, context: { open_message_id: `om_${n}`, open_chat_id: 'oc_test' },
      action: { value: { action: 'test' } } } });
  const accept = (a) => scalar('SELECT public.bess_accept_card_action($1,$2,$3,$4) AS result',
    [a.id, a.resource, a.fingerprint, a.payload]);
  const claim = (id, token) => scalar('SELECT public.bess_claim_card_action($1,$2) AS result', [id, token]);
  const complete = (id, token, status, code = '') => scalar('SELECT public.bess_complete_card_action($1,$2,$3,$4) AS result', [id, token, status, code]);
  const scan = () => scalar('SELECT public.bess_scan_card_actions() AS result');

  await t.test('disabled by default; anon/authenticated have zero access', async () => {
    await assert.rejects(accept(fixture(1)), /CARD_ACTION_DISABLED/);
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`SET ROLE ${role}`);
      await assert.rejects(db.query('SELECT * FROM public.bess_card_action_inbox'), /permission denied/);
      await assert.rejects(scan(), /permission denied/);
      await db.exec('RESET ROLE');
    }
    await db.exec('UPDATE public.bess_card_action_control SET enabled = true; SET ROLE service_role;');
    await assert.rejects(accept(fixture(1)), /CARD_ACTION_RECOVERY_NOT_READY/);
    await assert.rejects(db.exec('UPDATE public.bess_card_action_control SET enabled=false'), /permission denied/);
    await scan();
  });
  await t.test('concurrent deliveries get one claim; modified same event rejected', async () => {
    const a = fixture(1);
    await Promise.all([accept(a), accept(a)]);
    const claims = await Promise.all([claim(a.id, randomUUID()), claim(a.id, randomUUID())]);
    assert.equal(claims.filter((row) => row.outcome === 'CLAIMED').length, 1);
    await assert.rejects(accept({ ...a, fingerprint: 'b'.repeat(64) }), /CARD_ACTION_PAYLOAD_CONFLICT/);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public.bess_card_action_inbox')).rows[0].n, 1);
  });
  await t.test('pending survives no publish / HTTP response lost; original ID recovered', async () => {
    const a = fixture(2); await accept(a);
    assert.equal((await accept(a)).action_id, a.id);
    assert.ok((await scan()).some((row) => row.action_id === a.id));
    const token = randomUUID(); assert.equal((await claim(a.id, token)).outcome, 'CLAIMED');
    await assert.rejects(complete(a.id, randomUUID(), 'SUCCEEDED'), /CARD_ACTION_FENCE_LOST/);
    await complete(a.id, token, 'SUCCEEDED');
    await complete(a.id, token, 'SUCCEEDED');
    assert.equal((await claim(a.id, randomUUID())).status, 'SUCCEEDED');
  });
  await t.test('strong kill after claim expires to reconciliation, never pending', async () => {
    const a = fixture(3); await accept(a); const token = randomUUID(); await claim(a.id, token);
    await db.query("UPDATE public.bess_card_action_inbox SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE action_id=$1", [a.id]);
    await scan(); assert.equal((await claim(a.id, randomUUID())).status, 'RECONCILIATION_REQUIRED');
    await assert.rejects(complete(a.id, token, 'SUCCEEDED'), /CARD_ACTION_FENCE_LOST/);
    const newEvent = { ...a, id: `ca_${'f'.repeat(64)}`, fingerprint: 'e'.repeat(64) };
    await assert.rejects(accept(newEvent), /CARD_ACTION_RESOURCE_BUSY/);
  });
  await t.test('pending expires without executing and terminal is not scanned', async () => {
    const a = fixture(4); await accept(a);
    await db.query("UPDATE public.bess_card_action_inbox SET expires_at=clock_timestamp()-interval '1 second' WHERE action_id=$1", [a.id]);
    assert.equal((await claim(a.id, randomUUID())).status, 'EXPIRED');
    assert.equal((await scan()).some((row) => row.action_id === a.id), false);
  });
  await t.test('real SQL + worker: remote success then lost complete response executes once', async () => {
    const a = fixture(5); await accept(a); let calls = 0;
    const store = { claim, complete: async (...args) => {
      await complete(...args); throw new Error('response lost after commit');
    } };
    await assert.rejects(processCardAction({ kind: CARD_ACTION_KIND, action_id: a.id }, { store,
      logger: { info() {} }, execute: async () => { calls++; return {}; } }), /RECONCILIATION/);
    await processCardAction({ kind: CARD_ACTION_KIND, action_id: a.id }, { store,
      logger: { info() {} }, execute: () => assert.fail('must not replay business') });
    assert.equal(calls, 1);
  });
  await t.test('RLS/FORCE and function invoker mode; no business table required', async () => {
    await db.exec('RESET ROLE');
    const rows = (await db.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('bess_card_action_inbox','bess_card_action_control')")).rows;
    assert.ok(rows.every((r) => r.relrowsecurity && r.relforcerowsecurity));
    assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'bess_%card_action%' AND prosecdef")).rows[0].n, 0);
  });
});
