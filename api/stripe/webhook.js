const p=require('../../lib/sv-payment08');
module.exports=async function(req,res){
  if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
  try {
    const event=p.stripeEvent(await p.rawBody(req),req.headers['stripe-signature']);
    if(!['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type))
      return res.status(200).json({received:true,ignored:true});
    const s=event.data?.object;
    if(s?.payment_status!=='paid'||s.mode!=='payment') return res.status(200).json({received:true,ignored:true});
    if(!['star-voting-live','star-voting-wt-08'].includes(s.metadata?.integration))
      return res.status(200).json({received:true,ignored:true});
    const session=s.metadata.integration==='star-voting-wt-08'?await p.stripeSession(s.id):s;
    const result=await p.stripePaid(session,null,event);
    return res.status(200).json({received:true,processed:result.state==='paid',vote_status:result.state,livemode:true,test_only:false});
  }catch(e){return p.err(res,e,'Stripe webhook error');}
};
module.exports.config={api:{bodyParser:false}};
