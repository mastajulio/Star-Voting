const p=require('../../lib/sv-payment08');
module.exports=async function(req,res){
  if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
  try{
    p.env('PAYPAL_CLIENT_ID');p.env('PAYPAL_CLIENT_SECRET');
    const b=p.body(req);
    const x=await p.lookup(b.candidate_id,Number(b.quantity),'paypal');
    return res.status(200).json(await p.createPayPal(x));
  }catch(e){return p.err(res,e,'PayPal checkout error');}
};
