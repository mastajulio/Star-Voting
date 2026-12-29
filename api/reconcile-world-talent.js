// Called by an authenticated scheduler, never directly by voters.
const p=require('../lib/sv-payment08');
module.exports=async function(req,res){
  if(!['GET','POST'].includes(req.method)) return res.status(405).json({error:'Method not allowed'});
  try {
    p.assert(p.authorizedWorker(req),'Unauthorized',401);
    p.stripeKey();
    // If PayPal is temporarily unavailable, still allow Stripe orders to settle,
    // but don't certify PayPal until the authentication is restored.
    let token=null;
    try {token=await p.paypalToken();} catch(e) {console.error('PayPal unavailable for reconciliation',e.message);}
    const queue=await p.rpc('sv_wt_reconcile_queue08',{p_limit:8});
    const results=await Promise.allSettled(queue.map(async o=>{
      try {
        if(o.provider==='paypal'&&!token)return {provider:o.provider,state:'waiting_provider'};
        const result=await p.reconcileOrder(o,token);
        return {provider:o.provider,state:result.state};
      } finally {await p.rpc('sv_wt_touch08',{p_id:o.id});}
    }));
    const pending=await p.rpc('sv_wt_pending_closures');
    const certifications=[];
    for(const b of pending){
      // SQL refuses certification while even one relevant journal row is unresolved.
      for(const provider of ['stripe','paypal']){
        if(provider==='paypal'&&!token)continue;
        const r=await p.rpc('sv_wt_confirm_closure',{p_closure_id:b.id,p_provider:provider,
          p_evidence:'08: commandes journalisées et vérifiées individuellement; garde transactionnelle; cutoff='+b.cutoff});
        certifications.push({provider,ok:r.ok===true,status:r.status||'verified'});
      }
    }
    const errors=results.filter(r=>r.status==='rejected').length;
    if(errors) console.error('Reconciliation errors:',errors);
    return res.status(200).json({ok:errors===0&&!!token,examined:queue.length,errors,certifications});
  }catch(e){return p.err(res,e,'Reconciliation error');}
};
