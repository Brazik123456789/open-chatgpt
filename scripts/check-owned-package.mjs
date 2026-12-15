// Ordinary archive integration check. Never runs the producer or probes a host.
import {execFileSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync,chmodSync,existsSync} from 'node:fs';
import {join,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const inventory=JSON.parse(readFileSync('package-inventory.json'))[0];
if(!inventory||basename(inventory.filename)!==inventory.filename||!inventory.filename.endsWith('.tgz'))throw Error('invalid own package inventory');
const temp=mkdtempSync(join(tmpdir(),'owned-package-check-'));
try{
 execFileSync('/usr/bin/tar',['-xzf',inventory.filename,'-C',temp]);
 const root=join(temp,'package'),manifestPath=join(root,'native/artifacts/linux-x64/manifest.json'),raw=readFileSync(manifestPath),manifest=JSON.parse(raw);
 if(existsSync(join(root,'package-lock.json')))throw Error('fixture must exercise the bundled snapshot fallback');
 const binary=join(root,'native/artifacts/linux-x64/owned-browser-supervisor');chmodSync(binary,0o555); // Explicit qualified unpack preparation.
 const {validateSupervisorArtifact}=await import(pathToFileURL(join(root,'src/owned-supervisor.js')).href);
 const result=validateSupervisorArtifact({drainTimeoutMs:5000,supervisor:{manifestPath,manifestSha256:createHash('sha256').update(raw).digest('hex')}},{platform:'linux',arch:'x64',runtimeGlibc:manifest.target.minimumGlibc});
 console.log(JSON.stringify({kind:'owned-package-integration',protocol:result.manifest.protocol,package:inventory.filename,binarySha256:result.manifest.artifact.sha256,lockSnapshot:result.manifest.packageLockSnapshot,producerExecuted:false}));
}finally{rmSync(temp,{recursive:true,force:true});}
