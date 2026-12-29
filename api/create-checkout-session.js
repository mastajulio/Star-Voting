const p=require('../lib/sv-payment08');
module.exports=async function(req,res){
  if(req.method!=='POST') return res.status(405).json({message:'Method not allowed'});
  try {
    p.stripeKey();
    const b=p.body(req);
    const x=await p.lookup(b.candidate_id,Number(b.quantity),'stripe');
    return res.status(200).json(await p.createStripe(x));
  } catch(e){ return p.err(res,e,'Checkout error','message'); }
};

