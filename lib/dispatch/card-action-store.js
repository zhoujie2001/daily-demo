import process from 'node:process';

// One RPC per boundary. Never retry an ambiguous write inside the HTTP request.
export function createCardActionStore({ url = process.env.SUPABASE_URL,
  key = process.env.SUPABASE_SERVICE_ROLE_KEY, fetchImpl = globalThis.fetch } = {}) {
  if (!url || !key) throw Object.assign(new Error('Inbox configuration missing'), { code: 'CARD_ACTION_STORE_REQUIRED' });
  async function rpc(name, body, timeoutMs = 5000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${url.replace(/\/+$/, '')}/rest/v1/rpc/${name}`, {
        method: 'POST', signal: controller.signal,
        headers: { apikey: key, ...(key.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}),
          'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error('Inbox RPC failed'), {
        code: /^CARD_ACTION_[A-Z_]+$/.test(data?.message) ? data.message : 'CARD_ACTION_DB_ERROR',
      });
      return data;
    } finally { clearTimeout(timer); }
  }
  return {
    accept: (action) => rpc('bess_accept_card_action', { p_action_id: action.id,
      p_resource: action.resource, p_fingerprint: action.fingerprint, p_payload: action.payload }, 800),
    claim: (id, token) => rpc('bess_claim_card_action', { p_action_id: id, p_token: token }),
    complete: (id, token, status, code) => rpc('bess_complete_card_action', {
      p_action_id: id, p_token: token, p_status: status, p_error_code: code || '' }),
    scan: () => rpc('bess_scan_card_actions', {}),
  };
}
