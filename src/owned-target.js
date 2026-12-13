import {createHash} from 'node:crypto';
import {MEDIA_TTL_MS} from './lineage.js';
export const OWN_MAX_UPLOAD_BYTES=20*1024*1024;
export const OWN_MAX_ORIGINAL_TTL_MS=MEDIA_TTL_MS;
export const targetDigest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const targetRejected=()=>Object.assign(Error('OWN_EXPECTED_TARGET_REJECTED'),{status:409,definite:true,notDispatched:true});
/** Closed, canonical wire shape; no caller account identity or filesystem path. */
export function normalizeExpectedTarget(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==5||Object.keys(value).some(k=>!['schema','epochId','generation','accountBindingRevision','namespaceBinding'].includes(k))||value.schema!==1||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.epochId??''))||!Number.isSafeInteger(value.generation)||value.generation<1||!Number.isSafeInteger(value.accountBindingRevision)||value.accountBindingRevision<1||!(/^[a-f0-9]{64}$/.test(value.namespaceBinding??'')))throw targetRejected();
  return {schema:1,epochId:value.epochId,generation:value.generation,accountBindingRevision:value.accountBindingRevision,namespaceBinding:value.namespaceBinding};
}
