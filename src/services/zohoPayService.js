const crypto = require('crypto');

function createZohoPayService({ fetchImpl = globalThis.fetch } = {}) {
  const tokenCache = new Map();

  function getApiBaseUrl(env) {
    return env === 'sandbox'
      ? 'https://paymentssandbox.zoho.in/api/v1'
      : 'https://payments.zoho.in/api/v1';
  }

  async function getAccessToken({ accountId, clientId, clientSecret, refreshToken, env = 'production' }) {
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('Zoho OAuth credentials (clientId, clientSecret, refreshToken) are required.');
    }

    const cacheKey = `${env}:${accountId || ''}:${clientId}`;
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt - Date.now() > 180000) {
      return cached.accessToken;
    }

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken
    });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    try {
      const response = await fetchImpl('https://accounts.zoho.in/oauth/v2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: controller.signal
      });
      const data = await response.json();
      if (!response.ok || !data.access_token) {
        throw new Error(data.error_description || data.error || `Zoho OAuth failed (${response.status})`);
      }

      const expiresInMs = (Number(data.expires_in) || 3600) * 1000;
      tokenCache.set(cacheKey, {
        accessToken: data.access_token,
        expiresAt: Date.now() + expiresInMs
      });
      return data.access_token;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function createPaymentSession({
    accountId,
    clientId,
    clientSecret,
    refreshToken,
    amount,
    currency = 'INR',
    description = '',
    metaData = [],
    env = 'production'
  }) {
    if (!accountId || !(Number(amount) > 0)) {
      throw new Error('Zoho accountId and a valid positive amount are required.');
    }

    const accessToken = await getAccessToken({ accountId, clientId, clientSecret, refreshToken, env });
    const baseUrl = getApiBaseUrl(env);
    const url = `${baseUrl}/paymentsessions?account_id=${encodeURIComponent(accountId)}`;

    const payload = {
      amount: Number(amount).toFixed(2),
      currency,
      ...(description ? { description: String(description).slice(0, 500) } : {}),
      ...(Array.isArray(metaData) && metaData.length ? { meta_data: metaData } : {})
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const data = await response.json();
      const session = data?.payments_session;
      if (!response.ok || !session?.payments_session_id) {
        throw new Error(data?.message || `Failed to create Zoho payment session (${response.status})`);
      }

      return {
        paymentsSessionId: session.payments_session_id,
        amount: session.amount,
        currency: session.currency || currency,
        createdTime: session.created_time || Date.now(),
        expiryTime: session.expiry_time || (Date.now() + 14 * 60 * 1000)
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function getPayment({ accountId, clientId, clientSecret, refreshToken, paymentId, env = 'production' }) {
    if (!accountId || !paymentId) {
      throw new Error('Zoho accountId and paymentId are required.');
    }

    const accessToken = await getAccessToken({ accountId, clientId, clientSecret, refreshToken, env });
    const baseUrl = getApiBaseUrl(env);
    const url = `${baseUrl}/payments/${encodeURIComponent(paymentId)}?account_id=${encodeURIComponent(accountId)}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`
        },
        signal: controller.signal
      });
      const data = await response.json();
      const payment = data?.payment || data?.payments?.[0] || null;
      if (!response.ok || !payment) {
        throw new Error(data?.message || `Failed to fetch Zoho payment (${response.status})`);
      }
      return payment;
    } finally {
      clearTimeout(timeout);
    }
  }

  function verifyCheckoutSignature({ paymentId, paymentSessionId, signingKey, signature }) {
    if (!paymentId || !paymentSessionId || !signingKey || !signature || typeof signature !== 'string') {
      return false;
    }
    const expected = crypto
      .createHmac('sha256', String(signingKey))
      .update(`${paymentId}|${paymentSessionId}`, 'utf8')
      .digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature.trim().toLowerCase(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function verifyWebhookSignature({ rawBody, signatureHeader, webhookSigningKey }) {
    if (!rawBody || !signatureHeader || !webhookSigningKey || typeof signatureHeader !== 'string') {
      return false;
    }

    let timestamp = '';
    let receivedHex = '';
    for (const part of signatureHeader.split(',')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k === 't') timestamp = v;
      if (k === 'v') receivedHex = v;
    }

    if (!timestamp || !/^[a-f0-9]{64}$/i.test(receivedHex)) {
      return false;
    }

    const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
    const computedHex = crypto
      .createHmac('sha256', String(webhookSigningKey))
      .update(`${timestamp}.${rawText}`, 'utf8')
      .digest('hex');

    const a = Buffer.from(computedHex, 'hex');
    const b = Buffer.from(receivedHex, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function formatPaymentMethod(payment) {
    const type = payment?.payment_method?.type || payment?.payment_method_type || '';
    if (type === 'upi') return 'UPI (Zoho Payments)';
    if (type === 'card') return 'Card (Zoho Payments)';
    if (type === 'net_banking') return 'NetBanking (Zoho Payments)';
    if (type === 'wallet') return 'Wallet (Zoho Payments)';
    if (type) return `${type} (Zoho Payments)`;
    return 'Zoho Payments';
  }

  return {
    getApiBaseUrl,
    getAccessToken,
    createPaymentSession,
    getPayment,
    verifyCheckoutSignature,
    verifyWebhookSignature,
    formatPaymentMethod
  };
}

module.exports = { createZohoPayService };
