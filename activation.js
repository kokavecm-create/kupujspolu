'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {isTestLead}=require('./record-mode');
const {summarizeRefunds}=require('./refund-state');
const {activationMail,legalAttachments}=require('./activation-mail');
const VERSION = '30.11.2026 / aktivácia v6';
const DAY = 86400000;
// Calendar days in Europe/Bratislava, independent of server timezone and DST.
const localDayFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone:'Europe/Bratislava',year:'numeric',month:'2-digit',day:'2-digit'
});
function localCalendarDay(ms){
  if(!Number.isFinite(ms))return NaN;
  const parts=Object.fromEntries(localDayFormat.formatToParts(new Date(ms)).map(p=>[p.type,p.value]));
  return Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day));
}
function easterSunday(y){
  const a=y%19,b=Math.floor(y/100),c=y%100,d=Math.floor(b/4),e=b%4;
  const f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30;
  const i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451);
  const n=h+l-7*m+114;
  return Date.UTC(y,Math.floor(n/31)-1,n%31+1);
}
function protectedCalendarDay(day){
  const d=new Date(day),weekday=d.getUTCDay();
  if(weekday===0||weekday===6)return true;
  const md=(d.getUTCMonth()+1)*100+d.getUTCDate();
  // Conservative internal buffer: also skip statutory holidays that are working days.
  // Recheck the list when Slovak holiday legislation changes.
  if([101,106,501,508,705,829,901,915,1028,1101,1117,1224,1225,1226].includes(md))return true;
  const easter=easterSunday(d.getUTCFullYear());
  return day===easter-2*DAY||day===easter+DAY;
}
function withdrawalProtectionEndDay(paidAt){
  if(typeof paidAt!=='string'||!paidAt.trim())return NaN;
  let day=localCalendarDay(Date.parse(paidAt))+14*DAY;
  if(!Number.isFinite(day))return NaN;
  while(protectedCalendarDay(day))day+=DAY;
  return day;
}
function withdrawalProtectionElapsed(paidAt,now=Date.now()){
  const end=withdrawalProtectionEndDay(paidAt),today=localCalendarDay(now);
  return Number.isFinite(end)&&Number.isFinite(today)&&today>end;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (x, n=200) => String(x ?? '').trim().slice(0,n);
const fail = (status,message) => Object.assign(new Error(message),{status});
// Use only the attachment copied into the paid order, never a public storage URL.
async function buildAdminPaymentMail({supabase,SUPABASE_BUCKET,sanitizeFilename,EMAIL_FROM,ADMIN_EMAIL,m,g,l,o,baseUrl}) {
  let attachment, attachmentUnavailable=false;
  if(o.file_storage_path || o.file_original_name){
    try {
      if(!o.file_storage_path || !o.file_original_name)throw Error('Incomplete attachment metadata');
      const {data,error}=await supabase.storage.from(SUPABASE_BUCKET).download(o.file_storage_path);
      if(error||!data)throw Error('Storage download failed');
      const max=10*1024*1024;
      if(typeof data.size==='number' && (data.size<1||data.size>max))throw Error('Invalid attachment size');
      const buffer=Buffer.from(await data.arrayBuffer());
      if(!buffer.length||buffer.length>max)throw Error('Invalid attachment size');
      // Do not email unexpected executable/archive formats from old records.
      const filename=sanitizeFilename(o.file_original_name).slice(0,180);
      const ext=path.extname(filename).toLowerCase();
      const valid=(ext==='.pdf'&&buffer.subarray(0,5).toString()==='%PDF-')||(['.jpg','.jpeg'].includes(ext)&&buffer[0]===255&&buffer[1]===216&&buffer[2]===255)||(ext==='.png'&&buffer.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')));
      if(!valid)throw Error('Unsupported attachment format');
      attachment={filename,content:buffer.toString('base64')};
    } catch(e) {
      attachmentUnavailable=true;
      // The payment notification is more important than a failed attachment.
      console.warn('Activation admin attachment unavailable; check order in admin.');
    }
  }
  const payload={from:EMAIL_FROM,to:[ADMIN_EMAIL],subject:(m.test_mode?'[TEST] ':'')+'Prijatá platba – '+m.order_id,html:activationMail('admin',{m,g,l,o,baseUrl,attachmentUnavailable})};
  if(attachment)payload.attachments=[attachment];
  return payload;
}
function installActivation({app, supabase, stripe, resend, requireAdmin, escapeHtml, sendAdminEmail, BASE_URL, EMAIL_FROM, ADMIN_EMAIL, STRIPE_SECRET_KEY, upload, SUPABASE_BUCKET, sanitizeFilename}) {
  const mode = process.env.KS_ACTIVATION_MODE || 'off';
  const secret = process.env.KS_ACTIVATION_SECRET || '';
  const active = () => ['test','live'].includes(mode) && secret.length>=32 && stripe && resend && (mode==='test' ? /^sk_test_/.test(STRIPE_SECRET_KEY||'') : /^sk_live_/.test(STRIPE_SECRET_KEY||'') && /^https:\/\//.test(BASE_URL));
  const checkActive = () => {if(!active()) throw fail(503,'Aktivácie sú vypnuté alebo chýba bezpečná konfigurácia.');};
  const tokenFor = id => `${id}.${crypto.createHmac('sha256',secret).update('ks-activation-v1:'+id).digest('hex')}`;
  function tokenId(token) {
    const [id,sig,...rest]=String(token||'').split('.');
    if(rest.length || !uuid.test(id||'') || !/^[a-f0-9]{64}$/.test(sig||'') || !secret || !crypto.timingSafeEqual(Buffer.from(tokenFor(id).split('.')[1],'hex'),Buffer.from(sig,'hex'))) throw fail(403,'Neplatný aktivačný odkaz.');
    return id;
  }
  const checked = async q => {const r=await q;if(r.error) throw r.error;return r.data;};
  const member = id => checked(supabase.from('ks_group_members').select('*').eq('id',id).maybeSingle());
  const group = id => checked(supabase.from('ks_groups').select('*').eq('id',id).maybeSingle());
  const lead = id => checked(supabase.from('uploads').select('*').eq('upload_id',id).maybeSingle());
  const updateMember = (id,patch) => checked(supabase.from('ks_group_members').update(patch).eq('id',id).select('*').single());
  const route = fn => async(req,res) => {res.set('Cache-Control','no-store');try{await fn(req,res);}catch(e){if(!e.status) console.error('Activation:',e.message||e);res.status(e.status||500).json({error:e.status?e.message:'Operácia zlyhala. Skontroluj konfiguráciu a SQL migráciu.'});}};
  async function sendMail(payload,key){const r=await resend.emails.send(payload,{idempotencyKey:key});if(r.error) throw new Error(r.error.message);return r;}
  async function getAccess(token){checkActive();const m=await member(tokenId(token));if(!m||m.released_at||m.state==='draft'||!m.invited_at||m.test_mode!==(mode==='test'))throw fail(403,'Aktivačný odkaz nie je dostupný.');const g=await group(m.group_id);if(!g)throw fail(404,'Skupina neexistuje.');return {m,g};}
  const publicInfo=(m,g,l)=>({group:g.name,serviceDays:g.service_days,state:m.state,expiresAt:m.expires_at,test:!!m.test_mode,price:129,attachmentName:m.offer_original_name||l?.file_original_name||null});
  app.get('/api/admin/groups',requireAdmin,route(async(req,res)=>{
    const groups=await checked(supabase.from('ks_groups').select('*').order('created_at',{ascending:false}).limit(100));
    const members=await checked(supabase.from('ks_group_members').select('id,group_id,lead_id,order_id,state,invited_at,expires_at,invite_sent_at,checkout_expires_at,paid_at,amount_refunded,test_mode,customer_mail_at,admin_mail_at,withdrawal_requested_at,released_at,refund_status').limit(5000));
    const leads=await checked(supabase.from('uploads').select('upload_id,znacka,model,email,full_name,status,billing_note,cena').like('upload_id','LEAD-%').order('created_at',{ascending:false}).limit(500));
    const ids=members.filter(m=>m.paid_at).map(m=>m.order_id); let invoices=[];
    for(let i=0;i<ids.length;i+=100) invoices.push(...await checked(supabase.from('uploads').select('upload_id,status,invoice_status,invoice_number,invoice_issued_at').in('upload_id',ids.slice(i,i+100))));
    res.json({groups,members,leads,invoices,mode,enabled:!!active()});
  }));
  app.post('/api/admin/groups',requireAdmin,route(async(req,res)=>{
    const name=clean(req.body.name,150),days=Number(req.body.serviceDays),ids=req.body.leadIds;
    if(!name||!Number.isInteger(days)||days<30||days>120||!Array.isArray(ids)||ids.length<2||ids.length>50||new Set(ids).size!==ids.length||ids.some(x=>typeof x!=='string'||!/^LEAD-[0-9]+$/.test(x)))throw fail(400,'Zadaj názov, 30–120 dní a 2–50 rôznych overených dopytov.');
    const chosen=await checked(supabase.from('uploads').select('upload_id,billing_note').in('upload_id',ids));
    if(chosen.length!==ids.length || chosen.some(l=>isTestLead(l)!==(mode==='test')))throw fail(409,'TEST a bežné dopyty nemožno miešať. Skontroluj režim.');
    const id=await checked(supabase.rpc('ks_create_group',{p_name:name,p_days:days,p_leads:ids}));res.json({ok:true,id});
  }));
  app.post('/api/admin/groups/stage',requireAdmin,route(async(req,res)=>{
    const g=await group(req.body.id); if(!g)throw fail(404,'Skupina neexistuje.');
    const next={grouping:'group_ready',group_ready:'negotiating',negotiating:'result',result:'closed'}[g.stage];
    if(req.body.stage==='closed'&&['grouping','group_ready'].includes(g.stage)){
      const ms=await checked(supabase.from('ks_group_members').select('*').eq('group_id',g.id));
      if(ms.some(m=>['paid','partial_refund','creating','checkout'].includes(m.state)||['pending','failed'].includes(m.refund_status)||(m.state==='invited'&&Date.parse(m.expires_at)>Date.now())))throw fail(409,'Najprv vyrieš platby a nechaj vypršať otvorené výzvy.');
      await checked(supabase.from('ks_groups').update({stage:'closed'}).eq('id',g.id).eq('stage',g.stage));return res.json({ok:true});
    }
    if(req.body.stage!==next)throw fail(409,'Nepovolený prechod skupiny.');
    if(next==='negotiating'){
      const ms=await checked(supabase.from('ks_group_members').select('*').eq('group_id',g.id));
      const paid=ms.filter(m=>m.state==='paid' && !m.withdrawal_requested_at && !['pending','failed'].includes(m.refund_status) && m.test_mode===(mode==='test'));
      if(ms.some(m=>['pending','failed'].includes(m.refund_status)||['creating','checkout'].includes(m.state)))throw fail(409,'Najprv prever otvorené platby a refundácie.');
      if(ms.some(m=>m.state==='paid'&&m.withdrawal_requested_at))throw fail(409,'Najprv prever žiadosť o odstúpenie.');
      if(!['test','live'].includes(mode)||ms.some(m=>m.paid_at&&m.test_mode!==(mode==='test')))throw fail(409,'Testovacie a reálne aktivácie nesmú byť v jednej skupine.');
      if(paid.length<2)throw fail(409,'Na začatie treba aspoň dve plne zaplatené aktivácie.');
      if(paid.some(m=>!withdrawalProtectionElapsed(m.paid_at)))throw fail(409,'Na začatie treba uplynutie ochrannej lehoty každého platiaceho člena (14 kalendárnych dní od úhrady, s posunom konca pri víkende alebo sviatku).');
      if(ms.some(m=>['invited','creating','checkout'].includes(m.state)&&Date.parse(m.expires_at)>Date.now()))throw fail(409,'Počkaj na skončenie otvorených výziev.');
    }
    await checked(supabase.from('ks_groups').update({stage:next}).eq('id',g.id).eq('stage',g.stage));res.json({ok:true});
  }));
  app.post('/api/admin/groups/release',requireAdmin,route(async(req,res)=>{
    if(req.body.confirmed!==true||!uuid.test(req.body.memberId||''))throw fail(400,'Potvrď obnovený záujem zákazníka.');
    const m=await member(req.body.memberId);const l=m&&await lead(m.lead_id);
    if(!['test','live'].includes(mode)||!m||!l||isTestLead(l)!==(mode==='test'))throw fail(409,'Dopyt patrí do iného režimu alebo sú aktivácie vypnuté.');
    await checked(supabase.rpc('ks_release_member_v6',{p_id:m.id}));res.json({ok:true});
  }));
  app.post('/api/admin/groups/invite',requireAdmin,route(async(req,res)=>{
    checkActive(); const g=await group(req.body.groupId);if(!g||g.stage!=='group_ready')throw fail(409,'Skupina musí byť pripravená.');
    const prior=await checked(supabase.from('ks_group_members').select('test_mode').eq('group_id',g.id));
    if(prior.some(m=>m.test_mode!==null&&m.test_mode!==(mode==='test')))throw fail(409,'Skupina už obsahuje výzvy v inom režime.');
    const ids=req.body.memberIds;if(!Array.isArray(ids)||!ids.length||ids.length>50||ids.some(x=>!uuid.test(x)))throw fail(400,'Vyber členov.');
    const results=[];
    for(const id of [...new Set(ids)]){try{
      let m=await member(id);if(!m||m.group_id!==g.id||!['draft','invited'].includes(m.state))throw fail(409,'Člen nie je dostupný na výzvu.');
      const l=await lead(m.lead_id);if(!l||!['verified','grouping','group_ready','payment_sent'].includes(l.status))throw fail(409,'Dopyt už nie je aktívny.');
      if(isTestLead(l)!==(mode==='test'))throw fail(409,'Dopyt patrí do iného režimu.');
      if(m.state==='draft'){
        const now=new Date();const updated=await checked(supabase.from('ks_group_members').update({state:'invited',invited_at:now.toISOString(),expires_at:new Date(+now+7*DAY).toISOString(),test_mode:mode==='test'}).eq('id',m.id).eq('state','draft').select('*').maybeSingle());m=updated||await member(m.id);
      }
      if(m.test_mode!==(mode==='test')||Date.parse(m.expires_at)<Date.now())throw fail(409,'Výzva vypršala alebo je v inom režime.');
      if(!m.invite_sent_at){
        const url=BASE_URL.replace(/\/$/,'')+'/activate.html#'+tokenFor(m.id);
        await sendMail({from:EMAIL_FROM,to:[l.email],subject:(mode==='test'?'[TEST] ':'')+'KupujSpolu.sk – aktivácia skupiny',html:activationMail('invite',{m,g,l,url}),attachments:legalAttachments(fs.readFileSync(path.join(__dirname,'public','vop.html'),'utf8'))},'ks-invite-'+m.id);
        await checked(supabase.from('ks_group_members').update({invite_sent_at:new Date().toISOString()}).eq('id',m.id));
      }
      results.push({id,ok:true});
    }catch(e){results.push({id,ok:false,error:e.status?e.message:'Odoslanie zlyhalo; skontroluj logy.'});}}
    res.json({results});
  }));
  app.post('/api/admin/groups/reconcile',requireAdmin,route(async(req,res)=>{
    const m=await member(req.body.memberId);if(!m||!m.stripe_session_id||!stripe)throw fail(404,'Stripe relácia neexistuje.');
    if(m.test_mode===true ? !/^sk_test_/.test(STRIPE_SECRET_KEY||'') : m.test_mode!==false || !/^sk_live_/.test(STRIPE_SECRET_KEY||''))throw fail(409,'Platbu overuj iba v jej pôvodnom Stripe režime.');
    const s=await stripe.checkout.sessions.retrieve(m.stripe_session_id);
    if(s.payment_status==='paid'){
      const fresh=await finish(s);
      const updated=await refreshRefunds(fresh);
      if(updated.state==='paid'&&updated.refund_status==='none')await confirmation(updated);
    }else if(s.status==='expired'){await checked(supabase.from('ks_group_members').update({state:'expired'}).eq('id',m.id).eq('state','checkout'));}
    res.json({ok:true,state:(await member(m.id)).state});
  }));
  app.post('/api/activation/info',route(async(req,res)=>{const {m,g}=await getAccess(req.body.token);res.json(publicInfo(m,g,await lead(m.lead_id)));}));
  if(upload)app.post('/api/activation/attachment',upload.single('offerFile'),route(async(req,res)=>{
    const {m,g}=await getAccess(req.body.token);
    if(g.stage!=='group_ready'||m.state!=='invited'||Date.now()>=Date.parse(m.expires_at))throw fail(409,'Prílohu možno doplniť len pred vytvorením platby.');
    const file=req.file;if(!file||!file.buffer?.length)throw fail(400,'Vyber PDF, JPG alebo PNG.');
    const b=file.buffer, mime=file.mimetype;
    if(!((mime==='application/pdf'&&b.subarray(0,5).toString()==='%PDF-')||(mime==='image/jpeg'&&b[0]===255&&b[1]===216&&b[2]===255)||(mime==='image/png'&&b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))))throw fail(400,'Obsah súboru nezodpovedá typu.');
    const filename=sanitizeFilename(file.originalname).slice(0,180)||'ponuka';
    const key='activation/'+m.id+'/'+crypto.randomUUID()+'_'+filename;
    await checked(supabase.storage.from(SUPABASE_BUCKET).upload(key,b,{contentType:mime,upsert:false}));
    // On a confirmed lost state race only, clean up the unused new object. On ambiguous DB errors retain it for manual audit.
    const updated=await checked(supabase.from('ks_group_members').update({offer_original_name:filename,offer_storage_path:key}).eq('id',m.id).eq('state','invited').select('id').maybeSingle());
    if(!updated){await supabase.storage.from(SUPABASE_BUCKET).remove([key]);throw fail(409,'Platba bola medzitým začatá.');}
    res.json({ok:true,attachmentName:filename});
  }));
  app.post('/api/activation/checkout',route(async(req,res)=>{
    let {m,g}=await getAccess(req.body.token);
    if(g.stage!=='group_ready'||Date.now()>=Date.parse(m.expires_at))throw fail(409,'Aktivačná ponuka už nie je dostupná.');
    if(m.state==='paid'||m.state==='refunded'||m.state==='partial_refund')throw fail(409,'Aktivácia už bola spracovaná.');
    if(m.state==='checkout'){
      const s=await stripe.checkout.sessions.retrieve(m.stripe_session_id);if(s.status==='open'&&s.url)return res.json({url:s.url});if(s.payment_status==='paid'){await finish(s);throw fail(409,'Platba už bola prijatá.');}throw fail(409,'Platobná relácia je ukončená. Kontaktujte podporu.');
    }
    if(!['invited','creating'].includes(m.state))throw fail(409,'Platbu nemožno vytvoriť.');
    if(m.state==='invited'){
      const b=req.body.billing||{},buyerType=b.buyerType==='company'?'company':'private';
      const billing={buyerType,fullName:clean(b.fullName),companyName:clean(b.companyName),ico:clean(b.ico,20),dic:clean(b.dic,30),icdph:clean(b.icdph,30),contactPerson:clean(b.contactPerson),street:clean(b.street),city:clean(b.city),zip:clean(b.zip,20)};
      if(req.body.accepted!==true||!billing.street||!billing.city||!billing.zip||!billing.fullName||(buyerType==='company'&&(!billing.companyName||!billing.ico||!billing.contactPerson)))throw fail(400,'Doplň fakturačné údaje a potvrď podmienky.');
      const now=new Date();const expiry=Math.min(+now+2*3600000,Date.parse(m.expires_at));if(expiry<+now+31*60000)throw fail(409,'Výzva čoskoro vyprší. Kontaktujte podporu.');
      const claimed=await checked(supabase.from('ks_group_members').update({state:'creating',billing,terms_version:VERSION,terms_accepted_at:now.toISOString(),terms_snapshot:fs.readFileSync(path.join(__dirname,'public','vop.html'),'utf8'),checkout_expires_at:new Date(expiry).toISOString()}).eq('id',m.id).eq('state','invited').select('*').maybeSingle());m=claimed||await member(m.id);
    }
    if(m.state==='checkout'){const s=await stripe.checkout.sessions.retrieve(m.stripe_session_id);if(s.status==='open'&&s.url)return res.json({url:s.url});throw fail(409,'Platobná relácia je ukončená.');}
    if(m.state!=='creating'||Date.parse(m.checkout_expires_at)<Date.now()+30*60000)throw fail(409,'Relácia vypršala. Kontaktujte podporu; nevytváraj ďalšiu platbu.');
    const l=await lead(m.lead_id);if(!l||l.status==='canceled'||l.status==='closed')throw fail(409,'Dopyt nie je aktívny.');
    const base=BASE_URL.replace(/\/$/,'');
    const metadata={ksActivation:m.id,uploadId:m.order_id,fee:'129'};
    const s=await stripe.checkout.sessions.create({mode:'payment',payment_method_types:['card'],customer_email:l.email,expires_at:Math.floor(Date.parse(m.checkout_expires_at)/1000),success_url:base+'/success.html?uploadId='+encodeURIComponent(m.order_id)+'&session_id={CHECKOUT_SESSION_ID}',cancel_url:base+'/activate.html#'+tokenFor(m.id),metadata,payment_intent_data:{metadata},line_items:[{quantity:1,price_data:{currency:'eur',unit_amount:12900,product_data:{name:'KupujSpolu.sk – aktivácia skupinového vyjednávania'}}}]},{idempotencyKey:'ks-activation-'+m.id});
    await checked(supabase.from('ks_group_members').update({state:'checkout',stripe_session_id:s.id}).eq('id',m.id).eq('state','creating'));
    res.json({url:s.url});
  }));
  async function finish(s){
    const id=s.metadata?.ksActivation;if(!uuid.test(id||''))throw new Error('Invalid activation metadata');
    const m=await member(id);if(!m||m.stripe_session_id!==s.id||s.metadata.uploadId!==m.order_id||s.amount_total!==12900||s.currency!=='eur'||s.payment_status!=='paid'||s.livemode===m.test_mode)throw new Error('Activation payment validation failed');
    const intent=typeof s.payment_intent==='string'?s.payment_intent:s.payment_intent?.id;if(!intent)throw new Error('Missing payment intent');
    const pi=await stripe.paymentIntents.retrieve(intent);if(pi.status!=='succeeded'||pi.amount_received!==12900||pi.currency!=='eur')throw new Error('Payment intent not paid');
    await checked(supabase.rpc('ks_finish_activation',{p_id:id,p_session:s.id,p_intent:intent,p_paid_at:new Date().toISOString()}));
    return await member(id);
  }
  async function confirmation(m){
    if(m.state!=='paid'||!resend||['pending','failed'].includes(m.refund_status)||m.withdrawal_requested_at)return;const l=await lead(m.lead_id),g=await group(m.group_id),o=await lead(m.order_id);if(!l||!g||!o)throw new Error('Missing confirmation data');
    const prefix=m.test_mode?'[TEST] ':'';
    if(!m.customer_mail_at){
      await sendMail({from:EMAIL_FROM,to:[l.email],subject:prefix+'Potvrdenie platby 129 € – '+m.order_id,html:activationMail('customer',{m,g,l,o,baseUrl:BASE_URL}),attachments:legalAttachments(m.terms_snapshot)},'ks-paid-customer-'+m.id);
      await checked(supabase.from('ks_group_members').update({customer_mail_at:new Date().toISOString()}).eq('id',m.id));
    }
    if(!m.admin_mail_at){
      const payload=await buildAdminPaymentMail({supabase,SUPABASE_BUCKET,sanitizeFilename,EMAIL_FROM,ADMIN_EMAIL,m,g,l,o,baseUrl:BASE_URL});
      await sendMail(payload,'ks-paid-admin-'+m.id);
      await checked(supabase.from('ks_group_members').update({admin_mail_at:new Date().toISOString()}).eq('id',m.id));
    }
  }
  async function refreshRefunds(m){
    if(!m?.stripe_payment_intent||!m.paid_at)throw Error('Missing paid Stripe intent');
    const observedAt=new Date().toISOString();
    const refunds=[];let cursor;
    do {
      const page=await stripe.refunds.list({payment_intent:m.stripe_payment_intent,limit:100,...(cursor?{starting_after:cursor}:{})});
      refunds.push(...page.data);
      if(!page.has_more)break;
      if(!page.data.length||refunds.length>10000)throw Error('Refund pagination incomplete');
      cursor=page.data.at(-1).id;
    }while(true);
    const r=summarizeRefunds(refunds);
    await checked(supabase.rpc('ks_sync_refund_v6',{p_id:m.id,p_intent:m.stripe_payment_intent,p_amount:r.amount,p_status:r.refundStatus,p_observed:observedAt}));
    return await member(m.id);
  }
  async function webhook(event){
    const s=event.data.object;
    if(event.type==='checkout.session.completed'||event.type==='checkout.session.async_payment_succeeded'){
      if(!s.metadata?.ksActivation)return false;
      if(s.payment_status==='paid'){const m=await refreshRefunds(await finish(s));await confirmation(m);}return true;
    }
    if(['checkout.session.expired','checkout.session.async_payment_failed'].includes(event.type)&&s.metadata?.ksActivation){
      await checked(supabase.from('ks_group_members').update({state:event.type.endsWith('expired')?'expired':'payment_failed'}).eq('id',s.metadata.ksActivation).eq('stripe_session_id',s.id).eq('state','checkout'));return true;
    }
    if(['charge.refunded','refund.created','refund.updated','refund.failed','charge.refund.updated'].includes(event.type)){
      const intent=typeof s.payment_intent==='string'?s.payment_intent:s.payment_intent?.id;
      if(!intent)return false;
      const pi=await stripe.paymentIntents.retrieve(intent);
      const id=pi.metadata?.ksActivation;if(!id)return false;
      let m=await member(id);if(m&&!m.stripe_payment_intent&&m.stripe_session_id)m=await finish(await stripe.checkout.sessions.retrieve(m.stripe_session_id));
      if(!m||m.stripe_payment_intent!==intent||s.livemode===m.test_mode)throw Error('Unknown refund');
      await refreshRefunds(m);return true;
    }
    return false;
  }
  async function noteWithdrawal(orderId,email){
    const m=await checked(supabase.from('ks_group_members').select('*').eq('order_id',orderId).maybeSingle());
    if(!m||m.state!=='paid')return false;
    const l=await lead(m.lead_id);
    if(!l||String(l.email).toLowerCase()!==String(email).toLowerCase())return false;
    await checked(supabase.from('ks_group_members').update({withdrawal_requested_at:new Date().toISOString()}).eq('id',m.id).eq('state','paid'));
    await checked(supabase.from('uploads').update({status:'refund_request',updated_at:new Date().toISOString()}).eq('upload_id',orderId).eq('status','paid'));
    return true;
  }
  return {webhook,finish,confirmation,noteWithdrawal,refreshRefunds};
}
module.exports={installActivation,buildAdminPaymentMail};
