import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCardTestPolicy, assertCardTestIdentity, assertCardTestBusiness } from '../lib/dispatch/card-action-test-policy.js';
import { TEST_DISPATCH_CHAT_ID } from '../lib/dispatch/profile.js';
import { handleDispatchEvent } from '../lib/dispatch/dispatch-service.js';

const now = Date.parse('2026-12-02T04:00:00Z');
const prefix = 'cbtest_20261202_';
const policy = { chatIds: [TEST_DISPATCH_CHAT_ID], operatorIds: ['ou_tester'],
  prefix, scopes: ['ad_isolation:cbtest_20261202'],
  sheetTargets: [{ sheetUrl: 'https://bytedance.larkoffice.com/sheets/ISOLATED', sheetId: 'TestSheet' }],
  expiresAt: '2026-12-02T06:00:00Z' };
const event = { chatId: TEST_DISPATCH_CHAT_ID, operatorOpenId: 'ou_tester', messageId: 'om_test' };
const item = { requestId: `${prefix}1`, businessType: 'AD', targetCategory: 'ad',
  dispatchProfile: policy.scopes[0], sheetUrl: policy.sheetTargets[0].sheetUrl,
  sheetId: 'TestSheet', dateFieldId: 'J', assigneeFieldId: 'B' };

test('restricted policy rejects missing, expired, >2h windows and production scopes', () => {
  assert.ok(parseCardTestPolicy(policy, now));
  for (const invalid of [undefined, '{}', { ...policy, expiresAt: '2026-12-02T07:00:00Z' },
    { ...policy, scopes: ['ad_review'] }]) assert.throws(() => parseCardTestPolicy(invalid, now), /rejected/);
  assert.throws(() => parseCardTestPolicy(policy, Date.parse(policy.expiresAt)), /rejected/);
});
test('chat and operator must both match before durable acceptance', () => {
  const body = { event: { context: { open_chat_id: TEST_DISPATCH_CHAT_ID }, operator: { open_id: 'ou_tester' } } };
  assert.ok(assertCardTestIdentity(body, policy, now));
  body.event.operator.open_id = 'ou_other';
  assert.throws(() => assertCardTestIdentity(body, policy, now), /rejected/);
  assert.ok(assertCardTestIdentity(body, { ...policy, operatorIds: ['*'] }, now));
  body.event.context.open_chat_id = 'oc_production';
  assert.throws(() => assertCardTestIdentity(body, { ...policy, operatorIds: ['*'] }, now), /rejected/);
});
test('test scope, request prefix and exact spreadsheet/tab are all mandatory', async () => {
  await assertCardTestBusiness({ event, fields: item }, policy, now);
  for (const patch of [{ requestId: '975115' }, { sheetId: 'ProductionTab' },
    { sheetUrl: 'https://bytedance.larkoffice.com/sheets/PRODUCTION' },
    { dispatchProfile: 'ad' }, { dispatchScope: 'ad_review' }]) {
    await assert.rejects(assertCardTestBusiness({ event, fields: { ...item, ...patch } }, policy, now), /rejected/);
  }
});
test('one bad batch item refuses entire batch', async () => {
  await assert.rejects(assertCardTestBusiness({ event, batch: { batchId: `${prefix}batch`,
    items: [item, { ...item, requestId: 'historical' }] } }, policy, now), /rejected/);
});
test('form submission validates authoritative restored context, not client hints', async () => {
  const formEvent = { ...event, formValue: { roster_names: '模拟甲' } };
  const pending = { chat_id: event.chatId, form_message_id: event.messageId, request_context: item };
  await assertCardTestBusiness({ event: formEvent, store: { getPending: async () => pending } }, policy, now);
  await assert.rejects(assertCardTestBusiness({ event: formEvent, fields: item,
    store: { getPending: async () => ({ ...pending, request_context: { ...item, sheetId: 'ProductionTab' } }) } }, policy, now), /rejected/);
});
test('production three-roster status path is not mislabeled isolated', async () => {
  await assert.rejects(assertCardTestBusiness({ event, adjust: {} }, policy, now), /rejected/);
  await assert.rejects(assertCardTestBusiness({ event, adjustSubmit: {} }, policy, now), /rejected/);
});
test('business guard rejection occurs before source RPC, roster or Lark side effects', async () => {
  let effects = 0;
  const result = await handleDispatchEvent({ header: { event_id: 'test-boundary' }, event: {
    operator: { open_id: 'ou_tester' }, context: { open_chat_id: TEST_DISPATCH_CHAT_ID, open_message_id: 'om_test' },
    action: { value: { action: 'bess_adjust_status', day_key: '2026-12-02', business_type: 'AD',
      target_category: 'qianchuan_ad', dispatch_profile: 'ad' } },
  } }, { store: new Proxy({}, { get: () => () => { effects++; } }), client: {},
    config: { allowedChatIds: TEST_DISPATCH_CHAT_ID, featureEnabled: 'true',
      beforeBusiness: (context) => assertCardTestBusiness(context, policy, now) },
    logger: { info() {} } });
  assert.equal(result.errorCode, 'CARD_ACTION_TEST_BOUNDARY'); assert.equal(effects, 0);
});
