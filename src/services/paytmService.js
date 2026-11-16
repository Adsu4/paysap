const PaytmChecksum = require('paytmchecksum');

function createPaytmService({ store, fetchImpl = globalThis.fetch } = {}) {
  function getBaseUrl(env) {
    return env === 'staging' ? 'https://securegw-stage.paytm.in' : 'https://securegw.paytm.in';
  }

  async function createDynamicQR({ mid, merchantKey, orderId, amount, env = 'production', posId = 'ONLINE_POS', businessType = 'UPI_QR_CODE' }) {
    if (!mid || !merchantKey || !orderId || !(amount > 0)) {
      throw new Error('Missing required parameters for Paytm Dynamic QR generation.');
    }

    const baseUrl = getBaseUrl(env);
    const url = `${baseUrl}/order/v1/qr/create?mid=${encodeURIComponent(mid)}`;

    const body = {
      mid,
      orderId: String(orderId),
      amount: Number(amount).toFixed(2),
      businessType,
      posId
    };

    const bodyString = JSON.stringify(body);
    const signature = await PaytmChecksum.generateSignature(bodyString, merchantKey);

    const payload = {
      head: {
        version: 'v1',
        channelId: 'WEB',
        requestTimestamp: String(Date.now()),
        signature
      },
      body
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Paytm Dynamic QR API error: HTTP ${response.status}`);
      }

      const data = await response.json();
      const resultInfo = data?.body?.resultInfo;

      if (resultInfo?.resultStatus !== 'SUCCESS') {
        const errorMsg = resultInfo?.resultMsg || 'Failed to generate dynamic QR from Paytm.';
        throw new Error(`Paytm Error (${resultInfo?.resultCode || 'UNKNOWN'}): ${errorMsg}`);
      }

      return {
        success: true,
        qrData: data.body.qrData,
        qrCodeId: data.body.qrCodeId,
        imageURL: data.body.imageURL || null
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function verifyWebhookSignature(params, merchantKey, receivedChecksum) {
    if (!params || !merchantKey || !receivedChecksum || typeof receivedChecksum !== 'string') return false;
    if (!/^[A-Za-z0-9+/=]{20,}$/.test(receivedChecksum)) return false;
    try {
      if (typeof params === 'string') {
        return await PaytmChecksum.verifySignature(params, merchantKey, receivedChecksum);
      }
      const cloned = { ...params };
      delete cloned.CHECKSUMHASH;
      delete cloned.checksum;
      return await PaytmChecksum.verifySignature(cloned, merchantKey, receivedChecksum);
    } catch {
      return false;
    }
  }

  async function checkOrderStatus({ mid, merchantKey, orderId, env = 'production' }) {
    if (!mid || !merchantKey || !orderId) {
      throw new Error('Missing required parameters for Paytm status check.');
    }

    const baseUrl = getBaseUrl(env);
    const url = `${baseUrl}/v3/order/status`;

    const body = {
      mid,
      orderId: String(orderId)
    };

    const bodyString = JSON.stringify(body);
    const signature = await PaytmChecksum.generateSignature(bodyString, merchantKey);

    const payload = {
      head: {
        signature
      },
      body
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(`Paytm Status API error: HTTP ${response.status}`);
      }

      const data = await response.json();
      const bodyResp = data?.body || {};
      const resultInfo = bodyResp.resultInfo || {};

      return {
        success: true,
        status: resultInfo.resultStatus, // 'TXN_SUCCESS', 'TXN_FAILURE', 'PENDING'
        code: resultInfo.resultCode,
        message: resultInfo.resultMsg,
        txnAmount: bodyResp.txnAmount ? parseFloat(bodyResp.txnAmount) : null,
        txnId: bodyResp.txnId || null,
        bankTxnId: bodyResp.bankTxnId || null,
        orderId: bodyResp.orderId || orderId
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    createDynamicQR,
    verifyWebhookSignature,
    checkOrderStatus
  };
}

module.exports = { createPaytmService };
