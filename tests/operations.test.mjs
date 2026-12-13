import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {conversationHistory} from '../src/conversation.js';
import {AccountOperations} from '../src/operations.js';
import {saveUpload,getUpload} from '../src/uploads.js';
import {MEDIA_TTL_MS,validateLineage} from '../src/lineage.js';
import {startServer} from '../src/server.js';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'account-operations-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const histories=new Map(),calls=[];let behavior='ok',active=0,maxActive=0;
  const backend={
    async status(){return {loggedIn:behavior!=='logged-out',plan:'fixture'};},
    async listProjects(){return {projects:[{id:'p'}]};},
    async listConversations(){return {conversations:[...histories].map(([id])=>({id}))};},
    async getConversation(id){
      const saved=histories.get(id)??{id,messages:[]},mapping={};let parent=null;
      for(const item of saved.messages){mapping[item.id]={parent,message:{id:item.id,author:{role:item.role},content:{content_type:'text',parts:[item.text]},status:item.status}};parent=item.id;}
      return {id,...conversationHistory({current_node:parent,mapping})};
    },
    async ask(options){
      calls.push(options);maxActive=Math.max(maxActive,++active);
      try {
        if(behavior==='before-send')throw Error('private error /some/secret/path');
        await options.onBeforeSend();
        const receipt=JSON.parse(readFileSync(join(root,'operations',options.operationId+'.json'),'utf8'));
        assert.equal(receipt.state,'sending');
        const id=options.conversationId??randomUUID(),mid=randomUUID();
        const messages=histories.get(id)?.messages??[];
        histories.set(id,{id,messages:[...messages,{id:randomUUID(),role:'user',text:options.prompt},{id:mid,role:'assistant',text:'fixture answer',status:'finished_successfully'}]});
        if(behavior==='after-send')throw Error('transport disconnected');
        if(behavior==='wrong-prompt')histories.get(id).messages.at(-2).text='foreign';
        if(behavior==='partial')histories.get(id).messages.at(-1).status='in_progress';
        await new Promise(r=>setTimeout(r,10));
        return {conversationId:id,messageId:mid,text:'unqualified text'};
      } finally {active--;}
    },
    async transcribe(){return {text:'first last',complete:true,seconds:12,chunks:2,segments:[{index:0,startSeconds:0,endSeconds:6,text:'first'},{index:1,startSeconds:6,endSeconds:12,text:'last'}]};},
  };
  const ops=new AccountOperations(join(root,'operations'),backend,join(root,'uploads'));
  return {root,ops,backend,histories,calls,set behavior(v){behavior=v},get maxActive(){return maxActive}};
}
test('durable before-Send receipt, exact correlation and same-ID immutable/no replay',async t=>{
  const f=fixture(t),input={id:'one',prompt:'hello',metadata:{topic:7,quote:'q'}};
  const op=await f.ops.ask(input);assert.equal(op.state,'completed');assert.equal(op.result.text,'fixture answer');
  assert.deepEqual(op.input.metadata,input.metadata);assert.equal(f.ops.active(),null);assert.equal(f.calls[0].downloadImages,false);
  assert.equal((await f.ops.ask(input)).messageId,op.messageId);assert.equal(f.calls.length,1);
  assert.throws(()=>f.ops.ask({...input,prompt:'changed'}),{status:409});
  assert.throws(()=>f.ops.ask({...input,model:'unsupported'}),{status:400});
  assert.throws(()=>f.ops.ask({...input,id:'active'}),{status:400});
});
test('one browser queue serializes two topics and duplicate in-flight ID',async t=>{
  const f=fixture(t),one=f.ops.ask({id:'one',prompt:'topic A'}),duplicate=f.ops.ask({id:'one',prompt:'topic A'}),two=f.ops.ask({id:'two',prompt:'topic B'});
  assert.equal(one,duplicate);const result=await Promise.all([one,two]);assert.ok(result.every(x=>x.state==='completed'));assert.equal(f.maxActive,1);assert.equal(f.calls.length,2);
});
test('definite failure before boundary is rejected and releases fence without leaking error',async t=>{
  const f=fixture(t);f.behavior='before-send';const op=await f.ops.ask({id:'one',prompt:'hello'});
  assert.equal(op.state,'rejected');assert.equal(f.ops.active(),null);assert.ok(!JSON.stringify(op).includes('/some/secret'));
});
for(const behavior of ['wrong-prompt','partial'])test(`${behavior} retains unknown fence and cannot start another topic`,async t=>{
  const f=fixture(t);f.behavior=behavior;const op=await f.ops.ask({id:'one',prompt:'hello'});assert.equal(op.state,'unknown');
  assert.equal((await f.ops.ask({id:'two',prompt:'other'})).state,'rejected');assert.equal(f.calls.length,1);
  assert.equal((await f.ops.read('one')).state,'unknown');
});
test('lost response restart reconciles exact marker + finished message without replay',async t=>{
  const f=fixture(t);f.behavior='after-send';const op=await f.ops.ask({id:'one',prompt:'hello'});assert.equal(op.state,'unknown');
  writeFileSync(join(f.root,'operations','active.json'),JSON.stringify({id:'one',pid:2147483647}));
  const recovered=new AccountOperations(join(f.root,'operations'),f.backend,join(f.root,'uploads'));
  const result=await recovered.read('one');assert.equal(result.state,'completed');assert.equal(result.result.text,'fixture answer');assert.equal(f.calls.length,1);assert.equal(recovered.active(),null);
  assert.equal((await recovered.ask({id:'one',prompt:'hello'})).state,'completed');assert.equal(f.calls.length,1);
});
test('restart partial history stays unknown and prepared receipt is never re-executed',async t=>{
  const f=fixture(t);f.behavior='partial';await f.ops.ask({id:'one',prompt:'hello'});
  writeFileSync(join(f.root,'operations','active.json'),JSON.stringify({id:'one',pid:2147483647}));
  const recovered=new AccountOperations(join(f.root,'operations'),f.backend,join(f.root,'uploads'));assert.equal((await recovered.read('one')).state,'unknown');
  const prepared={id:'prepared',state:'prepared'};writeFileSync(join(f.root,'operations','prepared.json'),JSON.stringify(prepared));
  assert.equal((await recovered.read('prepared')).state,'rejected');assert.equal(f.calls.length,1);
});
test('upload source age and ID content remain immutable, expiry inherited by late copies',t=>{
  const f=fixture(t),receivedAt=Date.now()-6*24*60*60*1000,lineage={sourceId:'telegram:fixture:7',receivedAt,expiresAt:receivedAt+MEDIA_TTL_MS};
  const input={id:'file',name:'voice.ogg',bytes:Buffer.from('voice').toString('base64'),lineage};
  const uploaded=saveUpload(join(f.root,'uploads'),input,{requireLineage:true});assert.deepEqual(uploaded.lineage,lineage);
  assert.deepEqual(getUpload(join(f.root,'uploads'),'file').lineage,lineage);
  const later=saveUpload(join(f.root,'uploads'),{...input,id:'late_copy'},{requireLineage:true});assert.equal(later.lineage.expiresAt,uploaded.lineage.expiresAt);
  assert.throws(()=>saveUpload(join(f.root,'uploads'),{...input,lineage:{...lineage,receivedAt:receivedAt+1,expiresAt:lineage.expiresAt+1}}),{status:409});
  assert.throws(()=>saveUpload(join(f.root,'uploads'),{...input,id:'expired',lineage:{...lineage,receivedAt:1,expiresAt:1+MEDIA_TTL_MS}}),{status:400});
  assert.throws(()=>saveUpload(join(f.root,'uploads'),{...input,id:'missing',lineage:undefined},{requireLineage:true}),{status:400});
});
test('real bounded HTTP exposes truthful capabilities, durable result, private upload+voice',async t=>{
  const f=fixture(t),server=await startServer({chatgpt:f.backend,port:0,apiKey:'fixture',stateRoot:f.root});t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`,call=async(path,body)=>{const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer fixture'},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
  const cap=await call('/api/brazikai/capabilities');assert.equal(cap.body.modelSelection,false);assert.deepEqual(cap.body.models,[]);assert.equal(cap.body.durableAsk,true);
  const receivedAt=Date.now(),lineage={sourceId:'fixture:voice',receivedAt,expiresAt:receivedAt+MEDIA_TTL_MS};
  assert.equal((await call('/api/brazikai/upload',{id:'voice',name:'voice.ogg',bytes:Buffer.from('voice').toString('base64'),lineage})).status,200);
  const voice=await call('/api/brazikai/transcribe',{uploadId:'voice'});assert.equal(voice.body.complete,true);assert.deepEqual(voice.body.lineage,lineage);
  assert.equal((await call('/api/brazikai/transcribe',{audioFile:'/etc/passwd'})).status,400);
  assert.equal((await call('/api/brazikai/ask',{id:'bad',prompt:'x',model:'fake'})).status,400);
  const ask=await call('/api/brazikai/ask',{id:'one',prompt:'HTTP fixture',uploadIds:['voice'],metadata:{topic:7}});assert.equal(ask.body.operation.state,'completed');
  assert.equal((await call('/api/brazikai/operations/one')).body.operation.messageId,ask.body.operation.messageId);
  assert.equal((await call('/api/brazikai/ask',{id:'one',prompt:'changed'})).status,409);
});

test('completed receipt survives crash before active-fence cleanup',async t=>{
  const f=fixture(t),op=await f.ops.ask({id:'one',prompt:'hello'});
  writeFileSync(join(f.root,'operations','active.json'),JSON.stringify({id:'one',pid:2147483647}));
  const recovered=new AccountOperations(join(f.root,'operations'),f.backend,join(f.root,'uploads'));
  assert.equal((await recovered.read('one')).state,'completed');assert.equal(recovered.active(),null);assert.equal(f.calls.length,1);
});
test('active unknown fence blocks unmanaged browser asks through installed guard',async t=>{
  const f=fixture(t);f.behavior='partial';await f.ops.ask({id:'one',prompt:'hello'});
  const server=await startServer({chatgpt:f.backend,port:0,apiKey:'fixture',stateRoot:f.root});t.after(()=>new Promise(r=>server.close(r)));
  assert.throws(()=>f.backend.operationGuard(),{status:409});assert.doesNotThrow(()=>f.backend.operationGuard('one'));
});

test('operator shorter lineage is accepted; zero, future and greater-than-seven-day lifetime reject',t=>{
  const f=fixture(t),receivedAt=Date.now()-1000;
  for(const lifetime of [86400000,MEDIA_TTL_MS]){
    const lineage={sourceId:'operator:fixture',receivedAt,expiresAt:receivedAt+lifetime};
    const id='short_'+lifetime;const input={id,name:'fixture.bin',bytes:Buffer.from('fixture').toString('base64'),lineage};
    assert.deepEqual(saveUpload(join(f.root,'uploads'),input,{requireLineage:true}).lineage,lineage);
    assert.throws(()=>saveUpload(join(f.root,'uploads'),{...input,lineage:{...lineage,sourceId:'changed'}},{requireLineage:true}),{status:409});
  }
  for(const expiresAt of [receivedAt,receivedAt-1,receivedAt+MEDIA_TTL_MS+1])assert.throws(()=>validateLineage({sourceId:'fixture',receivedAt,expiresAt}),{status:400});
  assert.throws(()=>validateLineage({sourceId:'fixture',receivedAt:Date.now()+10000,expiresAt:Date.now()+20000}),{status:400});
});
