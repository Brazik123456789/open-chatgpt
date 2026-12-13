import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChatGPT} from '../src/chatgpt.js';
import {startServer} from '../src/server.js';

const conversationId='11111111-1111-4111-8111-111111111111';
const blocked=()=>{throw Object.assign(Error('unknown profile fence'),{status:409});};
function noBrowser(){return {pages:()=>{throw Error('Browser must not be used by a fenced mutation');}};}

test('every public account mutation rejects before UI, backend write or local media read',async()=>{
  const chat=new ChatGPT({context:noBrowser()}),writes=[];chat.operationGuard=blocked;
  chat.backend=async(path,options={})=>{writes.push({path,options});return{memories:[{id:'memory',content:'fixture'}]};};
  const calls=[
    ()=>chat.ask({prompt:'fixture'}),()=>chat.transcribe({audioFile:'/fixture/not-read.ogg'}),
    ()=>chat.rate({rating:'good'}),()=>chat.regenerate({mode:'try_again'}),()=>chat.readAloud({}),
    ...['pin','unpin','archive','unarchive','rename'].map(action=>()=>chat.manageConversation({conversationId,action,title:'fixture'})),
    ()=>chat.deleteMemory({memoryId:'memory'}),
  ];
  for(const call of calls)await assert.rejects(call(),{status:409});
  assert.deepEqual(writes,[]);
});
test('central backend fence blocks all write verbs and preserves read-only search',async()=>{
  const calls=[],page={url:()=> 'https://chatgpt.com/',isClosed:()=>false,evaluate:async(fn,input)=>{calls.push(input);return{status:200,body:{fixture:true}};}};
  const chat=new ChatGPT({context:{pages:()=>[page]}});chat.operationGuard=blocked;
  for(const method of ['POST','PATCH','DELETE','PUT'])await assert.rejects(chat.backend('/backend-api/fixture',{method,body:{fixture:true}}),{status:409});
  assert.equal(calls.length,0);
  await chat.backend('/backend-api/conversation/'+conversationId);await chat.backend('/backend-api/global/search',{method:'POST',body:{query:'fixture'}});
  assert.equal(calls.length,2);
});
test('fence appearing during memory lookup still blocks the subsequent DELETE',async()=>{
  let fenced=false;const calls=[];
  const page={url:()=> 'https://chatgpt.com/',isClosed:()=>false,evaluate:async(fn,input)=>{calls.push(input);fenced=true;return{status:200,body:{memories:[{id:'memory',content:'fixture'}]}};}};
  const chat=new ChatGPT({context:{pages:()=>[page]}});chat.operationGuard=()=>{if(fenced)blocked();};
  await assert.rejects(chat.deleteMemory({memoryId:'memory'}),{status:409});assert.equal(calls.length,1);assert.equal(calls[0].method,'GET');
});
test('installed unresolved receipt guard covers REST and actual MCP mutations; history remains readable',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mutation-fence-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'operations'));writeFileSync(join(root,'operations','active.json'),JSON.stringify({id:'unknown',pid:process.pid}));
  const chat=new ChatGPT({context:noBrowser()}),writes=[];chat.status=async()=>({loggedIn:true});
  chat.backend=async(path,options={})=>{
    if(options.method&&options.method!=='GET')writes.push({path,options});
    if(path==='/backend-api/memories')return{memories:[{id:'memory',content:'fixture'}]};
    return{current_node:'answer',mapping:{user:{parent:null,message:{id:'user',author:{role:'user'},content:{content_type:'text',parts:['old question']}}},answer:{parent:'user',message:{id:'answer',author:{role:'assistant'},status:'finished_successfully',content:{content_type:'text',parts:['old answer']}}}}};
  };
  const server=await startServer({chatgpt:chat,port:0,apiKey:'fixture',stateRoot:root});t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`,headers={authorization:'Bearer fixture','content-type':'application/json',accept:'application/json, text/event-stream'};
  const post=path=>fetch(base+path,{method:'POST',headers,body:JSON.stringify({title:'fixture'})});
  for(const action of ['pin','unpin','archive','unarchive','rename'])assert.equal((await post('/api/conversations/'+conversationId+'/'+action)).status,409);
  assert.equal((await fetch(base+'/api/memories/memory',{method:'DELETE',headers})).status,409);
  let sequence=0;
  const tool=async(name,args)=>{
    const response=await fetch(base+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:++sequence,method:'tools/call',params:{name,arguments:args}})});
    const text=await response.text();
    return text.startsWith('event:')||text.startsWith('data:')?JSON.parse(text.split('\n').find(line=>line.startsWith('data: ')).slice(6)):JSON.parse(text);
  };
  for(const [name,args] of [['chatgpt_manage_conversation',{conversation_id:conversationId,action:'archive'}],['chatgpt_delete_memory',{memory_id:'memory'}]]){
    const result=await tool(name,args);assert.equal(result.result?.isError,true);assert.match(JSON.stringify(result),/unresolved operation/);
  }
  assert.deepEqual(writes,[]);
  const history=await fetch(base+'/api/conversations/'+conversationId,{headers});assert.equal(history.status,200);assert.equal((await history.json()).graph.complete,true);
  const read=await tool('chatgpt_get_conversation',{conversation_id:conversationId});assert.notEqual(read.result?.isError,true);assert.match(JSON.stringify(read),/old answer/);
  assert.equal((await fetch(base+'/api/memories',{headers})).status,200);assert.deepEqual(writes,[]);
});

test('backend write rechecks a fence that appeared during page readiness',async()=>{
  let fenced=false,evaluations=0;
  const page={url:()=> 'https://chatgpt.com/',isClosed:()=>false,evaluate:async()=>{evaluations++;return{status:200,body:{}};}};
  const chat=new ChatGPT({context:{pages:()=>{queueMicrotask(()=>{fenced=true;});return[page];}}});
  chat.operationGuard=()=>{if(fenced)blocked();};
  await assert.rejects(chat.backend('/backend-api/conversation/'+conversationId,{method:'PATCH',body:{title:'fixture'}}),{status:409});
  assert.equal(evaluations,0);
});
