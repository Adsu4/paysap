const express = require('express');
const { decryptSecret, encryptSecret } = require('../config/env');
const { amountInPaise } = require('../utils/security');
const { settleOrder } = require('../services/orderService');

function createPaytmRoutes({ store, auth, paytmService }) {
  const router = express.Router();

  // Webhook listener for Paytm server-to-server notifications
  router.post('/api/webhook/paytm', async (req, res, next) => {
    try {
      const payload = req.body || {};
      const mid = payload.MID || payload.mid;
      const orderIdentifier = payload.ORDERID || payload.orderId;
      const checksum = payload.CHECKSUMHASH || payload.checksumhash || payload.checksum || req.headers['x-checksum'];

      if (!orderIdentifier) {
        return res.status(400).json({ error: 'Missing ORDERID in Paytm webhook payload.' });
      }

      // Look up order across all sellers
      const order = await store.findOrderByIdentifier(orderIdentifier);
      if (!order) {
        return res.status(404).json({ error: 'Order not found for supplied ORDERID.' });
      }

      const seller = await store.findSellerById(order.sellerId);
      const paytmCfg = seller?.paytmAutomation;

      if (!paytmCfg || !paytmCfg.enabled || !paytmCfg.merchantKey) {
        return res.status(400).json({ error: 'Paytm automation is not configured for this merchant.' });
      }

      const plainKey = decryptSecret(paytmCfg.merchantKey);
      if (!plainKey) {
        return res.status(500).json({ error: 'Unable to decrypt merchant key.' });
      }

      // Verify signature
      const isValid = await paytmService.verifyWebhookSignature(payload, plainKey, checksum);
      if (!isValid) {
        return res.status(401).json({ error: 'Invalid Paytm webhook signature.' });
      }

      const status = payload.STATUS || payload.status;
      if (status !== 'TXN_SUCCESS') {
        return res.status(200).json({ status: 'ACKNOWLEDGED', message: `Ignored status: ${status}` });
      }

      const rawAmount = payload.TXNAMOUNT || payload.txnAmount || payload.amount;
      const incomingPaise = amountInPaise(rawAmount);
      const orderPaise = amountInPaise(order.payableAmount ?? order.amount);

      if (incomingPaise === null || incomingPaise !== orderPaise) {
        return res.status(400).json({ error: 'Amount mismatch between Paytm notification and order payable amount.' });
      }

      const utr = payload.BANKTXNID || payload.bankTxnId || payload.TXNID || payload.txnId;

      const result = await store.withTransaction(async tx => {
        const freshOrder = await tx.findOrderByIdentifier(order.id, seller.id);
        if (!freshOrder) return { error: 'Order missing during settlement.' };
        if (freshOrder.status === 'PAID') {
          return { success: true, duplicate: true, message: 'Order was already marked paid.' };
        }

        const existingPaid = utr ? await tx.findPaidOrderByUtr(seller.id, utr, freshOrder.id) : null;
        if (existingPaid) {
          return { error: 'This payment reference has already been allocated to another order.' };
        }

        const settled = await settleOrder(tx, freshOrder, {
          utr: utr || null,
          method: 'Direct UPI (Paytm Dynamic QR)',
          via: 'paytm_webhook',
          reason: 'Paytm verified TXN_SUCCESS webhook'
        });

        if (!settled) {
          return { error: 'Order settlement could not be completed.' };
        }

        return { success: true, order: freshOrder };
      });

      if (result.error) {
        return res.status(409).json({ error: result.error });
      }

      return res.status(200).json({
        status: 'SUCCESS',
        message: 'Payment confirmed successfully via Paytm Dynamic QR webhook.',
        orderRef: order.storeRef || order.ref
      });
    } catch (err) {
      next(err);
    }
  });

  // Owner endpoints to view & update Paytm settings
  router.get('/api/seller/paytm-settings', auth.requireOwner, async (req, res, next) => {
    try {
      const cfg = req.seller.paytmAutomation || {};
      res.json({
        success: true,
        settings: {
          enabled: Boolean(cfg.enabled),
          mid: cfg.mid || '',
          env: cfg.env || 'production',
          hasMerchantKey: Boolean(cfg.merchantKey),
          posId: cfg.posId || 'ONLINE_POS',
          webhookUrl: `${req.protocol}://${req.get('host')}/api/webhook/paytm`
        }
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/seller/paytm-settings', auth.requireOwner, async (req, res, next) => {
    try {
      const { enabled, mid, merchantKey, env = 'production', posId = 'ONLINE_POS' } = req.body;

      if (enabled && (!mid || (!merchantKey && !req.seller.paytmAutomation?.merchantKey))) {
        return res.status(400).json({ error: 'Merchant ID (MID) and Merchant Key are required when enabling Paytm.' });
      }

      if (env && !['production', 'staging'].includes(env)) {
        return res.status(400).json({ error: 'Invalid environment. Must be production or staging.' });
      }

      const existing = req.seller.paytmAutomation || {};
      const updated = {
        enabled: Boolean(enabled),
        mid: mid ? String(mid).trim() : existing.mid || '',
        env: env || existing.env || 'production',
        posId: posId ? String(posId).trim() : existing.posId || 'ONLINE_POS',
        merchantKey: merchantKey && String(merchantKey).trim()
          ? encryptSecret(String(merchantKey).trim())
          : existing.merchantKey || null,
        updatedAt: new Date().toISOString()
      };

      req.seller.paytmAutomation = updated;
      await store.saveSeller(req.seller);

      res.json({
        success: true,
        message: 'Paytm for Business settings saved successfully.',
        settings: {
          enabled: updated.enabled,
          mid: updated.mid,
          env: updated.env,
          hasMerchantKey: Boolean(updated.merchantKey),
          posId: updated.posId
        }
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createPaytmRoutes };
