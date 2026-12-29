const p=require('../../lib/sv-payment08');
module.exports=async function(req,res){
  if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
  try{
    const raw=await p.rawBody(req);
    const token=await p.paypalToken();
    const event=await p.paypalEvent(raw,req.headers,token);
    if(event.event_type!=='PAYMENT.CAPTURE.COMPLETED') return res.status(200).json({received:true,ignored:true});
    const captureId=event.resource?.id,orderId=event.resource?.supplementary_data?.related_ids?.order_id;
    p.assert(p.PPID.test(captureId||'')&&p.PPID.test(orderId||''),'Invalid PayPal payment reference');
    const order=await p.pp('v2/checkout/orders/'+orderId,token);
    const meta=String(order.purchase_units?.[0]?.custom_id||'');
    if(!meta.startsWith('sv-live:')&&!meta.startsWith('sv-wt-08:'))
      return res.status(200).json({received:true,ignored:true});
    const result=await p.paypalPaid(order,orderId,token,captureId);
    return res.status(200).json({received:true,processed:result.state==='paid',vote_status:result.state,test_only:false});
  }catch(e){return p.err(res,e,'PayPal webhook error');}
};
module.exports.config={api:{bodyParser:false}};
