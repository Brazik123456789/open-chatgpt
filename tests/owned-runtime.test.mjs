import {custodyMock} from './fixtures/owned-custody-mock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash,generateKeyPairSync,sign} from 'node:crypto';
import {BrowserEpochs} from '../src/browser-epochs.js';
import {epochFiles} from '../src/epoch-files.js';
import {ChatGPT} from '../src/chatgpt.js';
import {validateOwnedBrowserConfig,loadConfig,commitGeneratedAccountSlot} from '../src/config.js';
import {AccountOperations} from '../src/operations.js';
import {conversationHistory} from '../src/conversation.js';
import {attachFiles} from '../src/owned-files.js';
import {transcribeAudio} from '../src/owned-audio.js';
import {mediaQualification,recipeFacts,verifyRetirementEvidence} from '../src/owned-media-recipe.js';
import {saveUpload} from '../src/uploads.js';
import {startServer} from '../src/server.js';
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'own-runtime-v2-'))),contexts=[];let session={},now=Date.now(),free=1e9;
  const config=validateOwnedBrowserConfig({version:2,installationId:'fixture-installation',identityRoot:join(root,'identity'),operationsRoot:join(root,'operations'),transientRoot:join(root,'transient'),executablePath:join(root,'fixture-browser'),executableSha256:'a'.repeat(64),quotaBytes:1024*1024,minFreeBytes:1000,drainTimeoutMs:50,launchTimeoutMs:50});
  const driver={async launch({epochId,generation}){const page={isClosed:()=>false,url:()=> 'https://chatgpt.com/',evaluate:async()=>session};const context={pages:()=>[page],newPage:async()=>page};let stopped=false;const handle={epochId,generation,context,process:{pid:12345},endpoint:'ws://127.0.0.1:12345/devtools/browser/fixture',nonPersistent:true,writers:[{id:'context',stop:async()=>{stopped=true;},stopped:()=>stopped},{id:'process',stop:async()=>{stopped=true;},stopped:()=>stopped}]};this.onProcess(handle);contexts.push(context);return handle;}};
  const files={...epochFiles,free:()=>free};custodyMock(driver,config,files);const epochs=new BrowserEpochs(config,{driver,files,clock:()=>now,schedule:()=>({unref(){}}),cancel(){}});
  t.after(async()=>{await epochs.close().catch(()=>{});rmSync(root,{recursive:true,force:true});});
  return {root,config,driver,epochs,contexts,get now(){return now;},advance(ms){now+=ms;},set session(value){session=value;},set free(value){free=value;},async active(){await epochs.open();epochs.confirmLogin({generation:1,expectedBindingRevision:0,session:{accessToken:'synthetic',account:{id:'observed-fixture-account'}}});}};
}
test('v2 generates a local slot without a technical provider ID and never guesses a missing identity',async t=>{
  const f=fixture(t);assert(f.config.accountSlotId);assert(!('accountId' in f.config));assert.equal(f.epochs.snapshot().accountBindingRevision,0);await f.epochs.open();
  assert.throws(()=>f.epochs.confirmLogin({generation:1,expectedBindingRevision:0,session:{accessToken:'synthetic',user:{email:'fixture@example.invalid',id:'not-an-account'}}}),/ACCOUNT_IDENTITY_UNAVAILABLE/);
  assert.equal(f.epochs.data.providerAccountBinding,null);
  const session=f.epochs.confirmLogin({generation:1,expectedBindingRevision:0,session:{accessToken:'synthetic',account:{id:'observed-fixture-account'}}});assert.equal(session.accountBindingRevision,1);assert.equal(session.loggedIn,true);
  assert.throws(()=>f.epochs.confirmLogin({generation:1,expectedBindingRevision:0,session:{accessToken:'synthetic',account:{id:'observed-fixture-account'}}}),/REVISION/);
});
test('v2 private config persists its generated slot and rejects implicit v1 account adoption',t=>{
  const f=fixture(t),path=join(f.root,'settings.json'),ownedBrowser={...f.config};delete ownedBrowser.accountSlotId;
  writeFileSync(path,JSON.stringify({version:2,apiKey:'fixture-private-key-'.repeat(3),ownedBrowser}),{mode:0o600});const first=loadConfig({env:{CHATGPT_BRIDGE_OWNED_CONFIG:path}});assert.equal(JSON.parse(readFileSync(path)).ownedBrowser.accountSlotId,undefined);commitGeneratedAccountSlot(first.ownedBrowser);const second=loadConfig({env:{CHATGPT_BRIDGE_OWNED_CONFIG:path}});assert.equal(first.ownedBrowser.accountSlotId,second.ownedBrowser.accountSlotId);assert.equal(first.browserMode,'owned-v2');assert.throws(()=>validateOwnedBrowserConfig({...f.config,accountId:'legacy'}));
});
test('explicit HTTP session confirm observes the own context and cannot accept caller identity',async t=>{
  const f=fixture(t);await f.epochs.open();const chatgpt=new ChatGPT({context:f.contexts[0],ownedEpoch:f.epochs});let probes=0;const realAuth=chatgpt.authSession.bind(chatgpt);chatgpt.authSession=async()=>{probes++;return realAuth();};
  const server=await startServer({chatgpt,ownedEpoch:f.epochs,port:0,apiKey:'fixture'});t.after(()=>new Promise(r=>server.close(r)));const base='http://127.0.0.1:'+server.address().port,headers={Authorization:'Bearer fixture','Content-Type':'application/json'};
  const caps=await (await fetch(base+'/api/brazikai/capabilities',{headers})).json();assert.equal(probes,0);assert.equal(caps.sessionProtocol,2);assert.equal(caps.files,false);assert.equal(caps.completeTranscription,false);assert.equal(caps.rename,'local-title-only');assert.equal(caps.projectsRoute,'/api/brazikai/projects');
  assert.equal((await fetch(base+'/api/brazikai/session/confirm',{method:'POST',headers,body:JSON.stringify({generation:1,expectedBindingRevision:0,accountId:'client-claim'})})).status,400);
  f.session={accessToken:'synthetic',account:{id:'observed-fixture-account'}};const confirmed=await (await fetch(base+'/api/brazikai/session/confirm',{method:'POST',headers,body:JSON.stringify({generation:1,expectedBindingRevision:0})})).json();assert.equal(confirmed.session.loggedIn,true);assert.equal(probes,1);assert.equal(f.epochs.data.providerAccountBinding.accountId,'observed-fixture-account');
});
test('same ChatGPT instance refreshes cached context after retirement; new generation needs explicit login',async t=>{
  const f=fixture(t);await f.active();const chatgpt=new ChatGPT({context:f.contexts[0],ownedEpoch:f.epochs});const oldPage=await chatgpt.getPage();await f.epochs.retire();assert.equal(chatgpt.page,null);assert.equal(chatgpt.context,null);
  await chatgpt.openOwnedSession({generation:1});assert.notEqual(chatgpt.context,f.contexts[0]);assert.notEqual(chatgpt.page,oldPage);assert.equal(f.epochs.snapshot().epochState,'login_required');assert.equal(f.epochs.snapshot().generation,2);
  f.session={accessToken:'synthetic',account:{id:'different-account'}};await assert.rejects(chatgpt.confirmOwnedSession({generation:2,expectedBindingRevision:1}),/ACCOUNT_MISMATCH/);assert.equal(f.epochs.data.providerAccountBinding.accountId,'observed-fixture-account');
  f.session={accessToken:'synthetic',account:{id:'observed-fixture-account'}};await chatgpt.confirmOwnedSession({generation:2,expectedBindingRevision:1});assert.equal(f.epochs.snapshot().loggedIn,true);
});
test('capacity includes allocated directories and scheduled cache growth closes admission',async t=>{
  const f=fixture(t);await f.active();const usage=epochFiles.usage(f.config.transientRoot);assert(usage.allocatedBytes>0);assert(usage.entries>1);assert(usage.reclaimableBytes===usage.allocatedBytes);
  writeFileSync(join(f.epochs.paths.cache,'grew'),Buffer.alloc(f.config.quotaBytes));await f.epochs.maintain();assert.equal(f.epochs.snapshot().epochState,'retired');assert(!existsSync(join(f.epochs.paths?.root??'unused','cache')));
});
test('file upload guard executes after selector awaits immediately before setInputFiles',async()=>{
  const calls=[];let expired=false;const input={first(){return this;},last(){return this;},async count(){calls.push('selector');expired=true;return 1;},async setInputFiles(){calls.push('upload');}};const page={locator:()=>input};
  await assert.rejects(attachFiles(page,['synthetic'],{guard(){calls.push('guard');if(expired)throw Error('expired');},wait:async()=>{},sendSelector:'send'}),/expired/);assert.deepEqual(calls,['selector','guard']);
  expired=false;input.count=async()=>1;input.evaluate=async()=>true;await attachFiles(page,['synthetic'],{guard(){calls.push('allowed');},wait:async()=>{},sendSelector:'send'});assert(calls.includes('upload'));
});
test('ASR checks original expiry between independently orchestrated chunks and never uploads the second',async t=>{
  const root=mkdtempSync(join(tmpdir(),'own-asr-expiry-')),path=join(root,'synthetic.ogg');writeFileSync(path,'synthetic');t.after(()=>rmSync(root,{recursive:true,force:true}));const old={fetch:globalThis.fetch,OfflineAudioContext:globalThis.OfflineAudioContext};t.after(()=>Object.assign(globalThis,old));
  let calls=0,expired=false;const samples=new Float32Array(850*16000);globalThis.OfflineAudioContext=class{async decodeAudioData(){return {duration:850,length:samples.length,numberOfChannels:1,getChannelData:()=>samples};}};
  globalThis.fetch=async url=>url==='/api/auth/session'?{json:async()=>({accessToken:'synthetic'})}:{ok:true,text:async()=>{calls++;expired=true;return JSON.stringify({text:'only first'});}};
  const page={evaluate:async(fn,arg)=>fn(arg)};await assert.rejects(transcribeAudio(page,path,{guard(){if(expired)throw Error('original expired');}}),/original expired/);assert.equal(calls,1);assert.equal(globalThis.__brazikaiDecodedAudio.size,0);
});
test('durable ASR UNKNOWN stays account-fenced and is never retried, including after reconstruction',async t=>{
  const f=fixture(t);await f.active();let uploads=0;const authority={config:f.config,paths:f.epochs.paths,assertPrepared(){},assertTarget(expected){f.epochs.assertTarget(expected);},assertMedia(){},beginOperation:()=>({id:'voice',generation:1}),assertLease(){},finishOperation(){}};
  const backend={async transcribe(options){await options.onBeforeUpload(0);uploads++;throw Error('unconfirmed partial');}};
  const operations=new AccountOperations(f.config.operationsRoot,backend,f.epochs.paths.uploads,{ownedEpoch:authority});operations.upload=()=>({path:'synthetic',lineage:{sourceId:'voice',receivedAt:f.now,expiresAt:f.now+1000}});
  assert.equal((await operations.transcribe({expectedTarget:f.epochs.expectedTarget(),id:'voice',uploadId:'one'})).state,'unknown');assert.equal(uploads,1);assert.equal(operations.active().id,'voice');assert.throws(()=>operations.proof('voice'),/unavailable/);assert.equal((await operations.transcribe({expectedTarget:f.epochs.expectedTarget(),id:'voice',uploadId:'one'})).state,'unknown');
  const next=new AccountOperations(f.config.operationsRoot,backend,f.epochs.paths.uploads,{ownedEpoch:authority});assert.equal((await next.read('voice')).state,'unknown');assert.equal((await next.transcribe({expectedTarget:f.epochs.expectedTarget(),id:'another',uploadId:'two'})).state,'rejected');assert.equal(uploads,1);
});
test('durable ASR releases only a complete contiguous result with original lineage',async t=>{
  const f=fixture(t);await f.active();const lineage={sourceId:'voice',receivedAt:f.now,expiresAt:f.now+1000};const authority={config:f.config,paths:f.epochs.paths,assertPrepared(){},assertTarget(expected){f.epochs.assertTarget(expected);},assertMedia(){},beginOperation:()=>({id:'complete-voice',generation:1}),assertLease(){},finishOperation(){}};
  const backend={async transcribe(options){await options.onBeforeUpload(0);await options.onBeforeUpload(1);return {text:'first last',complete:true,seconds:10,chunks:2,segments:[{index:0,startSeconds:0,endSeconds:5,text:'first'},{index:1,startSeconds:5,endSeconds:10,text:'last'}]};}};
  const operations=new AccountOperations(f.config.operationsRoot,backend,f.epochs.paths.uploads,{ownedEpoch:authority});operations.upload=()=>({path:'synthetic',lineage});const result=await operations.transcribe({expectedTarget:f.epochs.expectedTarget(),id:'complete-voice',uploadId:'one'});assert.equal(result.state,'completed');assert.deepEqual(result.result.lineage,lineage);assert.equal(operations.active(),null);
});
test('complete normalized graph proof is separate, immutable and readable after retirement without browser IO',async t=>{
  const f=fixture(t);await f.active();const conversation=randomUUID(),user=randomUUID(),answer=randomUUID();let prompt,reads=0;const backend={status:async()=>({loggedIn:true}),async ask(options){prompt=options.prompt;await options.onBeforeSend();return {conversationId:conversation,messageId:answer};},async getConversation(){reads++;return {id:conversation,...conversationHistory({current_node:answer,mapping:{[user]:{parent:null,message:{id:user,author:{role:'user'},content:{content_type:'text',parts:[prompt]},status:'finished_successfully'}},[answer]:{parent:user,message:{id:answer,author:{role:'assistant'},content:{content_type:'text',parts:['full answer']},status:'finished_successfully'}},...Object.fromEntries(Array.from({length:600},(_,i)=>['hidden-'+i,{parent:user,message:{id:'hidden-msg-'+i,author:{role:'assistant'},metadata:{is_visually_hidden_from_conversation:true},channel:'analysis',content:{content_type:'text',parts:['x'.repeat(4000)]},status:'finished_successfully'}}]))}})};}};
  const operations=new AccountOperations(f.config.operationsRoot,backend,f.epochs.paths.uploads,{ownedEpoch:f.epochs});assert.equal((await operations.ask({expectedTarget:f.epochs.expectedTarget(),id:'proof',prompt:'question'})).state,'completed');const proof=operations.proof('proof');assert.equal(proof.history.graph.complete,true);assert.equal(proof.epochGeneration,1);assert.equal(proof.accountBindingRevision,1);assert.equal(proof.history.graph.nodes.length,602);assert(operations.get('proof').proof.bytes>2*1024*1024);assert(readFileSync(join(operations.root,'proof.json')).length<2*1024*1024);assert.equal(operations.get('proof').history,undefined);
  const server=await startServer({chatgpt:backend,ownedEpoch:f.epochs,port:0,apiKey:'fixture'});t.after(()=>new Promise(r=>server.close(r)));await f.epochs.retire();assert.deepEqual(operations.proof('proof'),proof);const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/brazikai/operations/proof/proof',{headers:{Authorization:'Bearer fixture'}});assert.equal(response.status,200);assert.deepEqual((await response.json()).proof,proof);assert.equal(reads,1);const path=join(operations.proofRoot,'proof.json'),changed=JSON.parse(readFileSync(path));changed.history.graph.nodes[1].text='altered';writeFileSync(path,JSON.stringify(changed));assert.throws(()=>operations.proof('proof'),/mismatch/);
});
test('unsigned or synthetic evidence cannot elevate a media recipe or substitute all-child stop proof',async t=>{
  const f=fixture(t);await f.active();const path=join(f.root,'evidence.json'),{publicKey,privateKey}=generateKeyPairSync('ed25519'),binding=f.epochs.data.providerAccountBinding;
  const config={...f.config,mediaQualification:{producer:'fixture-producer',publicKey:publicKey.export({type:'spki',format:'pem'}),evidencePath:path}};
  const evidence={schema:1,classification:'synthetic',producer:'fixture-producer',observedAt:f.now,expiresAt:f.now+1000,facts:recipeFacts(config,binding),checks:[]};writeFileSync(path,JSON.stringify({evidence,signature:sign(null,Buffer.from(JSON.stringify(evidence)),privateKey).toString('base64')}),{mode:0o600});assert.equal(mediaQualification(config,binding,f.now).qualification,'unqualified');
  assert.equal(verifyRetirementEvidence(config,{allChildrenStopped:true,allCopiesCovered:true},{epochId:'one',generation:1,nonce:'n',evidenceDigest:'a'.repeat(64),pid:12345}),false);assert.equal(f.epochs.snapshot().copyInventory.allChildrenVerified,false);assert.throws(()=>f.epochs.assertMedia('files'),/UNQUALIFIED/);
});


test('lost private authority fences operations journal mutations without discarding existing receipts',async t=>{
 const f=fixture(t);await f.active();const operations=new AccountOperations(f.config.operationsRoot,{},f.epochs.paths.uploads,{ownedEpoch:f.epochs});await f.driver.closeAuthority();
 assert.throws(()=>operations.ask({expectedTarget:f.epochs.expectedTarget(),id:'must-not-exist',prompt:'fixture'}),/authority lost/);assert(!existsSync(join(f.config.operationsRoot,'must-not-exist.json')));assert.throws(()=>operations.save({id:'must-not-exist',state:'rejected'}),/authority lost/);
});


test('real owned ASR composition retains UNKNOWN/fence after fresh account changes between chunks',async t=>{
 const f=fixture(t);await f.active();
 // Only the separate host media qualification is mocked. Actual owned lease,
 // account binding, ChatGPT callbacks, decoder and operation journal run here.
 f.epochs.assertMedia=()=>{};
 const previous={fetch:globalThis.fetch,OfflineAudioContext:globalThis.OfflineAudioContext};t.after(()=>Object.assign(globalThis,previous));
 let uploads=0,authReads=0;const samples=new Float32Array(850*16000);
 globalThis.OfflineAudioContext=class{async decodeAudioData(){return {duration:850,length:samples.length,numberOfChannels:1,getChannelData:()=>samples};}};
 globalThis.fetch=async(url,options)=>{
  if(url==='/api/auth/session'){authReads++;return {ok:true,json:async()=>({accessToken:'synthetic',account:{id:authReads<=2?'observed-fixture-account':'changed-fixture-account'}})};}
  assert.equal(url,'/backend-api/transcribe');assert.equal(options.headers['chatgpt-account-id'],'observed-fixture-account');uploads++;return {ok:true,text:async()=>JSON.stringify({text:'only first chunk'})};
 };
 const page=f.contexts[0].pages()[0];page.evaluate=async(fn,arg)=>fn(arg);
 const bridge=new ChatGPT({context:f.contexts[0],ownedEpoch:f.epochs});
 await saveUpload(f.epochs.paths.uploads,{expectedTarget:f.epochs.expectedTarget(),id:'voice-bound',name:'fixture.ogg',bytes:Buffer.from('synthetic audio').toString('base64'),lineage:{sourceId:'bound:voice',receivedAt:f.now,expiresAt:f.now+60000}},{requireLineage:true,ownedEpoch:f.epochs});
 const operations=new AccountOperations(f.config.operationsRoot,bridge,f.epochs.paths.uploads,{ownedEpoch:f.epochs});
 const op=await operations.transcribe({expectedTarget:f.epochs.expectedTarget(),id:'identity-change',uploadId:'voice-bound'});assert.equal(op.state,'unknown');assert.equal(uploads,1);assert.equal(authReads,3);assert.equal(operations.active().id,'identity-change');assert.equal(op.ownedEpoch.accountBindingRevision,1);assert.equal(f.epochs.data.providerAccountBinding.accountId,'observed-fixture-account');
 assert.equal((await operations.transcribe({expectedTarget:f.epochs.expectedTarget(),id:'identity-change',uploadId:'voice-bound'})).state,'unknown');assert.equal((await operations.transcribe({expectedTarget:f.epochs.expectedTarget(),id:'new-identity-work',uploadId:'voice-bound'})).state,'rejected');assert.equal(uploads,1);
});
