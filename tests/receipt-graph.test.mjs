import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChatGPT} from '../src/chatgpt.js';
import {AccountOperations} from '../src/operations.js';

const conversationId='11111111-1111-4111-8111-111111111111';
const node=(id,parent,role,text='',more={})=>({parent,message:{id,author:{role},content:{content_type:'text',parts:[text]},...more}});
const image=(id,parent,role,more={})=>node(id,parent,role,'',{content:{content_type:'multimodal_text',parts:[{content_type:'image_asset_pointer',asset_pointer:'fixture-only'}]},...more});
const done={status:'finished_successfully',channel:'final',recipient:'all'};
async function fixture(t,graph) {
  const root=mkdtempSync(join(tmpdir(),'receipt-graph-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const chat=new ChatGPT({context:{pages:()=>{throw Error('No browser in fixture');}}});let prompt,asks=0;
  chat.status=async()=>({loggedIn:true});
  chat.ask=async options=>{asks++;prompt=options.prompt;await options.onBeforeSend();throw Error('lost response');};
  chat.listConversations=async()=>({conversations:[{id:conversationId}]});
  chat.backend=async()=>graph(prompt);
  const operations=new AccountOperations(join(root,'operations'),chat,join(root,'uploads'));
  const original=await operations.ask({id:'request',prompt:'our text'});assert.equal(original.state,'unknown');
  const history=await chat.getConversation(conversationId),recovered=await operations.read('request');
  return {operations,history,recovered,get asks(){return asks}};
}
const graph=(mapping,current_node)=>({mapping,current_node});

test('lost response never correlates through image-only assistant and foreign attachment-only user',async t=>{
  const f=await fixture(t,prompt=>graph({
    ours:node('our-user',null,'user',prompt),
    image:image('our-image','ours','assistant',done),
    foreign:image('foreign-user','image','user'),
    later:node('foreign-answer','foreign','assistant','answer to another attachment',done),
  },'later'));
  assert.deepEqual(f.history.messages.map(m=>m.id),['our-user','our-image','foreign-user','foreign-answer']);
  assert.equal(f.history.messages[1].text,'');assert.equal(f.history.messages[2].text,'');
  assert.equal(f.history.graph.complete,true);assert.equal(f.history.graph.nodes.length,4);
  assert.equal(f.recovered.state,'unknown');assert.equal(f.recovered.result,undefined);assert.equal(f.operations.active().id,'request');assert.equal(f.asks,1);
  assert.equal((await f.operations.ask({id:'request',prompt:'our text'})).state,'unknown');assert.equal(f.asks,1);
});
test('hidden foreign user is still a hard turn boundary',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),hidden:image('hidden','ours','user',{metadata:{is_visually_hidden_from_conversation:true}}),later:node('later','hidden','assistant','foreign',done)},'later'));
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
test('image-only completed answer cannot be replaced by a later text node in the same branch',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),image:image('image','ours','assistant',done),later:node('later','image','assistant','different public response',done)},'later'));
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
for(const kind of ['opaque','missing-parent','cycle','missing-parent-field'])test(`${kind} ancestry remains UNKNOWN and fenced`,async t=>{
  const f=await fixture(t,prompt=>{
    const mapping={ours:node('ours',null,'user',prompt),answer:node('answer','ours','assistant','answer',done)};
    if(kind==='opaque'){mapping.opaque={parent:'ours',message:null};mapping.answer.parent='opaque';}
    if(kind==='missing-parent')mapping.answer.parent='absent';
    if(kind==='cycle'){mapping.a={parent:'b',message:null};mapping.b={parent:'a',message:null};}
    if(kind==='missing-parent-field')delete mapping.answer.parent;
    return graph(mapping,'answer');
  });
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
test('multiple completed branches remain ambiguous even when only one is currently visible',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),first:node('first','ours','assistant','first answer',done),second:node('second','ours','assistant','another answer',done)},'first'));
  assert.equal(f.history.messages.length,2);assert.equal(f.history.graph.nodes.length,3);assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
test('duplicate exact marker on an inactive branch stays UNKNOWN',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),duplicate:node('duplicate',null,'user',prompt),answer:node('answer','ours','assistant','answer',done)},'answer'));
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
test('a unique complete direct answer is recovered and clears only its own fence',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),answer:node('answer','ours','assistant','own answer',done),foreign:image('foreign','answer','user'),later:node('later','foreign','assistant','foreign answer',done)},'later'));
  assert.equal(f.recovered.state,'completed');assert.equal(f.recovered.messageId,'answer');assert.equal(f.recovered.result.text,'own answer');assert.equal(f.operations.active(),null);assert.equal(f.asks,1);
});
test('tool and hidden reasoning nodes preserve ancestry within our turn',async t=>{
  const f=await fixture(t,prompt=>graph({
    root:{parent:null,message:null},ours:node('ours','root','user',prompt),
    reasoning:node('reasoning','ours','assistant','private reasoning',{status:'finished_successfully',channel:'analysis',metadata:{is_visually_hidden_from_conversation:true}}),
    toolCall:node('call','reasoning','assistant','tool call',{status:'finished_successfully',channel:'analysis',recipient:'fixture-tool'}),
    tool:node('tool','toolCall','tool','tool data'),answer:node('answer','tool','assistant','own final',done),
  },'answer'));
  assert.equal(f.history.messages.length,6);assert.equal(f.recovered.state,'completed');assert.equal(f.recovered.messageId,'answer');assert.equal(f.operations.active(),null);
});
test('partial public assistant never qualifies via a later opaque boundary',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),partial:node('partial','ours','assistant','partial',{status:'in_progress',channel:'final'}),opaque:{parent:'partial',message:{id:'opaque',author:{role:'unknown'},content:{content_type:'unknown'}}},later:node('later','opaque','assistant','later',done)},'later'));
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});

test('incomplete earlier public response is a boundary, not permission to choose later text',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),partial:node('partial','ours','assistant','partial',{status:'in_progress',channel:'final'}),later:node('later','partial','assistant','later',done)},'later'));
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
test('completed inactive branch cannot qualify a partial active branch',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),completed:node('completed','ours','assistant','old branch',done),partial:node('partial','ours','assistant','active branch',{status:'in_progress',channel:'final'})},'partial'));
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
test('a completed public item followed by continuing work stays UNKNOWN',async t=>{
  const f=await fixture(t,prompt=>graph({ours:node('ours',null,'user',prompt),answer:node('answer','ours','assistant','first item',done),continuation:node('continuation','answer','assistant','work continues',{status:'in_progress',channel:'analysis'})},'continuation'));
  assert.equal(f.recovered.state,'unknown');assert.ok(f.operations.active());
});
test('duplicate exact marker across conversations is ambiguous even if one answer is partial',async t=>{
  const root=mkdtempSync(join(tmpdir(),'receipt-duplicate-chats-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const other='22222222-2222-4222-8222-222222222222';let prompt,asks=0;
  const chat=new ChatGPT({context:{pages:()=>[]}});chat.status=async()=>({loggedIn:true});
  chat.ask=async options=>{asks++;prompt=options.prompt;await options.onBeforeSend();throw Error('lost response');};
  chat.listConversations=async()=>({conversations:[{id:conversationId},{id:other}]});
  chat.backend=async path=>graph({ours:node('ours',null,'user',prompt),answer:node('answer','ours','assistant','answer',{...done,status:path.endsWith(other)?'in_progress':'finished_successfully'})},'answer');
  const operations=new AccountOperations(join(root,'ops'),chat,join(root,'uploads'));await operations.ask({id:'request',prompt:'our text'});
  assert.equal((await operations.read('request')).state,'unknown');assert.ok(operations.active());assert.equal(asks,1);
});
