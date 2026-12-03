import { resolveDispatchProfile, isAdIsolationScope } from './profile.js';

function deny() { throw Object.assign(new Error('Restricted acceptance boundary rejected'), {
  code: 'CARD_ACTION_TEST_BOUNDARY', userMessage: '当前处于受限验收，非本轮测试目标已拒绝，未执行操作',
}); }
export function parseCardTestPolicy(raw, now = Date.now()) {
  let policy; try { policy = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { deny(); }
  if (!policy || !['chatIds', 'operatorIds', 'scopes', 'sheetTargets'].every((k) => Array.isArray(policy[k]) && policy[k].length)
      || !/^cbtest_[a-z0-9_]{1,40}_$/.test(policy.prefix || '')
      || !Number.isFinite(Date.parse(policy.expiresAt)) || Date.parse(policy.expiresAt) <= now
      || Date.parse(policy.expiresAt) > now + 2 * 60 * 60 * 1000
      || policy.scopes.some((scope) => scope !== 'test_default' && !isAdIsolationScope(scope))) deny();
  return policy;
}
export function assertCardTestIdentity(body, raw, now = Date.now()) {
  const policy = parseCardTestPolicy(raw, now);
  if (!policy.chatIds.includes(body?.event?.context?.open_chat_id)
      || typeof body?.event?.operator?.open_id !== 'string' || !body.event.operator.open_id.trim()
      || (!policy.operatorIds.includes('*') && !policy.operatorIds.includes(body.event.operator.open_id))) deny();
  return policy;
}
const sheetBase = (url) => { try { const u = new URL(url); return `${u.origin}${u.pathname}`; } catch { deny(); } };

// Runs after parsing but BEFORE any source-binding RPC or business operation.
// Restored forms are checked from server-side pending context, never from form hints.
export async function assertCardTestBusiness({ event, fields, batch, specify, adjust, adjustSubmit, store }, raw, now = Date.now()) {
  const policy = assertCardTestIdentity({ event: { operator: { open_id: event.operatorOpenId },
    context: { open_chat_id: event.chatId } } }, raw, now);
  const validate = (item) => {
    if (!item || !String(item.requestId || item.request_id || '').startsWith(policy.prefix)) deny();
    const profile = resolveDispatchProfile({ dispatchProfile: item.dispatchProfile || item.dispatch_profile,
      businessType: item.businessType || item.business_type, targetCategory: item.targetCategory || item.target_category,
      sheetId: item.sheetId || item.sheet_id, dateFieldId: item.dateFieldId || item.date_field_id,
      assigneeFieldId: item.assigneeFieldId || item.assignee_field_id, chatId: event.chatId });
    if (profile.errorCode || !policy.scopes.includes(profile.scope)
        || (item.dispatchScope && item.dispatchScope !== profile.scope)) deny();
    if (!policy.sheetTargets.some((target) => target.sheetId === (item.sheetId || item.sheet_id)
      && sheetBase(target.sheetUrl) === sheetBase(item.sheetUrl || item.sheet_url))) deny();
  };
  const validateContext = (context) => {
    if (!context || context.kind === 'adjust_status' || context.kind === 'specify_assignee_roster') deny();
    if (context.kind === 'batch') {
      if (!String(context.batchId || '').startsWith(policy.prefix) || !context.items?.length) deny();
      context.items.forEach(validate);
    } else validate(context);
  };
  // Three-roster status currently targets production AD scopes. It is NOT
  // covered by this test lane; refuse rather than pretending those are isolated.
  if (adjust || adjustSubmit) deny();
  if (event.formValue) {
    const pending = await store.getPending(event.messageId, new Date(now), { includeCompleted: true });
    if (!pending || pending.chat_id !== event.chatId || pending.form_message_id !== event.messageId) deny();
    let context;
    try { context = typeof pending.request_context === 'string' ? JSON.parse(pending.request_context) : pending.request_context; }
    catch { deny(); }
    validateContext(context);
  } else if (batch) validateContext({ ...batch, kind: 'batch' });
  else validateContext(fields || specify);
}
