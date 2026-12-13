import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {transcribeAudio,uploadAudioChunkInPage} from '../src/owned-audio.js';
import {ChatGPT} from '../src/chatgpt.js';

// Executes the actual serialized browser callback with synthetic decode/fetch.
// No browser, account, recognizer, audio service or model is called.
async function transcribe(t,{seconds=850,responses=['first','middle','last'],failAt=-1,sessions=null,expectedIdentity=null}={}) {
  const root=mkdtempSync(join(tmpdir(),'account-audio-'));const path=join(root,'fixture.ogg');writeFileSync(path,'synthetic audio');t.after(()=>rmSync(root,{recursive:true,force:true}));
  const previous={fetch:globalThis.fetch,OfflineAudioContext:globalThis.OfflineAudioContext};
  t.after(()=>Object.assign(globalThis,previous));
  const samples=new Float32Array(Math.round(seconds*16000));let calls=0,authCalls=0;
  globalThis.OfflineAudioContext=class {async decodeAudioData(){return {duration:seconds,length:samples.length,numberOfChannels:1,getChannelData:()=>samples};}};
  globalThis.fetch=async(url,options)=>{
    if(url==='/api/auth/session'){const session=sessions?sessions[Math.min(authCalls++,sessions.length-1)]:{accessToken:'synthetic'};return {ok:true,json:async()=>session};}
    if(expectedIdentity)assert.equal(options.headers['chatgpt-account-id'],expectedIdentity.accountId);
    assert.equal(url,'/backend-api/transcribe');const index=calls++;
    return {ok:index!==failAt,status:index===failAt?500:200,text:async()=>JSON.stringify({text:responses[index]??''})};
  };
  const page={isClosed:()=>false,url:()=> 'https://chatgpt.com/',evaluate:async(fn,arg)=>fn(arg)};
  const bridge=new ChatGPT({context:{pages:()=>[page]}});
  return {result:expectedIdentity?transcribeAudio(page,path,{expectedIdentity}):bridge.transcribe({audioFile:path}),calls:()=>calls};
}
test('complete long audio preserves first/middle/last and contiguous full coverage',async t=>{
  const f=await transcribe(t);const result=await f.result;
  assert.equal(result.complete,true);assert.equal(result.text,'first middle last');assert.equal(result.chunks,3);assert.equal(result.segments[0].startSeconds,0);
  assert.equal(result.segments.at(-1).endSeconds,result.seconds);
  for(let i=1;i<result.segments.length;i++)assert.equal(result.segments[i].startSeconds,result.segments[i-1].endSeconds);
});
for(const index of [0,1,2])test(`empty segment ${index} fails the entire transcript`,async t=>{
  const responses=['first','middle','last'];responses[index]='';const f=await transcribe(t,{responses});await assert.rejects(f.result,/empty transcription segment/);assert.equal(f.calls(),index+1);
});
test('failed middle segment fails entire transcript without sending partial prompt',async t=>{
  const f=await transcribe(t,{failAt:1});await assert.rejects(f.result,/transcribe failed/);assert.equal(f.calls(),2);
});
test('short single-segment audio has complete coverage and rejects empty result',async t=>{
  const f=await transcribe(t,{seconds:2,responses:['short']});const r=await f.result;assert.equal(r.complete,true);assert.equal(r.segments[0].text,'short');assert.equal(r.segments[0].endSeconds,2);
});

const expectedOwnedIdentity=Object.freeze({accountId:'fixture-account-A',accountBindingRevision:1,epochId:'00000000-0000-4000-8000-000000000001',generation:1});
for(const [label,session,error] of [
 ['wrong',{accessToken:'synthetic',account:{id:'fixture-account-B'}},/OWN_ACCOUNT_MISMATCH/],
 ['missing',{accessToken:'synthetic',account:{}},/ACCOUNT_IDENTITY_UNAVAILABLE/],
])test(`owned ASR ${label} fresh account never uploads even its first chunk`,async t=>{
 const f=await transcribe(t,{seconds:2,sessions:[session],expectedIdentity:expectedOwnedIdentity});await assert.rejects(f.result,error);assert.equal(f.calls(),0);
});
test('owned ASR checks stable identity independently after every chunk auth await',async t=>{
 const f=await transcribe(t,{sessions:[{accessToken:'synthetic',account:{id:'fixture-account-A'}},{accessToken:'synthetic',account:{id:'fixture-account-B'}}],expectedIdentity:expectedOwnedIdentity});await assert.rejects(f.result,/OWN_ACCOUNT_MISMATCH/);assert.equal(f.calls(),1);
});

for(const field of ['epochId','generation','accountBindingRevision'])test(`owned chunk ${field} must match its decode context binding`,async t=>{
 const previous={fetch:globalThis.fetch,decoded:globalThis.__brazikaiDecodedAudio};t.after(()=>{globalThis.fetch=previous.fetch;globalThis.__brazikaiDecodedAudio=previous.decoded;});let uploads=0;
 globalThis.__brazikaiDecodedAudio=new Map([['bound-fixture',{raw:Uint8Array.of(1),pcm:Float32Array.of(0),cuts:[0,1],rate:16000,expectedIdentity:expectedOwnedIdentity}]]);
 globalThis.fetch=async url=>{if(url==='/api/auth/session')return {json:async()=>({accessToken:'synthetic',account:{id:'fixture-account-A'}})};uploads++;throw Error('must not upload');};
 const changed={...expectedOwnedIdentity,[field]:field==='epochId'?'changed-epoch':2};await assert.rejects(uploadAudioChunkInPage({key:'bound-fixture',index:0,name:'fixture.wav',type:'audio/wav',expiresAt:null,expectedIdentity:changed}),/CONTEXT_BINDING_MISMATCH/);assert.equal(uploads,0);
});
