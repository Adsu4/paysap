const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { JsonStore } = require('../src/storage/jsonStore');
const { encryptSecret, decryptSecret } = require('../src/config/env');
const { createZohoPayService } = require('../src/services/zohoPayService');
const { sanitizePublicOrder, sanitizeSellerForRole } = require('../src/utils/security');

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paysap-zoho-'));
  const store = new JsonStore(dir);
  return { store, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function buildWebhookSig(rawBody, key, ts = '1734340423138') {
  const hex = crypto.createHmac('sha256', key).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  return `t=${ts},v=${hex}`;
}

test('ZohoPayService: exchanges refresh token and creates unrestricted sandbox session', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('accounts.zoho.in/oauth/v2/token')) {
      return {
        ok: true,
        json: async () => ({ access_token: 'zoho_acc_tok_123', expires_in: 3600 })
      };
    }
    if (url.includes('paymentssandbox.zoho.in/api/v1/paymentsessions')) {
      const body = JSON.parse(options.body);
      assert.equal(body.amount, '499.50');
      assert.equal(body.currency, 'INR');
      assert.equal(body.configurations, undefined, 'Must not restrict away Cards/NetBanking');
      return {
        ok: true,
        json: async () => ({
          code: 0,
          message: 'success',
          payments_session: {
            payments_session_id: 'ps_sandbox_001',
            amount: '499.50',
            currency: 'INR',
            expiry_time: Date.now() + 900000
          }
        })
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const zoho = createZohoPayService({ fetchImpl: mockFetch });
  const session = await zoho.createPaymentSession({
    accountId: '105078477',
    clientId: '1000.CID',
    clientSecret: 'CSEC',
    refreshToken: '1000.REF',
    amount: 499.5,
    description: 'Silk Kurta (#ACH-001)',
    env: 'sandbox'
  });

  assert.equal(session.paymentsSessionId, 'ps_sandbox_001');
  assert.equal(calls.length, 2);
});

test('ZohoPayService: verifies checkout and webhook HMAC-SHA256 signatures', () => {
  const zoho = createZohoPayService();
  const signingKey = 'widget_secret_xyz';
  const sig = crypto.createHmac('sha256', signingKey).update('pay_123|ps_123', 'utf8').digest('hex');

  assert.equal(zoho.verifyCheckoutSignature({
    paymentId: 'pay_123',
    paymentSessionId: 'ps_123',
    signingKey,
    signature: sig
  }), true);

  assert.equal(zoho.verifyCheckoutSignature({
    paymentId: 'pay_999',
    paymentSessionId: 'ps_123',
    signingKey,
    signature: sig
  }), false);

  const rawBody = JSON.stringify({ event_type: 'payment.succeeded', event_object: { payment: { amount: '100.00' } } });
  const whKey = 'wh_secret_abc';
  const whHeader = buildWebhookSig(rawBody, whKey);
  assert.equal(zoho.verifyWebhookSignature({ rawBody, signatureHeader: whHeader, webhookSigningKey: whKey }), true);
  assert.equal(zoho.verifyWebhookSignature({ rawBody: rawBody + ' ', signatureHeader: whHeader, webhookSigningKey: whKey }), false);
});

test('Zoho Checkout Flow: creates cached session, verifies widget + Zoho API, and settles order', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();

  let sessionCalls = 0;
  const mockFetch = async (url) => {
    if (url.includes('accounts.zoho.in/oauth/v2/token')) {
      return { ok: true, json: async () => ({ access_token: 'tok_abc', expires_in: 3600 }) };
    }
    if (url.includes('/paymentsessions')) {
      sessionCalls++;
      return {
        ok: true,
        json: async () => ({
          payments_session: {
            payments_session_id: 'ps_live_555',
            amount: '750.00',
            currency: 'INR',
            expiry_time: Date.now() + 900000
          }
        })
      };
    }
    if (url.includes('/payments/pay_card_777')) {
      return {
        ok: true,
        json: async () => ({
          payment: {
            payment_id: 'pay_card_777',
            amount: '750.00',
            currency: 'INR',
            status: 'succeeded',
            payment_method: { type: 'net_banking' }
          }
        })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const { app } = createApp({ store, fetchImpl: mockFetch });
  const widgetSigningKey = 'zoho_sign_key_1';

  const seller = {
    id: 'seller_zoho_1',
    email: 'zoho@test.com',
    brandName: 'Zoho Test Store',
    upiId: 'zoho@icici',
    zohoPay: {
      enabled: true,
      env: 'sandbox',
      accountId: '99887766',
      apiKey: 'pub_api_key_99',
      clientId: '1000.ABC',
      clientSecret: encryptSecret('secret_1'),
      refreshToken: encryptSecret('1000.refresh_1'),
      signingKey: encryptSecret(widgetSigningKey),
      webhookSigningKey: encryptSecret('wh_key_1')
    }
  };
  await store.createSeller(seller);

  const order = {
    id: 'ord_zoho_1',
    token: 'tok_zoho_1',
    ref: 'ACH-501',
    storeRef: 'ACH-501',
    sellerId: seller.id,
    amount: 750,
    payableAmount: 750,
    currency: 'INR',
    itemDescription: 'Cotton Saree',
    status: 'PENDING',
    paymentStatus: 'AWAITING_PAYMENT'
  };
  await store.createOrder(order);

  // Security check: public order & staff sanitization must not expose secrets
  const pub = sanitizePublicOrder(order, false, seller);
  assert.deepEqual(pub.zohoPay, {
    enabled: true,
    accountId: '99887766',
    apiKey: 'pub_api_key_99',
    isTestMode: true
  });
  const staffView = sanitizeSellerForRole(seller, 'SALESMAN');
  assert.equal(staffView.zohoPay, undefined);

  const server = app.listen(0);
  const port = server.address().port;

  try {
    // 1. Start session twice -> cached
    const r1 = await fetch(`http://127.0.0.1:${port}/api/orders/${order.token}/zoho-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(r1.status, 200);
    const s1 = await r1.json();
    assert.equal(s1.paymentsSessionId, 'ps_live_555');
    assert.equal(s1.isTestMode, true);
    assert.equal(sessionCalls, 1);

    const r2 = await fetch(`http://127.0.0.1:${port}/api/orders/${order.token}/zoho-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(r2.status, 200);
    assert.equal(sessionCalls, 1, 'Should reuse unexpired session');

    // 2. Reject invalid signature
    const badVerify = await fetch(`http://127.0.0.1:${port}/api/orders/${order.token}/zoho-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payment_id: 'pay_card_777',
        payment_session_id: 'ps_live_555',
        signature: 'deadbeef'.repeat(8)
      })
    });
    assert.equal(badVerify.status, 401);

    // 3. Valid signature + Zoho API lookup settles order
    const validSig = crypto
      .createHmac('sha256', widgetSigningKey)
      .update('pay_card_777|ps_live_555', 'utf8')
      .digest('hex');

    const okVerify = await fetch(`http://127.0.0.1:${port}/api/orders/${order.token}/zoho-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payment_id: 'pay_card_777',
        payment_session_id: 'ps_live_555',
        signature: validSig
      })
    });
    assert.equal(okVerify.status, 200);
    const verifiedData = await okVerify.json();
    assert.equal(verifiedData.order.status, 'PAID');
    assert.equal(verifiedData.order.paymentMethod, 'NetBanking (Zoho Payments)');
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Zoho Webhook & Settings API: verifies raw-body HMAC webhook, settles idempotently, and encrypts settings', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();
  const { app } = createApp({ store });

  const whKey = 'wh_signing_secret_789';
  const seller = {
    id: 'seller_zoho_wh',
    email: 'wh@test.com',
    brandName: 'WH Boutique',
    upiId: 'wh@icici',
    passwordHash: 'h',
    salt: 's'
  };
  await store.createSeller(seller);
  const ownerToken = await store.createSession(seller.id, 'OWNER');

  const order = {
    id: 'ord_wh_1',
    token: 'tok_wh_1',
    ref: 'ACH-602',
    storeRef: 'ACH-602',
    sellerId: seller.id,
    amount: 250,
    payableAmount: 250,
    currency: 'INR',
    status: 'PENDING'
  };
  await store.createOrder(order);

  const server = app.listen(0);
  const port = server.address().port;

  try {
    // Save Zoho settings via API
    const saveRes = await fetch(`http://127.0.0.1:${port}/api/seller/zoho-settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`
      },
      body: JSON.stringify({
        enabled: true,
        env: 'sandbox',
        accountId: '105078477',
        apiKey: 'api_key_abc',
        clientId: '1000.CID',
        clientSecret: 'raw_secret_val',
        refreshToken: 'raw_refresh_val',
        webhookSigningKey: whKey
      })
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.settings.hasClientSecret, true);
    assert.equal(saved.settings.hasWebhookSigningKey, true);
    assert.equal(saved.settings.clientSecret, undefined);

    const storedSeller = await store.findSellerById(seller.id);
    assert.equal(decryptSecret(storedSeller.zohoPay.webhookSigningKey), whKey);

    // Send tampered webhook
    const whBody = JSON.stringify({
      event_type: 'payment.succeeded',
      account_id: '105078477',
      event_object: {
        payment: {
          payment_id: 'pay_wh_999',
          amount: '250.00',
          currency: 'INR',
          status: 'succeeded',
          payment_method: { type: 'card' },
          meta_data: [{ key: 'order_token', value: order.token }]
        }
      }
    });

    const badWh = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zoho-Webhook-Signature': buildWebhookSig(whBody, 'wrong_key')
      },
      body: whBody
    });
    assert.equal(badWh.status, 401);

    // Send valid webhook
    const goodWh = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zoho-Webhook-Signature': buildWebhookSig(whBody, whKey)
      },
      body: whBody
    });
    assert.equal(goodWh.status, 200);
    const whJson = await goodWh.json();
    assert.equal(whJson.status, 'SUCCESS');

    const settledOrder = await store.findOrderByIdentifier(order.id);
    assert.equal(settledOrder.status, 'PAID');
    assert.equal(settledOrder.utr, 'pay_wh_999');
    assert.equal(settledOrder.paymentMethod, 'Card (Zoho Payments)');

    // Duplicate webhook settles idempotently
    const dupWh = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zoho-Webhook-Signature': buildWebhookSig(whBody, whKey)
      },
      body: whBody
    });
    assert.equal(dupWh.status, 200);
    const dupJson = await dupWh.json();
    assert.equal(dupJson.duplicate, true);
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Zoho OAuth Connect & Callback: exchanges auth code and persists encrypted refresh token', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();

  const mockFetch = async (url, options) => {
    if (url.includes('accounts.zoho.in/oauth/v2/token')) {
      const params = new URLSearchParams(options.body);
      assert.equal(params.get('grant_type'), 'authorization_code');
      assert.equal(params.get('code'), 'zoho_code_123');
      return {
        ok: true,
        json: async () => ({
          access_token: 'zoho_acc_1',
          refresh_token: '1000.permanent_refresh_token'
        })
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { app } = createApp({ store, fetchImpl: mockFetch });
  const seller = {
    id: 'seller_zoho_oauth',
    email: 'oauth@test.com',
    brandName: 'OAuth Store',
    upiId: 'oauth@icici',
    passwordHash: 'h',
    salt: 's'
  };
  await store.createSeller(seller);
  const ownerToken = await store.createSession(seller.id, 'OWNER');

  const server = app.listen(0);
  const port = server.address().port;

  try {
    await fetch(`http://127.0.0.1:${port}/api/seller/zoho-settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`
      },
      body: JSON.stringify({
        enabled: true,
        prepareOAuth: true,
        env: 'sandbox',
        accountId: '60098163935',
        apiKey: 'widget_api_key',
        clientId: '1000.ZCLIENT',
        clientSecret: 'zsecret_123'
      })
    });

    const connectRes = await fetch(`http://127.0.0.1:${port}/api/auth/zoho/connect`, {
      headers: { Authorization: `Bearer ${ownerToken}` }
    });
    assert.equal(connectRes.status, 200);
    const connectJson = await connectRes.json();
    assert.match(connectJson.authUrl, /^https:\/\/accounts\.zoho\.in\/oauth\/v2\/auth\?/);
    assert.match(connectJson.authUrl, /soid=zohopaysandbox\.60098163935/);
    assert.match(connectJson.authUrl, /ZohoPaySandbox\.payments\.CREATE/);

    const stateParam = new URL(connectJson.authUrl).searchParams.get('state');
    const cbRes = await fetch(
      `http://127.0.0.1:${port}/api/auth/zoho/callback?code=zoho_code_123&state=${encodeURIComponent(stateParam)}`,
      { redirect: 'manual' }
    );
    assert.equal(cbRes.status, 302);
    assert.match(cbRes.headers.get('location') || '', /zoho_connected=success/);

    const updatedSeller = await store.findSellerById(seller.id);
    assert.equal(updatedSeller.zohoPay.enabled, true);
    assert.equal(decryptSecret(updatedSeller.zohoPay.refreshToken), '1000.permanent_refresh_token');

    const uiEvents = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'ui-events.js'), 'utf8');
    for (const action of ['connectZohoOAuth', 'handleSaveZohoSettings', 'copyZohoWebhookUrl', 'copyZohoRedirectUri']) {
      assert.match(uiEvents, new RegExp(`case '${action}':`), `ui-events.js must wire ${action}`);
    }
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Zoho Checkout SDK & Session-aware Webhook: ping, unmatched events, payment.failed lookup, and epoch normalization', async () => {
  const checkoutSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'checkout.js'), 'utf8');
  assert.match(checkoutSrc, /\.requestPaymentMethod\(/, 'checkout.js must use ZPayments.requestPaymentMethod');
  assert.equal(/\bopenCheckout\b/.test(checkoutSrc), false, 'checkout.js must not call non-existent openCheckout');

  const { store, cleanup } = makeTempStore();
  await store.init();

  let sessionCheckMode = 'failed';
  const mockFetch = async (url) => {
    if (url.includes('accounts.zoho.in/oauth/v2/token')) {
      return { ok: true, json: async () => ({ access_token: 'tok_retry', expires_in: 3600 }) };
    }
    if (url.includes('/paymentsessions/ps_retry_1')) {
      return {
        ok: true,
        json: async () => ({
          payments_session: sessionCheckMode === 'succeeded'
            ? {
                payments_session_id: 'ps_retry_1',
                status: 'succeeded',
                payment_id: 'pay_later_ok_1'
              }
            : {
                payments_session_id: 'ps_retry_1',
                status: 'in_progress',
                payments: [{ payment_id: 'pay_fail_1', status: 'failed' }]
              }
        })
      };
    }
    if (url.includes('/paymentsessions?account_id=')) {
      return {
        ok: true,
        json: async () => ({
          payments_session: {
            payments_session_id: 'ps_sec_epoch',
            amount: '300.00',
            currency: 'INR',
            expiry_time: 1800000000
          }
        })
      };
    }
    if (url.includes('/payments/pay_later_ok_1')) {
      return {
        ok: true,
        json: async () => ({
          payment: {
            payment_id: 'pay_later_ok_1',
            amount: '300.00',
            currency: 'INR',
            status: 'succeeded',
            payment_method: { type: 'upi' }
          }
        })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const zohoSvc = createZohoPayService({ fetchImpl: mockFetch });
  const epochSession = await zohoSvc.createPaymentSession({
    accountId: '60098163935',
    clientId: '1000.CID',
    clientSecret: 'CSEC',
    refreshToken: '1000.REF',
    amount: 300,
    env: 'sandbox'
  });
  assert.equal(epochSession.expiryTime, 1800000000 * 1000, 'Should normalize epoch seconds to milliseconds');
  assert.equal(zohoSvc.verifyWebhookSignature({ rawBody: '{}', signatureHeader: 't=abc,v=' + '0'.repeat(64), webhookSigningKey: 'k' }), false);

  const whKey = 'wh_test_key_retry';
  const { app } = createApp({ store, fetchImpl: mockFetch });
  const seller = {
    id: 'seller_wh_retry',
    email: 'retry@test.com',
    brandName: 'Retry Shop',
    upiId: 'retry@icici',
    zohoPay: {
      enabled: true,
      env: 'sandbox',
      accountId: '60098163935',
      apiKey: '1003.key',
      clientId: '1000.CID',
      clientSecret: encryptSecret('CSEC'),
      refreshToken: encryptSecret('1000.REF'),
      webhookSigningKey: encryptSecret(whKey)
    }
  };
  await store.createSeller(seller);

  const order = {
    id: 'ord_retry_1',
    token: 'tok_retry_1',
    ref: 'RET-001',
    storeRef: 'RET-001',
    sellerId: seller.id,
    amount: 300,
    payableAmount: 300,
    currency: 'INR',
    status: 'PENDING',
    zohoSessionId: 'ps_retry_1'
  };
  await store.createOrder(order);

  const server = app.listen(0);
  const port = server.address().port;

  try {
    // 1. Unsigned Developer Space ping succeeds, unsigned payment event still blocked
    const pingRes = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(pingRes.status, 200);
    assert.equal((await pingRes.json()).status, 'PING_OK');

    const unsignedPayRes = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_type: 'payment.succeeded', event_object: { payment: { payment_id: 'forged' } } })
    });
    assert.equal(unsignedPayRes.status, 400);

    // 2. Signed non-order / test event matching seller account_id acknowledges with 200
    const nonOrderBody = JSON.stringify({ event_type: 'payout.paid', account_id: '60098163935', event_object: { payout: { payout_id: 'po_1' } } });
    const nonOrderRes = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zoho-Webhook-Signature': buildWebhookSig(nonOrderBody, whKey)
      },
      body: nonOrderBody
    });
    assert.equal(nonOrderRes.status, 200);

    // 3. payment.failed checks session -> leaves order PENDING while session in_progress
    const failBody = JSON.stringify({
      event_type: 'payment.failed',
      account_id: '60098163935',
      event_object: {
        payment: { payment_id: 'pay_fail_1', status: 'failed', payments_session_id: 'ps_retry_1', amount: '300.00' }
      }
    });
    const failRes = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zoho-Webhook-Signature': buildWebhookSig(failBody, whKey)
      },
      body: failBody
    });
    assert.equal(failRes.status, 200);
    const stillPending = await store.findOrderByIdentifier(order.id);
    assert.equal(stillPending.status, 'PENDING');
    assert.equal(stillPending.activity.some(a => a.type === 'PAYMENT_ATTEMPT_FAILED'), true);

    // 4. Subsequent payment.failed arriving after session succeeded settles the order cleanly
    sessionCheckMode = 'succeeded';
    const failAfterWinRes = await fetch(`http://127.0.0.1:${port}/api/webhook/zoho`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zoho-Webhook-Signature': buildWebhookSig(failBody, whKey)
      },
      body: failBody
    });
    assert.equal(failAfterWinRes.status, 200);
    const settledOrder = await store.findOrderByIdentifier(order.id);
    assert.equal(settledOrder.status, 'PAID');
    assert.equal(settledOrder.utr, 'pay_later_ok_1');
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Zoho Checkout Session: surfaces invalid_account_id as actionable 400 instead of opaque 500', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();

  const mockFetch = async (url) => {
    if (url.includes('accounts.zoho.in/oauth/v2/token')) {
      return { ok: true, json: async () => ({ access_token: 'tok_x', expires_in: 3600 }) };
    }
    if (url.includes('/paymentsessions')) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ code: 'invalid_account_id', message: 'The Account ID provided is invalid.' })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const { app } = createApp({ store, fetchImpl: mockFetch });
  const seller = {
    id: 'seller_bad_acct',
    email: 'badacct@test.com',
    brandName: 'Bad Account Store',
    upiId: 'bad@icici',
    zohoPay: {
      enabled: true,
      env: 'sandbox',
      accountId: '7983682',
      apiKey: '1003.key',
      clientId: '1000.CID',
      clientSecret: encryptSecret('CSEC'),
      refreshToken: encryptSecret('1000.REF')
    }
  };
  await store.createSeller(seller);
  await store.createOrder({
    id: 'ord_bad_acct',
    token: 'tok_bad_acct',
    ref: 'BAD-001',
    storeRef: 'BAD-001',
    sellerId: seller.id,
    amount: 4,
    payableAmount: 4,
    currency: 'INR',
    status: 'PENDING'
  });

  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/orders/tok_bad_acct/zoho-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /Invalid Zoho Account ID/i);
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});
