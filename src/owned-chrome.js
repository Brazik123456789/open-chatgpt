// Concrete fresh-process adapter. Host/browser/auth qualification is separate and NOT RUN.
import {spawn} from 'node:child_process';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {chromium} from 'playwright-core';

const held=()=>Object.assign(Error('owned browser launch or stop is unverified'),{status:409,definite:true});
export function createOwnedChromeDriver(config,{spawnProcess=spawn,browserType=chromium,read=readFileSync,stat=lstatSync,sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=Date.now}={}) {
  return {
    async launch({epochId,generation,paths,headless=false}) {
      const executable=stat(config.executablePath);
      if(!executable.isFile()||executable.isSymbolicLink()||createHash('sha256').update(read(config.executablePath)).digest('hex')!==config.executableSha256)throw held();
      const process=spawnProcess(config.executablePath,[
        `--user-data-dir=${paths.process}`,`--disk-cache-dir=${paths.cache}`,
        '--remote-debugging-port=0','--remote-debugging-address=127.0.0.1',
        '--no-first-run','--no-default-browser-check','--disable-breakpad',
        ...(headless?['--headless=new']:[]),'about:blank',
      ],{detached:false,stdio:'ignore',env:{HOME:paths.process,TMPDIR:paths.tmp,TEMP:paths.tmp,TMP:paths.tmp,XDG_CACHE_HOME:paths.cache,XDG_CONFIG_HOME:paths.process,...(config.display?{DISPLAY:config.display}:{})}});
      let exited=false,failed=false;
      process.once('exit',()=>{exited=true;});process.once('error',()=>{failed=true;});
      const writer={id:'browser-process',async stop(){if(!exited)process.kill('SIGTERM');},stopped:()=>exited};
      const handle={epochId,generation,process,endpoint:null,context:null,writers:[writer],contextClosed:false};
      // Publish the own process handle before endpoint/context readiness; failed launches remain retireable.
      this.onProcess?.(handle);
      try {
        let endpoint;
        for(const end=now()+config.launchTimeoutMs;now()<end&&!exited&&!failed;await sleep(25)){
          try{
            const portFile=join(paths.process,'DevToolsActivePort'),st=stat(portFile);
            if(!st.isFile()||st.isSymbolicLink()||st.size>1024)throw held();
            const lines=read(portFile,'utf8').trim().split('\n');
            if(lines.length!==2||!/^\d{1,5}$/.test(lines[0])||Number(lines[0])<1||Number(lines[0])>65535||!/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(lines[1]))throw held();
            endpoint=`ws://127.0.0.1:${Number(lines[0])}${lines[1]}`;break;
          }catch(e){if(e.code!=='ENOENT')throw e;}
        }
        if(!endpoint||failed||exited||!Number.isSafeInteger(process.pid)||process.pid<=0)throw held();
        handle.endpoint=endpoint;
        const browser=await browserType.connectOverCDP(endpoint,{timeout:config.launchTimeoutMs,artifactsDir:paths.artifacts});
        handle.browser=browser;
        let disconnected=false;browser.once('disconnected',()=>{disconnected=true;});
        handle.writers.unshift({id:'playwright-client',stop:()=>browser.close(),stopped:()=>disconnected});
        // Never browser.contexts()[0]: the bootstrap profile is also fresh, but is not the working context.
        const context=await browser.newContext({acceptDownloads:false,serviceWorkers:'block'});
        handle.context=context;handle.nonPersistent=true;
        context.once('close',()=>{handle.contextClosed=true;});
        handle.writers.unshift({id:'working-context',stop:()=>context.close(),stopped:()=>handle.contextClosed});
        return handle;
      }catch{throw held();}
    },
  };
}
