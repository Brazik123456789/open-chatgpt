import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join,basename} from 'node:path';
import {createHash} from 'node:crypto';
export function saveUpload(root,{id,name,bytes}){
 if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id)||typeof name!=='string'||typeof bytes!=='string')throw Error('invalid upload');
 const data=Buffer.from(bytes,'base64');
 if(!data.length||data.length>20*1024*1024||data.toString('base64')!==bytes)throw Error('upload size or encoding rejected');
 const safe=basename(name.replace(/\\/g,'/')).replace(/[^a-zA-Z0-9_.-]/g,'_').replace(/^\.+/,'').slice(0,120)||'file.bin';
 const folder=join(root,id);mkdirSync(folder,{recursive:true,mode:0o700});
 const path=join(folder,safe);
 if(existsSync(path)){if(!readFileSync(path).equals(data))throw Error('upload id reused with different content');}
 else writeFileSync(path,data,{mode:0o600,flag:'wx'});
 return{path,sha256:createHash('sha256').update(data).digest('hex'),bytes:data.length};
}
