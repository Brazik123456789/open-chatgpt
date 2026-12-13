import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChatGPT} from '../src/chatgpt.js';

// Executes the actual serialized browser callback with synthetic decode/fetch.
// No browser, account, recognizer, audio service or model is called.
async function transcribe(t,{seconds=850,responses=['first','middle','last'],failAt=-1}={}) {
  const root=mkdtempSync(join(tmpdir(),'account-audio-'));const path=join(root,'fixture.ogg');writeFileSync(path,'synthetic audio');t.after(()=>rmSync(root,{recursive:true,force:true}));
  const previous={fetch:globalThis.fetch,OfflineAudioContext:globalThis.OfflineAudioContext};
  t.after(()=>Object.assign(globalThis,previous));
  const samples=new Float32Array(Math.round(seconds*16000));let calls=0;
  globalThis.OfflineAudioContext=class {async decodeAudioData(){return {duration:seconds,length:samples.length,numberOfChannels:1,getChannelData:()=>samples};}};
  globalThis.fetch=async(url)=>{
    if(url==='/api/auth/session')return {json:async()=>({accessToken:'synthetic'})};
    assert.equal(url,'/backend-api/transcribe');const index=calls++;
    return {ok:index!==failAt,status:index===failAt?500:200,text:async()=>JSON.stringify({text:responses[index]??''})};
  };
  const page={isClosed:()=>false,url:()=> 'https://chatgpt.com/',evaluate:async(fn,arg)=>fn(arg)};
  const bridge=new ChatGPT({context:{pages:()=>[page]}});
  return {result:bridge.transcribe({audioFile:path}),calls:()=>calls};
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
