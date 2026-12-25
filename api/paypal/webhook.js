const crypto = require('crypto');

module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  const svUrl = process.env.SUPABASE_URL;
  const svKey = process.env.SUPABASE_SECRET_KEY;

  const paypal = 'https://api-m.sandbox.paypal.com';

  if (
    !clientId ||
    !clientSecret ||
    !webhookId ||
    !svUrl ||
    !svKey
  ) {
    return res.status(503).json({
      error: 'Server configuration missing'
    });
  }

  try {
    const chunks = [];

    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }

    const raw = Buffer.concat(chunks);
    const event = JSON.parse(raw.toString());

    const verification = {
      auth_algo: req.headers['paypal-auth-algo'],
      cert_url: req.headers['paypal-cert-url'],
      transmission_id:
        req.headers['paypal-transmission-id'],
      transmission_sig:
        req.headers['paypal-transmission-sig'],
      transmission_time:
        req.headers['paypal-transmission-time'],
      webhook_id: webhookId,
      webhook_event: event
    };

    if (
      Object.values(verification).some(
        value => !value
      )
    ) {
      return res.status(400).json({
        error: 'Missing PayPal signature headers'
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

    if (
      !tokenResponse.ok ||
      !token.access_token
    ) {
      throw new Error('PayPal authentication failed');
    }

    const paypalHeaders = {
      Authorization: 'Bearer ' + token.access_token,
      'Content-Type': 'application/json'
    };

    const verifyResponse = await fetch(
      paypal +
      '/v1/notifications/verify-webhook-signature',
      {
        method: 'POST',
        headers: paypalHeaders,
        body: JSON.stringify(verification)
      }
    );

    if (!verifyResponse.ok) {
      throw new Error('PayPal verification unavailable');
    }

    const verified = await verifyResponse.json();

    if (
      verified.verification_status !== 'SUCCESS'
    ) {
      return res.status(400).json({
        error: 'Invalid PayPal webhook signature'
      });
    }

    if (
      event.event_type !==
      'PAYMENT.CAPTURE.COMPLETED'
    ) {
      return res.status(200).json({
        received: true,
        ignored: true
      });
    }

    const resource = event.resource || {};
    const captureId = resource.id;

    const orderId =
      resource.supplementary_data
        ?.related_ids?.order_id;

    const validId = /^[A-Z0-9]{10,36}$/;

    if (
      typeof captureId !== 'string' ||
      !validId.test(captureId) ||
      typeof orderId !== 'string' ||
      !validId.test(orderId)
    ) {
      return res.status(400).json({
        error: 'Invalid PayPal payment reference'
      });
    }

    const orderResponse = await fetch(
      paypal + '/v2/checkout/orders/' + orderId,
      { headers: paypalHeaders }
    );

    if (!orderResponse.ok) {
      throw new Error('PayPal order lookup failed');
    }

    const order = await orderResponse.json();
    const units = order.purchase_units || [];

    if (
      order.id !== orderId ||
      order.intent !== 'CAPTURE' ||
      order.status !== 'COMPLETED' ||
      units.length !== 1
    ) {
      return res.status(409).json({
        error: 'PayPal order not completed'
      });
    }

    const unit = units[0];

    const captures =
      unit.payments?.captures || [];

    const capture = captures.find(
      item => item.id === captureId
    );

    if (
      captures.length !== 1 ||
      !capture ||
      capture.status !== 'COMPLETED'
    ) {
      return res.status(409).json({
        error: 'PayPal capture not completed'
      });
    }

    const metadata = String(
      unit.custom_id || ''
    ).split(':');

    if (metadata[0] !== 'sv-test') {
      return res.status(200).json({
        received: true,
        ignored: true
      });
    }

    const candidateId = metadata[1];
    const contestId = metadata[2];
    const quantity = Number(metadata[3]);
    const unitAmount = Number(metadata[4]);
    const total = quantity * unitAmount;

    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
      metadata.length !== 5 ||
      !uuid.test(candidateId || '') ||
      !uuid.test(contestId || '') ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 10000 ||
      !Number.isSafeInteger(unitAmount) ||
      unitAmount < 1 ||
      !Number.isSafeInteger(total) ||
      total < 50 ||
      total > 99999999 ||
      unit.amount?.currency_code !== 'USD' ||
      unit.amount?.value !== (total / 100).toFixed(2) ||
      capture.amount?.currency_code !== 'USD' ||
      capture.amount?.value !== (total / 100).toFixed(2)
    ) {
      return res.status(400).json({
        error: 'Invalid payment metadata'
      });
    }

    const db = svUrl.replace(/\/$/, '');

    const headers = {
      apikey: svKey,
      'Content-Type': 'application/json'
    };

    if (svKey.startsWith('eyJ')) {
      headers.Authorization = 'Bearer ' + svKey;
    }

    const candidateResponse = await fetch(
      db + '/rest/v1/candidates?select=id' +
      '&id=eq.' + candidateId +
      '&contest_id=eq.' + contestId,
      { headers }
    );

    if (!candidateResponse.ok) {
      throw new Error('Candidate lookup failed');
    }

    const candidates =
      await candidateResponse.json();

    if (candidates.length !== 1) {
      throw new Error('Candidate unavailable');
    }

    const vote = {
      id: crypto.randomUUID(),
      candidate_id: candidateId,
      quantity: quantity,
      amount: total / 100,
      currency: 'usd',
      payment_provider: 'paypal',
      payment_reference: captureId,
      payment_status: 'paid',
      created_at: new Date().toISOString()
    };

    const response = await fetch(
      db + '/rest/v1/votes' +
      '?on_conflict=payment_provider,payment_reference',
      {
        method: 'POST',
        headers: {
          ...headers,
          Prefer:
            'resolution=ignore-duplicates,return=minimal'
        },
        body: JSON.stringify(vote)
      }
    );

    if (!response.ok) {
      console.error(
        'Supabase PayPal vote error:',
        response.status
      );

      return res.status(500).json({
        error: 'Vote registration failed'
      });
    }

    console.log('PayPal test vote processed');

    return res.status(200).json({
      received: true,
      processed: true,
      test_only: true
    });

  } catch (error) {
    console.error(
      'PayPal webhook error:',
      error.message
    );

    return res.status(500).json({
      error: 'PayPal webhook processing error'
    });
  }
};

module.exports.config = {
  api: {
    bodyParser: false
  }
};
