'use strict';
const { spawn }=require('node:child_process');
const { once }=require('node:events');
const { mkdtempSync,rmSync,readFileSync }=require('node:fs');
const { tmpdir }=require('node:os');
const { join }=require('node:path');
const { createServer }=require('node:http');
const assert=require('node:assert/strict');
const mongoose=require('mongoose');

const port=Number(process.env.FIXTURE_MONGO_PORT);
const binary=process.env.MONGOD_BIN;
assert.ok(process.env.NODE_ENV==='test' && binary && Number.isInteger(port) && port>1024);
const uri=`mongodb://127.0.0.1:${port}/afroeat-reconnect-test`;
assert.equal(process.env.MONGO_URI,uri);
const space=mkdtempSync(join(tmpdir(),'afroeat-restart-'));
const dbLog=join(space,'mongo.log');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let mongo, endpoint;
async function waitFor(check,limit=20000){
 const end=Date.now()+limit;
 while(Date.now()<end){try{const v=await check();if(v)return v;}catch{} await sleep(100);}
 throw Error('La recette locale n’a pas atteint l’état attendu');
}
async function start(){
 mongo=spawn(binary,['--nounixsocket','--bind_ip','127.0.0.1','--port',String(port),'--dbpath',space,'--logpath',dbLog,'--logappend'],{stdio:'ignore'});
 await waitFor(async()=>{
   if(mongo.exitCode!==null) throw Error('Mongo arrêté');
   const c=new mongoose.mongo.MongoClient(uri,{serverSelectionTimeoutMS:250});
   try{await c.connect();return true;}finally{await c.close();}
 },5000);
}
async function stop(){
 if(mongo && mongo.exitCode===null){const e=once(mongo,'exit');mongo.kill('SIGTERM');await e;}
}
async function readHealth(){
 const r=await fetch(`http://127.0.0.1:${endpoint.address().port}/health`,{signal:AbortSignal.timeout(14000)});
 return {status:r.status,body:await r.json()};
}
(async()=>{
 try {
   await start();
   endpoint=createServer(require('../../api'));
   endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
   const first=await Promise.all([readHealth(),readHealth()]);
   assert.ok(first.every(x=>x.status===200&&x.body.database.connected===true));
   console.log('Démarrage, deux GET /health concurrents : 200, base locale prête.');
   await stop();
   await waitFor(()=>mongoose.connection.readyState!==1);
   const outage=await readHealth();
   assert.equal(outage.status,503);
   assert.equal(outage.body.success,false);
   console.log('Arrêt réel du processus MongoDB : /health 503, disponibilité non annoncée.');
   await start();
   const after=await readHealth();
   assert.equal(after.status,200);
   assert.equal(after.body.database.connected,true);
   console.log('MongoDB relancé, même processus HTTP : /health 200, connexion retrouvée.');
 }catch(e){console.error(e.message,readFileSync(dbLog,'utf8').split('\n').slice(-2,-1));process.exitCode=1;}
 finally{
   if(endpoint) {endpoint.closeAllConnections();endpoint.close();}
   await mongoose.disconnect().catch(()=>{});
   await stop();rmSync(space,{recursive:true,force:true});
   process.exit(process.exitCode || 0); // Standalone recipe: stop background module timers after explicit cleanup.
 }
})();
