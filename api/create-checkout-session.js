module.exports = async function (req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      message: 'STAR VOTING API ready'
    });
  }

  return res.status(503).json({
    message: 'Payments not enabled yet'
  });
};