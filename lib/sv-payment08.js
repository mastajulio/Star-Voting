// STAR VOTING 08 — shared server-side functions. Never include in public HTML.
const crypto = require('crypto');
const WT = 'ecbee923-384b-44fd-bd20-85562e3f37d3';
const SITE_STRIPE = 'https://star-voting-two.vercel.app';
const SITE_PAYPAL = 'https://www.starvoting-arena.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PPID = /^[A-Z0-9]{10,36}$/;
const CSID = /^cs_live_[A-Za-z0-9]+$/;
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function assert(ok, message, status = 400) { if (!ok) throw new HttpError(status, message); }
function env(name) { const v=process.env[name]; assert(v, 'Server configuration missing',503); return v; }
function body(req) {
  try { return typeof req.body==='string' ? JSON.parse(req.body) : req.body || {}; }
  catch { throw new HttpError(400,'Invalid JSON'); }
}
function err(res,error,scope,field='error') {
  console.error(scope, error.message);
  return res.status(error.status || 500).json({[field]:error.status ? error.message : 'Payment connection error'});
}
function dbHeaders() {
  const key=env('SUPABASE_SECRET_KEY');
  return {apikey:key,'Content-Type':'application/json',...(key.startsWith('eyJ') ? {Authorization:'Bearer '+key} : {})};
}
function dbUrl(path) { return env('SUPABASE_URL').replace(/\/$/,'')+'/rest/v1/'+path; }
async function request(url, opts={}, label='Upstream') {
  const response=await fetch(url,{...opts,signal:AbortSignal.timeout(9000)});
  let data;
  try { data=await response.json(); } catch { data=null; }
  if (!response.ok) {
    console.error(label, response.status, data?.code || data?.error?.code || data?.name || '');
    const e=new Error(label+' failed ('+response.status+')');
    e.upstreamStatus=response.status; e.upstreamData=data; throw e;
  }
  return data;
}
async function rpc(name, args={}) {
  return request(dbUrl('rpc/'+name),{method:'POST',headers:dbHeaders(),body:JSON.stringify(args)},'Supabase '+name);
}
async function lookup(candidateId, quantity, provider) {
  assert(typeof candidateId==='string' && UUID.test(candidateId) && Number.isSafeInteger(quantity) && quantity>=1 && quantity<=10000,
    'Invalid candidate or quantity');
  const headers=dbHeaders();
  const candidates=await request(dbUrl('candidates?select=id,name,contest_id&id=eq.'+candidateId+'&approved=eq.true'),{headers},'Candidate lookup');
  const candidate=candidates?.[0];
  assert(candidate && UUID.test(candidate.contest_id),'Candidate unavailable',404);
  if (candidate.contest_id.toLowerCase()===WT) {
    const order=await rpc('sv_wt_reserve08',{p_candidate_id:candidateId,p_quantity:quantity,p_provider:provider});
    assert(order?.allow===true,'Voting closed or candidate unavailable',409);
    return {candidate,contest:{id:WT,currency:'usd'},quantity,unitAmount:order.unit_amount,total:quantity*order.unit_amount,order};
  }
  const contests=await request(dbUrl('contests?select=id,vote_price,currency&id=eq.'+candidate.contest_id+'&active=eq.true'),{headers},'Contest lookup');
  const contest=contests?.[0];
  assert(contest,'Contest unavailable');
  const price=String(contest.vote_price);
  assert(String(contest.currency).toLowerCase()==='usd' && /^\d+(\.\d{1,2}0*)?$/.test(price),'Invalid price or currency');
  const unitAmount=Math.round(Number(price)*100),total=quantity*unitAmount;
  assert(validAmounts(quantity,unitAmount,total),'Invalid payment amount');
  return {candidate,contest,quantity,unitAmount,total,order:null};
}
function validAmounts(quantity,unitAmount,total) {
  return Number.isSafeInteger(quantity)&&quantity>=1&&quantity<=10000&&Number.isSafeInteger(unitAmount)&&unitAmount>=1&&
    Number.isSafeInteger(total)&&total>=50&&total<=99999999&&total===quantity*unitAmount;
}
function money(cents) { return (cents/100).toFixed(2); }
async function getOrder(id,provider,providerId) {
  assert(typeof id==='string'&&UUID.test(id),'Invalid order reference');
  const o=await rpc('sv_wt_order08',{p_id:id});
  assert(o && o.provider===provider && o.provider_order_id===providerId && o.contest_id===WT &&
    validAmounts(o.quantity,o.unit_amount,o.quantity*o.unit_amount),'Payment journal mismatch',409);
  return o;
}
async function bind(o,providerId) {
  if (o) {
    const result=await rpc('sv_wt_bind08',{p_id:o.id,p_provider_order_id:providerId});
    assert(result?.allow===true,'Voting closed before payment creation',409);
  }
}
async function legacyVote({candidateId,contestId,quantity,unitAmount,total,provider,reference}) {
  assert(UUID.test(candidateId||'')&&UUID.test(contestId||'')&&validAmounts(quantity,unitAmount,total),'Invalid payment metadata');
  const candidates=await request(dbUrl('candidates?select=id&id=eq.'+candidateId+'&contest_id=eq.'+contestId),{headers:dbHeaders()},'Candidate lookup');
  assert(candidates?.length===1,'Candidate unavailable',409);
  const vote={id:crypto.randomUUID(),candidate_id:candidateId,quantity,amount:total/100,currency:'usd',
    payment_provider:provider,payment_reference:reference,payment_status:'paid',created_at:new Date().toISOString()};
  const response=await fetch(dbUrl('votes?on_conflict=payment_provider,payment_reference'),{
    method:'POST',headers:{...dbHeaders(),Prefer:'resolution=ignore-duplicates,return=minimal'},body:JSON.stringify(vote),signal:AbortSignal.timeout(9000)});
  if (!response.ok) throw new Error('Vote registration failed ('+response.status+')');
}
function stripeKey() { const k=env('STRIPE_SECRET_KEY'); assert(/^(sk|rk)_live_/.test(k),'Stripe live key required',503); return k; }
async function stripe(path,method='GET',params=null,idempotency=null) {
  return request('https://api.stripe.com/v1/'+path,{
    method,headers:{Authorization:'Bearer '+stripeKey(),'Stripe-Version':'2026-11-18.endive',
      ...(params?{'Content-Type':'application/x-www-form-urlencoded'}:{}),...(idempotency?{'Idempotency-Key':idempotency}:{})},
    ...(params?{body:params}:{})
  },'Stripe');
}
async function stripeSession(id) {
  assert(CSID.test(id||''),'Invalid Stripe session');
  return stripe('checkout/sessions/'+id+'?expand%5B%5D=payment_intent.latest_charge');
}
async function createStripe(x) {
  const {candidate,contest,quantity,unitAmount,order}=x;
  const params=new URLSearchParams({
    mode:'payment','line_items[0][price_data][currency]':'usd',
    'line_items[0][price_data][product_data][name]':'STAR VOTING - '+candidate.name,
    'line_items[0][price_data][unit_amount]':String(unitAmount),'line_items[0][quantity]':String(quantity),
    'metadata[candidate_id]':candidate.id,'metadata[contest_id]':contest.id,
    'metadata[quantity]':String(quantity),'metadata[unit_amount]':String(unitAmount),
    'metadata[integration]':order?'star-voting-wt-08':'star-voting-live',
    success_url:SITE_STRIPE+'/?payment=success',cancel_url:SITE_STRIPE+'/?payment=cancel'
  });
  if (order) {
    params.set('metadata[order_id]',order.id);
    params.set('metadata[vote_phase]',order.vote_phase);
    if (order.tie_break_id) params.set('metadata[tie_break_id]',order.tie_break_id);
    params.set('payment_intent_data[metadata][order_id]',order.id);
    // Immediate card payment; Stripe's minimum expires_at is 30 minutes.
    // The closing worker explicitly expires these sessions (including 10-minute duels).
    params.set('payment_method_types[0]','card');
    params.set('payment_intent_data[capture_method]','automatic');
  }
  const session=await stripe('checkout/sessions','POST',params,order?'sv08-create-'+order.id:null);
  assert(CSID.test(session?.id||'') && session?.url,'Stripe checkout error',502);
  await bind(order,session.id);
  return {url:session.url};
}
async function paypalToken() {
  return (await request('https://api-m.paypal.com/v1/oauth2/token',{method:'POST',headers:{
    Authorization:'Basic '+Buffer.from(env('PAYPAL_CLIENT_ID')+':'+env('PAYPAL_CLIENT_SECRET')).toString('base64'),
    'Content-Type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials'},'PayPal authentication')).access_token;
}
async function pp(path,token,method='GET',data=null,requestId=null) {
  assert(token,'PayPal authentication failed',503);
  return request('https://api-m.paypal.com/'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',
    ...(requestId?{'PayPal-Request-Id':requestId,Prefer:'return=representation'}:{})},...(data!==null?{body:JSON.stringify(data)}:{})},'PayPal');
}
async function createPayPal(x) {
  const {candidate,contest,quantity,unitAmount,total,order}=x;
  const token=await paypalToken();
  const metadata=order?'sv-wt-08:'+order.id:['sv-live',candidate.id,contest.id,quantity,unitAmount].join(':');
  const result=await pp('v2/checkout/orders',token,'POST',{
    intent:'CAPTURE',purchase_units:[{custom_id:metadata,description:'STAR VOTING - '+quantity+' votes',
      amount:{currency_code:'USD',value:money(total)}}],
    payment_source:{paypal:{experience_context:{brand_name:'STAR VOTING',shipping_preference:'NO_SHIPPING',user_action:'PAY_NOW',
      return_url:SITE_PAYPAL+'/?payment=paypal-return',cancel_url:SITE_PAYPAL+'/?payment=cancel'}}}
  },order?order.id:crypto.randomUUID());
  assert(PPID.test(result?.id||''),'PayPal order creation failed',502);
  const link=result.links?.find(x=>x.rel==='approve'||x.rel==='payer-action');
  assert(link,'PayPal approval link missing',502);
  const target=new URL(link.href);
  assert(target.protocol==='https:'&&target.hostname==='www.paypal.com','Invalid PayPal approval URL',502);
  await bind(order,result.id);
  return {id:result.id,url:target.href};
}
function paypalUnit(order,id) {
  assert(order?.id===id&&order.intent==='CAPTURE'&&order.purchase_units?.length===1,'Invalid PayPal order');
  return order.purchase_units[0];
}
async function paypalMetadata(order,id,token) {
  const unit=paypalUnit(order,id), m=String(unit.custom_id||'').split(':');
  if (m[0]==='sv-wt-08'&&m.length===2) {
    const o=await getOrder(m[1],'paypal',id), total=o.quantity*o.unit_amount;
    assert(unit.amount?.currency_code==='USD'&&unit.amount?.value===money(total),'PayPal order amount mismatch');
    return {o,unit,total};
  }
  const candidateId=m[1],contestId=m[2],quantity=Number(m[3]),unitAmount=Number(m[4]),total=quantity*unitAmount;
  assert(m.length===5&&m[0]==='sv-live'&&UUID.test(candidateId||'')&&UUID.test(contestId||'')&&
    validAmounts(quantity,unitAmount,total)&&unit.amount?.currency_code==='USD'&&unit.amount?.value===money(total),'Invalid payment metadata');
  return {o:null,unit,total,candidateId,contestId,quantity,unitAmount};
}
async function markPaid(o,reference,financialRef,paidAt,evidence) {
  return rpc('sv_wt_paid08',{p_id:o.id,p_provider_order_id:o.provider_order_id,p_reference:reference,
    p_financial_ref:financialRef,p_paid_at:paidAt,p_evidence:evidence});
}
function stripeEventMatches(event,session) {
  return event?.livemode===true && typeof event.id==='string' && /^evt_[A-Za-z0-9]+$/.test(event.id) && ['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event.type)
    && Number.isSafeInteger(event.created) && event.data?.object?.id===session.id
    && event.data.object.payment_status==='paid' && event.data.object.mode==='payment';
}
async function stripeConfirmedEvent(session,o) {
  // Recover a missed webhook through Stripe's own event log. Never substitute
  // the time the authorization/charge was first created for payment confirmation.
  for(const type of ['checkout.session.completed','checkout.session.async_payment_succeeded']) {
    const q=new URLSearchParams({type,limit:'100','created[gte]':String(Math.floor(Date.parse(o.created_at)/1000)-5)});
    for(let page=0;page<10;page++) {
      const batch=await stripe('events?'+q.toString());
      const events=batch?.data||[];
      const found=events.find(e=>stripeEventMatches(e,session));
      if(found)return found;
      if(!batch?.has_more||!events.length)break;
      q.set('starting_after',events[events.length-1].id);
    }
  }
  throw new HttpError(503,'Stripe payment confirmation event unavailable; reconciliation required');
}
async function stripePaid(session, expected=null, confirmedEvent=null) {
  assert(session?.livemode===true&&session.mode==='payment'&&CSID.test(session.id||'')&&session.payment_status==='paid',
    'Stripe payment not completed',409);
  const m=session.metadata||{},q=Number(m.quantity),u=Number(m.unit_amount),total=session.amount_total;
  assert(session.currency==='usd'&&UUID.test(m.candidate_id||'')&&UUID.test(m.contest_id||'')&&validAmounts(q,u,total),'Invalid Stripe metadata');
  if (m.integration==='star-voting-live' && !expected) {
    await legacyVote({candidateId:m.candidate_id,contestId:m.contest_id,quantity:q,unitAmount:u,total,provider:'stripe',reference:session.id});
    return {state:'paid'};
  }
  assert(m.integration==='star-voting-wt-08','Invalid Stripe integration');
  const o=expected||await getOrder(m.order_id,'stripe',session.id);
  assert(o.id===m.order_id&&o.provider_order_id===session.id&&o.candidate_id===m.candidate_id&&o.contest_id===m.contest_id&&
    o.quantity===q&&o.unit_amount===u&&o.vote_phase===m.vote_phase&&(o.tie_break_id||null)===(m.tie_break_id||null),'Stripe journal mismatch');
  const pi=session.payment_intent,ch=pi?.latest_charge;
  assert(pi?.status==='succeeded'&&pi?.amount_received===total&&pi?.currency==='usd'&&ch?.object==='charge'&&
    ch.paid===true&&ch.captured===true&&ch.amount===total&&ch.amount_captured===total&&ch.currency==='usd'&&
    ch.payment_method_details?.type==='card'&&Number.isSafeInteger(ch.created)&&typeof ch.id==='string','Stripe captured charge not verified',409);
  // A refund made independently of this workflow requires manual reconciliation.
  assert(['paid','refund_required','refunded','review'].includes(o.state) || ch.amount_refunded===0,
    'Previously refunded Stripe payment requires reconciliation',409);
  const confirmation=stripeEventMatches(confirmedEvent,session)?confirmedEvent:await stripeConfirmedEvent(session,o);
  const result=await markPaid(o,session.id,ch.id,new Date(confirmation.created*1000).toISOString(),confirmation.id);
  if (result.state==='refund_required') return refundStripe({...o,financial_ref:ch.id});
  return result;
}
async function paypalPaid(order,id,token,expectedCaptureId=null,verifiedMetadata=null) {
  const x=verifiedMetadata||await paypalMetadata(order,id,token), captures=x.unit.payments?.captures||[];
  const cap=captures[0];
  if(x.o && ['paid','refunded'].includes(x.o.state) && x.o.payment_reference &&
    (!expectedCaptureId || expectedCaptureId===x.o.payment_reference)) {
    return {state:x.o.state,captureId:x.o.payment_reference};
  }
  assert(order.status==='COMPLETED'&&captures.length===1&&PPID.test(cap?.id||'')&&(!expectedCaptureId||cap.id===expectedCaptureId)&&
    cap.status==='COMPLETED'&&cap.amount?.currency_code==='USD'&&cap.amount?.value===money(x.total),'PayPal capture not completed',409);
  if (!x.o) {
    await legacyVote({...x,provider:'paypal',reference:cap.id});
    return {state:'paid',captureId:cap.id};
  }
  const verified=await pp('v2/payments/captures/'+cap.id,token);
  assert(verified.id===cap.id&&verified.status==='COMPLETED'&&verified.amount?.currency_code==='USD'&&
    verified.amount?.value===money(x.total),'PayPal capture verification failed',409);
  const created=Date.parse(verified.create_time), updated=Date.parse(verified.update_time);
  assert(Number.isFinite(created)&&Number.isFinite(updated)&&updated>=created,'PayPal capture time unavailable',409);
  const time=updated;
  const result=await markPaid(x.o,cap.id,cap.id,new Date(time).toISOString(),cap.id);
  if (result.state==='refund_required') return {...await refundPayPal({...x.o,financial_ref:cap.id},token),captureId:cap.id};
  return {...result,captureId:cap.id};
}
async function refundStripe(o) {
  const fresh=await getOrder(o.id,'stripe',o.provider_order_id);
  if (fresh.state==='refunded') return {state:'refunded'};
  assert(fresh.state==='refund_required'&&fresh.financial_ref,'Stripe refund not authorized',409);
  const r=fresh.refund_reference
    ? await stripe('refunds/'+encodeURIComponent(fresh.refund_reference))
    : await stripe('refunds','POST',new URLSearchParams({charge:fresh.financial_ref,
      amount:String(fresh.quantity*fresh.unit_amount),'metadata[order_id]':fresh.id}), 'sv08-refund-'+fresh.id);
  assert(r?.id&&r.charge===fresh.financial_ref&&r.amount===fresh.quantity*fresh.unit_amount&&r.currency==='usd','Stripe refund mismatch',409);
  return rpc('sv_wt_refund08',{p_id:o.id,p_refund_id:r.id,p_completed:r.status==='succeeded'});
}
async function refundPayPal(o,token) {
  const fresh=await getOrder(o.id,'paypal',o.provider_order_id);
  if(fresh.state==='refunded') return {state:'refunded'};
  assert(fresh.state==='refund_required'&&fresh.financial_ref,'PayPal refund not authorized',409);
  const reqId=crypto.createHash('sha256').update('sv08-refund:'+fresh.id).digest('hex').slice(0,32);
  const r=fresh.refund_reference
    ? await pp('v2/payments/refunds/'+encodeURIComponent(fresh.refund_reference),token)
    : await pp('v2/payments/captures/'+encodeURIComponent(fresh.financial_ref)+'/refund',token,'POST',
      {amount:{currency_code:'USD',value:money(fresh.quantity*fresh.unit_amount)}},reqId);
  assert(r?.id&&r.amount?.currency_code==='USD'&&r.amount?.value===money(fresh.quantity*fresh.unit_amount),'PayPal refund mismatch',409);
  return rpc('sv_wt_refund08',{p_id:o.id,p_refund_id:r.id,p_completed:r.status==='COMPLETED'});
}
async function rawBody(req) {
  const chunks=[];let size=0;
  for await(const chunk of req) { const b=Buffer.from(chunk);size+=b.length;assert(size<=1024*1024,'Webhook body too large',413);chunks.push(b); }
  return Buffer.concat(chunks);
}
function stripeEvent(raw,signature) {
  assert(typeof signature==='string','Missing signature');
  const parts=signature.split(',').map(p=>p.trim());
  const timestamp=parts.find(p=>p.startsWith('t='))?.slice(2);
  assert(/^\d+$/.test(timestamp||'')&&Math.abs(Date.now()/1000-Number(timestamp))<=300,'Invalid timestamp');
  const expected=crypto.createHmac('sha256',env('STRIPE_WEBHOOK_SECRET')).update(timestamp+'.').update(raw).digest();
  const valid=parts.filter(p=>p.startsWith('v1=')).map(p=>p.slice(3)).some(v=>/^[a-f0-9]{64}$/i.test(v)&&crypto.timingSafeEqual(expected,Buffer.from(v,'hex')));
  assert(valid,'Invalid signature');
  const event=JSON.parse(raw.toString());
  assert(event.livemode===true,'Live mode only');return event;
}
async function paypalEvent(raw,headers,token) {
  const event=JSON.parse(raw.toString());
  const verification={auth_algo:headers['paypal-auth-algo'],cert_url:headers['paypal-cert-url'],
    transmission_id:headers['paypal-transmission-id'],transmission_sig:headers['paypal-transmission-sig'],
    transmission_time:headers['paypal-transmission-time'],webhook_id:env('PAYPAL_WEBHOOK_ID'),webhook_event:event};
  assert(Object.values(verification).every(Boolean),'Missing PayPal signature headers');
  const result=await pp('v1/notifications/verify-webhook-signature',token,'POST',verification);
  assert(result?.verification_status==='SUCCESS','Invalid PayPal webhook signature');
  return event;
}
async function capturePayPal(id) {
  assert(typeof id==='string'&&PPID.test(id),'Invalid PayPal order ID');
  const token=await paypalToken(), path='v2/checkout/orders/'+id;
  let order=await pp(path,token), x=await paypalMetadata(order,id,token);
  if (order.status!=='COMPLETED') {
    assert(x.o || x.contestId.toLowerCase()!==WT,'Old World Talent order; voting closed',409);
    assert(order.status==='APPROVED','PayPal order not approved',409);
    if (x.o) {
      const gate=await rpc('sv_wt_capture08',{p_id:x.o.id,p_provider_order_id:id});
      assert(gate?.allow===true,'Voting closed; payment not captured',409);
    }
    const requestId=crypto.createHash('sha256').update('capture:'+id).digest('hex').slice(0,32);
    try { order=await pp(path+'/capture',token,'POST',{},requestId); }
    catch (e) {
      order=await pp(path,token);
      const issues=e.upstreamData?.details||[];
      if(x.o && e.upstreamStatus===422 && issues.some(d=>d.issue==='INSTRUMENT_DECLINED') &&
         order.status==='APPROVED' && !(order.purchase_units?.[0]?.payments?.captures||[]).length) {
        await rpc('sv_wt_declined08',{p_id:x.o.id,p_provider_order_id:id});
      }
    }
    x=await paypalMetadata(order,id,token);
  }
  const captures=x.unit.payments?.captures||[];
  assert(order.status==='COMPLETED'&&captures.length===1&&PPID.test(captures[0]?.id||'')&&captures[0].status==='COMPLETED'&&
    captures[0].amount?.currency_code==='USD'&&captures[0].amount?.value===money(x.total),'Payment not completed',409);
  // Existing contests retain the existing webhook path. WT credits atomically now,
  // and the webhook may safely perform the same operation again.
  const result=x.o?await paypalPaid(order,id,token,null,x):{state:'pending_webhook',captureId:captures[0].id};
  return {success:result.state==='paid'||result.state==='pending_webhook',
    status:'COMPLETED',order_id:id,capture_id:result.captureId,vote_status:result.state};
}
async function markUnpaid(o,reason) {
  return rpc('sv_wt_unpaid08',{p_id:o.id,p_provider_order_id:o.provider_order_id,p_reason:reason});
}
async function reconcileOrder(o,token) {
  if (o.state==='refund_required') return o.provider==='stripe'?refundStripe(o):refundPayPal(o,token);
  if (!o.provider_order_id) return markUnpaid(o,'unbound');
  if (o.provider==='stripe') {
    let session=await stripeSession(o.provider_order_id);
    if (session.status==='open') {
      try { await stripe('checkout/sessions/'+session.id+'/expire','POST',new URLSearchParams(), 'sv08-expire-'+o.id); }
      catch(e) { console.warn('Stripe expiry needs verification',e.message); }
      session=await stripeSession(o.provider_order_id);
    }
    if(session.payment_status==='paid') return stripePaid(session,o);
    if(session.status==='expired'&&session.payment_status==='unpaid'&&
      (!session.payment_intent||['canceled','requires_payment_method'].includes(session.payment_intent.status)))
      return markUnpaid(o,'stripe_expired');
    return {state:'waiting_provider'};
  }
  const order=await pp('v2/checkout/orders/'+o.provider_order_id,token);
  const x=await paypalMetadata(order,o.provider_order_id,token);
  assert(x.o?.id===o.id,'PayPal journal mismatch',409);
  const caps=x.unit.payments?.captures||[];
  if(order.status==='COMPLETED'&&caps.length===1&&caps[0].status==='COMPLETED')
    return paypalPaid(order,o.provider_order_id,token,null,x);
  if(order.status==='VOIDED'&&caps.length===0) return markUnpaid(o,'paypal_voided');
  if(caps.length===0&&['CREATED','SAVED','APPROVED','PAYER_ACTION_REQUIRED'].includes(order.status)&&o.state==='open')
    return markUnpaid(o,'paypal_not_captured');
  // A timed-out capture is not assumed to have failed. Leave it unresolved.
  return {state:'waiting_provider'};
}
function authorizedWorker(req) {
  const expected=Buffer.from('Bearer '+env('WT_RECONCILE_SECRET')),actual=Buffer.from(String(req.headers.authorization||''));
  return expected.length===actual.length&&crypto.timingSafeEqual(expected,actual);
}
module.exports={WT,UUID,PPID,CSID,HttpError,assert,env,body,err,rpc,lookup,validAmounts,createStripe,createPayPal,
  stripeKey,stripeSession,stripePaid,paypalToken,pp,paypalPaid,paypalMetadata,rawBody,stripeEvent,paypalEvent,capturePayPal,
  reconcileOrder,authorizedWorker};
