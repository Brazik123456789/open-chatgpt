import test from 'node:test';
import assert from 'node:assert/strict';
import {ChatGPT,isChatGptUrl,fetchImagesInPage} from '../src/chatgpt.js';
import {saveUpload} from '../src/uploads.js';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('ChatGPT origin comparison rejects hostname prefixes and embedded credentials',()=>{
 assert(isChatGptUrl('https://chatgpt.com/c/abc'));assert(!isChatGptUrl('https://chatgpt.com.evil.example'));assert(!isChatGptUrl('https://u:p@chatgpt.com'));assert(!isChatGptUrl('http://chatgpt.com'));
});
test('image CDN fetch never receives the ChatGPT bearer or cookies',async t=>{
 const prior=globalThis.fetch,calls=[];t.after(()=>{globalThis.fetch=prior;});
 globalThis.fetch=async(url,options={})=>{calls.push({url,options});if(url==='/api/auth/session')return{json:async()=>({accessToken:'synthetic-secret'})};if(url.startsWith('/backend-api/'))return{json:async()=>({download_url:'https://cdn.example/image',file_name:'fixture.png'})};return{headers:new Headers({'content-type':'image/png'}),arrayBuffer:async()=>Uint8Array.from([1,2,3]).buffer};};
 await fetchImagesInPage({conversationId:'synthetic',ids:['one']});const download=calls.at(-1);assert.deepEqual(download.options.headers,{});assert.equal(download.options.credentials,'omit');
});
test('an active draft is preserved without navigating or typing',async()=>{
 let navigations=0;const page={isClosed:()=>false,url:()=> 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111',evaluate:async()=>({draft:true,streaming:false}),goto:async()=>{navigations++;}};
 const bridge=new ChatGPT({context:{pages:()=>[page]}});await assert.rejects(bridge.ask({prompt:'fixture'}),/existing draft/);assert.equal(navigations,0);
});
test('upload IDs are idempotent and filenames cannot traverse directories',t=>{
 const root=mkdtempSync(join(tmpdir(),'open-chatgpt-upload-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const input={id:'fixture',name:'../../private.txt',bytes:Buffer.from('fixture').toString('base64')};
 const a=saveUpload(root,input),b=saveUpload(root,input);assert.equal(a.path,b.path);assert.equal(readFileSync(a.path,'utf8'),'fixture');assert(a.path.startsWith(join(root,'fixture')));assert.throws(()=>saveUpload(root,{...input,bytes:Buffer.from('changed').toString('base64')}));assert.throws(()=>saveUpload(root,{...input,id:'../escape'}));
});
