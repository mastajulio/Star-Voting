module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      message: 'Method not allowed'
    });
  }

  const key = process.env.STRIPE_SECRET_KEY;

  if (!key || !/^(sk|rk)_test_/.test(key)) {
    return res.status(503).json({
      message: 'Stripe test key required'
    });
  }

  try {
    const params = new URLSearchParams({
      'mode': 'payment',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][product_data][name]': 'STAR VOTING - TEST',
      'line_items[0][price_data][unit_amount]': '100',
      'line_items[0][quantity]': '1',
      'success_url': 'https://star-voting-two.vercel.app/?payment=success',
      'cancel_url': 'https://star-voting-two.vercel.app/?payment=cancel',
      'integration_identifier': 'star-voting-test-kxmrpqaz'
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
    return res.status(500).json({
      message: 'Payment connection error'
    });
  }
};
