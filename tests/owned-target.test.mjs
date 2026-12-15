// Ordinary in-process/HTTP fixtures only. No helper, Chrome or child is launched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,readFileSync,readdirSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {BrowserEpochs} from '../src/browser-epochs.js';
import {epochFiles} from '../src/epoch-files.js';
import {custodyMock} from './fixtures/owned-custody-mock.mjs';
import {AccountOperations} from '../src/operations.js';
import {saveUpload,getUpload} from '../src/uploads.js';
import {startServer} from '../src/server.js';
import {ChatGPT} from '../src/chatgpt.js';
import {conversationHistory} from '../src/conversation.js';
import {normalizeExpectedTarget,targetDigest,OWN_MAX_ORIGINAL_TTL_MS} from '../src/owned-target.js';
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'own-target-'))),config={version:2,installationId:'fixture',accountSlotId:'fixture-slot',identityRoot:join(root,'identity'),operationsRoot:join(root,'operations'),transientRoot:join(root,'transient'),executablePath:join(root,'mock-browser'),executableSha256:'a'.repeat(64),quotaBytes:1024*1024,minFreeBytes:1000,drainTimeoutMs:50,launchTimeoutMs:50};
  const files={...epochFiles,free:()=>1e9};
  const driver={async launch({epochId,generation}){let stopped=false;const handle={epochId,generation,context:{},process:{pid:12345},endpoint:'ws://127.0.0.1:12345/devtools/browser/mock',nonPersistent:true,writers:[{id:'context',stop:async()=>{stopped=true;},stopped:()=>stopped},{id:'process',stop:async()=>{stopped=true;},stopped:()=>stopped}]};this.onProcess(handle);return handle;}};
  custodyMock(driver,config,files);const epochs=new BrowserEpochs(config,{driver,files,schedule:()=>({unref(){}}),cancel(){}});
  t.after(async()=>{await epochs.close().catch(()=>{});rmSync(root,{recursive:true,force:true});});
  async function active(){await epochs.open();epochs.confirmLogin({generation:epochs.current.generation,expectedBindingRevision:epochs.data.providerAccountBinding?.revision??0,session:{accessToken:'synthetic',account:{id:'observed-fixture'}}});}
  const lineage=()=>({sourceId:'fixture:original',receivedAt:Date.now()-100,expiresAt:Date.now()+60000});
  const input=(id='upload')=>({id,name:'fixture.bin',bytes:Buffer.from('fixture').toString('base64'),lineage:lineage(),expectedTarget:epochs.expectedTarget()});
  const upload=value=>saveUpload(epochs.paths.uploads,value??input(),{requireLineage:true,ownedEpoch:epochs});
  return {root,config,epochs,driver,files,active,input,upload};
}
function backend(){let sentPrompt,io=0;const conversationId=randomUUID(),user=randomUUID(),answer=randomUUID();return {get io(){return io;},status:async()=>({loggedIn:true}),async ask(options){io++;sentPrompt=options.prompt;await options.onBeforeSend();return {conversationId,messageId:answer};},async getConversation(){return {id:conversationId,...conversationHistory({current_node:answer,mapping:{[user]:{parent:null,message:{id:user,author:{role:'user'},content:{content_type:'text',parts:[sentPrompt]},status:'finished_successfully'}},[answer]:{parent:user,message:{id:answer,author:{role:'assistant'},content:{content_type:'text',parts:['complete answer']},status:'finished_successfully'}}}})};}};}
test('closed target normalizer rejects unknown fields, missing binding and caller identity',()=>{
  const good={schema:1,epochId:randomUUID(),generation:1,accountBindingRevision:1,namespaceBinding:'a'.repeat(64)};
  assert.deepEqual(normalizeExpectedTarget({...good}),good);
  for(const value of [undefined,null,{}, {...good,accountId:'claim'}, {...good,generation:0}, {...good,namespaceBinding:'/a/path'}])assert.throws(()=>normalizeExpectedTarget(value),{status:409,definite:true,notDispatched:true});
});
test('inert descriptor exposes actual bounded storage and producer namespace digest without account/path',async t=>{
  const f=fixture(t);assert.equal(f.epochs.snapshot().ownedApi.availability,'held');assert.equal(f.epochs.snapshot().ownedApi.target,null);assert(!existsSync(f.config.identityRoot));
  await f.active();const descriptor=f.epochs.snapshot().ownedApi;
  assert.equal(descriptor.availability,'ready');assert.equal(descriptor.storage.quotaBytes,f.config.quotaBytes);assert.equal(descriptor.storage.minFreeBytes,f.config.minFreeBytes);assert.equal(descriptor.limits.maxOriginalTtlMs,OWN_MAX_ORIGINAL_TTL_MS);assert.equal(descriptor.limits.maxActiveDeferralMs,7200000);assert.equal(descriptor.target.epochId,f.epochs.current.id);assert.equal(descriptor.target.accountBindingRevision,1);
  assert(!JSON.stringify(descriptor).includes(f.root));assert(!JSON.stringify(descriptor).includes('observed-fixture'));assert(!JSON.stringify(descriptor).includes('accessToken'));
  const before=JSON.stringify(f.epochs.data),server=await startServer({chatgpt:{status(){throw Error('must remain inert');}},ownedEpoch:f.epochs,port:0,apiKey:'fixture'});t.after(()=>new Promise(r=>server.close(r)));
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/brazikai/capabilities',{headers:{authorization:'Bearer fixture'}}),cap=await response.json();assert.deepEqual(cap.ownedApi,descriptor);assert.equal(JSON.stringify(f.epochs.data),before);assert.equal(cap.files,false);assert.equal(cap.completeTranscription,false);
});
test('missing or stale strict target rejects ask/ASR/upload before journal or staging writes',async t=>{
  const f=fixture(t);await f.active();const b=backend(),ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs}),before=JSON.stringify(f.epochs.data),target=f.epochs.expectedTarget();
  for(const expectedTarget of [undefined,{...target,generation:2},{...target,accountBindingRevision:2},{...target,namespaceBinding:'f'.repeat(64)}]){
    assert.throws(()=>ops.ask({id:'rejected',prompt:'question',expectedTarget}),{status:409,notDispatched:true});assert.throws(()=>ops.transcribe({id:'rejected-voice',uploadId:'upload',expectedTarget}),{status:409,notDispatched:true});await assert.rejects(f.upload({...f.input(),expectedTarget}),{status:409,notDispatched:true});
  }
  assert.equal(b.io,0);assert.equal(JSON.stringify(f.epochs.data),before);assert.deepEqual(readdirSync(f.epochs.paths.uploads),[]);assert.equal(ops.get('rejected'),null);assert.equal(ops.get('rejected-voice'),null);
});
test('generation-bound upload stores server namespace, immutable content and original expiry',async t=>{
  const f=fixture(t);await f.active();const input=f.input(),receipt=await f.upload(input),manifest=JSON.parse(readFileSync(join(f.epochs.paths.uploads,'upload','manifest.json')));
  assert.equal(receipt.uploadId,'upload');assert.deepEqual(receipt.expectedTarget,f.epochs.expectedTarget());assert.deepEqual(manifest.expectedTarget,receipt.expectedTarget);assert.deepEqual(receipt.lineage,input.lineage);assert.equal(receipt.sha256,createHash('sha256').update('fixture').digest('hex'));assert.deepEqual(getUpload(f.epochs.paths.uploads,'upload',{ownedEpoch:f.epochs,expectedTarget:receipt.expectedTarget}),receipt);
  const old=f.epochs.paths.uploads;await f.epochs.retire();await f.active();await assert.rejects(saveUpload(old,input,{requireLineage:true,ownedEpoch:f.epochs}),{notDispatched:true});assert.deepEqual(readdirSync(f.epochs.paths.uploads),[]);assert.deepEqual(f.epochs.data.receipts.upload.expectedTarget,receipt.expectedTarget);
});
test('generation change during expiry ACK is rejected before first payload staging',async t=>{
  const f=fixture(t);await f.active();const input=f.input(),old=f.epochs.paths.uploads;
  f.driver.ackExpiry=async()=>{await f.epochs.retire();await f.active();};
  await assert.rejects(saveUpload(old,input,{requireLineage:true,ownedEpoch:f.epochs}),{notDispatched:true});assert.deepEqual(readdirSync(f.epochs.paths.uploads),[]);assert.equal(f.epochs.data.receipts.upload,undefined);assert.equal(f.epochs.current.generation,2);
});
test('stale queued ask rejects before provider IO and leaves immutable original target',async t=>{
  const f=fixture(t);await f.active();const b=backend(),ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs});let release;ops.queue=new Promise(r=>{release=r;});const target=f.epochs.expectedTarget(),promise=ops.ask({id:'queued',prompt:'question',expectedTarget:target});await f.epochs.retire();await f.active();release();const result=await promise;assert.equal(result.state,'rejected');assert.equal(b.io,0);assert.deepEqual(result.input.expectedTarget,target);assert.equal(ops.active(),null);
});
test('after auth status await current target is checked again before ask',async t=>{
  const f=fixture(t);await f.active();const b=backend();b.status=async()=>{f.epochs.current.generation++;return {loggedIn:true};};const ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs});const result=await ops.ask({id:'after-auth',prompt:'question',expectedTarget:f.epochs.expectedTarget()});assert.equal(result.state,'rejected');assert.equal(b.io,0);assert.equal(ops.active(),null);
});
test('completed exact historical target/proof remains immutable after fresh generation without new IO',async t=>{
  const f=fixture(t);await f.active();const b=backend(),ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs}),input={id:'complete',prompt:'question',expectedTarget:f.epochs.expectedTarget()};const completed=await ops.ask(input),proof=ops.proof('complete');assert.equal(completed.state,'completed');assert.deepEqual(proof.expectedTarget,input.expectedTarget);const fingerprint=completed.fingerprint;
  await f.epochs.retire();await f.active();assert.deepEqual(await ops.ask(input),JSON.parse(JSON.stringify(completed)));assert.deepEqual(ops.proof('complete'),proof);assert.equal(b.io,1);assert.equal(ops.get('complete').fingerprint,fingerprint);assert.throws(()=>ops.ask({...input,expectedTarget:f.epochs.expectedTarget()}),{status:409});
});
test('UNKNOWN exact target never replays or adopts fresh generation/new target',async t=>{
  const f=fixture(t);await f.active();let io=0;const b={status:async()=>({loggedIn:true}),async ask(options){io++;await options.onBeforeSend();throw Error('lost');}},ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs}),input={id:'unknown',prompt:'question',expectedTarget:f.epochs.expectedTarget()};const previous=await ops.ask(input);assert.equal(previous.state,'unknown');await f.epochs.retire();await f.active();assert.deepEqual(await ops.ask(input),previous);assert.throws(()=>ops.ask({...input,expectedTarget:f.epochs.expectedTarget()}),{status:409});assert.equal((await ops.read('unknown')).state,'unknown');assert.equal(io,1);assert.equal(ops.active().id,'unknown');
});
test('source511 historical record with no target is read-only and keeps its exact fingerprint',async t=>{
  const f=fixture(t);await f.active();const b=backend(),ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs}),input={prompt:'old',conversationId:null,projectId:null,uploadIds:[],metadata:null},record={id:'old',state:'completed',input,fingerprint:targetDigest(input)};ops.save(record);assert.deepEqual(await ops.ask({id:'old',prompt:'old'}),record);assert.equal(b.io,0);assert.throws(()=>ops.ask({id:'old',prompt:'changed'}),{status:409});
});

test('current-target ASR binds the real staged receipt and lease; complete duplicate is readonly after rotation',async t=>{
  const f=fixture(t);await f.active();const upload=await f.upload();f.epochs.assertMedia=()=>{};let chunks=0;
  const b={async transcribe(options){await options.onBeforeUpload(0);chunks++;await options.onBeforeUpload(1);chunks++;return {text:'first last',complete:true,seconds:10,chunks:2,segments:[{index:0,startSeconds:0,endSeconds:5,text:'first'},{index:1,startSeconds:5,endSeconds:10,text:'last'}]};}};
  const ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs}),input={id:'voice',uploadId:upload.uploadId,expectedTarget:upload.expectedTarget},result=await ops.transcribe(input);
  assert.equal(result.state,'completed');assert.deepEqual(result.input.expectedTarget,upload.expectedTarget);assert.equal(result.ownedEpoch.namespaceBinding,upload.expectedTarget.namespaceBinding);assert.deepEqual(result.result.lineage,upload.lineage);assert.equal(chunks,2);
  await f.epochs.retire();await f.active();assert.deepEqual(await ops.transcribe(input),JSON.parse(JSON.stringify(result)));assert.equal(chunks,2);assert.throws(()=>ops.transcribe({...input,expectedTarget:f.epochs.expectedTarget()}),{status:409});
});
test('target mutation between ASR chunks stops the next upload and retains UNKNOWN/fence',async t=>{
  const f=fixture(t);await f.active();const upload=await f.upload();f.epochs.assertMedia=()=>{};let chunks=0;
  const b={async transcribe(options){await options.onBeforeUpload(0);chunks++;f.epochs.current.producer.binding='f'.repeat(64);await options.onBeforeUpload(1);chunks++;throw Error('must not reach');}};
  const ops=new AccountOperations(f.config.operationsRoot,b,f.epochs.paths.uploads,{ownedEpoch:f.epochs}),input={id:'voice-bound',uploadId:upload.uploadId,expectedTarget:upload.expectedTarget},result=await ops.transcribe(input);
  assert.equal(result.state,'unknown');assert.equal(chunks,1);assert.equal(ops.active().id,'voice-bound');assert.deepEqual(result.input.expectedTarget,upload.expectedTarget);assert.equal((await ops.transcribe(input)).state,'unknown');assert.equal(chunks,1);
});

test('HTTP stale/missing target returns explicit known not-dispatched response without provider/staging writes',async t=>{
  const f=fixture(t);await f.active();let io=0;const b={status(){io++;throw Error('must not probe');},ask(){io++;throw Error('must not send');}},server=await startServer({chatgpt:b,ownedEpoch:f.epochs,port:0,apiKey:'fixture'});t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port,headers={authorization:'Bearer fixture','content-type':'application/json'},before=JSON.stringify(f.epochs.data);
  for(const [path,input] of [['ask',{id:'missing',prompt:'question'}],['transcribe',{id:'missing-voice',uploadId:'upload'}],['upload',{...f.input(),expectedTarget:{...f.epochs.expectedTarget(),generation:2}}]]){
    const response=await fetch(base+'/api/brazikai/'+path,{method:'POST',headers,body:JSON.stringify(input)}),body=await response.json();assert.equal(response.status,409);assert.equal(body.error.definite,true);assert.equal(body.error.notDispatched,true);
  }
  assert.equal(io,0);assert.equal(JSON.stringify(f.epochs.data),before);assert.deepEqual(readdirSync(f.epochs.paths.uploads),[]);assert(!existsSync(join(f.config.operationsRoot,'missing.json')));
});

// Catalog qualification extends the ordinary OWN mock; no browser/helper is started.
test('OWN catalog pages existing account chats, reads public active branch and adopts only verified IDs',async t=>{
  const f=fixture(t);await f.active();const id=randomUUID(),older=randomUUID(),user=randomUUID(),answer=randomUUID();let io=0;
  const session={accessToken:true,account:{id:'observed-fixture'}},record={id,title:'Existing account chat',update_time:200,current_node:answer,mapping:{
    root:{parent:null,message:{id:'system',author:{role:'system'},content:{content_type:'text',parts:['private instruction']}}},
    [user]:{parent:'root',message:{id:user,author:{role:'user'},content:{content_type:'text',parts:['question']}}},
    reasoning:{parent:user,message:{id:'reasoning',author:{role:'assistant'},channel:'analysis',content:{content_type:'text',parts:['private reasoning']}}},
    [answer]:{parent:'reasoning',message:{id:answer,author:{role:'assistant'},status:'finished_successfully',content:{content_type:'text',parts:['public answer']}}},
    alternate:{parent:user,message:{id:'alternate',author:{role:'assistant'},status:'finished_successfully',content:{content_type:'text',parts:['inactive answer']}}}
  }};
  const page={isClosed:()=>false,url:()=> 'https://chatgpt.com/',async evaluate(fn,input){io++;assert.equal(input.expectedAccountId,'observed-fixture');assert.equal(input.method,'GET');const q=new URL(input.path,'https://chatgpt.com');return {status:200,before:session,after:session,body:q.pathname==='/backend-api/conversations'?{total:2,items:[Number(q.searchParams.get('offset'))===0?{id,title:'Existing account chat',update_time:200}:{id:older,title:'Older',update_time:100}]}:record};}};
  f.epochs.handle.context.pages=()=>[page];const chat=new ChatGPT({context:f.epochs.getContext(),ownedEpoch:f.epochs}),server=await startServer({chatgpt:chat,port:0,apiKey:'fixture'});t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port,headers={authorization:'Bearer fixture','content-type':'application/json'},post=async(path,body)=>{const r=await fetch(base+'/api/brazikai/catalog/v1/'+path,{method:'POST',headers,body:JSON.stringify(body)});return {status:r.status,body:await r.json()};},expectedTarget=f.epochs.expectedTarget();
  const cap=await (await fetch(base+'/api/brazikai/capabilities',{headers})).json();assert.equal(cap.catalog.schema,1);
  const first=await post('list',{expectedTarget,limit:1});assert.equal(first.status,200);assert.equal(first.body.data[0].id,id);assert.ok(first.body.nextCursor);assert.equal((await post('list',{expectedTarget,limit:1,cursor:first.body.nextCursor})).body.data[0].id,older);
  const history=await post('read',{expectedTarget,conversationId:id,limit:1});assert.equal(history.status,200);assert.deepEqual(history.body.data,[{id:answer,role:'assistant',text:'public answer'}]);assert.ok(history.body.previousCursor);assert.equal(history.body.complete,false);
  const previous=await post('read',{expectedTarget,conversationId:id,limit:1,cursor:history.body.previousCursor});assert.equal(previous.body.data[0].text,'question');assert.equal(previous.body.complete,true);assert(!JSON.stringify(history.body).includes('private'));assert(!JSON.stringify(history.body).includes('inactive'));
  assert.equal(f.epochs.data.conversations[id],undefined);const adopted=await post('attach',{expectedTarget,conversationId:id});assert.equal(adopted.body.attached,true);assert.deepEqual(adopted.body.expectedTarget,expectedTarget);f.epochs.assertConversation(id);
  const count=io;assert.equal((await fetch(base+'/api/conversations',{headers})).status,409);assert.equal(io,count);
  assert.equal((await post('list',{limit:1})).status,409);assert.equal(io,count);
  f.epochs.data.conversations[id].minimumExpiresAt=Date.now()-1;assert.equal((await post('attach',{expectedTarget,conversationId:id})).status,409);assert.ok(f.epochs.data.conversations[id].minimumExpiresAt<Date.now());
  record.mapping[answer].parent='missing';assert.equal((await post('attach',{expectedTarget,conversationId:id})).status,409);
});
test('OWN catalog holds account changes, unavailable tabs and unknown operations',async t=>{
  const f=fixture(t);await f.active();const id=randomUUID(),target=f.epochs.expectedTarget(),session={accessToken:true,account:{id:'observed-fixture'}};let io=0;
  const page={isClosed:()=>false,url:()=> 'https://chatgpt.com/',async evaluate(){io++;return {status:200,before:session,after:{accessToken:true,account:{id:'other-fixture'}},body:{total:0,items:[]}};}};
  f.epochs.handle.context.pages=()=>[];const chat=new ChatGPT({context:f.epochs.getContext(),ownedEpoch:f.epochs});await assert.rejects(chat.catalogList({expectedTarget:target}),/TAB_UNAVAILABLE/);assert.equal(io,0);
  f.epochs.handle.context.pages=()=>[page];chat.operationGuard=()=>{throw Object.assign(Error('unknown operation'),{status:409});};await assert.rejects(chat.catalogList({expectedTarget:target}),/unknown operation/);assert.equal(io,0);chat.operationGuard=()=>{};
  await assert.rejects(chat.catalogList({expectedTarget:target}),/ACCOUNT_MISMATCH/);assert.equal(io,1);assert.equal(f.epochs.current.state,'login_required');assert.equal(f.epochs.data.conversations[id],undefined);
});
