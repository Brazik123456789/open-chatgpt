import {custodyMock} from './fixtures/owned-custody-mock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,writeFileSync,readFileSync,existsSync,rmSync,mkdirSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {BrowserEpochs,MAX_ACTIVE_DEFERRAL_MS} from '../src/browser-epochs.js';
import {epochFiles} from '../src/epoch-files.js';
import {createOwnedChromeDriver} from '../src/owned-chrome.js';
import {openChrome} from '../src/chrome.js';
import {ChatGPT} from '../src/chatgpt.js';
import {conversationHistory} from '../src/conversation.js';
import {AccountOperations} from '../src/operations.js';
import {saveUpload,getUpload} from '../src/uploads.js';
import {startServer} from '../src/server.js';
import {validateOwnedBrowserConfig,loadConfig} from '../src/config.js';

function fixture(t) {
 const root=realpathSync(mkdtempSync(join(tmpdir(),'own-epochs-')));let time=1700000000000,stopFails=false,deleteFails=false,free=1000000000;
 const config={version:1,installationId:'fixture-installation',accountId:'fixture-account',identityRoot:join(root,'identity'),operationsRoot:join(root,'operations'),transientRoot:join(root,'transient'),executablePath:join(root,'fixture-browser'),executableSha256:'a'.repeat(64),quotaBytes:1024*1024,minFreeBytes:1000,drainTimeoutMs:50,launchTimeoutMs:50};
 const events=[],contexts=[];
 const driver={async launch({epochId,generation,paths}){
  const context={pages(){throw Error('unexpected browser IO');}},process={pid:12345};let contextClosed=false,exited=false;
  const handle={epochId,generation,process,endpoint:'ws://127.0.0.1:40123/devtools/browser/fixture-owned',context,nonPersistent:true,writers:[{id:'context',async stop(){events.push('context-stop');contextClosed=true;},stopped:()=>contextClosed},{id:'process',async stop(){events.push('process-stop');if(!stopFails)exited=true;},stopped:()=>exited}]};
  this.onProcess(handle);contexts.push(context);return handle;
 }};
 const files={...epochFiles,free:()=>free,remove(path){events.push('delete');if(deleteFails)throw Error('fixture delete failure');epochFiles.remove(path);}};
 custodyMock(driver,config,files);
 const dependencies={driver,files,clock:()=>time,sleep:async ms=>{time+=ms;},schedule:()=>({unref(){}}),cancel(){}};
 const epochs=new BrowserEpochs(config,dependencies);
 t.after(async()=>{stopFails=false;deleteFails=false;await epochs.close().catch(()=>{});rmSync(root,{recursive:true,force:true});});
 return {root,config,epochs,driver,files,dependencies,events,contexts,get now(){return time;},advance(ms){time+=ms;},set stopFails(value){stopFails=value;},set deleteFails(value){deleteFails=value;},set free(value){free=value;},async active(){await epochs.open();epochs.recordLogin({loggedIn:true,accountId:config.accountId});return epochs;}};
}
const media=f=>({sourceId:'fixture:receipt',receivedAt:f.now-1000,expiresAt:f.now+1000});
const upload=(f,id='file',lineage=media(f))=>saveUpload(f.epochs.paths.uploads,{id,name:'fixture.bin',bytes:Buffer.from('fixture').toString('base64'),lineage},{requireLineage:true,ownedEpoch:f.epochs});

test('owned snapshot is inert and config has three separate explicit planes',t=>{
 const f=fixture(t),s=f.epochs.snapshot();assert.equal(s.epochState,'unprepared');assert(!existsSync(f.config.identityRoot));assert.equal(s.authSeed.qualification,'unqualified');assert.equal(s.authSeed.exportImport,false);assert.equal(s.media,false);assert.equal(s.copyInventory.coverage,'incomplete');assert(!JSON.stringify(s).includes(f.root));
 assert.throws(()=>validateOwnedBrowserConfig({...f.config,transientRoot:f.config.operationsRoot}));assert.throws(()=>validateOwnedBrowserConfig({...f.config,transientRoot:join(f.config.identityRoot,'epochs')}));
});
test('each epoch owns a fresh context and starts LOGIN_REQUIRED; auth is never exported across retirement',async t=>{
 const f=fixture(t);const context=await f.epochs.open();assert(f.epochs.isOwnContext(context));assert(!f.epochs.isOwnContext({}));assert.equal(f.epochs.snapshot().epochState,'login_required');assert.throws(()=>f.epochs.assertIO(),/LOGIN_REQUIRED/);
 assert.throws(()=>f.epochs.recordLogin({loggedIn:true,accountId:'other-account'}),/ACCOUNT/);f.epochs.recordLogin({loggedIn:true,accountId:f.config.accountId});f.epochs.assertIO();await f.epochs.retire();
 const next=await f.epochs.open();assert.notEqual(next,context);assert.equal(f.epochs.snapshot().epochState,'login_required');assert.equal(f.epochs.snapshot().generation,2);assert.equal(f.epochs.snapshot().authSeed.exportImport,false);
});
test('original expiry closes admission and Send while an admitted operation has a finite bounded deadline',async t=>{
 const f=fixture(t);await f.active();const lineage=media(f);await upload(f,'one',lineage);const lease=f.epochs.beginOperation('op',{lineages:[lineage]});assert(lease.deadline<=lineage.expiresAt+MAX_ACTIVE_DEFERRAL_MS);
 f.advance(1000);await assert.rejects(upload(f,'late',lineage));assert.throws(()=>f.epochs.assertLease(lease,{newIO:true}));f.epochs.assertLease(lease);
 await f.epochs.maintain();assert.equal(f.epochs.snapshot().epochState,'draining');f.advance(lease.deadline-f.now);assert.throws(()=>f.epochs.assertLease(lease));await f.epochs.maintain();assert.equal(f.epochs.snapshot().epochState,'retired');assert.deepEqual(f.events,['context-stop','process-stop','delete']);
});
test('retirement preserves durable journals and requires positive known process stop before deleting',async t=>{
 const f=fixture(t);await f.active();writeFileSync(join(f.config.operationsRoot,'active.json'),JSON.stringify({id:'unknown',pid:1}));writeFileSync(join(f.config.operationsRoot,'unknown.json'),JSON.stringify({state:'unknown',input:{conversationId:'original-target'}}));const epochRoot=f.epochs.paths.root;
 f.stopFails=true;await assert.rejects(f.epochs.retire(),/CLEANUP/);assert.equal(f.epochs.snapshot().epochState,'cleanup_failed');assert(existsSync(epochRoot));assert(!f.events.includes('delete'));assert.throws(()=>f.epochs.assertIO());await assert.rejects(f.epochs.open());
 f.stopFails=false;await f.epochs.retire();assert(!existsSync(epochRoot));assert.equal(JSON.parse(readFileSync(join(f.config.operationsRoot,'unknown.json'))).input.conversationId,'original-target');assert(existsSync(join(f.config.operationsRoot,'active.json')));
});
test('delete failure is durable HELD and still counts against all-state quota',async t=>{
 const f=fixture(t);await f.active();await upload(f);f.deleteFails=true;await assert.rejects(f.epochs.retire());assert.equal(f.epochs.snapshot().epochState,'cleanup_failed');assert(f.files.bytes(f.config.transientRoot)>0);assert.throws(()=>f.epochs.admitUpload({}));await assert.rejects(f.epochs.open());
 f.deleteFails=false;await f.epochs.retire();assert.equal(f.epochs.snapshot().epochState,'retired');
});
test('capacity measures the whole transient root and min-free, not only the active epoch',async t=>{
 const f=fixture(t);await f.active();const prior=join(f.config.transientRoot,'prior-owned-state');mkdirSync(prior);writeFileSync(join(prior,'bytes'),Buffer.alloc(f.config.quotaBytes));await assert.rejects(upload(f),/STORAGE/);rmSync(prior,{recursive:true});f.free=500;await assert.rejects(upload(f),/STORAGE/);
});
test('receipt age and target survive rotation; expired media conversations are never reopened',async t=>{
 const f=fixture(t);await f.active();const lineage=media(f);await upload(f,'file',lineage);const conversationId=randomUUID();f.epochs.bindConversation(conversationId,[lineage]);await f.epochs.retire();await f.epochs.open();f.epochs.recordLogin({loggedIn:true,accountId:f.config.accountId});assert.throws(()=>f.epochs.assertConversation(conversationId),/CONVERSATION/);await assert.rejects(upload(f,'file',lineage),/IMMUTABLE/);
 f.advance(1000);await assert.rejects(upload(f,'new-id',{...lineage,receivedAt:f.now,expiresAt:f.now+1000}),/ORIGINAL/);assert.equal(f.epochs.data.receipts.file.lineage.expiresAt,lineage.expiresAt);
});
test('a shorter original receipt narrows previously known epoch and conversation expiry',async t=>{
 const f=fixture(t);await f.active();const lineage=media(f);await upload(f,'one',lineage);const id=randomUUID();f.epochs.bindConversation(id,[lineage]);await upload(f,'two',{...lineage,expiresAt:f.now+100});assert.equal(f.epochs.data.receipts.one.lineage.expiresAt,f.now+100);assert.equal(f.epochs.data.conversations[id].minimumExpiresAt,f.now+100);f.advance(100);assert.throws(()=>f.epochs.assertIO());
});
test('prepared and UNKNOWN operations remain durable across rotation with the same account fence',async t=>{
 const f=fixture(t);await f.active();const backend={status:async()=>({loggedIn:true}),ask:async opts=>{await opts.onBeforeSend();throw Error('unconfirmed');},listConversations(){throw Error('must not reopen expired media');}};
 const ops=new AccountOperations(f.config.operationsRoot,backend,f.epochs.paths.uploads,{ownedEpoch:f.epochs});await upload(f);const result=await ops.ask({id:'one',prompt:'fixture',uploadIds:['file']});assert.equal(result.state,'unknown');const saved=ops.get('one');await f.epochs.retire();await f.epochs.open();f.epochs.recordLogin({loggedIn:true,accountId:f.config.accountId});
 const next=new AccountOperations(f.config.operationsRoot,backend,f.epochs.paths.uploads,{ownedEpoch:f.epochs});assert.equal((await next.ask({id:'two',prompt:'new'})).state,'rejected');assert.deepEqual(next.get('one').input,saved.input);f.advance(1000);assert.equal((await next.read('one')).state,'unknown');assert.equal(next.active().id,'one');assert.deepEqual((await next.ask({id:'one',prompt:'fixture',uploadIds:['file']})).input,saved.input);
});
test('owned capability endpoint never calls status or the browser, and raw mutation routes stay closed',async t=>{
 const f=fixture(t);await f.active();const backend={ownedEpoch:f.epochs,status(){throw Error('unexpected navigation');}};const server=await startServer({chatgpt:backend,ownedEpoch:f.epochs,port:0,apiKey:'fixture'});t.after(()=>new Promise(r=>server.close(r)));
 const base='http://127.0.0.1:'+server.address().port,headers={Authorization:'Bearer fixture'};const response=await fetch(base+'/api/brazikai/capabilities',{headers}),s=await response.json();assert.equal(s.ownedEpoch.generation,1);assert.equal(s.media,false);assert.equal(s.ownedEpoch.authSeed.exportImport,false);assert.equal(s.uploadLineage,true);assert.equal(s.durableAsk,true);assert.equal((await fetch(base+'/api/ask',{method:'POST',headers,body:'{}'})).status,409);
});
test('owned ChatGPT rejects foreign context, unmanaged Send and unqualified media before browser IO',async t=>{
 const f=fixture(t);await f.active();assert.throws(()=>new ChatGPT({context:{},ownedEpoch:f.epochs}),/CONTEXT/);const bridge=new ChatGPT({context:f.contexts[0],ownedEpoch:f.epochs});await assert.rejects(bridge.ask({prompt:'fixture',downloadImages:false}),/DURABLE/);assert.throws(()=>bridge.transcribe({audioFile:'unused'}),/MEDIA/);assert.throws(()=>bridge.readAloud({}),/MEDIA/);
});
test('concrete adapter uses its private supervisor launch and fresh newContext, not a live port/default context',async t=>{
 const f=fixture(t),calls=[];let descriptor,paths;
 const context=new EventEmitter();context.close=async()=>context.emit('close');const browser=new EventEmitter();browser.contexts=()=>{throw Error('default context forbidden');};browser.newContext=async options=>{calls.push(options);return context;};browser.close=async()=>browser.emit('disconnected');
 const authority={assertCustody(){},assertAdmission(){},async begin(options){calls.push(options);writeFileSync(join(paths.process,'DevToolsActivePort'),'40123\n/devtools/browser/fixture-owned\n');return 12345;},async stop(){this.stopped={allChildrenReaped:true,epochId:descriptor.epochId,generation:descriptor.generation,namespace:descriptor.namespace,binding:descriptor.binding};return this.stopped;},async purgeAck(){this.stopped=null;},async close(){},abandon(){}};
 const driver=createOwnedChromeDriver(f.config,{supervisorFactory:async()=>authority,browserType:{async connectOverCDP(endpoint,options){calls.push(endpoint);calls.push({connectOptions:options});return browser;}},now:()=>f.now,sleep:async()=>f.advance(10)});
 // The seam fakes only supervisor/slot custody; actual browser endpoint/context
 // wiring remains under test. No helper, OS-child or browser is launched.
 driver.prepareDescriptor=value=>{paths=value.paths;return {schema:2,epochId:value.epochId,generation:value.generation,namespace:paths.root,binding:'b'.repeat(64),inventory:'c'.repeat(64)};};driver.registerDescriptor=async value=>{descriptor=value;};
 const owned=new BrowserEpochs(f.config,{...f.dependencies,driver});await owned.open();assert.deepEqual(calls[0],{headless:false,display:''});assert.equal(calls[1],'ws://127.0.0.1:40123/devtools/browser/fixture-owned');assert.deepEqual(calls[3],{acceptDownloads:false,serviceWorkers:'block'});assert.equal(calls[2].connectOptions.artifactsDir,owned.paths.artifacts);assert.equal(descriptor.namespace,owned.paths.root);assert(!('storageState' in calls[3]));await owned.close();
});
test('explicit owned launch failure cannot fall back to legacy CDP',async t=>{
 const f=fixture(t);let legacyIO=0;const previous=globalThis.fetch;globalThis.fetch=async()=>{legacyIO++;throw Error('legacy forbidden');};t.after(()=>{globalThis.fetch=previous;});let launches=0;const driver={async launch(){launches++;throw Error('fixture launch failure');}};custodyMock(driver,f.config,f.files);
 await assert.rejects(openChrome({ownedBrowser:f.config,ownedDependencies:{...f.dependencies,driver},cdpPort:9339}));assert.equal(legacyIO,0);assert.equal(launches,1);
});
test('owned config is explicitly versioned and does not create ambient HOME settings',t=>{
 const f=fixture(t),file=join(f.root,'settings.json');writeFileSync(file,JSON.stringify({version:1,apiKey:'fixture-private-key-'.repeat(3),ownedBrowser:f.config}),{mode:0o600});const cfg=loadConfig({env:{CHATGPT_BRIDGE_OWNED_CONFIG:file}});assert.equal(cfg.browserMode,'owned-v1');assert.equal(cfg.ownedBrowser.accountId,'fixture-account');assert(!existsSync(f.config.identityRoot));
 writeFileSync(file,JSON.stringify({version:1,apiKey:'REPLACE_WITH_PRIVATE_RANDOM_API_CREDENTIAL',ownedBrowser:f.config}),{mode:0o600});assert.throws(()=>loadConfig({env:{CHATGPT_BRIDGE_OWNED_CONFIG:file}}));
});


test('graceful reopen retains the durable identity, original receipt and next generation without auth import',async t=>{
 const f=fixture(t);await f.active();const original=media(f);await upload(f,'old',original);await f.epochs.close();
 const next=new BrowserEpochs(f.config,f.dependencies);await next.open();assert.equal(next.snapshot().generation,2);assert.equal(next.snapshot().epochState,'login_required');assert.equal(next.data.receipts.old.lineage.expiresAt,original.expiresAt);assert.equal(next.data.authSeed.exportImport,false);await next.close();
});


test('owned durable text operation retains exact complete graph proof and immutable logical target',async t=>{
 const f=fixture(t);await f.active();const id=randomUUID(),user=randomUUID(),answer=randomUUID();let prompt;
 const backend={status:async()=>({loggedIn:true}),async ask(options){prompt=options.prompt;await options.onBeforeSend();return {conversationId:id,messageId:answer};},async getConversation(target){assert.equal(target,id);return {id,...conversationHistory({current_node:answer,mapping:{[user]:{parent:null,message:{id:user,author:{role:'user'},content:{content_type:'text',parts:[prompt]},status:'finished_successfully'}},[answer]:{parent:user,message:{id:answer,author:{role:'assistant'},content:{content_type:'text',parts:['complete fixture answer']},status:'finished_successfully'}}}})};}};
 const operations=new AccountOperations(f.config.operationsRoot,backend,f.epochs.paths.uploads,{ownedEpoch:f.epochs});const result=await operations.ask({id:'complete',prompt:'fixture'});assert.equal(result.state,'completed');assert.equal(result.correlation,'full-graph-parent-chain-v1');assert.equal(result.result.text,'complete fixture answer');assert.equal(result.result.complete,true);assert.equal(result.conversationId,id);assert.equal(operations.active(),null);assert.equal(f.epochs.data.conversations[id].minimumExpiresAt,null);assert.equal((await operations.ask({id:'complete',prompt:'fixture'})).messageId,answer);
});

test('same instance close and reopen reacquires authority and reloads its durable records',async t=>{
 const f=fixture(t),reads=[],locks=[];
 const read=f.files.read,lock=f.files.lock;
 f.files.read=path=>{reads.push(path);return read(path);};
 f.files.lock=path=>{locks.push(path);return lock(path);};
 await f.active();const original=media(f);await upload(f,'kept',original);
 const previous=f.contexts[0];await f.epochs.close();
 assert.equal(f.epochs.prepared,false);assert.equal(f.epochs.data,null);assert.equal(f.epochs.unlock,null);
 assert.equal(existsSync(join(f.config.identityRoot,'authority.lock')),true);
 assert.throws(()=>f.epochs.save(),/AUTHORITY_UNPREPARED/);
 assert.throws(()=>f.epochs.capacity(),/AUTHORITY_UNPREPARED/);
 const before=reads.length;const next=await f.epochs.open();
 assert.notEqual(next,previous);assert.equal(locks.length,2);assert.equal(f.epochs.prepared,true);
 assert(existsSync(join(f.config.identityRoot,'authority.lock')));
 for(const path of [join(f.config.transientRoot,'owner.json'),f.epochs.journal,join(f.config.operationsRoot,'.owned-account.json')])assert(reads.slice(before).includes(path));
 assert.equal(f.epochs.snapshot().generation,2);assert.equal(f.epochs.snapshot().epochState,'login_required');
 assert.equal(f.epochs.data.receipts.kept.lineage.expiresAt,original.expiresAt);
});

test('own preparation persistence failure releases authority and retries a complete preparation',async t=>{
 const f=fixture(t),reads=[];const read=f.files.read,write=f.files.write,lock=f.files.lock;
 let fail=true,locks=0,journalWrites=0;
 f.files.read=path=>{reads.push(path);return read(path);};
 f.files.lock=path=>{locks++;return lock(path);};
 f.files.write=(path,data)=>{
  if(path===f.epochs.journal){journalWrites++;if(fail){fail=false;throw Error('fixture own persistence failure');}}
  return write(path,data);
 };
 await assert.rejects(f.epochs.prepare(),/fixture own persistence failure/);
 assert.equal(f.epochs.prepared,false);assert.equal(f.epochs.data,null);assert.equal(f.epochs.unlock,null);
 assert.equal(existsSync(join(f.config.identityRoot,'authority.lock')),true);assert.equal(f.contexts.length,0);
 const before=reads.length;await f.epochs.prepare();
 assert.equal(locks,2);assert.equal(journalWrites,2);assert.equal(f.epochs.prepared,true);
 for(const path of [join(f.config.transientRoot,'owner.json'),f.epochs.journal,join(f.config.operationsRoot,'.owned-account.json')])assert(reads.slice(before).includes(path));
 assert(existsSync(join(f.config.identityRoot,'authority.lock')));
 await f.epochs.open();assert.equal(locks,2);assert.equal(f.contexts.length,1);assert.equal(f.epochs.snapshot().generation,1);
});


test('guarded recovery accepts only registered terminal authority before exact namespace purge',async t=>{
 const f=fixture(t);await f.active();await upload(f);const prior=f.epochs.paths.root,oldId=f.epochs.current.id;writeFileSync(join(f.config.operationsRoot,'active.json'),JSON.stringify({id:'unknown',state:'unknown'}));
 // In-memory controller loss, no OS child/process is started or killed.
 await f.driver.closeAuthority();f.epochs.prepared=false;f.epochs.unlock=null;f.epochs.data=null;
 f.driver.recoverDescriptor=descriptor=>({allChildrenReaped:true,epochId:descriptor.epochId,namespace:descriptor.namespace,binding:descriptor.binding,deadlineMet:true});
 const next=new BrowserEpochs(f.config,f.dependencies);await next.prepare();assert(!existsSync(prior));assert.equal(next.data.epochs.find(e=>e.id===oldId).state,'retired');assert.equal(JSON.parse(readFileSync(join(f.config.operationsRoot,'active.json'))).id,'unknown');assert.equal(next.data.receipts.file.lineage.sourceId,'fixture:receipt');await next.close();
});
test('free guard with missing terminal proof never purges or reopens a prior epoch',async t=>{
 const f=fixture(t);await f.active();const prior=f.epochs.paths.root;await f.driver.closeAuthority();f.epochs.prepared=false;f.epochs.unlock=null;f.epochs.data=null;
 const next=new BrowserEpochs(f.config,f.dependencies);await assert.rejects(next.prepare(),/unproved/);assert(existsSync(prior));assert(!f.events.includes('delete'));assert.equal(next.prepared,false);
});


test('protocol0 rejects expectedTarget before journal/expiry/ACK/staging and still accepts target-free upload',async t=>{
 const f=fixture(t);await f.active();let acknowledgements=0;f.driver.ackExpiry=async()=>{acknowledgements++;};
 const input={id:'legacy',name:'fixture.bin',bytes:Buffer.from('fixture').toString('base64'),lineage:media(f)},beforeJournal=readFileSync(f.epochs.journal,'utf8'),beforeData=JSON.stringify(f.epochs.data),beforeExpiry=f.epochs.current.minimumExpiresAt;
 assert.equal(beforeExpiry,null);
 assert.throws(()=>saveUpload(f.epochs.paths.uploads,{...input,expectedTarget:{schema:1,epochId:f.epochs.current.id,generation:1,accountBindingRevision:1,namespaceBinding:'a'.repeat(64)}},{requireLineage:true,ownedEpoch:f.epochs}),{status:409});
 assert.equal(readFileSync(f.epochs.journal,'utf8'),beforeJournal);assert.equal(JSON.stringify(f.epochs.data),beforeData);assert.equal(f.epochs.current.minimumExpiresAt,beforeExpiry);assert.equal(acknowledgements,0);assert.deepEqual(readdirSync(f.epochs.paths.uploads),[]);
 const receipt=await saveUpload(f.epochs.paths.uploads,input,{requireLineage:true,ownedEpoch:f.epochs});assert.deepEqual(receipt.lineage,input.lineage);assert.equal(receipt.expectedTarget,undefined);assert.equal(acknowledgements,1);assert.equal(f.epochs.current.minimumExpiresAt,input.lineage.expiresAt);assert.deepEqual(readdirSync(f.epochs.paths.uploads),['legacy']);assert.equal(readFileSync(receipt.path,'utf8'),'fixture');
});
