import {constants,openSync,closeSync,fsyncSync,writeFileSync,readFileSync,renameSync,mkdirSync,lstatSync,readdirSync,rmSync,statfsSync,unlinkSync} from 'node:fs';
import {join,parse} from 'node:path';
import {randomUUID} from 'node:crypto';
const held=()=>Object.assign(Error('owned storage is unavailable or unsafe'),{status:409,definite:true});
export const epochFiles={
  directory(path){let cursor=parse(path).root;for(const component of path.slice(cursor.length).split('/')){cursor=join(cursor,component);try{const current=lstatSync(cursor);if(!current.isDirectory()||current.isSymbolicLink())throw held();}catch(e){if(e.code!=='ENOENT')throw e;mkdirSync(cursor,{mode:0o700});}}const st=lstatSync(path);if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o077)!==0)throw held();},
  read(path){try{const st=lstatSync(path);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>8*1024*1024)throw held();return JSON.parse(readFileSync(path,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw held();}},
  write(path,value){const temp=path+'.'+randomUUID(),fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}renameSync(temp,path);const dir=path.slice(0,path.lastIndexOf('/')),parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(parent);}finally{closeSync(parent);}},
  lock(path){const fd=openSync(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);writeFileSync(fd,'owned authority\n');fsyncSync(fd);return ()=>{closeSync(fd);unlinkSync(path);};},
  empty(path){return readdirSync(path).length===0;},
  bytes(path){let entries=0;const scan=p=>{const s=lstatSync(p);if(s.isSymbolicLink()||(!s.isFile()&&!s.isDirectory())||++entries>100000)throw held();if(s.isFile()){if(s.nlink!==1)throw held();return s.size;}return readdirSync(p).reduce((n,name)=>n+scan(join(p,name)),0);};return scan(path);},
  usage(path){let entries=0,logicalBytes=0,allocatedBytes=0;const scan=p=>{const s=lstatSync(p);if(s.isSymbolicLink()||(!s.isFile()&&!s.isDirectory())||++entries>100000)throw held();allocatedBytes+=s.blocks*512;if(s.isFile()){if(s.nlink!==1)throw held();logicalBytes+=s.size;}else for(const name of readdirSync(p))scan(join(p,name));};scan(path);return {logicalBytes,allocatedBytes,reclaimableBytes:allocatedBytes,entries};},
  free(path){const s=statfsSync(path);return Number(s.bavail)*Number(s.bsize);},
  remove(path){rmSync(path,{recursive:true,force:false});},
};
