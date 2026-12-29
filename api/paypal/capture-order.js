const p=require('../../lib/sv-payment08');
module.exports=async function(req,res){
  if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
  try{
    const result=await p.capturePayPal(p.body(req).order_id);
    return res.status(200).json(result);
  }catch(e){return p.err(res,e,'PayPal capture error');}
};
