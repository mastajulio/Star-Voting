const crypto = require('crypto');

module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;

  const paypal = 'https://api-m.sandbox.paypal.com';

  if (!clientId || !clientSecret) {
    return res.status(503).json({
      error: 'Server configuration missing'
    });
  }

  try {
    const body = typeof req.body === 'string'
      ? JSON.parse(req.body)
      : req.body || {};

    const orderId = body.order_id;

    if (
      typeof orderId !== 'string' ||
      !/^[A-Z0-9]{10,36}$/.test(orderId)
    ) {
      return res.status(400).json({
        error: 'Invalid PayPal order ID'
      });
    }

    const tokenResponse = await fetch(
      paypal + '/v1/oauth2/token',
      {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(
            clientId + ':' + clientSecret
          ).toString('base64'),
          'Content-Type':
            'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials'
      }
    );

    const token = await tokenResponse.json();

    if (!tokenResponse.ok || !token.access_token) {
      throw new Error('PayPal authentication failed');
    }

    const headers = {
      Authorization: 'Bearer ' + token.access_token,
      'Content-Type': 'application/json'
    };

    const orderUrl =
      paypal + '/v2/checkout/orders/' + orderId;

    const orderResponse = await fetch(
      orderUrl,
      { headers }
    );

    if (!orderResponse.ok) {
      throw new Error('PayPal order lookup failed');
    }

    let order = await orderResponse.json();

    const units = order.purchase_units || [];

    if (
      units.length !== 1 ||
      order.intent !== 'CAPTURE'
    ) {
      return res.status(400).json({
        error: 'Invalid PayPal order'
      });
    }

    const unit = units[0];

    const metadata = String(
      unit.custom_id || ''
    ).split(':');

    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    const quantity = Number(metadata[3]);
    const unitAmount = Number(metadata[4]);
    const total = quantity * unitAmount;

    if (
      metadata.length !== 5 ||
      metadata[0] !== 'sv-test' ||
      !uuid.test(metadata[1]) ||
      !uuid.test(metadata[2]) ||
      !Number.isSafeInteger(quantity) ||
      !Number.isSafeInteger(unitAmount) ||
      !Number.isSafeInteger(total) ||
      quantity < 1 ||
      quantity > 10000 ||
      unitAmount < 1 ||
      total < 50 ||
      total > 99999999 ||
      unit.amount?.currency_code !== 'USD' ||
      unit.amount?.value !== (total / 100).toFixed(2)
    ) {
      return res.status(400).json({
        error: 'Invalid payment metadata'
      });
    }

    if (order.status !== 'COMPLETED') {
      if (order.status !== 'APPROVED') {
        return res.status(409).json({
          error: 'PayPal order not approved'
        });
      }

      const requestId = crypto
        .createHash('sha256')
        .update('capture:' + orderId)
        .digest('hex')
        .slice(0, 32);

      const captureResponse = await fetch(
        orderUrl + '/capture',
        {
          method: 'POST',
          headers: {
            ...headers,
            'PayPal-Request-Id': requestId,
            Prefer: 'return=representation'
          },
          body: '{}'
        }
      );

      if (!captureResponse.ok) {
        const retryResponse = await fetch(
          orderUrl,
          { headers }
        );

        if (!retryResponse.ok) {
          throw new Error('PayPal capture failed');
        }

        order = await retryResponse.json();
      } else {
        order = await captureResponse.json();
      }
    }

    const captures =
      order.purchase_units?.[0]?.payments?.captures || [];

    const capture = captures[0];

    if (
      order.id !== orderId ||
      order.status !== 'COMPLETED' ||
      captures.length !== 1 ||
      !capture?.id ||
      capture.status !== 'COMPLETED' ||
      capture.amount?.currency_code !== 'USD' ||
      capture.amount?.value !== (total / 100).toFixed(2)
    ) {
      return res.status(409).json({
        error: 'Payment not completed'
      });
    }

    return res.status(200).json({
      success: true,
      status: 'COMPLETED',
      order_id: orderId,
      capture_id: capture.id,
      vote_status: 'pending_webhook'
    });

  } catch (error) {
    console.error(
      'PayPal capture error:',
      error.message
    );

    return res.status(500).json({
      error: 'PayPal capture connection error'
    });
  }
};
