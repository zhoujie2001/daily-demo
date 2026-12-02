import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { handleCallback } from '../api/lark/callback.js';
import { createCardActionStore } from '../lib/dispatch/card-action-store.js';
import { acceptCardAction, processCardAction } from '../lib/dispatch/card-action-inbox.js';

test('real local HTTP -> RPC -> isolated PostgreSQL -> queue delivery; lost wakeup recovery', async (t) => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  await db.exec(await readFile(new URL('../supabase/migrations/20261202031418_durable_card_action_inbox.sql', import.meta.url), 'utf8'));
  await db.exec('UPDATE public.bess_card_action_control SET enabled=true; SET ROLE service_role;');
  await db.query('SELECT public.bess_scan_card_actions()');
  const rpc = async (name, args) => {
    const signatures = {
      bess_accept_card_action: ['p_action_id', 'p_resource', 'p_fingerprint', 'p_payload'],
      bess_claim_card_action: ['p_action_id', 'p_token'],
      bess_complete_card_action: ['p_action_id', 'p_token', 'p_status', 'p_error_code'],
      bess_scan_card_actions: [],
    };
    if (!Object.hasOwn(signatures, name)) throw new Error('unrecognized fixture RPC');
    const keys = signatures[name];
    return (await db.query(`SELECT public.${name}(${keys.map((_, n) => `$${n + 1}`).join(',')}) AS result`,
      keys.map((key) => args[key]))).rows[0].result;
  };
  const oldToken = process.env.LARK_VERIFICATION_TOKEN, oldApp = process.env.LARK_APP_ID;
  process.env.LARK_VERIFICATION_TOKEN = 'isolated-token'; process.env.LARK_APP_ID = 'cli_isolated';
  t.after(() => {
    if (oldToken === undefined) delete process.env.LARK_VERIFICATION_TOKEN; else process.env.LARK_VERIFICATION_TOKEN = oldToken;
    if (oldApp === undefined) delete process.env.LARK_APP_ID; else process.env.LARK_APP_ID = oldApp;
  });
  const tasks = [], messages = [], logs = [];
  const logger = { info: (entry) => logs.push(JSON.parse(entry)) };
  let store;
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (value) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); return res; };
    if (req.url === '/callback') {
      req.body = data;
      return handleCallback(req, res, { durableEnabled: true, logger,
        accept: (body, options) => acceptCardAction(body, { ...options, store,
          publish: async (message) => { messages.push(message); } }),
        schedule: (task) => tasks.push(task) });
    }
    try { res.json(await rpc(req.url.split('/').at(-1), data)); }
    catch { res.status(500).json({ message: 'fixture error' }); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  store = createCardActionStore({ url, key: 'isolated-only-key' });
  const body = { header: { token: 'isolated-token', app_id: 'cli_isolated', event_id: 'isolated-event',
    event_type: 'card.action.trigger' }, event: { operator: { open_id: 'ou_fixture' },
    context: { open_message_id: 'om_fixture', open_chat_id: 'oc_fixture' },
    action: { value: { action: 'bess_adjust_status' } } } };
  const response = await fetch(`${url}/callback`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  assert.match((await response.json()).toast.content, /可靠受理/);
  assert.equal(messages.length, 0, 'simulated death before queued wakeup');
  const pending = await store.scan(); assert.equal(pending.length, 1);
  await tasks[0](); assert.equal(messages[0].action_id, pending[0].action_id);
  let businessCalls = 0;
  const execute = async () => { businessCalls++; return {}; };
  await processCardAction(messages[0], { store, execute, logger });
  await processCardAction(messages[0], { store, execute, logger });
  assert.equal(businessCalls, 1);
  assert.equal((await store.scan()).length, 0);
  assert.ok(logs.some((entry) => entry.stage === 'response_finished'));
  assert.ok(logs.some((entry) => entry.stage === 'execution_completed'));
});
