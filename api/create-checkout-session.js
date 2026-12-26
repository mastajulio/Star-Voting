
module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      message: 'Method not allowed'
    });
  }

  const key = process.env.STRIPE_SECRET_KEY;
  const svUrl = process.env.SUPABASE_URL;
  const svKey = process.env.SUPABASE_SECRET_KEY;

  if (!key || !/^(sk|rk)_live_/.test(key)) {
    return res.status(503).json({
      message: 'Stripe live key required'
    });
  }

  if (!svUrl || !svKey) {
    return res.status(503).json({
      message: 'Supabase configuration missing'
    });
  }

  try {
    const body = typeof req.body === 'string'
      ? JSON.parse(req.body)
      : req.body || {};

    const candidateId = body.candidate_id;
    const quantity = Number(body.quantity);

    if (
      typeof candidateId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateId) ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      quantity > 10000
    ) {
      return res.status(400).json({
        message: 'Invalid candidate or quantity'
      });
    }

    const headers = { apikey: svKey };

    const candidateResponse = await fetch(
      svUrl.replace(/\/$/, '') +
      '/rest/v1/candidates?select=id,name,contest_id' +
      '&id=eq.' + candidateId +
      '&approved=eq.true',
      { headers }
    );

    if (!candidateResponse.ok) {
      const details = await candidateResponse.text();

      console.error(
        'Supabase candidate error:',
        candidateResponse.status,
        details
      );

      throw new Error('Candidate lookup failed');
    }

    const candidates = await candidateResponse.json();
    const candidate = candidates[0];

    if (!candidate) {
      return res.status(404).json({
        message: 'Candidate unavailable'
      });
    }

    const contestResponse = await fetch(
      svUrl.replace(/\/$/, '') +
      '/rest/v1/contests?select=id,vote_price,currency' +
      '&id=eq.' + encodeURIComponent(candidate.contest_id) +
      '&active=eq.true',
      { headers }
    );

    if (!contestResponse.ok) {
      const details = await contestResponse.text();

      console.error(
        'Supabase contest error:',
        contestResponse.status,
        details
      );

      throw new Error('Contest lookup failed');
    }

    const contests = await contestResponse.json();
    const contest = contests[0];

    if (!contest) {
      return res.status(400).json({
        message: 'Contest unavailable'
      });
    }

    const currency = String(contest.currency).toLowerCase();
    const price = String(contest.vote_price);

    if (
      currency !== 'usd' ||
      !/^\d+(\.\d{1,2}0*)?$/.test(price)
    ) {
      return res.status(400).json({
        message: 'Invalid vote price or currency'
      });
    }

    const unitAmount = Math.round(Number(price) * 100);
    const total = unitAmount * quantity;

    if (
      !Number.isSafeInteger(total) ||
      unitAmount < 1 ||
      total < 50 ||
      total > 99999999
    ) {
      return res.status(400).json({
        message: 'Invalid payment amount'
      });
    }

    const params = new URLSearchParams({
      'mode': 'payment',

      'line_items[0][price_data][currency]':
        currency,

      'line_items[0][price_data][product_data][name]':
        'STAR VOTING - ' + candidate.name,

      'line_items[0][price_data][unit_amount]':
        String(unitAmount),

      'line_items[0][quantity]':
        String(quantity),

      'metadata[candidate_id]':
        candidate.id,

      'metadata[contest_id]':
        contest.id,

      'metadata[quantity]':
        String(quantity),

      'metadata[unit_amount]':
        String(unitAmount),

      'metadata[integration]':
        'star-voting-live',

      'success_url':
        'https://star-voting-two.vercel.app/?payment=success',

      'cancel_url':
        'https://star-voting-two.vercel.app/?payment=cancel'
    });

    const response = await fetch(
      'https://api.stripe.com/v1/checkout/sessions',
      {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + key,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Stripe-Version': '2026-11-18.endive'
        },
        body: params
      }
    );

    const session = await response.json();

    if (!response.ok || !session.url) {
      return res.status(502).json({
        message: 'Stripe checkout error'
      });
    }

    return res.status(200).json({
      url: session.url
    });

  } catch (error) {
    console.error('Checkout error:', error.message);

    return res.status(500).json({
      message: 'Payment connection error'
    });
  }
};
