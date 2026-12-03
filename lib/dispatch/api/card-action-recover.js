import process from 'node:process';
import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { recoverCardActions } from '../card-action-inbox.js';

// Dedicated bounded heartbeat. Does not run Base Pull or replay historic jobs.
export function createCardActionRecoveryHandler({ secret = process.env.CRON_SECRET,
  enabled = process.env.BESS_CARD_ACTION_INBOX_ENABLED === 'true', recover = recoverCardActions } = {}) {
  return async (req, res) => {
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).json({ ok: false }); }
    const actual = Buffer.from(String(req.headers?.authorization || '').replace(/^Bearer\s+/i, ''));
    const expected = Buffer.from(secret || '');
    if (!expected.length || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return res.status(401).json({ ok: false, error_code: 'UNAUTHORIZED' });
    }
    if (!enabled) return res.status(200).json({ ok: true, disabled: true });
    try { return res.status(200).json(await recover()); }
    catch { return res.status(503).json({ ok: false, error_code: 'CARD_ACTION_RECOVERY_UNAVAILABLE' }); }
  };
}
