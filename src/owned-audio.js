import {readFileSync} from 'node:fs';
import {basename,extname} from 'node:path';
import {randomUUID} from 'node:crypto';
const TYPES={mp3:'audio/mpeg',m4a:'audio/mp4',mp4:'audio/mp4',wav:'audio/wav',webm:'audio/webm',ogg:'audio/ogg',oga:'audio/ogg',opus:'audio/ogg',aac:'audio/aac',flac:'audio/flac'};

// Decode once in the OWN context; no decoder/cache files escape its namespace.
// Only segment metadata crosses into Node. Each separate upload is orchestrated
// by Node, with original-deadline guards both before evaluate and before fetch.
export async function decodeAudioInPage({b64,key,maxSeconds,chunkSeconds,expectedIdentity=null}){
  const raw=Uint8Array.from(atob(b64),c=>c.charCodeAt(0)),rate=16000;
  const audio=await new OfflineAudioContext(1,1,rate).decodeAudioData(raw.slice().buffer).catch(()=>null);
  if(!audio||!Number.isFinite(audio.duration)||audio.duration<=0||audio.duration>7200||audio.length>7200*rate)throw Error('could not decode bounded audio file');
  const pcm=new Float32Array(audio.length);
  for(let c=0;c<audio.numberOfChannels;c++){const ch=audio.getChannelData(c);for(let i=0;i<pcm.length;i++)pcm[i]+=ch[i]/audio.numberOfChannels;}
  const cuts=[0],frame=rate/10;
  while(pcm.length-cuts.at(-1)>maxSeconds*rate){const aim=cuts.at(-1)+chunkSeconds*rate;let best=aim,bestEnergy=Infinity;for(let f=Math.max(cuts.at(-1)+frame,aim-10*rate);f<Math.min(pcm.length-frame,aim+10*rate);f+=frame){let e=0;for(let i=f;i<f+frame;i++)e+=pcm[i]*pcm[i];if(e<bestEnergy){bestEnergy=e;best=f+frame/2;}}cuts.push(Math.round(best));}
  cuts.push(pcm.length);
  const map=globalThis.__brazikaiDecodedAudio??=new Map();map.set(key,{pcm,raw,cuts,rate,seconds:audio.duration,expectedIdentity});
  return {seconds:audio.duration,chunks:cuts.length-1,segments:cuts.slice(0,-1).map((start,index)=>({index,startSeconds:start/rate,endSeconds:cuts[index+1]/rate}))};
}
export async function uploadAudioChunkInPage({key,index,name,type,expiresAt,expectedIdentity=null}){
  const item=globalThis.__brazikaiDecodedAudio?.get(key);if(!item)throw Error('decoded audio unavailable');
  const start=item.cuts[index],end=item.cuts[index+1];if(!Number.isInteger(start)||!Number.isInteger(end)||end<=start)throw Error('invalid audio segment');
  let blob;
  if(item.cuts.length===2)blob=new Blob([item.raw],{type});
  else{const samples=item.pcm.subarray(start,end),out=new DataView(new ArrayBuffer(44+samples.length*2));const str=(offset,text)=>[...text].forEach((ch,i)=>out.setUint8(offset+i,ch.charCodeAt(0)));str(0,'RIFF');out.setUint32(4,36+samples.length*2,true);str(8,'WAVEfmt ');out.setUint32(16,16,true);out.setUint16(20,1,true);out.setUint16(22,1,true);out.setUint32(24,item.rate,true);out.setUint32(28,item.rate*2,true);out.setUint16(32,2,true);out.setUint16(34,16,true);str(36,'data');out.setUint32(40,samples.length*2,true);for(let i=0;i<samples.length;i++)out.setInt16(44+i*2,Math.max(-1,Math.min(1,samples[i]))*0x7fff,true);blob=new Blob([out.buffer],{type:'audio/wav'});}
  const form=new FormData();form.append('file',blob,item.cuts.length===2?name:`part${index+1}.wav`);
  // Blob work is complete before the fresh session read. No awaited operation
  // separates this identity check from the actual provider upload.
  const s=await fetch('/api/auth/session',{credentials:'include'}).then(r=>r.json()).catch(()=>({}));
  if(!s.accessToken)throw Error('not logged in to ChatGPT');
  if(expectedIdentity){
    const stored=item.expectedIdentity;
    if(!stored||!Number.isSafeInteger(expectedIdentity.accountBindingRevision)||expectedIdentity.accountBindingRevision<1||!Number.isSafeInteger(expectedIdentity.generation)||expectedIdentity.generation<1||typeof expectedIdentity.epochId!=='string'||!expectedIdentity.epochId||typeof expectedIdentity.accountId!=='string'||!expectedIdentity.accountId||['accountId','accountBindingRevision','epochId','generation'].some(field=>stored[field]!==expectedIdentity[field]))throw Error('OWN_ASR_CONTEXT_BINDING_MISMATCH');
    if(typeof s.account?.id!=='string'||!s.account.id)throw Error('ACCOUNT_IDENTITY_UNAVAILABLE');
    if(s.account.id!==expectedIdentity.accountId)throw Error('OWN_ACCOUNT_MISMATCH');
  }else if(item.expectedIdentity)throw Error('OWN_ASR_CONTEXT_BINDING_MISMATCH');
  if(expiresAt!==null&&Date.now()>=expiresAt)throw Error('OWN_ORIGINAL_MEDIA_EXPIRED');
  const r=await fetch('/backend-api/transcribe',{method:'POST',body:form,credentials:'include',headers:{Authorization:`Bearer ${s.accessToken}`,...((expectedIdentity?.accountId??s.account?.id)?{'chatgpt-account-id':expectedIdentity?.accountId??s.account.id}:{})}});
  const body=await r.text();if(!r.ok)throw Error(`transcribe failed (${r.status})`);const text=(JSON.parse(body).text||'').trim();if(!text)throw Error('empty transcription segment');return text;
}
export async function transcribeAudio(page,path,{guard=()=>{},onBeforeUpload=()=>{},expiresAt=null,expectedIdentity=null}={}){
  await guard();const key=randomUUID(),plan=await page.evaluate(decodeAudioInPage,{b64:readFileSync(path).toString('base64'),key,maxSeconds:540,chunkSeconds:300,expectedIdentity});
  const parts=[];
  try{
    for(const segment of plan.segments){await guard();await onBeforeUpload(segment.index);await guard();const text=await page.evaluate(uploadAudioChunkInPage,{key,index:segment.index,name:basename(path),type:TYPES[extname(path).slice(1).toLowerCase()]??'application/octet-stream',expiresAt,expectedIdentity});await guard();parts.push({...segment,text});}
    if(parts.length!==plan.chunks||parts[0]?.startSeconds!==0||parts.at(-1)?.endSeconds!==plan.seconds||parts.some((p,i)=>i>0&&p.startSeconds!==parts[i-1].endSeconds))throw Error('incomplete audio coverage');
    return {text:parts.map(p=>p.text).join(' '),seconds:plan.seconds,chunks:parts.length,complete:true,segments:parts};
  }finally{await page.evaluate(key=>globalThis.__brazikaiDecodedAudio?.delete(key),key).catch(()=>{});}
}
