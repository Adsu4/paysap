const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const PaytmChecksum = require('paytmchecksum');
const { createApp } = require('../src/app');
const { JsonStore } = require('../src/storage/jsonStore');
const { createPaytmService } = require('../src/services/paytmService');

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paysap-paytm-'));
  const store = new JsonStore(dir);
  return { store, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const TEST_KEY = '0123456789abcdef'; // Exactly 16 chars for AES-128
const TEST_MID = 'TEST_MID_001';

test('PaytmService: createDynamicQR generates signed payload and returns qrData', async () => {
  let capturedBody = null;
  const mockFetch = async (url, options) => {
    assert.match(url, /\/order\/v1\/qr\/create\?mid=TEST_MID_001/);
    capturedBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        head: { version: 'v1' },
        body: {
          resultInfo: { resultStatus: 'SUCCESS', resultCode: '0000' },
          qrCodeId: 'QR_12345',
          qrData: 'upi://pay?pa=test@paytm&pn=TestStore&am=100.00&tr=ORDER_TEST'
        }
      })
    };
  };

  const paytm = createPaytmService({ fetchImpl: mockFetch });
  const result = await paytm.createDynamicQR({
    mid: TEST_MID,
    merchantKey: TEST_KEY,
    orderId: 'ORDER_TEST',
    amount: 100,
    env: 'staging'
  });

  assert.equal(result.success, true);
  assert.equal(result.qrCodeId, 'QR_12345');
  assert.match(result.qrData, /^upi:\/\/pay\?/);
  assert.ok(capturedBody.head.signature, 'Signature must be present in head');
  assert.equal(capturedBody.body.mid, TEST_MID);
  assert.equal(capturedBody.body.amount, '100.00');
});

test('PaytmService: verifyWebhookSignature validates authentic and rejects tampered signatures', async () => {
  const paytm = createPaytmService();
  const payload = {
    MID: TEST_MID,
    ORDERID: 'ORD_100',
    TXNAMOUNT: '100.00',
    STATUS: 'TXN_SUCCESS',
    BANKTXNID: '987654321012'
  };

  const signature = await PaytmChecksum.generateSignature(payload, TEST_KEY);
  assert.ok(signature);

  const isValid = await paytm.verifyWebhookSignature(payload, TEST_KEY, signature);
  assert.equal(isValid, true, 'Valid signature must pass');

  // Tamper amount
  const tampered = { ...payload, TXNAMOUNT: '10.00' };
  const isInvalid = await paytm.verifyWebhookSignature(tampered, TEST_KEY, signature);
  assert.equal(isInvalid, false, 'Tampered payload must fail');
});

test('Paytm Webhook Route: processes valid TXN_SUCCESS and settles order', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();

  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      head: { version: 'v1' },
      body: {
        resultInfo: { resultStatus: 'SUCCESS' },
        qrCodeId: 'QR_999',
        qrData: 'upi://pay?pa=paytm@paytm&am=500.00&tr=PAYTM_ORDER_1'
      }
    })
  });

  const { app } = createApp({ store, fetchImpl: mockFetch });

  // Create seller
  const seller = {
    id: 'seller_paytm_test',
    email: 'seller@test.com',
    brandName: 'Paytm Test Boutique',
    upiId: 'seller@icici',
    paytmAutomation: {
      enabled: true,
      mid: TEST_MID,
      merchantKey: require('../src/config/env').encryptSecret(TEST_KEY),
      env: 'staging'
    }
  };
  await store.createSeller(seller);

  // Create order
  const order = {
    id: 'paytm_order_001',
    token: 'tok_paytm_001',
    ref: 'ACH-777',
    storeRef: 'ACH-777',
    sellerId: seller.id,
    amount: 500,
    payableAmount: 500,
    status: 'PENDING',
    paymentStatus: 'AWAITING_PAYMENT'
  };
  await store.createOrder(order);

  // Prepare signed webhook payload
  const webhookBody = {
    MID: TEST_MID,
    ORDERID: order.token,
    TXNID: 'TXN_PTM_001',
    BANKTXNID: '777888999000',
    TXNAMOUNT: '500.00',
    STATUS: 'TXN_SUCCESS'
  };
  const signature = await PaytmChecksum.generateSignature(webhookBody, TEST_KEY);
  webhookBody.CHECKSUMHASH = signature;

  const server = app.listen(0);
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/webhook/paytm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(webhookBody)
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.status, 'SUCCESS');

    // Verify order is now PAID
    const updated = await store.findOrderByIdentifier(order.id);
    assert.equal(updated.status, 'PAID');
    assert.equal(updated.paymentMethod, 'Direct UPI (Paytm Dynamic QR)');
    assert.equal(updated.utr, '777888999000');

    // Duplicate webhook should succeed idempotently
    const resDup = await fetch(`http://127.0.0.1:${port}/api/webhook/paytm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(webhookBody)
    });
    assert.equal(resDup.status, 200);
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Paytm Webhook Route: rejects tampered signature with 401', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();
  const { app } = createApp({ store });

  const seller = {
    id: 'seller_paytm_tamper',
    email: 'seller2@test.com',
    upiId: 'seller2@icici',
    paytmAutomation: {
      enabled: true,
      mid: TEST_MID,
      merchantKey: require('../src/config/env').encryptSecret(TEST_KEY)
    }
  };
  await store.createSeller(seller);

  const order = {
    id: 'paytm_order_tamper',
    token: 'tok_tamper_1',
    sellerId: seller.id,
    amount: 100,
    status: 'PENDING'
  };
  await store.createOrder(order);

  const server = app.listen(0);
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/webhook/paytm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        MID: TEST_MID,
        ORDERID: order.token,
        TXNAMOUNT: '100.00',
        STATUS: 'TXN_SUCCESS',
        CHECKSUMHASH: 'INVALID_SIGNATURE_HERE'
      })
    });

    assert.equal(res.status, 401);
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Paytm Webhook Route: rejects mismatched amount with 400', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();
  const { app } = createApp({ store });

  const seller = {
    id: 'seller_paytm_amt',
    email: 'amt@test.com',
    upiId: 'amt@icici',
    paytmAutomation: {
      enabled: true,
      mid: TEST_MID,
      merchantKey: require('../src/config/env').encryptSecret(TEST_KEY)
    }
  };
  await store.createSeller(seller);

  const order = {
    id: 'paytm_order_amt',
    token: 'tok_amt_1',
    sellerId: seller.id,
    amount: 500,
    payableAmount: 500,
    status: 'PENDING'
  };
  await store.createOrder(order);

  const payload = {
    MID: TEST_MID,
    ORDERID: order.token,
    TXNAMOUNT: '250.00', // Mismatched amount!
    STATUS: 'TXN_SUCCESS',
    BANKTXNID: '123456789012'
  };
  payload.CHECKSUMHASH = await PaytmChecksum.generateSignature(payload, TEST_KEY);

  const server = app.listen(0);
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/webhook/paytm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    assert.equal(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /Amount mismatch/i);

    // Verify order is STILL PENDING
    const unchanged = await store.findOrderByIdentifier(order.id);
    assert.equal(unchanged.status, 'PENDING');
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Paytm Dynamic QR: order checkout generates and caches dynamic UPI payload', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();

  let qrApiCalled = false;
  const mockFetch = async (url) => {
    if (url.includes('/order/v1/qr/create')) {
      qrApiCalled = true;
      return {
        ok: true,
        json: async () => ({
          head: { version: 'v1' },
          body: {
            resultInfo: { resultStatus: 'SUCCESS' },
            qrCodeId: 'DQR_555',
            qrData: 'upi://pay?pa=paytmqr123@paytm&pn=TestBoutique&am=299.00&tr=tok_dqr_1&cu=INR'
          }
        })
      };
    }
    return { ok: false, status: 404 };
  };

  const { app } = createApp({ store, fetchImpl: mockFetch });

  const seller = {
    id: 'seller_dqr_test',
    email: 'dqr@test.com',
    brandName: 'DQR Boutique',
    upiId: 'dqr@icici',
    paytmAutomation: {
      enabled: true,
      mid: TEST_MID,
      merchantKey: require('../src/config/env').encryptSecret(TEST_KEY),
      env: 'staging'
    }
  };
  await store.createSeller(seller);

  const order = {
    id: 'paytm_order_dqr',
    token: 'tok_dqr_1',
    ref: 'ACH-888',
    sellerId: seller.id,
    amount: 299,
    payableAmount: 299,
    status: 'PENDING'
  };
  await store.createOrder(order);

  const server = app.listen(0);
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/orders/${order.token}`);
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(qrApiCalled, true);
    assert.equal(data.dynamicUpiPayload, 'upi://pay?pa=paytmqr123@paytm&pn=TestBoutique&am=299.00&tr=tok_dqr_1&cu=INR');

    // Second fetch should use cached payload without re-calling API
    qrApiCalled = false;
    const resCached = await fetch(`http://127.0.0.1:${port}/api/orders/${order.token}`);
    assert.equal(resCached.status, 200);
    assert.equal(qrApiCalled, false, 'Should use cached dynamic QR');
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});

test('Paytm Settings API: owner can view and update settings securely', async () => {
  const { store, cleanup } = makeTempStore();
  await store.init();
  const { app } = createApp({ store });

  const seller = {
    id: 'seller_cfg_test',
    email: 'cfg@test.com',
    brandName: 'Config Store',
    upiId: 'cfg@icici',
    passwordHash: 'dummy',
    salt: 'dummy'
  };
  await store.createSeller(seller);

  // Create an owner session
  const sessionToken = await store.createSession(seller.id, 'OWNER');

  const server = app.listen(0);
  const port = server.address().port;

  try {
    // 1. Fetch initial settings (empty)
    const resInitial = await fetch(`http://127.0.0.1:${port}/api/seller/paytm-settings`, {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    assert.equal(resInitial.status, 200);
    const initialData = await resInitial.json();
    assert.equal(initialData.settings.enabled, false);
    assert.equal(initialData.settings.hasMerchantKey, false);

    // 2. Save settings
    const resSave = await fetch(`http://127.0.0.1:${port}/api/seller/paytm-settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({
        enabled: true,
        mid: 'LIVE_MID_123',
        merchantKey: '0123456789abcdef',
        env: 'production',
        posId: 'COUNTER_01'
      })
    });
    assert.equal(resSave.status, 200);
    const saveData = await resSave.json();
    assert.equal(saveData.success, true);
    assert.equal(saveData.settings.enabled, true);
    assert.equal(saveData.settings.mid, 'LIVE_MID_123');
    assert.equal(saveData.settings.hasMerchantKey, true);
    assert.equal(saveData.settings.merchantKey, undefined, 'Plain merchantKey must not be returned');

    // 3. Verify in storage: merchantKey is encrypted
    const freshSeller = await store.findSellerById(seller.id);
    assert.equal(freshSeller.paytmAutomation.enabled, true);
    assert.notEqual(freshSeller.paytmAutomation.merchantKey, '0123456789abcdef');
    assert.equal(require('../src/config/env').decryptSecret(freshSeller.paytmAutomation.merchantKey), '0123456789abcdef');

    // 4. Unauthorized request without token fails (401)
    const resUnauth = await fetch(`http://127.0.0.1:${port}/api/seller/paytm-settings`);
    assert.equal(resUnauth.status, 401);
  } finally {
    await new Promise(r => server.close(r));
    await store.close();
    cleanup();
  }
});
