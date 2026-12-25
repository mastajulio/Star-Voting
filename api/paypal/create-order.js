const crypto = require('crypto');

module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
  const svUrl = process.env.SUPABASE_URL;
  const svKey = process.env.SUPABASE_SECRET_KEY;

  const paypal = 'https://api-m.sandbox.paypal.com';
  const site = 'https://star-voting-two.vercel.app';

  if (!clientId || !clientSecret || !svUrl || !svKey) {
    return res.status(503).json({
      error: 'Server configuration missing'
    });
  }

  try {
    const body = typeof req.body === 'string'
      ? JSON.parse(req.body)
      : req.body || {};

    const candidateId = body.candidate_id;
    const quantity = Number(body.quantity);

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
      typeof candidateId !== 'string' ||
      !uuid.test(candidateId) ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 10000
    ) {
      return res.status(400).json({
        error: 'Invalid candidate or quantity'
      });
    }

    const headers = { apikey: svKey };

    if (svKey.startsWith('eyJ')) {
      headers.Authorization = 'Bearer ' + svKey;
    }

    const db = svUrl.replace(/\/$/, '');

    const candidateResponse = await fetch(
      db + '/rest/v1/candidates?select=id,name,contest_id' +
      '&id=eq.' + candidateId +
      '&approved=eq.true',
      { headers }
    );

    if (!candidateResponse.ok) {
      throw new Error('Candidate lookup failed');
    }

    const candidates = await candidateResponse.json();
    const candidate = candidates[0];

    if (!candidate || !uuid.test(candidate.contest_id)) {
      return res.status(404).json({
        error: 'Candidate unavailable'
      });
    }

    const contestResponse = await fetch(
      db + '/rest/v1/contests?select=id,vote_price,currency' +
      '&id=eq.' + candidate.contest_id +
      '&active=eq.true',
      { headers }
    );

    if (!contestResponse.ok) {
      throw new Error('Contest lookup failed');
    }

    const contests = await contestResponse.json();
    const contest = contests[0];

    if (!contest) {
      return res.status(400).json({
        error: 'Contest unavailable'
      });
    }

    const price = String(contest.vote_price);

    if (
      String(contest.currency).toLowerCase() !== 'usd' ||
      !/^\d+(\.\d{1,2}0*)?$/.test(price)
    ) {
      return res.status(400).json({
        error: 'Invalid price or currency'
      });
    }

    const unitAmount = Math.round(Number(price) * 100);
    const total = unitAmount * quantity;

    if (
      !Number.isSafeInteger(unitAmount) ||
      !Number.isSafeInteger(total) ||
      unitAmount < 1 ||
      total < 50 ||
      total > 99999999
    ) {
      return res.status(400).json({
        error: 'Invalid payment amount'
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

    const metadata = [
      'sv-test',
      candidate.id,
      contest.id,
      quantity,
      unitAmount
    ].join(':');

    const orderResponse = await fetch(
      paypal + '/v2/checkout/orders',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token.access_token,
          'Content-Type': 'application/json',
          'PayPal-Request-Id': crypto.randomUUID()
        },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [{
            custom_id: metadata,
            description: 'STAR VOTING - ' + quantity + ' votes',
            amount: {
              currency_code: 'USD',
              value: (total / 100).toFixed(2)
            }
          }],
          payment_source: {
            paypal: {
              experience_context: {
                brand_name: 'STAR VOTING',
                shipping_preference: 'NO_SHIPPING',
                user_action: 'PAY_NOW',
                return_url: site + '/?payment=paypal-return',
                cancel_url: site + '/?payment=cancel'
              }
            }
          }
        })
      }
    );

    const order = await orderResponse.json();

    if (!orderResponse.ok || !order.id) {
      throw new Error('PayPal order creation failed');
    }

    const approval = order.links?.find(
      link => link.rel === 'approve' ||
              link.rel === 'payer-action'
    );

    if (!approval) {
      throw new Error('PayPal approval link missing');
    }

    const target = new URL(approval.href);

    if (
      target.protocol !== 'https:' ||
      target.hostname !== 'www.sandbox.paypal.com'
    ) {
      throw new Error('Invalid PayPal approval URL');
    }

    return res.status(200).json({
      id: order.id,
      url: target.href
    });

  } catch (error) {
    console.error('PayPal checkout error:', error.message);

    return res.status(500).json({
      error: 'PayPal payment connection error'
    });
  }
};
