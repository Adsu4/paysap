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
        const err = new Error(data.error_description || data.error || `Zoho OAuth failed (${response.status})`);
        err.isUpstreamZohoError = true;
        err.upstreamStatus = response.status;
        err.zohoCode = data.error || null;
        throw err;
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

  /** Execute an authenticated request against Zoho Payments API with timeout handling. */
  async function zohoApiRequest({ accountId, clientId, clientSecret, refreshToken, env = 'production', path, method = 'GET', body, errorPrefix = 'Zoho Payments API error' }) {
    const accessToken = await getAccessToken({ accountId, clientId, clientSecret, refreshToken, env });
    const url = `${getApiBaseUrl(env)}${path}?account_id=${encodeURIComponent(accountId)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    try {
      const response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal
      });
      const data = await response.json();
      if (!response.ok) {
        const err = new Error(data?.message || `${errorPrefix} (${response.status})`);
        err.isUpstreamZohoError = true;
        err.upstreamStatus = response.status;
        err.zohoCode = data?.code || null;
        throw err;
      }
      return data;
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

    const data = await zohoApiRequest({
      accountId,
      clientId,
      clientSecret,
      refreshToken,
      env,
      path: '/paymentsessions',
      method: 'POST',
      body: {
        amount: Number(amount).toFixed(2),
        currency,
        ...(description ? { description: String(description).slice(0, 500) } : {}),
        ...(Array.isArray(metaData) && metaData.length ? { meta_data: metaData } : {})
      },
      errorPrefix: 'Failed to create Zoho payment session'
    });
    const session = data?.payments_session;
    if (!session?.payments_session_id) {
      throw new Error(data?.message || 'Failed to create Zoho payment session');
    }

    const rawExpiry = Number(session.expiry_time);
    const expiryTime = Number.isFinite(rawExpiry) && rawExpiry > 0
      ? (rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry)
      : (Date.now() + 14 * 60 * 1000);

    return {
      paymentsSessionId: session.payments_session_id,
      amount: session.amount,
      currency: session.currency || currency,
      createdTime: session.created_time || Date.now(),
      expiryTime
    };
  }

  /** Retrieve an online Zoho payment session to verify its authoritative status. */
  async function getPaymentSession({ accountId, clientId, clientSecret, refreshToken, paymentsSessionId, env = 'production' }) {
    if (!accountId || !paymentsSessionId) {
      throw new Error('Zoho accountId and paymentsSessionId are required.');
    }

    const data = await zohoApiRequest({
      accountId,
      clientId,
      clientSecret,
      refreshToken,
      env,
      path: `/paymentsessions/${encodeURIComponent(paymentsSessionId)}`,
      method: 'GET',
      errorPrefix: 'Failed to fetch Zoho payment session'
    });
    const session = data?.payments_session || data;
    if (!session) {
      throw new Error(data?.message || 'Failed to fetch Zoho payment session');
    }
    return session;
  }

  async function getPayment({ accountId, clientId, clientSecret, refreshToken, paymentId, env = 'production' }) {
    if (!accountId || !paymentId) {
      throw new Error('Zoho accountId and paymentId are required.');
    }

    const data = await zohoApiRequest({
      accountId,
      clientId,
      clientSecret,
      refreshToken,
      env,
      path: `/payments/${encodeURIComponent(paymentId)}`,
      method: 'GET',
      errorPrefix: 'Failed to fetch Zoho payment'
    });
    const payment = data?.payment || data?.payments?.[0] || null;
    if (!payment) {
      throw new Error(data?.message || 'Failed to fetch Zoho payment');
    }
    return payment;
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

    if (!/^\d{10,16}$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(receivedHex)) {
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

  function buildAuthorizationUrl({ clientId, accountId, env = 'sandbox', redirectUri, state }) {
    const isSandbox = env === 'sandbox';
    const prefix = isSandbox ? 'ZohoPaySandbox' : 'ZohoPay';
    const soidPrefix = isSandbox ? 'zohopaysandbox' : 'zohopay';
    const scopes = `${prefix}.payments.CREATE,${prefix}.payments.READ,${prefix}.payments.UPDATE`;
    const params = new URLSearchParams({
      scope: scopes,
      client_id: String(clientId).trim(),
      soid: `${soidPrefix}.${String(accountId).trim()}`,
      state: String(state),
      response_type: 'code',
      redirect_uri: String(redirectUri),
      access_type: 'offline',
      prompt: 'consent'
    });
    return `https://accounts.zoho.in/oauth/v2/auth?${params.toString()}`;
  }

  async function exchangeAuthorizationCode({ code, clientId, clientSecret, redirectUri }) {
    if (!code || !clientId || !clientSecret || !redirectUri) {
      throw new Error('Missing code or Zoho OAuth client credentials.');
    }
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code).trim(),
      client_id: String(clientId).trim(),
      client_secret: String(clientSecret).trim(),
      redirect_uri: String(redirectUri).trim()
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
      if (!response.ok || (!data.refresh_token && !data.access_token)) {
        throw new Error(data.error_description || data.error || `Zoho token exchange failed (${response.status})`);
      }
      return {
        refreshToken: data.refresh_token || null,
        accessToken: data.access_token || null
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    getApiBaseUrl,
    getAccessToken,
    buildAuthorizationUrl,
    exchangeAuthorizationCode,
    createPaymentSession,
    getPaymentSession,
    getPayment,
    verifyCheckoutSignature,
    verifyWebhookSignature,
    formatPaymentMethod
  };
}

module.exports = { createZohoPayService };
