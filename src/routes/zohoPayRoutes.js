const express = require('express');
const crypto = require('crypto');
const { decryptSecret, encryptSecret } = require('../config/env');
const { amountInPaise, sanitizePublicOrder, hasCustomerSession } = require('../utils/security');
const { expireOrder, findCheckoutOrder, settleOrder } = require('../services/orderService');
const { extractToken } = require('../middleware/auth');

function createZohoPayRoutes({ store, auth, zohoPayService }) {
  const router = express.Router();

  function decryptZohoCredentials(cfg) {
    return {
      accountId: cfg?.accountId || '',
      apiKey: cfg?.apiKey || '',
      clientId: cfg?.clientId || '',
      clientSecret: cfg?.clientSecret ? decryptSecret(cfg.clientSecret) : '',
      refreshToken: cfg?.refreshToken ? decryptSecret(cfg.refreshToken) : '',
      signingKey: cfg?.signingKey ? decryptSecret(cfg.signingKey) : '',
      webhookSigningKey: cfg?.webhookSigningKey ? decryptSecret(cfg.webhookSigningKey) : '',
      env: cfg?.env === 'sandbox' ? 'sandbox' : 'production'
    };
  }

  function getZohoRedirectUri(req) {
    const origin = process.env.APP_URL
      ? process.env.APP_URL.replace(/\/+$/, '')
      : `${req.protocol}://${req.get('host')}`;
    return `${origin}/api/auth/zoho/callback`;
  }

  function formatPublicSettings(cfg, req) {
    const safe = cfg || {};
    return {
      enabled: Boolean(safe.enabled),
      env: safe.env === 'sandbox' ? 'sandbox' : 'production',
      accountId: safe.accountId || '',
      apiKey: safe.apiKey || '',
      clientId: safe.clientId || '',
      hasClientSecret: Boolean(safe.clientSecret),
      hasRefreshToken: Boolean(safe.refreshToken),
      hasSigningKey: Boolean(safe.signingKey),
      hasWebhookSigningKey: Boolean(safe.webhookSigningKey),
      redirectUri: req ? getZohoRedirectUri(req) : '/api/auth/zoho/callback',
      webhookUrl: req ? `${req.protocol}://${req.get('host')}/api/webhook/zoho` : '/api/webhook/zoho'
    };
  }

  router.get('/api/auth/zoho/connect', auth.requireOwner, async (req, res, next) => {
    try {
      const cfg = req.seller.zohoPay || {};
      const creds = decryptZohoCredentials(cfg);
      const redirectUri = getZohoRedirectUri(req);

      if (!creds.accountId || !creds.clientId || !creds.clientSecret) {
        return res.status(400).json({
          error: 'Enter Account ID, OAuth Client ID, and OAuth Client Secret first before connecting Zoho.',
          redirectUri
        });
      }

      const nonce = crypto.randomBytes(16).toString('hex');
      const state = `${nonce}:${req.seller.id}`;
      await store.saveOAuthState(nonce, req.seller.id, new Date(Date.now() + 10 * 60 * 1000).toISOString());

      const authUrl = zohoPayService.buildAuthorizationUrl({
        clientId: creds.clientId,
        accountId: creds.accountId,
        env: creds.env,
        redirectUri,
        state
      });

      res.json({ success: true, authUrl, redirectUri });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/auth/zoho/callback', async (req, res) => {
    const { code, state, error } = req.query;
    if (error) return res.redirect(`/?tab=settings&zoho_error=${encodeURIComponent(error)}`);
    if (!code || !state) return res.redirect('/?tab=settings&zoho_error=Missing+authorization+code+or+state');

    const [stateNonce, sellerId] = String(state).split(':');
    const storedState = await store.consumeOAuthState(stateNonce);
    if (!storedState || storedState.sellerId !== sellerId) {
      return res.redirect('/?tab=settings&zoho_error=Invalid+state+parameter.+Possible+CSRF+attempt.');
    }
    if (new Date(storedState.expiresAt) < new Date()) {
      return res.redirect('/?tab=settings&zoho_error=Zoho+OAuth+session+expired.+Please+try+again.');
    }

    const seller = await store.findSellerById(sellerId);
    if (!seller) return res.redirect('/?tab=settings&zoho_error=Store+session+not+found');

    const creds = decryptZohoCredentials(seller.zohoPay);
    const redirectUri = getZohoRedirectUri(req);

    try {
      const tokens = await zohoPayService.exchangeAuthorizationCode({
        code,
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        redirectUri
      });
      if (!tokens.refreshToken) {
        return res.redirect('/?tab=settings&zoho_error=Zoho+did+not+return+a+refresh+token.+Revoke+access+or+retry+with+prompt%3Dconsent.');
      }

      seller.zohoPay = {
        ...(seller.zohoPay || {}),
        refreshToken: encryptSecret(tokens.refreshToken),
        enabled: Boolean(seller.zohoPay?.accountId && seller.zohoPay?.apiKey),
        updatedAt: new Date().toISOString()
      };
      await store.saveSeller(seller);
      return res.redirect('/?tab=settings&zoho_connected=success');
    } catch (err) {
      return res.redirect(`/?tab=settings&zoho_error=${encodeURIComponent(err.message || 'Zoho token exchange failed')}`);
    }
  });

  router.get('/api/seller/zoho-settings', auth.requireOwner, async (req, res, next) => {
    try {
      res.json({
        success: true,
        settings: formatPublicSettings(req.seller.zohoPay, req)
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/seller/zoho-settings', auth.requireOwner, async (req, res, next) => {
    try {
      const {
        enabled,
        env = 'sandbox',
        accountId,
        apiKey,
        clientId,
        clientSecret,
        refreshToken,
        signingKey,
        webhookSigningKey
      } = req.body || {};

      if (!['sandbox', 'production'].includes(env)) {
        return res.status(400).json({ error: 'Invalid environment. Choose sandbox or production.' });
      }

      const existing = req.seller.zohoPay || {};
      const prepareOAuth = req.body?.prepareOAuth === true;
      const nextRefreshToken = refreshToken && String(refreshToken).trim()
        ? encryptSecret(String(refreshToken).trim())
        : (existing.refreshToken || null);
      const nextCfg = {
        enabled: prepareOAuth && !nextRefreshToken ? false : Boolean(enabled),
        env,
        accountId: accountId !== undefined ? String(accountId).trim() : (existing.accountId || ''),
        apiKey: apiKey !== undefined ? String(apiKey).trim() : (existing.apiKey || ''),
        clientId: clientId !== undefined ? String(clientId).trim() : (existing.clientId || ''),
        clientSecret: clientSecret && String(clientSecret).trim()
          ? encryptSecret(String(clientSecret).trim())
          : (existing.clientSecret || null),
        refreshToken: nextRefreshToken,
        signingKey: signingKey && String(signingKey).trim()
          ? encryptSecret(String(signingKey).trim())
          : (existing.signingKey || null),
        webhookSigningKey: webhookSigningKey && String(webhookSigningKey).trim()
          ? encryptSecret(String(webhookSigningKey).trim())
          : (existing.webhookSigningKey || null),
        updatedAt: new Date().toISOString()
      };

      if (nextCfg.enabled) {
        if (!nextCfg.accountId || !nextCfg.apiKey || !nextCfg.clientId || !nextCfg.clientSecret || !nextCfg.refreshToken) {
          return res.status(400).json({
            error: 'Account ID, API Key, Client ID, Client Secret, and Refresh Token are required when enabling Zoho Payments.'
          });
        }
      }

      req.seller.zohoPay = nextCfg;
      await store.saveSeller(req.seller);

      res.json({
        success: true,
        message: 'Zoho Payments settings saved successfully.',
        settings: formatPublicSettings(nextCfg, req)
      });
    } catch (err) {
      next(err);
    }
  });

  // Create (or reuse valid) Zoho payment session for customer checkout inside PaySap
  router.post('/api/orders/:tokenOrRef/zoho-session', async (req, res, next) => {
    try {
      const order = await findCheckoutOrder(store, auth.getSellerByToken, extractToken, req);
      if (!order) return res.status(404).json({ error: 'Order not found.' });

      if (await expireOrder(store, order)) {
        return res.status(409).json({ error: 'This order has expired.' });
      }
      if (order.status !== 'PENDING') {
        return res.status(409).json({ error: 'This order is no longer awaiting payment.' });
      }

      const seller = await store.findSellerById(order.sellerId);
      const zohoCfg = seller?.zohoPay;
      if (!zohoCfg?.enabled) {
        return res.status(400).json({ error: 'Zoho Payments is not enabled for this store.' });
      }

      const creds = decryptZohoCredentials(zohoCfg);
      const payable = Number(order.payableAmount ?? order.amount);
      const payablePaise = amountInPaise(payable);
      if (payablePaise === null || payablePaise <= 0) {
        return res.status(400).json({ error: 'Order amount is invalid.' });
      }

      const now = Date.now();
      const cacheMatches =
        order.zohoSessionId &&
        order.zohoSessionAmountPaise === payablePaise &&
        Number(order.zohoSessionExpiresAt) > now + 60000;

      if (!cacheMatches) {
        const ref = String(order.storeRef || order.ref || order.token);
        const session = await zohoPayService.createPaymentSession({
          ...creds,
          amount: payable,
          currency: order.currency || 'INR',
          description: order.itemDescription ? `${order.itemDescription} (#${ref})` : `Order #${ref}`,
          metaData: [
            { key: 'order_token', value: String(order.token) },
            { key: 'order_ref', value: ref }
          ]
        });

        order.zohoSessionId = session.paymentsSessionId;
        order.zohoSessionAmountPaise = payablePaise;
        order.zohoSessionExpiresAt = Number(session.expiryTime) || (now + 14 * 60 * 1000);
        await store.saveOrder(order);
      }

      res.json({
        success: true,
        paymentsSessionId: order.zohoSessionId,
        accountId: creds.accountId,
        apiKey: creds.apiKey,
        isTestMode: creds.env === 'sandbox',
        amount: payable.toFixed(2),
        currencyCode: order.currency || 'INR',
        description: order.itemDescription || `Order #${order.storeRef || order.ref || ''}`
      });
    } catch (err) {
      next(err);
    }
  });

  // Verify checkout widget response (HMAC signature + server-side Zoho payment fetch)
  router.post('/api/orders/:tokenOrRef/zoho-verify', async (req, res, next) => {
    try {
      const order = await findCheckoutOrder(store, auth.getSellerByToken, extractToken, req);
      if (!order) return res.status(404).json({ error: 'Order not found.' });

      const seller = await store.findSellerById(order.sellerId);
      const isCustomerOwner = hasCustomerSession(req, order);

      if (order.status === 'PAID') {
        return res.json({ success: true, order: sanitizePublicOrder(order, isCustomerOwner, seller) });
      }
      if (order.status !== 'PENDING') {
        return res.status(409).json({ error: 'This order cannot be paid.' });
      }

      const zohoCfg = seller?.zohoPay;
      if (!zohoCfg?.enabled) {
        return res.status(400).json({ error: 'Zoho Payments is not enabled for this store.' });
      }

      const paymentId = String(req.body?.payment_id || '').trim();
      const paymentSessionId = String(req.body?.payment_session_id || order.zohoSessionId || '').trim();
      const signature = req.body?.signature ? String(req.body.signature).trim() : '';

      if (!paymentId || !paymentSessionId) {
        return res.status(400).json({ error: 'Missing payment_id or payment_session_id.' });
      }
      if (order.zohoSessionId && paymentSessionId !== order.zohoSessionId) {
        return res.status(400).json({ error: 'Payment session mismatch for this order.' });
      }

      const creds = decryptZohoCredentials(zohoCfg);

      if (creds.signingKey) {
        const sigValid = zohoPayService.verifyCheckoutSignature({
          paymentId,
          paymentSessionId,
          signingKey: creds.signingKey,
          signature
        });
        if (!sigValid) {
          return res.status(401).json({ error: 'Invalid Zoho checkout signature.' });
        }
      }

      // Authoritative server-to-server confirmation from Zoho Payments API
      const payment = await zohoPayService.getPayment({
        ...creds,
        paymentId
      });

      const status = String(payment.status || '').toLowerCase();
      if (!['succeeded', 'success', 'captured', 'paid'].includes(status)) {
        return res.status(409).json({ error: `Payment is not completed yet (status: ${payment.status || 'unknown'}).` });
      }

      const paidPaise = amountInPaise(payment.amount);
      const orderPaise = amountInPaise(order.payableAmount ?? order.amount);
      if (paidPaise === null || paidPaise !== orderPaise) {
        return res.status(400).json({ error: 'Payment amount does not match this order.' });
      }

      const method = zohoPayService.formatPaymentMethod(payment);

      const settled = await store.withTransaction(async tx => {
        const freshOrder = await tx.findOrderByIdentifier(order.id, seller.id);
        if (!freshOrder) return { error: 'Order not found.', status: 404 };
        if (freshOrder.status === 'PAID') return { order: freshOrder };

        const duplicate = await tx.findPaidOrderByUtr(seller.id, paymentId, freshOrder.id);
        if (duplicate) return { error: 'This payment ID has already been allocated to another order.', status: 409 };

        const ok = await settleOrder(tx, freshOrder, {
          utr: paymentId,
          method,
          via: 'zoho_checkout',
          reason: 'Verified via Zoho Payments API'
        });
        if (!ok) return { error: 'Order could not be settled (check stock or status).', status: 409 };
        return { order: freshOrder };
      });

      if (settled.error) {
        return res.status(settled.status || 409).json({ error: settled.error });
      }

      res.json({
        success: true,
        order: sanitizePublicOrder(settled.order, isCustomerOwner, seller)
      });
    } catch (err) {
      next(err);
    }
  });

  // Authoritative asynchronous webhook from Zoho Payments
  router.post('/api/webhook/zoho', async (req, res, next) => {
    try {
      const signatureHeader = req.headers['x-zoho-webhook-signature'];
      const payload = req.body || {};
      const eventType = String(payload.event_type || payload.event_name || '').toLowerCase();
      const payment = payload.event_object?.payment || payload.data?.payment || payload.payment || null;

      if (!signatureHeader || !req.rawBody) {
        return res.status(400).json({ error: 'Missing Zoho webhook signature header or raw payload.' });
      }

      // Resolve order by session ID, metadata, or reference_id
      let order = null;
      const metaList = Array.isArray(payment?.meta_data) ? payment.meta_data : [];
      const tokenMeta = metaList.find(m => m && m.key === 'order_token')?.value;
      const refMeta = metaList.find(m => m && m.key === 'order_ref')?.value;
      const candidateId = tokenMeta || refMeta || payment?.reference_id || payload.reference_id || null;

      if (candidateId) {
        order = await store.findOrderByIdentifier(candidateId);
      }
      if (!order && payment?.payments_session_id) {
        const sellers = await store.listSellers();
        for (const s of sellers) {
          if (String(s.zohoPay?.accountId) !== String(payload.account_id || '') && payload.account_id) continue;
          const orders = await store.listOrdersBySeller(s.id);
          order = orders.find(o => o.zohoSessionId === payment.payments_session_id);
          if (order) break;
        }
      }

      if (!order) {
        return res.status(404).json({ error: 'Matching order not found for Zoho webhook.' });
      }

      const seller = await store.findSellerById(order.sellerId);
      const creds = decryptZohoCredentials(seller?.zohoPay);
      if (!seller?.zohoPay?.enabled || !creds.webhookSigningKey) {
        return res.status(400).json({ error: 'Zoho webhook signing key is not configured for this merchant.' });
      }

      const valid = zohoPayService.verifyWebhookSignature({
        rawBody: req.rawBody,
        signatureHeader,
        webhookSigningKey: creds.webhookSigningKey
      });
      if (!valid) {
        return res.status(401).json({ error: 'Invalid Zoho webhook signature.' });
      }

      const paymentStatus = String(payment?.status || '').toLowerCase();
      if (eventType !== 'payment.succeeded' && !['succeeded', 'success'].includes(paymentStatus)) {
        return res.status(200).json({ status: 'ACKNOWLEDGED', ignored: eventType || paymentStatus });
      }

      const paidPaise = amountInPaise(payment?.amount);
      const orderPaise = amountInPaise(order.payableAmount ?? order.amount);
      if (paidPaise === null || paidPaise !== orderPaise) {
        return res.status(400).json({ error: 'Amount mismatch between Zoho webhook and order payable amount.' });
      }

      const paymentId = String(payment.payment_id || payload.event_id || '').trim();
      const method = zohoPayService.formatPaymentMethod(payment);

      const settled = await store.withTransaction(async tx => {
        const freshOrder = await tx.findOrderByIdentifier(order.id, seller.id);
        if (!freshOrder) return { error: 'Order missing during settlement.' };
        if (freshOrder.status === 'PAID') return { duplicate: true, order: freshOrder };

        const duplicate = paymentId ? await tx.findPaidOrderByUtr(seller.id, paymentId, freshOrder.id) : null;
        if (duplicate) return { error: 'Payment ID already allocated to another order.' };

        const ok = await settleOrder(tx, freshOrder, {
          utr: paymentId || null,
          method,
          via: 'zoho_webhook',
          reason: 'Verified via Zoho Payments webhook'
        });
        if (!ok) return { error: 'Order could not be settled.' };
        return { order: freshOrder };
      });

      if (settled.error) {
        return res.status(409).json({ error: settled.error });
      }

      res.status(200).json({
        status: 'SUCCESS',
        duplicate: Boolean(settled.duplicate),
        orderRef: order.storeRef || order.ref
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createZohoPayRoutes };
