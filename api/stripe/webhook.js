const crypto = require('crypto');

module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const svUrl = process.env.SUPABASE_URL;
  const svKey = process.env.SUPABASE_SECRET_KEY;
  const signature = req.headers['stripe-signature'];

  if (!secret || !svUrl || !svKey) {
    return res.status(500).json({
      error: 'Server configuration missing'
    });
  }

  if (typeof signature !== 'string') {
    return res.status(400).json({
      error: 'Missing signature'
    });
  }

  try {
    const chunks = [];

    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }

    const raw = Buffer.concat(chunks);
    const parts = signature.split(',');

    const timestamp = parts.find(
      p => p.startsWith('t=')
    )?.slice(2);

    const signatures = parts.filter(
      p => p.startsWith('v1=')
    ).map(p => p.slice(3));

    if (
      !timestamp ||
      !/^\d+$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 -
        Number(timestamp)) > 300
    ) {
      return res.status(400).json({
        error: 'Invalid timestamp'
      });
    }

    const expected = crypto
      .createHmac('sha256', secret)
      .update(timestamp + '.')
      .update(raw)
      .digest();

    const valid = signatures.some(value => {
      if (!/^[a-f0-9]{64}$/i.test(value)) {
        return false;
      }

      return crypto.timingSafeEqual(
        expected,
        Buffer.from(value, 'hex')
      );
    });

    if (!valid) {
      return res.status(400).json({
        error: 'Invalid signature'
      });
    }

    const event = JSON.parse(raw.toString());

    if (event.livemode !== true) {
      return res.status(400).json({
        error: 'Live mode only'
      });
    }

    if (
      event.type !== 'checkout.session.completed' &&
      event.type !== 'checkout.session.async_payment_succeeded'
    ) {
      return res.status(200).json({
        received: true,
        ignored: true
      });
    }

    const session = event.data.object;
    const metadata = session.metadata || {};

    if (
      session.payment_status !== 'paid' ||
      session.mode !== 'payment'
    ) {
      return res.status(200).json({
        received: true,
        ignored: true
      });
    }

    if (metadata.integration !== 'star-voting-live') {
      console.error('Invalid integration metadata');

      return res.status(400).json({
        error: 'Invalid integration metadata'
      });
    }

    const candidateId = metadata.candidate_id;
    const contestId = metadata.contest_id;
    const quantity = Number(metadata.quantity);
    const unitAmount = Number(metadata.unit_amount);
    const total = session.amount_total;

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
      !uuid.test(candidateId || '') ||
      !uuid.test(contestId || '') ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 10000 ||
      !Number.isSafeInteger(unitAmount) ||
      unitAmount < 1 ||
      !Number.isSafeInteger(total) ||
      total < 50 ||
      total !== quantity * unitAmount ||
      session.currency !== 'usd' ||
      typeof session.id !== 'string' ||
      !session.id.startsWith('cs_live_')
    ) {
      return res.status(400).json({
        error: 'Invalid payment metadata'
      });
    }

    const vote = {
      id: crypto.randomUUID(),
      candidate_id: candidateId,
      quantity: quantity,
      amount: total / 100,
      currency: 'usd',
      payment_provider: 'stripe',
      payment_reference: session.id,
      payment_status: 'paid',
      created_at: new Date().toISOString()
    };

    const url = svUrl.replace(/\/$/, '') +
      '/rest/v1/votes' +
      '?on_conflict=payment_provider,payment_reference';

    const headers = {
      apikey: svKey,
      'Content-Type': 'application/json',
      Prefer: 'resolution=ignore-duplicates,return=minimal'
    };

    if (svKey.startsWith('eyJ')) {
      headers.Authorization = 'Bearer ' + svKey;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify(vote)
    });

    if (!response.ok) {
      console.error(
        'Supabase vote error:',
        response.status,
        await response.text()
      );

      return res.status(500).json({
        error: 'Vote registration failed'
      });
    }

    console.log('Stripe live vote processed');

    return res.status(200).json({
      received: true,
      processed: true,
      livemode: true,
      test_only: false
    });

  } catch (error) {
    console.error('Webhook error:', error.message);

    return res.status(500).json({
      error: 'Webhook processing error'
    });
  }
};

module.exports.config = {
  api: {
    bodyParser: false
  }
};
