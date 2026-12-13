import {constants,openSync,closeSync,writeFileSync,readFileSync,mkdirSync,renameSync,unlinkSync,fsyncSync,lstatSync,fstatSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {getUpload} from './uploads.js';
import {exactTurnAnswer} from './conversation.js';
import {normalizeExpectedTarget,targetRejected} from './owned-target.js';

const invalid = (message='invalid operation',status=400) => Object.assign(new Error(message),{status,definite:true});
const validId = id => typeof id === 'string' && id !== 'active' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const uuid = id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
function syncDir(path) { const fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(fd);}finally{closeSync(fd);} }
function readJson(path,maxBytes=2*1024*1024) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {const st=fstatSync(fd);if(!st.isFile()||st.nlink!==1||st.size>maxBytes)throw invalid('unsafe operation store',409);return JSON.parse(readFileSync(fd,'utf8'));}finally{closeSync(fd);}
}
function writeNew(path,data) {const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{writeFileSync(fd,JSON.stringify(data));fsyncSync(fd);}finally{closeSync(fd);} }

/** One private durable request journal per browser profile, independent of HTTP lifetime. */
export class AccountOperations {
  constructor(root,chatgpt,uploads,{ownedEpoch=null}={}) {
    this.ownedEpoch=ownedEpoch;
    this.root=root;this.chatgpt=chatgpt;this.uploads=uploads;this.queue=Promise.resolve();this.running=new Map();
    this.ownedEpoch?.assertPrepared();
    mkdirSync(root,{recursive:true,mode:0o700});const st=lstatSync(root);if(!st.isDirectory()||st.isSymbolicLink())throw invalid('unsafe operation store',409);
    this.proofRoot=join(root,'proofs');mkdirSync(this.proofRoot,{mode:0o700,recursive:true});const proofStat=lstatSync(this.proofRoot);if(!proofStat.isDirectory()||proofStat.isSymbolicLink()||(proofStat.mode&0o077)!==0)throw invalid('unsafe proof store',409);
    this.activePath=join(root,'active.json');
  }
  uploadRoot(){return this.ownedEpoch?.paths?.uploads??this.uploads;}
  upload(id,expectedTarget){return getUpload(this.uploadRoot(),id,{ownedEpoch:this.ownedEpoch,expectedTarget});}
  strictTarget(input,previous){
    if(this.ownedEpoch?.config.version!==2){if(input.expectedTarget!==undefined)throw targetRejected();return undefined;}
    // Historical records remain readable without altering their original fingerprint.
    if(previous&&previous.input.expectedTarget===undefined&&input.expectedTarget===undefined)return undefined;
    return normalizeExpectedTarget(input.expectedTarget);
  }
  assertTarget(expectedTarget,lease){this.ownedEpoch?.assertTarget(expectedTarget,{lease});}
  path(id) {if(!validId(id))throw invalid();return join(this.root,id+'.json');}
  get(id) {try{return readJson(this.path(id));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
  save(operation) {
    this.ownedEpoch?.assertPrepared();
    const temp=join(this.root,'.pending-'+randomUUID());
    try{writeNew(temp,operation);renameSync(temp,this.path(operation.id));syncDir(this.root);}finally{try{unlinkSync(temp);}catch{}}
  }
  active() {try{return readJson(this.activePath);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
  release(id) {this.ownedEpoch?.assertPrepared();if(this.active()?.id!==id)throw invalid('operation ownership conflict',409);unlinkSync(this.activePath);syncDir(this.root);}
  normalize(input,previous) {
    if(!input||typeof input!=='object'||Array.isArray(input)||!validId(input.id)||typeof input.prompt!=='string'||!input.prompt.trim()||input.prompt.length>100000)throw invalid();
    if(Object.keys(input).some(k=>!['id','prompt','conversationId','projectId','uploadIds','metadata','expectedTarget'].includes(k)))throw invalid('unsupported operation option');
    if(input.conversationId!==undefined&&!uuid(input.conversationId))throw invalid('invalid conversation ID');
    if(input.projectId!==undefined&&(typeof input.projectId!=='string'||!input.projectId||input.projectId.length>200||input.conversationId))throw invalid('invalid project target');
    if(input.uploadIds!==undefined&&(!Array.isArray(input.uploadIds)||input.uploadIds.length>10||input.uploadIds.some(id=>!validId(id))))throw invalid('invalid upload IDs');
    if(JSON.stringify(input.metadata??null).length>16000)throw invalid('metadata too large');
    const expectedTarget=this.strictTarget(input,previous);
    return {prompt:input.prompt,conversationId:input.conversationId??null,projectId:input.projectId??null,uploadIds:input.uploadIds??[],metadata:input.metadata??null,...(expectedTarget?{expectedTarget}:{})};
  }
  ask(input) {
    this.ownedEpoch?.assertPrepared();
    const previous=this.get(input?.id),normalized=this.normalize(input,previous),fingerprint=createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    if(previous&&previous.fingerprint!==fingerprint)throw invalid('request ID conflicts with content',409);
    if(this.running.has(input.id))return this.running.get(input.id);
    if(previous)return Promise.resolve(previous); // Never replay even prepared/unknown receipts.
    this.assertTarget(normalized.expectedTarget); // Before the first journal or provider write.
    const op={id:input.id,fingerprint,input:normalized,marker:'[BrazikAI receipt '+randomUUID()+']',state:'prepared',createdAt:Date.now()};
    // Immutable initial creation avoids same-ID replacement by another server process.
    try{writeNew(this.path(op.id),op);syncDir(this.root);}catch(e){if(e.code==='EEXIST')throw invalid('concurrent request ID',409);throw e;}
    const promise=this.queue.catch(()=>{}).then(()=>this.execute(op));this.queue=promise;
    this.running.set(op.id,promise);promise.finally(()=>this.running.delete(op.id)).catch(()=>{});return promise;
  }
  async execute(op) {
    let owned=false,lease=null;
    try {
      this.assertTarget(op.input.expectedTarget);
      const existing=this.active();
      if(existing){op.state='rejected';op.error='profile has an unresolved operation';this.save(op);return op;}
      this.ownedEpoch?.assertPrepared();
      writeNew(this.activePath,{id:op.id,pid:process.pid});syncDir(this.root);owned=true;
      this.ownedEpoch?.assertIO({conversationId:op.input.conversationId});
      const files=op.input.uploadIds.map(id=>this.upload(id,op.input.expectedTarget));
      if(this.ownedEpoch){
        lease=this.ownedEpoch.beginOperation(op.id,{conversationId:op.input.conversationId,lineages:files.map(f=>f.lineage)});
        op.ownedEpoch={...lease,lineages:files.map(f=>f.lineage)};this.save(op);this.chatgpt.ownedLease=lease;
      }
      this.assertTarget(op.input.expectedTarget,lease);
      if(!(await this.chatgpt.status()).loggedIn)throw invalid('owner login required');
      this.assertTarget(op.input.expectedTarget,lease);
      if(op.input.projectId){const p=await this.chatgpt.listProjects();if(!p.projects?.some(x=>x.id===op.input.projectId))throw invalid('project unavailable');this.assertTarget(op.input.expectedTarget,lease);}
      const prompt=op.input.prompt.trim()+'\n\n'+op.marker;op.sentPrompt=prompt;
      this.assertTarget(op.input.expectedTarget,lease);
      const result=await this.chatgpt.ask({operationId:op.id,prompt,conversationId:op.input.conversationId??undefined,projectId:op.input.projectId??undefined,files:files.map(x=>x.path),temporary:false,downloadImages:false,
        onBeforeAttach:async()=>{this.assertTarget(op.input.expectedTarget,lease);op.state='sending';op.sendingAt=Date.now();this.save(op);},
        onBeforeSend:async()=>{
          // Revalidate inherited expiry immediately before sending, even after long UI preparation.
          if(lease)this.ownedEpoch.assertLease(lease,{newIO:true});
          this.assertTarget(op.input.expectedTarget,lease);
          op.input.uploadIds.forEach(id=>this.upload(id,op.input.expectedTarget));
          op.state='sending';op.sendingAt=Date.now();this.save(op);
        }});
      if(lease)this.ownedEpoch.assertLease(lease);
      if(op.state!=='sending')throw Error('missing send receipt');
      if(!uuid(result.conversationId)||!result.messageId||(op.input.conversationId&&op.input.conversationId!==result.conversationId))throw Error('foreign response');
      op.conversationId=result.conversationId;op.messageId=result.messageId;this.save(op);
      this.ownedEpoch?.bindConversation(result.conversationId,files.map(f=>f.lineage));
      if(!await this.correlate(op,[result.conversationId]))throw Error('response correlation failed');
      if(this.active()?.id===op.id)this.release(op.id);owned=false;return op;
    } catch(e) {
      if(op.state==='completed')return op;
      op.state=op.state==='sending'?'unknown':'rejected';op.error=op.state==='unknown'?'delivery or response is unconfirmed; never retry automatically':'operation rejected before Send';this.save(op);
      if(owned&&op.state==='rejected')this.release(op.id);return op;
    }finally{if(lease){this.ownedEpoch.finishOperation(lease);if(this.chatgpt.ownedLease?.id===lease.id)this.chatgpt.ownedLease=null;}}
  }
  async correlate(op,ids) {
    const hits=[];let markerUsers=0;
    for(const id of ids){
      if(!uuid(id))continue;
      const history=await this.chatgpt.getConversation(id);
      if(history.id!==id)continue;
      markerUsers+=(history.graph?.nodes??[]).filter(node=>node.role==='user'&&node.text===op.sentPrompt).length;
      if(markerUsers>1)return false;
      const match=exactTurnAnswer(history,op.sentPrompt,op.messageId);
      if(match)hits.push({id,history:{id,messages:history.messages,graph:history.graph},...match});
    }
    if(hits.length!==1||markerUsers!==1)return false;
    if(this.ownedEpoch&&this.chatgpt.ownedLease?.id===op.id)this.ownedEpoch.assertLease(this.chatgpt.ownedLease);
    const {id,user,answer,history}=hits[0];
    const proof={schema:1,operationId:op.id,requestFingerprint:op.fingerprint,...(op.input.expectedTarget?{expectedTarget:op.input.expectedTarget}:{}),accountBindingRevision:op.ownedEpoch?.accountBindingRevision??0,epochGeneration:op.ownedEpoch?.generation??0,conversationId:id,userMessageId:user.id,userNodeId:user.nodeId,answerNodeId:answer.nodeId,history};
    const bytes=Buffer.from(JSON.stringify(proof));if(bytes.length>8*1024*1024)throw invalid('complete proof exceeds storage limit',409);
    const sha256=createHash('sha256').update(bytes).digest('hex'),proofPath=join(this.proofRoot,op.id+'.json');
    this.ownedEpoch?.assertPrepared();
    try{writeNew(proofPath,proof);syncDir(this.proofRoot);}catch(e){if(e.code!=='EEXIST')throw e;const previous=readJson(proofPath,8*1024*1024);if(createHash('sha256').update(JSON.stringify(previous)).digest('hex')!==sha256)throw invalid('immutable proof conflict',409);}
    op.proof={schema:1,sha256,bytes:bytes.length};op.state='completed';op.error=undefined;op.conversationId=id;op.messageId=answer.id;op.userMessageId=user.id;op.userNodeId=user.nodeId;op.answerNodeId=answer.nodeId;op.correlation='full-graph-parent-chain-v1';
    op.result={text:answer.text,conversationId:id,messageId:answer.id,model:answer.model??null,complete:true};op.completedAt=Date.now();this.save(op);return true;
  }
  proof(id){const op=this.get(id);if(!op||op.state!=='completed'||!op.proof)throw invalid('complete proof unavailable',409);const value=readJson(join(this.proofRoot,id+'.json'),8*1024*1024),sha256=createHash('sha256').update(JSON.stringify(value)).digest('hex');if(sha256!==op.proof.sha256||value.operationId!==id||value.requestFingerprint!==op.fingerprint||value.conversationId!==op.conversationId||value.history?.graph?.complete!==true)throw invalid('immutable proof mismatch',409);return {...value,sha256};}
  transcribe(input){
    this.ownedEpoch?.assertPrepared();
    if(!input||Object.keys(input).some(k=>!['id','uploadId','expectedTarget'].includes(k))||!validId(input.id)||!validId(input.uploadId))throw invalid('invalid durable transcription request');
    const previous=this.get(input.id),expectedTarget=this.strictTarget(input,previous);
    const fingerprint=createHash('sha256').update(JSON.stringify({kind:'transcription',uploadId:input.uploadId,...(expectedTarget?{expectedTarget}:{})})).digest('hex');
    if(previous&&previous.fingerprint!==fingerprint)throw invalid('request ID conflicts with content',409);
    if(this.running.has(input.id))return this.running.get(input.id);if(previous)return Promise.resolve(previous);
    this.assertTarget(expectedTarget);
    const op={id:input.id,kind:'transcription',fingerprint,input:{uploadId:input.uploadId,...(expectedTarget?{expectedTarget}:{})},state:'prepared',createdAt:Date.now()};
    writeNew(this.path(op.id),op);syncDir(this.root);const run=this.queue.catch(()=>{}).then(()=>this.executeTranscription(op));this.queue=run;this.running.set(op.id,run);run.finally(()=>this.running.delete(op.id)).catch(()=>{});return run;
  }
  async executeTranscription(op){
    let owned=false,lease;try{
      this.assertTarget(op.input.expectedTarget);
      if(this.active()){op.state='rejected';op.error='profile has an unresolved operation';this.save(op);return op;}
      this.ownedEpoch?.assertPrepared();
      writeNew(this.activePath,{id:op.id,pid:process.pid});syncDir(this.root);owned=true;
      this.ownedEpoch.assertMedia('completeAsr');const upload=this.upload(op.input.uploadId,op.input.expectedTarget);lease=this.ownedEpoch.beginOperation(op.id,{lineages:[upload.lineage]});op.ownedEpoch={...lease,lineages:[upload.lineage]};this.chatgpt.ownedLease=lease;this.save(op);
      this.assertTarget(op.input.expectedTarget,lease);
      const result=await this.chatgpt.transcribe({operationId:op.id,audioFile:upload.path,lineage:upload.lineage,onBeforeUpload:async index=>{this.assertTarget(op.input.expectedTarget,lease);this.upload(op.input.uploadId,op.input.expectedTarget);this.ownedEpoch.assertLease(lease,{newIO:true});op.state='sending';op.lastStartedChunk=index;this.save(op);}});
      this.assertTarget(op.input.expectedTarget,lease);this.upload(op.input.uploadId,op.input.expectedTarget);this.ownedEpoch.assertLease(lease,{newIO:true});
      if(result.complete!==true||!Array.isArray(result.segments)||!result.segments.length||result.segments.length!==result.chunks||result.segments[0].startSeconds!==0||result.segments.at(-1).endSeconds!==result.seconds||result.segments.some((part,i)=>!part.text?.trim()||i>0&&part.startSeconds!==result.segments[i-1].endSeconds))throw invalid('incomplete transcription',409);
      op.state='completed';op.result={...result,lineage:upload.lineage};op.completedAt=Date.now();this.save(op);this.release(op.id);owned=false;return op;
    }catch{op.state=op.state==='sending'?'unknown':'rejected';op.error=op.state==='unknown'?'transcription outcome unconfirmed; never retry automatically':'transcription rejected before upload';this.save(op);if(owned&&op.state==='rejected')this.release(op.id);return op;}
    finally{if(lease){this.ownedEpoch.finishOperation(lease);if(this.chatgpt.ownedLease?.id===lease.id)this.chatgpt.ownedLease=null;}}
  }
  async read(id) {
    let op=this.get(id);if(!op)throw invalid('operation not found',404);
    if(this.running.has(id))return op;
    if(op.state==='completed'){if(this.active()?.id===id)this.release(id);return op;}
    if(op.state==='rejected')return op;
    // A different live server can still be driving the UI. Do not clear its fence.
    const active=this.active();
    if(op.state!=='unknown'&&active?.id===id&&Number.isSafeInteger(active.pid)){try{process.kill(active.pid,0);return op;}catch(e){if(e.code!=='ESRCH')return op;}}
    // No browser mutations. A prepared receipt is also never re-run after restart.
    if(op.state==='prepared'){op.state='rejected';op.error='process ended before Send; explicit new request required';this.save(op);if(this.active()?.id===id)this.release(id);return op;}
    op.state='unknown';this.save(op);if(op.kind==='transcription')return op;
    if(op.ownedEpoch){
      if(!this.ownedEpoch||(!op.conversationId&&!op.input.conversationId)||op.ownedEpoch.minimumExpiresAt!==null&&this.ownedEpoch.clock()>=op.ownedEpoch.minimumExpiresAt)return op;
      try{this.assertTarget(op.input.expectedTarget);this.ownedEpoch.assertIO({conversationId:op.conversationId??op.input.conversationId});}catch{return op;}
    }
    const ids=op.conversationId?[op.conversationId]:op.input.conversationId?[op.input.conversationId]:(await this.chatgpt.listConversations({limit:100})).conversations.map(x=>x.id);
    if(await this.correlate(op,[...new Set(ids)])){if(this.active()?.id===id)this.release(id);}
    return op;
  }
}
