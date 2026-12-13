// A real abrupt process crash at the first payload write, after durable manifest.
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const original=fs.writeFileSync;
fs.writeFileSync=function(fd,data,...args){if(Buffer.isBuffer(data))process.exit(73);return original(fd,data,...args);};
syncBuiltinESMExports();
const {saveUpload}=await import('../../src/uploads.js');
saveUpload(process.argv[2],JSON.parse(process.argv[3]),{requireLineage:true});
