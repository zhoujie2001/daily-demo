import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { LarkClient } from '../../lib/lark/client.js';
import { buildDispatchFailureCard, buildRosterProcessingCard, buildRosterRetryCard } from '../../lib/lark/card-renderer.js';
import { resolveShuffleRoster } from '../../lib/dispatch/roster.js';
import process from 'node:process';
import { acceptCardAction, cardActionLog } from '../../lib/dispatch/card-action-inbox.js';
import { assertCardTestIdentity } from '../../lib/dispatch/card-action-test-policy.js';

// Feishu requires card.action.trigger callbacks to answer within ~3s; leave
// a small safety margin. If the business flow cannot finish in time the user
// gets an "accepted" toast, while the OpenAPI calls (guarded by a server-side
// reply uuid) may still complete in the background.
// Keep enough room for Vercel cold-start overhead plus the response trip back to
// Feishu. Allow the batch claim to finish so the callback can usually return the
// disabled "processing" card instead of only a transient toast. The remaining
// margin still keeps the response inside Feishu's ~3s callback window.
// Reserve most of Feishu's ~3s callback budget for Vercel cold start, module
// loading, network transit and response flushing. Business work continues through
// waitUntil when this short acknowledgement deadline wins the race.
const DISPATCH_DEADLINE_MS = 500;

// Module-level so the tenant_access_token cache survives warm invocations.
// Env values are read lazily through accessors.
const larkClient = new LarkClient({
  appId: () => process.env.LARK_APP_ID,
  appSecret: () => process.env.LARK_APP_SECRET,
  baseUrl: () => process.env.LARK_API_BASE_URL || 'https://open.feishu.cn',
});

function valuesMatch(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') {
    return false;
  }

  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);

  return actualBuffer.length === expectedBuffer.length
    && timingSafeEqual(actualBuffer, expectedBuffer);
}

function getVerificationToken(req, body) {
  const authorization = req.headers?.authorization;
  const bearerToken = typeof authorization === 'string' && authorization.startsWith('Bearer ')
    ? authorization.slice(7)
    : undefined;

  return req.headers?.['x-lark-verification-token']
    || bearerToken
    || body?.header?.token
    || body?.token;
}

function parseJson(value) {
  if (typeof value !== 'string') {
    return value;
  }

  return JSON.parse(value);
}

function decryptPayload(encryptedPayload, encryptKey) {
  const encryptedBuffer = Buffer.from(encryptedPayload, 'base64');
  if (encryptedBuffer.length <= 16) {
    throw new Error('Invalid encrypted payload');
  }

  const key = createHash('sha256').update(encryptKey).digest();
  const initializationVector = encryptedBuffer.subarray(0, 16);
  const ciphertext = encryptedBuffer.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, initializationVector);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');

  return JSON.parse(plaintext);
}

function parseRequestBody(rawBody, encryptKey) {
  const body = parseJson(rawBody) || {};

  if (typeof body.encrypt !== 'string') {
    return body;
  }

  if (!encryptKey) {
    const error = new Error('Missing LARK_ENCRYPT_KEY');
    error.code = 'MISSING_ENCRYPT_KEY';
    throw error;
  }

  return decryptPayload(body.encrypt, encryptKey);
}

function deadline(timeoutMs, { isForm = false } = {}) {
  return new Promise((resolve) => {
    setTimeout(() => {
      const body = { toast: { type: 'info', content: isForm ? '请求已提交，正在处理，无需重复点击' : '派单请求已受理，正在后台处理' } };
      if (isForm) body.card = { type: 'raw', data: buildRosterProcessingCard() };
      resolve({
        httpStatus: 200,
        body,
        errorCode: 'CALLBACK_DEADLINE',
      });
    }, timeoutMs);
  });
}

function retryShufflePreference(body) {
  try {
    return resolveShuffleRoster(body?.event?.action?.form_value);
  } catch {
    return true;
  }
}

export async function finalizeDelayedDispatch({ finalResult, isForm, formMessageId, body, client = larkClient }) {
  if (typeof finalResult.afterResponse === 'function') await finalResult.afterResponse();
  if (isForm && formMessageId && finalResult.errorCode) {
    const message = finalResult.body?.toast?.content || '请求处理未完成，请重试';
    await client.updateMessageCard(formMessageId, buildRosterRetryCard(message, {
      shuffleRoster: retryShufflePreference(body),
    }));
  } else if (isForm && formMessageId && finalResult.updatedCard && !finalResult.afterResponse) {
    // The callback deadline replaces the submitted form with a processing card.
    // Successful form flows without their own background finalizer must replace
    // that temporary card once the durable work has completed.
    await client.updateMessageCard(formMessageId, finalResult.updatedCard);
  } else if (!isForm && formMessageId && finalResult.errorCode) {
    const message = finalResult.body?.toast?.content || '派单未完成，请稍后重试';
    const eventId = String(body?.header?.event_id || '').trim();
    await client.replyInteractiveCard({
      messageId: formMessageId,
      card: buildDispatchFailureCard(message),
      uuid: `dispatch-failure-${eventId || createHash('sha256').update(formMessageId).digest('hex').slice(0, 24)}`,
      replyInThread: true,
    });
  }
}

async function handleCardAction(body) {
  const isForm = Boolean(body?.event?.action?.form_value);
  const formMessageId = String(body?.event?.context?.open_message_id || body?.event?.context?.message_id || '').trim();
  // Start the deadline BEFORE loading the large business module.
  const dispatchTask = import('../../lib/dispatch/dispatch-service.js').then(({ handleDispatchEvent }) => handleDispatchEvent(body, {
    client: larkClient,
    config: {
      featureEnabled: process.env.LARK_DISPATCH_FEATURE_ENABLED,
      allowedChatIds: process.env.LARK_DISPATCH_ALLOWED_CHAT_IDS,
      // Keep a 60s margin below the 300s platform limit; stop starting an item
      // with less than 30s left so progress and the lease can be persisted.
      batchExecutionDeadlineMs: 240_000,
      batchItemStartReserveMs: 30_000,
    },
  }));
  const result = await Promise.race([dispatchTask, deadline(DISPATCH_DEADLINE_MS, { isForm })]);
  if (result.errorCode === 'CALLBACK_DEADLINE') {
    // Keep the complete reliable workflow alive after the <3s acknowledgement.
    // If it eventually produces a delayed card update, run that as part of the
    // same Vercel background lifetime instead of losing it with the race.
    scheduleAfterResponse(async () => {
      const finalResult = await dispatchTask;
      await finalizeDelayedDispatch({ finalResult, isForm, formMessageId, body });
    });
  }
  return result;
}

function scheduleAfterResponse(task) {
  const pending = Promise.resolve().then(task);
  pending.catch(() => {
    // The task logs a sanitized failure itself. This catch prevents an
    // unhandled rejection if a future task implementation throws unexpectedly.
  });
  try {
    waitUntil(pending);
  } catch {
    // Outside Vercel (notably local tests), the promise still runs. In Vercel,
    // waitUntil keeps the invocation alive after the HTTP response is flushed.
  }
}

export async function handleCallback(req, res, { accept = acceptCardAction,
  durableEnabled = process.env.BESS_CARD_ACTION_INBOX_ENABLED === 'true',
  testMode = process.env.BESS_CARD_ACTION_TEST_MODE === 'true',
  testPolicy = process.env.BESS_CARD_ACTION_TEST_POLICY,
  schedule = scheduleAfterResponse, logger = console, clock = Date.now } = {}) {
  const startedAt = clock();
  const fields = { request_id: String(req.headers?.['x-vercel-id'] || '').slice(0, 150) };
  const stage = (name, extra = {}) => cardActionLog(name, { ...fields, duration_ms: clock() - startedAt, ...extra }, logger);
  // Measures handler entry -> res.end, NOT platform startup or remote receipt.
  res.once?.('finish', () => stage('response_finished', { http_status: res.statusCode }));
  stage('handler_entered');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let body;
  try {
    body = parseRequestBody(req.body, process.env.LARK_ENCRYPT_KEY);
  } catch (error) {
    const status = error.code === 'MISSING_ENCRYPT_KEY' ? 500 : 400;
    return res.status(status).json({ error: 'Invalid request body' });
  }

  const verificationToken = process.env.LARK_VERIFICATION_TOKEN;
  const hasChallenge = Object.prototype.hasOwnProperty.call(body, 'challenge');
  const hasTopLevelType = Object.prototype.hasOwnProperty.call(body, 'type');
  const hasHeaderEventType = typeof body.header?.event_type === 'string';
  const isUrlVerification = body.type === 'url_verification'
    || (!hasTopLevelType && !hasHeaderEventType && hasChallenge);

  if (isUrlVerification) {
    // URL verification only proves endpoint ownership by echoing an ephemeral
    // challenge. Do not couple this handshake to the legacy verification token:
    // the developer console may send no token or a newly rotated token before
    // production environment variables can be updated. Real card callbacks
    // remain strictly authenticated below by both token and app_id.
    if (typeof body.challenge !== 'string' || body.challenge.length === 0) {
      return res.status(400).json({ error: 'Invalid challenge' });
    }

    res.setHeader('Content-Type', 'application/json');
    return res.status(200).json({ challenge: body.challenge });
  }

  const eventType = body.type || body.header?.event_type;
  if (eventType !== 'card.action.trigger') {
    return res.status(200).json({});
  }

  const appId = process.env.LARK_APP_ID;
  const requestToken = getVerificationToken(req, body);
  const requestAppId = body.header?.app_id || req.headers?.['x-lark-app-id'];
  const tokenValid = Boolean(verificationToken)
    && valuesMatch(requestToken, verificationToken);
  const appIdValid = Boolean(appId) && valuesMatch(requestAppId, appId);

  if (!tokenValid || !appIdValid) {
    stage('authentication_rejected');
    return res.status(403).json({ error: 'Forbidden' });
  }
  fields.event_id = String(body.header?.event_id || '').slice(0, 150);
  stage('authenticated');

  if (durableEnabled) {
    try {
      if (testMode) assertCardTestIdentity(body, testPolicy);
      const result = await accept(body, { schedule, logger });
      stage('ack_ready', { action_id: result.actionId });
      return res.status(200).json(result.body);
    } catch (error) {
      // Timeout may follow a committed accept. Do not fall back to synchronous
      // business execution or claim success. Redelivery uses the same event ID.
      stage('accept_unconfirmed', { error_code: /^CARD_ACTION_[A-Z_]+$/.test(error?.code)
        ? error.code : 'CARD_ACTION_ACCEPT_UNCONFIRMED' });
      return res.status(200).json({ toast: { type: 'error',
        content: '操作受理未确认，可能仍在处理中；请先核对结果，勿连续点击或重复派单' } });
    }
  }

  // Business layer: dispatch thread + card update. Business outcomes are
  // returned as HTTP 200 with a toast body; only protocol/auth failures above
  // use non-2xx so the Feishu client never shows a generic interaction error.
  try {
    const result = await handleCardAction(body);
    stage('legacy_ack_ready', { error_code: result.errorCode || '' });
    const response = res.status(result.httpStatus || 200).json(result.body);
    if (typeof result.afterResponse === 'function') {
      scheduleAfterResponse(result.afterResponse);
    }
    return response;
  } catch {
    console.error(JSON.stringify({ module: 'bess-dispatch', stage: 'callback_failed', error_code: 'UNEXPECTED' }));
    return res.status(200).json({ toast: { type: 'error', content: '派单服务暂时不可用，请稍后重试' } });
  }
}

export default function handler(req, res) { return handleCallback(req, res); }
