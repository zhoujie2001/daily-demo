import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { createCardActionStore } from './card-action-store.js';
import { publishDispatchQueueMessage } from './queue.js';
import { assertCardTestBusiness } from './card-action-test-policy.js';

export const CARD_ACTION_KIND = 'bess-card-action/v1';
const digest = (value) => createHash('sha256').update(value).digest('hex');
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function failure(code) { return Object.assign(new Error(code), { code }); }
export function cardActionIdentity(body) {
  const event = body?.event;
  const eventId = body?.header?.event_id;
  const messageId = event?.context?.open_message_id || event?.context?.message_id;
  const operator = event?.operator?.open_id || event?.operator?.operator_id?.open_id;
  if (typeof eventId !== 'string' || !eventId || !messageId || !operator || !event?.action) {
    throw failure('CARD_ACTION_INVALID_IDENTITY');
  }
  // Persist the callback contract, not credentials from the authenticated envelope.
  const payload = { header: { event_id: eventId, app_id: body.header.app_id,
    event_type: 'card.action.trigger' }, event: structuredClone(event) };
  const resource = digest(canonical([body.header.app_id, messageId,
    event.action.value?.action || (event.action.form_value ? 'form_submit' : 'card_action')]));
  const fingerprint = digest(canonical({ app_id: body.header.app_id, event }));
  return { id: `ca_${digest(`${body.header.app_id}:${eventId}`)}`, resource, fingerprint, payload };
}
const message = (id) => ({ kind: CARD_ACTION_KIND, action_id: id, operation_id: id });
export function cardActionLog(stage, fields = {}, logger = console) {
  logger.info(JSON.stringify({ module: 'bess-card-action', stage, ...fields }));
}
export async function acceptCardAction(body, { store = createCardActionStore(),
  publish = publishDispatchQueueMessage, schedule = () => {}, logger = console } = {}) {
  const action = cardActionIdentity(body);
  const row = await store.accept(action);
  if (!row?.action_id || !['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED',
    'RECONCILIATION_REQUIRED', 'EXPIRED'].includes(row.status)) throw failure('CARD_ACTION_INVALID_RECEIPT');
  cardActionLog('durable_accepted', { action_id: row.action_id, status: row.status }, logger);
  if (row.status === 'PENDING') schedule(async () => {
    try { await publish(message(row.action_id)); }
    catch { cardActionLog('publish_pending', { action_id: row.action_id }, logger); }
  });
  const content = {
    PENDING: '操作已可靠受理，正在后台处理，请勿重复点击', RUNNING: '操作处理中，请勿重复点击',
    SUCCEEDED: '该操作已处理，请查看结果卡', FAILED: '该操作已结束，请查看结果卡中的原因',
    RECONCILIATION_REQUIRED: '该操作结果待核对，请勿重复操作或重新派单',
    EXPIRED: '该操作已过期且未执行，请从最新卡片重新操作',
  }[row.status];
  return { httpStatus: 200, body: { toast: { type: ['FAILED', 'RECONCILIATION_REQUIRED', 'EXPIRED'].includes(row.status)
    ? 'error' : 'info', content } }, actionId: row.action_id };
}

export async function executeCardBusiness(body, { dispatch, client, buildFailureCard } = {}) {
  if (!dispatch) dispatch = (await import('./dispatch-service.js')).handleDispatchEvent;
  if (!buildFailureCard) buildFailureCard = (await import('../lark/card-renderer.js')).buildDispatchFailureCard;
  if (!client) {
    const { LarkClient } = await import('../lark/client.js');
    client = new LarkClient({ appId: () => process.env.LARK_APP_ID,
      appSecret: () => process.env.LARK_APP_SECRET,
      baseUrl: () => process.env.LARK_API_BASE_URL || 'https://open.feishu.cn' });
  }
  const result = await dispatch(body, { client, config: {
    featureEnabled: process.env.LARK_DISPATCH_FEATURE_ENABLED,
    allowedChatIds: process.env.LARK_DISPATCH_ALLOWED_CHAT_IDS,
    ...(process.env.BESS_CARD_ACTION_TEST_MODE === 'true' ? {
      beforeBusiness: (context) => assertCardTestBusiness(context, process.env.BESS_CARD_ACTION_TEST_POLICY),
    } : {}),
    batchExecutionDeadlineMs: 240_000, batchItemStartReserveMs: 30_000,
  } });
  const messageId = body.event.context.open_message_id || body.event.context.message_id;
  // In the durable path there is no synchronous HTTP card replacement. Publish
  // the immediate (often processing) card BEFORE the existing finalizer.
  const immediateCard = result.body?.card?.data || (!result.afterResponse ? result.updatedCard : null);
  if (immediateCard) await client.updateMessageCard(messageId, immediateCard);
  if (result.afterResponse) await result.afterResponse();
  if (result.errorCode && !immediateCard) {
    await client.replyInteractiveCard({ messageId, replyInThread: true,
      uuid: `ca-result-${digest(body.header.event_id).slice(0, 32)}`,
      card: buildFailureCard(result.body?.toast?.content || '操作未完成，请联系值班同学核对') });
  }
  return result;
}

export async function processCardAction(messageBody, { store = createCardActionStore(),
  execute = executeCardBusiness, logger = console } = {}) {
  if (messageBody?.kind !== CARD_ACTION_KIND || !/^ca_[a-f0-9]{64}$/.test(messageBody.action_id || '')) {
    throw Object.assign(failure('CARD_ACTION_INVALID_MESSAGE'), { acknowledge: true });
  }
  const token = randomUUID();
  const claim = await store.claim(messageBody.action_id, token);
  if (claim?.outcome !== 'CLAIMED') {
    if (!['RUNNING', 'SUCCEEDED', 'FAILED', 'EXPIRED', 'RECONCILIATION_REQUIRED'].includes(claim?.status)) {
      throw failure('CARD_ACTION_INVALID_CLAIM');
    }
    cardActionLog('duplicate_or_held', { action_id: messageBody.action_id, status: claim.status }, logger);
    return { status: claim.status };
  }
  cardActionLog('execution_started', { action_id: messageBody.action_id }, logger);
  try {
    const result = await execute(claim.payload);
    // Business error wrappers do not prove that no decision/write/send occurred.
    const status = result.errorCode || result.body?.toast?.type === 'error'
      ? 'RECONCILIATION_REQUIRED' : 'SUCCEEDED';
    await store.complete(messageBody.action_id, token, status, result.errorCode || '');
    cardActionLog('execution_completed', { action_id: messageBody.action_id, status }, logger);
    return { status };
  } catch {
    // Includes success followed by receipt persistence failure. NEVER rerun the
    // business action; an expired RUNNING lease is sealed UNKNOWN by SQL.
    await store.complete(messageBody.action_id, token, 'RECONCILIATION_REQUIRED', 'CARD_ACTION_EXECUTION_UNKNOWN')
      .catch(() => {});
    cardActionLog('reconciliation_required', { action_id: messageBody.action_id }, logger);
    throw failure('CARD_ACTION_RECONCILIATION_REQUIRED');
  }
}

export async function recoverCardActions({ store = createCardActionStore(),
  publish = publishDispatchQueueMessage } = {}) {
  const rows = await store.scan();
  let published = 0;
  for (const row of rows) { await publish(message(row.action_id)); published += 1; }
  return { ok: true, published };
}
