// Pure in-process test seam. This never launches a helper/browser or proves OS
// child lifecycle. Production uses only owned-supervisor.js private handles.
import {existsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
export function custodyMock(driver,config,files){
 let unlock=null,active=false,descriptor;
 files.lock??=(path)=>{if(active)throw Error('fixture authority busy');active=true;if(!existsSync(path))writeFileSync(path,'BRAZIK_OWN_GUARD_V2\n',{mode:0o600});return ()=>{active=false;};};
 driver.acquireAuthority=async()=>{unlock=files.lock(join(config.identityRoot,'authority.lock'));const authority={assertCustody(){if(!unlock)throw Error('fixture authority lost');},assertAdmission(){this.assertCustody();}};return authority;};
 driver.prepareDescriptor=({epochId,generation,nonce,paths})=>({schema:2,epochId,generation,nonce,namespace:paths.root,binding:'b'.repeat(64),inventory:'c'.repeat(64)});
 driver.registerDescriptor=async value=>{descriptor=value;};
 driver.retire=async handle=>{for(const writer of handle?.writers??[])await writer.stop();if((handle?.writers??[]).some(writer=>!writer.stopped()))throw Error('fixture stop failure');return {allChildrenReaped:true,epochId:descriptor.epochId,generation:descriptor.generation,namespace:descriptor.namespace,binding:descriptor.binding,deadlineMet:true};};
 driver.recoverDescriptor=()=>{throw Error('fixture recovery unproved');};
 driver.purgeAck=async()=>{};driver.ackExpiry=async()=>{};driver.closeAuthority=async()=>{const release=unlock;unlock=null;release?.();};driver.abandonAuthority=()=>{const release=unlock;unlock=null;release?.();};driver.qualifiedCustody=()=>false;
 return driver;
}
