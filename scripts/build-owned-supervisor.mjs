// Explicit release build only. Never invoked by install or runtime launch.
import {OWN_ARTIFACT_SOURCES} from '../src/owned-artifact-sources.js';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const reuse=process.argv[2]==='--reuse-artifact'?resolve(process.argv[3]??''):null;
if (!reuse&&(process.platform !== 'linux' || process.arch !== 'x64'))
    throw Error('only explicit Linux x64 glibc release build is supported');
const compiler = '/usr/bin/cc', flags = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-fstack-protector-strong', '-D_FORTIFY_SOURCE=2', '-Wl,-z,relro,-z,now'];
const output = resolve((reuse?process.argv[4]:process.argv[2]) ?? join(root, 'native/artifacts/linux-x64'));
mkdirSync(output, { recursive: true });
const sourceFiles = OWN_ARTIFACT_SOURCES;
const sha = data => createHash('sha256').update(data).digest('hex'), sources = Object.fromEntries(sourceFiles.map(path => [path, sha(readFileSync(join(root, path)))]));
// A JS-only release may reuse an immutable accepted helper. No ELF is executed.
// This mode verifies all native/compiler inputs before renewing the JS source receipt.
if(reuse){
  const raw=readFileSync(reuse),previous=JSON.parse(raw);
  if(previous.artifact?.file!=='owned-browser-supervisor')throw Error('invalid reusable artifact');
  const binary=readFileSync(new URL(previous.artifact.file, 'file://'+reuse));
  if(previous.schema!==2||previous.protocol!==2||previous.artifact?.file!=='owned-browser-supervisor'||sha(binary)!==previous.artifact.sha256||!binary.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46]))||binary[4]!==2||binary[5]!==1||binary.readUInt16LE(18)!==62||previous.target?.platform!=='linux'||previous.target?.arch!=='x64'||previous.target?.abi!=='glibc'||previous.packageLockSha256!==sha(readFileSync(join(root,'package-lock.json')))||JSON.stringify(previous.compiler?.flags)!==JSON.stringify(flags)||sourceFiles.filter(p=>p.startsWith('native/')).some(p=>previous.sources?.[p]!==sources[p]))throw Error('immutable helper native inputs do not match');
  const manifest={...previous,build:{profile:'verified-helper-repackage',workflowCommit:null,checkoutCommit:process.env.GITHUB_SHA??null,reusedFromManifestSha256:sha(raw),helperBuild:previous.build},sources};
  const binaryPath=join(output,'owned-browser-supervisor');writeFileSync(binaryPath,binary,{mode:0o555});chmodSync(binaryPath,0o555);
  writeFileSync(join(output,'package-lock.snapshot.json'),readFileSync(join(root,'package-lock.json')),{mode:0o444});
  const manifestBytes=JSON.stringify(manifest,null,2)+'\n';writeFileSync(join(output,'manifest.json'),manifestBytes,{mode:0o444});
  console.log(JSON.stringify({kind:'owned-supervisor-repackage',manifestSha256:sha(manifestBytes),binarySha256:manifest.artifact.sha256,build:manifest.build,producerExecuted:false}));
  process.exit(0);
}
const macros=execFileSync(compiler,['-dM','-E','-include','features.h','-'],{input:'',encoding:'utf8'});
const major=/^#define __GLIBC__ (\d+)$/m.exec(macros)?.[1],minor=/^#define __GLIBC_MINOR__ (\d+)$/m.exec(macros)?.[1];
if(!major||!minor)throw Error('glibc compiler headers are required');
const binary = join(output, 'owned-browser-supervisor');
execFileSync(compiler, [...flags, join(root, sourceFiles[0]), '-o', binary], { stdio: 'inherit' });
chmodSync(binary, 0o555);
writeFileSync(join(output,'package-lock.snapshot.json'),readFileSync(join(root,'package-lock.json')),{mode:0o444});
const manifest = { schema: 2, protocol: 2, build:{profile:process.env.OWN_BUILD_PROFILE??'explicit-local',workflowCommit:process.env.GITHUB_WORKFLOW_SHA??null,checkoutCommit:process.env.GITHUB_SHA??null}, target: { platform: 'linux', arch: 'x64', abi: 'glibc', minimumGlibc:major+'.'+minor, minimumKernel: '5.4' }, sources, packageLockSnapshot:'package-lock.snapshot.json',packageLockSha256: sha(readFileSync(join(root, 'package-lock.json'))), compiler: { path: compiler, version: execFileSync(compiler, ['--version'], { encoding: 'utf8' }).split('\n')[0], target: execFileSync(compiler, ['-dumpmachine'], { encoding: 'utf8' }).trim(), flags }, artifact: { file: 'owned-browser-supervisor', sha256: sha(readFileSync(binary)) } };
writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o444 });
console.log(JSON.stringify({ kind: 'owned-supervisor-build', manifestSha256: sha(readFileSync(join(output, 'manifest.json'))), binarySha256: manifest.artifact.sha256, target: manifest.target,build:manifest.build,compiler:manifest.compiler,sourceFiles }));
