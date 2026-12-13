import {join} from 'node:path';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {validateOwnedBrowserConfig,commitGeneratedAccountSlot} from './config.js';
import {validateLineage} from './lineage.js';
import {epochFiles} from './epoch-files.js';
import {createOwnedChromeDriver} from './owned-chrome.js';
import {mediaQualification} from './owned-media-recipe.js';
import {normalizeExpectedTarget,targetDigest,targetRejected,OWN_MAX_UPLOAD_BYTES,OWN_MAX_ORIGINAL_TTL_MS} from './owned-target.js';
export const MAX_ACTIVE_DEFERRAL_MS=2*60*60*1000;
const held=(reason='OWN_EPOCH_HELD')=>Object.assign(Error(reason),{status:409,definite:true});
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Account journal and settings never enter the disposable root. No authentication seed is copied. */
export class BrowserEpochs {
  constructor(config,{driver,files=epochFiles,clock=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms)),schedule=setTimeout,cancel=clearTimeout}={}) {
    this.sourceConfig=config;this.config=validateOwnedBrowserConfig(config);this.files=files;this.clock=clock;this.sleep=sleep;this.schedule=schedule;this.cancel=cancel;
    this.driver=driver??createOwnedChromeDriver(this.config);this.driver.onProcess=handle=>{this.handle=handle;};
    this.data=null;this.current=null;this.handle=null;this.leases=new Map();this.timer=null;this.unlock=null;this.retirement=null;this.prepared=false;
    this.lifecycle=Promise.resolve();this.contextListeners=new Set();
    this.journal=join(this.config.identityRoot,'epochs.json');
  }
  snapshot() {
    const identityVerified=this.prepared&&!!this.unlock&&!!this.handle?.context&&this.current?.identityVerified===true&&!this.handle.writers.some(w=>w.stopped());
    const mediaRecipe=this.mediaRecipe();
    return {version:this.config.version,enabled:true,accountBindingRevision:this.data?.providerAccountBinding?.revision??0,mediaRecipe,generation:this.current?.generation??0,identityVerified,
      epochState:this.current?.state??'unprepared',loggedIn:identityVerified&&this.current?.state==='active',authSeed:{qualification:'unqualified',exportImport:false},
      ownedApi:this.apiDescriptor(),copyInventory:{coverage:'incomplete',categories:['own-process-directory','explicit-tmp','explicit-cache','explicit-uploads','explicit-artifacts'],allChildrenVerified:false},media:mediaRecipe.qualification==='qualified'};
  }
  expectedTarget(){
    const e=this.current,p=e?.producer,revision=this.data?.providerAccountBinding?.revision;
    // Cached private authority state only: no helper request or host probe.
    try{this.authority?.assertAdmission();}catch{return null;}
    if(!this.authority||this.config.version!==2||!this.prepared||!this.unlock||!e?.identityVerified||!p||!revision)return null;
    // The registered producer descriptor already binds executable/helper/source pins
    // and exact private namespace. Its digest is never supplied by the HTTP caller.
    const namespaceBinding=targetDigest({schema:1,installationId:this.config.installationId,accountSlotId:this.config.accountSlotId,epochId:e.id,generation:e.generation,accountBindingRevision:revision,producer:p});
    return {schema:1,epochId:e.id,generation:e.generation,accountBindingRevision:revision,namespaceBinding};
  }
  apiDescriptor(){
    const target=this.expectedTarget();
    const live=!!this.handle?.context&&!this.handle.writers.some(writer=>writer.stopped());
    return {schema:1,targetProtocol:this.config.version===2?1:0,availability:target&&live&&this.current.state==='active'?'ready':'held',target,
      storage:{scope:'all-owned-transient-generations',quotaBytes:this.config.quotaBytes,minFreeBytes:this.config.minFreeBytes},
      limits:{maxUploadBytes:OWN_MAX_UPLOAD_BYTES,maxOriginalTtlMs:OWN_MAX_ORIGINAL_TTL_MS,maxActiveDeferralMs:MAX_ACTIVE_DEFERRAL_MS}};
  }
  assertTarget(expected,{lease}={}){
    if(this.config.version!==2)return;
    const normalized=normalizeExpectedTarget(expected),actual=this.expectedTarget();
    if(!actual||targetDigest(normalized)!==targetDigest(actual))throw targetRejected();
    this.assertIO(lease?{lease}:{});
    if(lease&&(lease.epochId!==normalized.epochId||lease.generation!==normalized.generation||lease.accountBindingRevision!==normalized.accountBindingRevision||lease.namespaceBinding!==normalized.namespaceBinding))throw targetRejected();
    if(lease)this.assertLease(lease,{newIO:true});
  }
  assertPrepared(){if(!this.prepared||!this.unlock)throw held('OWN_AUTHORITY_UNPREPARED');this.authority.assertCustody();}
  save(){this.assertPrepared();this.files.write(this.journal,this.data);}
  serialize(fn){const run=this.lifecycle.then(fn);this.lifecycle=run.catch(()=>{});return run;}
  prepare(){return this.serialize(()=>this._prepare());}
  open(options){return this.serialize(()=>this._open(options));}
  retire(){return this.serialize(()=>this._retire());}
  close(){return this.serialize(()=>this._close());}
  contextChanged(){for(const fn of this.contextListeners)fn();}
  onContextChange(fn){this.contextListeners.add(fn);return ()=>this.contextListeners.delete(fn);}
  getContext(){this.assertPrepared();return this.handle?.context??null;}
  mediaRecipe(){const recipe=mediaQualification(this.config,this.data?.providerAccountBinding??null,this.clock());if(recipe.qualification==='qualified'&&(this.driver.qualifiedCustody?.()!==true||this.driver.producer!==recipe.producer))return {...recipe,qualification:'live-producer-unavailable',files:false,completeAsr:false};return recipe;}
  assertMedia(kind){this.assertIO();const recipe=this.mediaRecipe();if(recipe.qualification!=='qualified'||recipe[kind]!==true)throw held('OWN_MEDIA_UNQUALIFIED');this.current.mediaAdmitted=true;this.current.mediaEvidenceDigest=recipe.evidenceDigest;this.save();return recipe;}
  async _prepare() {
    if(this.prepared&&this.unlock)return;
    // Cached records are not authority: every new preparation reloads under a new lock.
    this.prepared=false;this.data=null;
    const c=this.config;this.files.directory(c.identityRoot);
    // GUARD_READY replaces the former O_EXCL gate, before mutable recovery.
    this.authority=await this.driver.acquireAuthority();this.authority.assertCustody();this.unlock=this.authority;
    try {
      commitGeneratedAccountSlot(this.sourceConfig);
      for(const root of [c.operationsRoot,c.transientRoot])this.files.directory(root);
      const marker=join(c.transientRoot,'owner.json'),owner={version:c.version,installationId:c.installationId,...(c.version===2?{accountSlotId:c.accountSlotId}:{accountId:c.accountId})};
      const previous=this.files.read(marker);
      if(previous?JSON.stringify(previous)!==JSON.stringify(owner):!this.files.empty(c.transientRoot))throw held('OWN_ROOT_NOT_EMPTY_OR_OWNED');
      if(!previous)this.files.write(marker,owner);
      const data=this.files.read(this.journal);
      if(data&&(data.version!==c.version||data.installationId!==c.installationId||(c.version===2?data.accountSlotId!==c.accountSlotId:data.accountId!==c.accountId)||!Array.isArray(data.epochs)||!data.receipts||!data.sources||!data.conversations))throw held('OWN_IDENTITY_MISMATCH');
      const candidate=data??{...owner,authSeed:{version:1,qualification:'unqualified',exportImport:false},generation:0,...(c.version===2?{providerAccountBinding:null}:{}),epochs:[],receipts:{},sources:{},conversations:{}};
      for(const field of ['receipts','sources','conversations']){if(!candidate[field]||typeof candidate[field]!=='object'||Array.isArray(candidate[field]))throw held('OWN_JOURNAL_INVALID');Object.setPrototypeOf(candidate[field],null);}
      if(c.version===2&&candidate.providerAccountBinding!==null&&(!candidate.providerAccountBinding||typeof candidate.providerAccountBinding.accountId!=='string'||!candidate.providerAccountBinding.accountId||candidate.providerAccountBinding.accountId.length>200||candidate.providerAccountBinding.revision!==1||!Number.isSafeInteger(candidate.providerAccountBinding.observedAt)))throw held('OWN_PROVIDER_BINDING_INVALID');
      if(!Number.isSafeInteger(candidate.generation)||candidate.generation<0)throw held('OWN_JOURNAL_INVALID');
      const states=['unprepared','login_required','active','draining','retiring','cleanup_failed','retired'];
      if(candidate.epochs.some(e=>!e||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(e.id??''))||!Number.isSafeInteger(e.generation)||e.generation<1||e.generation>candidate.generation||!states.includes(e.state)))throw held('OWN_JOURNAL_INVALID');
      if(Object.values(candidate.receipts).some(r=>!r||!Number.isSafeInteger(r.bytes)||r.bytes<0||!Number.isSafeInteger(r.reservedBytes)||r.reservedBytes<0||typeof r.pending!=='boolean'||!r.lineage||!Number.isSafeInteger(r.lineage.expiresAt)||!Number.isSafeInteger(r.lineage.receivedAt)))throw held('OWN_JOURNAL_INVALID');
      if(candidate.authSeed?.qualification!=='unqualified'||candidate.authSeed.exportImport!==false)throw held('OWN_AUTH_DESCRIPTOR_UNQUALIFIED');
      const accountMarker=join(c.operationsRoot,'.owned-account.json'),account=this.files.read(accountMarker);
      if(account?JSON.stringify(account)!==JSON.stringify(owner):!this.files.empty(c.operationsRoot))throw held('OWN_ACCOUNT_JOURNAL_MISMATCH');
      if(!account)this.files.write(accountMarker,owner);
      for(const e of candidate.epochs.filter(value=>value.state!=='retired')){
        const descriptor=this.files.read(join(c.identityRoot,e.id+'.prepared.json'));
        if(!descriptor||!e.producer||digest(descriptor)!==e.producer.descriptorSha256||descriptor.epochId!==e.id||descriptor.generation!==e.generation||descriptor.namespace!==join(c.transientRoot,'epoch-'+e.id)||descriptor.binding!==e.producer.binding)throw held('OWN_PRIOR_WRITERS_UNVERIFIED');
        const proof=this.driver.recoverDescriptor(descriptor);if(proof.allChildrenReaped!==true||proof.epochId!==e.id||proof.namespace!==descriptor.namespace)throw held('OWN_PRIOR_WRITERS_UNVERIFIED');
        try{this.files.remove(descriptor.namespace);}catch(error){if(error.code!=='ENOENT')throw error;}
        e.state='retired';e.identityVerified=false;e.retirementProof=proof;this.files.write(this.journal,candidate);
      }
      this.files.write(this.journal,candidate);
      this.data=candidate;this.current=null;this.handle=null;this.paths=null;this.leases.clear();this.prepared=true;
    }catch(e){
      this.unlock=null;this.prepared=false;this.data=null;
      try{await this.driver.closeAuthority();}catch{this.driver.abandonAuthority();}throw e;
    }
  }
  capacity(bytes=0) {
    this.assertPrepared();
    const usage=this.files.usage?.(this.config.transientRoot);
    const used=usage?Math.max(usage.logicalBytes,usage.allocatedBytes):this.files.bytes(this.config.transientRoot);
    const reserved=Object.values(this.data.receipts).filter(r=>r.pending).reduce((n,r)=>n+r.reservedBytes,0);
    if(used+reserved+bytes>this.config.quotaBytes||this.files.free(this.config.transientRoot)-reserved-bytes<this.config.minFreeBytes)throw held('OWN_STORAGE_HELD');
  }
  async _open({headless=false}={}) {
    await this._prepare();this.assertPrepared();
    if(this.current&&this.current.state!=='retired')throw held();
    if(this.data.epochs.some(e=>e.state!=='retired'))throw held();
    this.capacity();
    const id=randomUUID(),generation=++this.data.generation,path=join(this.config.transientRoot,'epoch-'+id);
    this.current={id,generation,retirementNonce:randomBytes(32).toString('hex'),state:'unprepared',createdAt:this.clock(),minimumExpiresAt:null,identityVerified:false};
    this.data.epochs.push(this.current);this.save();
    this.paths={root:path};for(const key of ['process','tmp','cache','downloads','artifacts','uploads']){this.paths[key]=join(path,key);this.files.directory(this.paths[key]);}
    try {
      const descriptor=this.driver.prepareDescriptor({epochId:id,generation,nonce:this.current.retirementNonce,paths:this.paths,accountBinding:this.data.providerAccountBinding??null});
      this.files.write(join(this.config.identityRoot,id+'.prepared.json'),descriptor);
      this.current.producer={descriptorSha256:digest(descriptor),binding:descriptor.binding,inventory:descriptor.inventory};this.save();
      await this.driver.registerDescriptor(descriptor);
      const handle=await this.driver.launch({epochId:id,generation,paths:{...this.paths},headless,descriptor});
      if(handle!==this.handle||handle.epochId!==id||handle.generation!==generation||!handle.nonPersistent||!handle.context||!handle.process||!Number.isSafeInteger(handle.process.pid)||handle.process.pid<=0||typeof handle.endpoint!=='string'||!handle.endpoint.startsWith('ws://127.0.0.1:')||!Array.isArray(handle.writers)||handle.writers.length<2||new Set(handle.writers.map(w=>w.id)).size!==handle.writers.length||handle.writers.some(w=>typeof w.stop!=='function'||typeof w.stopped!=='function'))throw held('OWN_LAUNCH_IDENTITY_UNVERIFIED');
      this.current.state='login_required';this.current.identityVerified=true;this.save();this.contextChanged();this.arm();return handle.context;
    }catch(e){this.current.state='cleanup_failed';this.save();throw e;}
  }
  isOwnContext(context){return this.prepared&&!!this.unlock&&!!this.current?.identityVerified&&context===this.handle?.context;}
  recordLogin({loggedIn,accountId}) {
    this.assertIO({allowLogin:true});
    if(!loggedIn){this.current.state='login_required';this.save();return;}
    if(this.config.version===2)throw held('OWN_EXPLICIT_LOGIN_CONFIRM_REQUIRED');
    if(accountId!==this.config.accountId)throw held('OWN_ACCOUNT_MISMATCH');
    this.current.state='active';this.save();
  }
  confirmLogin({generation,expectedBindingRevision,session}){
    this.assertIO({allowLogin:true});
    if(this.config.version!==2)throw held('OWN_V2_REQUIRED');
    const binding=this.data.providerAccountBinding;
    if(generation!==this.current.generation||expectedBindingRevision!==(binding?.revision??0))throw held('OWN_LOGIN_REVISION_MISMATCH');
    const accountId=session?.account?.id;
    if(!session?.accessToken){this.current.state='login_required';this.save();throw held('LOGIN_REQUIRED');}
    if(typeof accountId!=='string'||!accountId||accountId.length>200)throw held('ACCOUNT_IDENTITY_UNAVAILABLE');
    if(binding&&binding.accountId!==accountId)throw held('OWN_ACCOUNT_MISMATCH');
    if(!binding)this.data.providerAccountBinding={accountId,revision:1,observedAt:this.clock()};
    this.current.state='active';this.current.confirmedBindingRevision=this.data.providerAccountBinding.revision;this.save();this.arm();
    return this.snapshot();
  }
  assertObservedSession(session){
    if(this.config.version!==2)return;
    this.assertIO();const binding=this.data.providerAccountBinding;
    if(!session?.accessToken||!binding||session.account?.id!==binding.accountId){this.current.state='login_required';this.save();throw held(session?.accessToken?'OWN_ACCOUNT_MISMATCH':'LOGIN_REQUIRED');}
  }
  assertIO({allowLogin=false,conversationId,lease}={}) {
    this.assertPrepared();this.authority.assertAdmission();
    if(conversationId)this.assertConversation(conversationId);
    if(lease)return this.assertLease(lease);
    const e=this.current;
    if(!e?.identityVerified||!this.handle?.context||this.handle.writers.some(w=>w.stopped())||!(e.state==='active'||allowLogin&&e.state==='login_required'))throw held(e?.state==='login_required'?'LOGIN_REQUIRED':undefined);
    if(e.minimumExpiresAt!==null&&this.clock()>=e.minimumExpiresAt)throw held('OWN_ORIGINAL_MEDIA_EXPIRED');
    if(conversationId)this.assertConversation(conversationId);
  }
  assertConversation(id){this.assertPrepared();const binding=this.data?.conversations[id];if(!binding)throw held('OWN_CONVERSATION_UNBOUND');if(binding.minimumExpiresAt!==null&&(this.clock()>=binding.minimumExpiresAt||binding.epochId!==this.current?.id))throw held('OWN_EXPIRED_CONVERSATION_HELD');}
  minimum(lineage) {
    const value=validateLineage(lineage,this.clock()),previous=this.data.sources[value.sourceId];
    const result={sourceId:value.sourceId,receivedAt:Math.min(value.receivedAt,previous?.receivedAt??value.receivedAt),expiresAt:Math.min(value.expiresAt,previous?.expiresAt??value.expiresAt)};
    if(result.expiresAt<=this.clock())throw held('OWN_ORIGINAL_MEDIA_EXPIRED');
    this.data.sources[value.sourceId]=result;
    for(const receipt of Object.values(this.data.receipts))if(receipt.lineage.sourceId===result.sourceId){receipt.lineage=result;const epoch=this.data.epochs.find(e=>e.id===receipt.epochId);if(epoch)epoch.minimumExpiresAt=Math.min(epoch.minimumExpiresAt??Infinity,result.expiresAt);}
    for(const binding of Object.values(this.data.conversations))if(binding.sourceIds?.includes(result.sourceId))binding.minimumExpiresAt=Math.min(binding.minimumExpiresAt,result.expiresAt);
    this.save();this.arm();return result;
  }
  noteMinimum(lineage){this.current.minimumExpiresAt=Math.min(this.current.minimumExpiresAt??Infinity,lineage.expiresAt);this.save();this.arm();}
  admitUpload({id,name,sha256,bytes,lineage,expectedTarget}) {
    this.assertTarget(expectedTarget);this.assertIO();const original=this.minimum(lineage),fingerprint=digest({id,name,sha256,bytes,lineage:original,...(this.config.version===2?{expectedTarget:normalizeExpectedTarget(expectedTarget)}:{})});const previous=this.data.receipts[id];
    if(previous&&(previous.fingerprint!==fingerprint||previous.epochId!==this.current.id))throw held('OWN_UPLOAD_TARGET_IMMUTABLE');
    if(!previous){this.capacity(bytes+16384);this.data.receipts[id]={fingerprint,epochId:this.current.id,...(this.config.version===2?{expectedTarget:normalizeExpectedTarget(expectedTarget)}:{}),lineage:original,bytes,pending:true,reservedBytes:bytes+16384};}
    this.noteMinimum(original);return original;
  }
  uploadDone(id){const r=this.data.receipts[id];if(r){r.pending=false;this.save();}}
  holdCleanup(){this.assertPrepared();if(this.current){this.current.state='cleanup_failed';this.save();}}
  validateUpload(id,lineage,expectedTarget) {
    this.assertTarget(expectedTarget);this.assertIO();const r=this.data.receipts[id];
    if(!r||r.epochId!==this.current.id||r.lineage.expiresAt!==lineage.expiresAt||r.lineage.sourceId!==lineage.sourceId||this.config.version===2&&targetDigest(r.expectedTarget)!==targetDigest(normalizeExpectedTarget(expectedTarget)))throw held('OWN_UPLOAD_TARGET_IMMUTABLE');
    return r.lineage;
  }
  beginOperation(id,{conversationId,lineages=[]}={}) {
    this.assertIO({conversationId});this.capacity();if(this.leases.has(id))throw held();
    const normalized=lineages.map(value=>this.minimum(value));for(const value of normalized)this.noteMinimum(value);
    const expiry=normalized.length?Math.min(...normalized.map(x=>x.expiresAt)):this.current.minimumExpiresAt;
    const lease={id,...(this.config.version===2?{namespaceBinding:this.expectedTarget().namespaceBinding}:{}),accountBindingRevision:this.data.providerAccountBinding?.revision??0,epochId:this.current.id,generation:this.current.generation,conversationId:conversationId??null,minimumExpiresAt:expiry,deadline:Math.min(this.clock()+3600000,expiry===null?Infinity:expiry+MAX_ACTIVE_DEFERRAL_MS)};
    this.leases.set(id,lease);this.arm();return {...lease};
  }
  asrIdentity(lease){this.assertLease(lease,{newIO:true});const binding=this.data.providerAccountBinding;if(!binding||typeof binding.accountId!=='string'||!binding.accountId||binding.revision!==lease.accountBindingRevision||this.current.generation!==lease.generation||this.current.id!==lease.epochId)throw held('OWN_ASR_CONTEXT_BINDING_MISMATCH');return Object.freeze({accountId:binding.accountId,accountBindingRevision:binding.revision,epochId:lease.epochId,generation:lease.generation});}
  async prepareUpload(lineage,expectedTarget){this.assertTarget(expectedTarget);this.assertIO();const original=this.minimum(lineage);this.noteMinimum(original);await this.ackOriginalDeadline();this.assertTarget(expectedTarget);this.assertIO();}
  async ackOriginalDeadline(){const expiresAt=this.current.minimumExpiresAt;if(expiresAt===null)return;const binding=digest({epochId:this.current.id,generation:this.current.generation,accountBindingRevision:this.data.providerAccountBinding?.revision??0,expiresAt});await this.driver.ackExpiry(expiresAt,binding);}
  async ackMediaDeadline(lease){this.assertLease(lease,{newIO:true});await this.ackOriginalDeadline();this.assertLease(lease,{newIO:true});}
  assertLease(lease,{newIO=false}={}) {
    this.assertPrepared();if(newIO)this.authority.assertAdmission();
    const own=this.leases.get(lease.id);
    if(!own||own.epochId!==lease.epochId||own.generation!==lease.generation||this.current?.id!==own.epochId||!['active','draining'].includes(this.current.state)||this.clock()>=own.deadline)throw held('OWN_OPERATION_DEADLINE');
    if(newIO&&(this.current.state!=='active'||own.minimumExpiresAt!==null&&this.clock()>=own.minimumExpiresAt||this.current.minimumExpiresAt!==null&&this.clock()>=this.current.minimumExpiresAt))throw held('OWN_ORIGINAL_MEDIA_EXPIRED');
    return own;
  }
  finishOperation(lease){this.leases.delete(lease.id);this.arm();}
  bindConversation(id,lineages) {
    const old=this.data.conversations[id];const minimum=lineages.length?Math.min(...lineages.map(x=>x.expiresAt),old?.minimumExpiresAt??Infinity):old?.minimumExpiresAt??null;
    this.data.conversations[id]={minimumExpiresAt:minimum,epochId:this.current.id,sourceIds:[...new Set([...(old?.sourceIds??[]),...lineages.map(x=>x.sourceId)])]};this.save();
  }
  arm(){
    this.cancel(this.timer);if(!this.prepared||!this.unlock||!this.current||!['active','draining','login_required'].includes(this.current.state))return;
    const now=this.clock(),expiry=this.current.minimumExpiresAt,deadline=Math.min(...[...this.leases.values()].map(l=>l.deadline));
    const due=expiry!==null&&expiry>now?Math.min(expiry,deadline):this.leases.size?deadline:expiry;
    const at=Math.min(due===null?Infinity:due,now+30000);
    if(at===null||!Number.isFinite(at))return;
    this.timer=this.schedule(()=>{this.maintain().catch(()=>{});},Math.max(1,at-now));this.timer?.unref?.();
  }
  async maintain(){
    if(!this.prepared||!this.unlock||!this.current)return;
    const expiredMedia=this.current.minimumExpiresAt!==null&&this.clock()>=this.current.minimumExpiresAt;
    const expiredOperation=[...this.leases.values()].some(l=>this.clock()>=l.deadline);
    let storageHeld=false;try{this.capacity();}catch{storageHeld=true;}
    if(!expiredMedia&&!expiredOperation&&!storageHeld){this.arm();return;}
    if(this.current.state==='active'){this.current.state='draining';this.save();}
    if(storageHeld||expiredOperation||!this.leases.size||[...this.leases.values()].every(l=>this.clock()>=l.deadline))await this.retire();else this.arm();
  }
  async bounded(fn){let timer;try{return await Promise.race([Promise.resolve().then(fn),new Promise((_,reject)=>{timer=setTimeout(()=>reject(held('OWN_DRAIN_TIMEOUT')),this.config.drainTimeoutMs);})]);}finally{clearTimeout(timer);}}
  async _retire(){
    if(this.retirement)return this.retirement;
    const run=async()=>{
      if(!this.current||this.current.state==='retired')return;
      this.assertPrepared();
      this.cancel(this.timer);this.current.state='draining';this.save();
      const until=Math.min(this.clock()+this.config.drainTimeoutMs,this.current.minimumExpiresAt===null?Infinity:this.current.minimumExpiresAt+MAX_ACTIVE_DEFERRAL_MS-this.config.drainTimeoutMs);
      while([...this.leases.values()].some(l=>this.clock()<l.deadline)&&this.clock()<until)await this.sleep(10);
      this.current.state='retiring';this.save();
      try {
        const descriptor=this.files.read(join(this.config.identityRoot,this.current.id+'.prepared.json'));
        if(!descriptor||digest(descriptor)!==this.current.producer?.descriptorSha256)throw held('OWN_WRITERS_UNVERIFIED');
        const proof=await this.driver.retire(this.handle);
        this.authority.assertCustody();
        if(proof?.allChildrenReaped!==true||proof.epochId!==this.current.id||proof.namespace!==this.paths.root||proof.binding!==descriptor.binding)throw held('OWN_WRITERS_UNVERIFIED');
        this.files.remove(this.paths.root);this.current.state='retired';this.current.retirementProof=proof;this.current.identityVerified=false;this.leases.clear();this.save();
        await this.driver.purgeAck();this.handle=null;this.contextChanged();
      }catch(e){this.current.state='cleanup_failed';this.save();throw held('OWN_CLEANUP_FAILED');}
    };
    this.retirement=run();try{return await this.retirement;}finally{this.retirement=null;}
  }
  async _close(){
    if(!this.prepared||!this.unlock)return;
    try{await this._retire();await this.driver.closeAuthority();}
    catch(e){this.driver.abandonAuthority();throw e;}
    finally{this.cancel(this.timer);this.prepared=false;this.data=null;this.unlock=null;}
  }
}
