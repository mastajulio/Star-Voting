const crypto = require('crypto');

module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = req.headers['stripe-signature'];

  if (!secret) {
    return res.status(500).json({
      error: 'Webhook secret missing'
    });
  }

  if (!signature) {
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

    if (!timestamp || !/^\d+$/.test(timestamp) ||
        Math.abs(Date.now() / 1000 -
        Number(timestamp)) > 300) {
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

    if (event.livemode !== false) {
      return res.status(400).json({
        error: 'Test mode only'
      });
    }

    console.log('Stripe test event:', event.type);

    return res.status(200).json({
      received: true,
      test_only: true
    });

  } catch (error) {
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
