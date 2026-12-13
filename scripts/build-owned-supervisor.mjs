// Explicit release build only. Never invoked by install or runtime launch.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
if (process.platform !== 'linux' || process.arch !== 'x64')
    throw Error('only explicit Linux x64 glibc release build is supported');
const compiler = '/usr/bin/cc', flags = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-fstack-protector-strong', '-D_FORTIFY_SOURCE=2', '-Wl,-z,relro,-z,now'];
const output = resolve(process.argv[2] ?? join(root, 'native/artifacts/linux-x64'));
mkdirSync(output, { recursive: true });
const sourceFiles = ['native/owned-browser-supervisor.c', 'native/owned-supervisor-protocol.h','native/owned-clock.h', 'scripts/build-owned-supervisor.mjs'];
const sha = data => createHash('sha256').update(data).digest('hex'), sources = Object.fromEntries(sourceFiles.map(path => [path, sha(readFileSync(join(root, path)))]));
const macros=execFileSync(compiler,['-dM','-E','-include','features.h','-'],{input:'',encoding:'utf8'});
const major=/^#define __GLIBC__ (\d+)$/m.exec(macros)?.[1],minor=/^#define __GLIBC_MINOR__ (\d+)$/m.exec(macros)?.[1];
if(!major||!minor)throw Error('glibc compiler headers are required');
const binary = join(output, 'owned-browser-supervisor');
execFileSync(compiler, [...flags, join(root, sourceFiles[0]), '-o', binary], { stdio: 'inherit' });
chmodSync(binary, 0o555);
writeFileSync(join(output,'package-lock.snapshot.json'),readFileSync(join(root,'package-lock.json')),{mode:0o444});
const manifest = { schema: 2, protocol: 2, build:{profile:process.env.OWN_BUILD_PROFILE??'explicit-local',workflowCommit:process.env.GITHUB_WORKFLOW_SHA??null}, target: { platform: 'linux', arch: 'x64', abi: 'glibc', minimumGlibc:major+'.'+minor, minimumKernel: '5.4' }, sources, packageLockSnapshot:'package-lock.snapshot.json',packageLockSha256: sha(readFileSync(join(root, 'package-lock.json'))), compiler: { path: compiler, version: execFileSync(compiler, ['--version'], { encoding: 'utf8' }).split('\n')[0], target: execFileSync(compiler, ['-dumpmachine'], { encoding: 'utf8' }).trim(), flags }, artifact: { file: 'owned-browser-supervisor', sha256: sha(readFileSync(binary)) } };
writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o444 });
console.log(JSON.stringify({ kind: 'owned-supervisor-build', manifestSha256: sha(readFileSync(join(output, 'manifest.json'))), binarySha256: manifest.artifact.sha256, target: manifest.target,build:manifest.build,compiler:manifest.compiler,sourceFiles }));
