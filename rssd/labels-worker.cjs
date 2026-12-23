'use strict';
// Started only after the previous collector has been stopped and its complete
// SQLite ledger handed over. The HTTP service never imports this worker.
const fs=require('node:fs/promises');
const {configuration}=require('./labels.cjs'),{runPasses}=require('./labels-schedule.cjs');
async function main(){
 const config=await configuration();if(config.collectionEnabled!==true)throw Error('Labels collection is not enabled after handoff');
 const tokenInfo=await fs.stat(config.tokenFile);if(tokenInfo.size>8192||tokenInfo.mode&0o077)throw Error('Labels token must be private');
 const token=(await fs.readFile(config.tokenFile,'utf8')).trim();
 const store=await import('./legacy-labels/labels-store.mjs'),{LABEL_ENDPOINTS,createTikHubProvider}=await import('./legacy-labels/labels-provider.mjs'),{createLabelsCollector}=await import('./legacy-labels/labels-collector.mjs');
 const db=store.openLabelsStore(config.database),collector=createLabelsCollector({db,provider:createTikHubProvider({db,token})});
 const stop=new AbortController();for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>stop.abort());
 // The ledger is checked every minute, on the shared loop (connector-loop.cjs); the provider hears from us
 // only when a platform is due.
 try{await runPasses({db,store,collector,endpoints:LABEL_ENDPOINTS,config,readConfig:()=>configuration(),signal:stop.signal});}finally{db.close();}
}
main().catch(()=>{console.error('Labels collector stopped; inspect the private configuration and preserved ledger');process.exitCode=1;});
