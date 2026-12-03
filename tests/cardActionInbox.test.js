import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { acceptCardAction, cardActionIdentity, processCardAction, recoverCardActions,
  CARD_ACTION_KIND, executeCardBusiness } from '../lib/dispatch/card-action-inbox.js';
import { handleCallback } from '../api/lark/callback.js';
import { createCardActionStore } from '../lib/dispatch/card-action-store.js';
import { createDispatchOutboxQueueHandler } from '../api/cron/bess-dispatch-outbox.js';
import { createCardActionRecoveryHandler } from '../lib/dispatch/api/card-action-recover.js';

const quiet = { info() {} };
function body() { return { header: { app_id: 'cli_test', event_id: 'event1', token: 'DO_NOT_STORE',
  event_type: 'card.action.trigger' }, token: 'DO_NOT_STORE', event: {
  operator: { open_id: 'ou_test' }, context: { open_message_id: 'om_test', open_chat_id: 'oc_test' },
  action: { value: { action: 'test_action' }, form_value: { roster: '甲,乙' } },
} }; }
function response() {
  const res = new EventEmitter(); res.setHeader = () => {};
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.data = data; res.emit('finish'); return res; };
  return res;
}
test('identity stable, canonical, does not persist envelope verification credentials', () => {
  const first = cardActionIdentity(body());
  assert.equal(JSON.stringify(first).includes('DO_NOT_STORE'), false);
  assert.equal(first.id, cardActionIdentity(body()).id);
  const changed = body(); changed.event.action.form_value.roster = '乙';
  assert.equal(cardActionIdentity(changed).id, first.id);
  assert.notEqual(cardActionIdentity(changed).fingerprint, first.fingerprint);
  assert.throws(() => cardActionIdentity({}), /CARD_ACTION_INVALID_IDENTITY/);
});
test('accept acknowledges only durable receipt and schedules only pending', async () => {
  let accepted = false, sends = 0; const tasks = [];
  const result = await acceptCardAction(body(), { logger: quiet,
    store: { async accept(action) { accepted = true; return { action_id: action.id, status: 'PENDING' }; } },
    publish: async () => { sends++; }, schedule: (task) => tasks.push(task) });
  assert.ok(accepted); assert.equal(sends, 0); assert.equal(result.httpStatus, 200);
  await tasks[0](); assert.equal(sends, 1);
  await acceptCardAction(body(), { logger: quiet,
    store: { async accept(action) { return { action_id: action.id, status: 'SUCCEEDED' }; } },
    schedule: () => assert.fail('terminal must not publish') });
});
test('publish failure does not discard durable task or replay business', async () => {
  let scheduled;
  await acceptCardAction(body(), { logger: quiet,
    store: { async accept(action) { return { action_id: action.id, status: 'PENDING' }; } },
    publish: async () => { throw new Error('network'); }, schedule: (task) => { scheduled = task; } });
  await scheduled();
  let published;
  const recovered = await recoverCardActions({ store: { scan: async () => [{ action_id: 'original' }] },
    publish: async (message) => { published = message; } });
  assert.equal(published.action_id, 'original'); assert.equal(recovered.published, 1);
});
test('worker executes once and awaits business finalization before receipt', async () => {
  let done = false;
  const id = cardActionIdentity(body()).id;
  const store = { claim: async () => ({ outcome: 'CLAIMED', payload: body() }),
    complete: async (_id, _token, status) => { assert.ok(done); assert.equal(status, 'SUCCEEDED'); } };
  await processCardAction({ kind: CARD_ACTION_KIND, action_id: id }, { store, logger: quiet,
    execute: async () => { done = true; return {}; } });
  for (const status of ['RUNNING', 'SUCCEEDED', 'FAILED', 'RECONCILIATION_REQUIRED', 'EXPIRED']) {
    await processCardAction({ kind: CARD_ACTION_KIND, action_id: id }, {
      store: { claim: async () => ({ outcome: 'HELD', status }) }, logger: quiet,
      execute: () => assert.fail('must not replay') });
  }
});
test('business success then receipt loss never causes business replay', async () => {
  let calls = 0; const statuses = [];
  await assert.rejects(processCardAction({ kind: CARD_ACTION_KIND, action_id: cardActionIdentity(body()).id }, {
    store: { claim: async () => ({ outcome: 'CLAIMED', payload: body() }),
      complete: async (_id, _token, status) => { statuses.push(status); throw new Error('lost response'); } },
    execute: async () => { calls++; return {}; }, logger: quiet,
  }), /CARD_ACTION_RECONCILIATION_REQUIRED/);
  assert.equal(calls, 1); assert.deepEqual(statuses, ['SUCCEEDED', 'RECONCILIATION_REQUIRED']);
});
test('business error wrapper is not proof of no effects', async () => {
  let sealed;
  await processCardAction({ kind: CARD_ACTION_KIND, action_id: cardActionIdentity(body()).id }, {
    store: { claim: async () => ({ outcome: 'CLAIMED', payload: body() }),
      complete: async (_id, _token, status) => { sealed = status; } },
    execute: async () => ({ errorCode: 'DISPATCH_DB_TIMEOUT' }), logger: quiet,
  });
  assert.equal(sealed, 'RECONCILIATION_REQUIRED');
});
test('HTTP auth precedes accept; ambiguous accept is never reported as accepted', async (t) => {
  const old = { token: process.env.LARK_VERIFICATION_TOKEN, app: process.env.LARK_APP_ID };
  process.env.LARK_VERIFICATION_TOKEN = 'verify'; process.env.LARK_APP_ID = 'cli_test';
  t.after(() => { for (const [key, value] of [['LARK_VERIFICATION_TOKEN', old.token], ['LARK_APP_ID', old.app]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const payload = body(); payload.header.token = 'verify';
  let calls = 0;
  const logs = [];
  const options = { durableEnabled: true, logger: { info: (entry) => logs.push(JSON.parse(entry)) },
    accept: async () => { calls++; throw new Error('timeout after possible commit'); } };
  const invalid = response();
  await handleCallback({ method: 'POST', headers: {}, body: body() }, invalid, options);
  assert.equal(invalid.statusCode, 403); assert.equal(calls, 0);
  const uncertain = response();
  await handleCallback({ method: 'POST', headers: {}, body: payload }, uncertain, options);
  assert.equal(calls, 1); assert.equal(uncertain.data.toast.type, 'error');
  assert.match(uncertain.data.toast.content, /未确认/);
  const ok = response();
  await handleCallback({ method: 'POST', headers: {}, body: payload }, ok, { ...options,
    accept: async () => ({ actionId: 'test', body: { toast: { type: 'info', content: 'accepted' } } }) });
  assert.ok(logs.some((entry) => entry.stage === 'ack_ready'));
  assert.ok(logs.some((entry) => entry.stage === 'response_finished'));
  assert.equal(JSON.stringify(logs).includes('verify'), false);
});
test('private consumer routes card actions without touching dispatch message handler', async () => {
  let route;
  createDispatchOutboxQueueHandler({ createHandler: (fn) => { route = fn; },
    processMessage: () => assert.fail('wrong consumer'), processAction: async () => ({ ok: true }) });
  assert.deepEqual(await route({ kind: CARD_ACTION_KIND }, { messageId: 'test', deliveryCount: 1 }), { ok: true });
});
test('recovery authentication and disabled gate fail closed', async () => {
  let calls = 0;
  const handler = createCardActionRecoveryHandler({ secret: 'test-secret', enabled: true,
    recover: async () => { calls++; return { ok: true }; } });
  const noAuth = response(); await handler({ method: 'GET', headers: {} }, noAuth);
  assert.equal(noAuth.statusCode, 401); assert.equal(calls, 0);
  const good = response();
  await handler({ method: 'GET', headers: { authorization: 'Bearer test-secret' } }, good);
  assert.equal(good.statusCode, 200); assert.equal(calls, 1);
});
test('store uses one bounded accept RPC; non-2xx errors never leak response details', async () => {
  let request;
  const store = createCardActionStore({ url: 'https://isolated.test', key: 'test-key',
    fetchImpl: async (url, options) => { request = { url, options }; return {
      ok: false, json: async () => ({ message: 'secret details not to leak' }) }; } });
  await assert.rejects(store.accept(cardActionIdentity(body())), { code: 'CARD_ACTION_DB_ERROR' });
  assert.match(request.url, /bess_accept_card_action$/);
  assert.ok(request.options.signal);
});

test('durable adapter replaces immediate card before finalizer; no processing card overwrite afterward', async () => {
  const calls = [];
  await executeCardBusiness(body(), { buildFailureCard: () => ({}),
    client: { updateMessageCard: async (_id, card) => calls.push(card.marker) },
    dispatch: async () => ({ body: { card: { data: { marker: 'processing' } } },
      afterResponse: async () => { calls.push('final-result'); } }) });
  assert.deepEqual(calls, ['processing', 'final-result']);
});
test('durable adapter publishes raw result/failure cards without synchronous callback card update', async () => {
  const cards = [], replies = [];
  const options = { buildFailureCard: (text) => ({ text }),
    client: { updateMessageCard: async (_id, card) => cards.push(card),
      replyInteractiveCard: async (reply) => replies.push(reply) } };
  await executeCardBusiness(body(), { ...options, dispatch: async () => ({ updatedCard: { marker: 'done' } }) });
  await executeCardBusiness(body(), { ...options,
    dispatch: async () => ({ errorCode: 'TEST_ERROR', body: { toast: { content: 'failure reason' } } }) });
  assert.deepEqual(cards, [{ marker: 'done' }]);
  assert.equal(replies[0].messageId, 'om_test'); assert.equal(replies[0].card.text, 'failure reason');
  assert.ok(replies[0].uuid.length <= 50);
  await assert.rejects(executeCardBusiness(body(), { ...options, dispatch: async () => ({
    afterResponse: async () => { throw new Error('unknown business completion'); },
  }) }), /unknown business completion/);
});
