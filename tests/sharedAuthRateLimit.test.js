'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {COLL,TTL,exactIndexes,createCollectionProvider,createSharedCounter,createAuthLimiter} = require('../middleware/sharedAuthRateLimit');
const indexes=[{name:'_id_',key:{_id:1}},{name:TTL,key:{expiresAt:1},expireAfterSeconds:0}];
function fakeDB(){
  const rows=new Map();let ms=1000,calls=0,oneDuplicate=false,down=false;
  const coll={
    async findOneAndUpdate(q,p,o){
      calls++;if(down)throw Error('mock failure');
      assert.equal(o.writeConcern.w,'majority');assert.equal(o.timeoutMS,1500);
      assert.equal(o.returnDocument,'after');assert.equal(o.includeResultMetadata,false);
      if(oneDuplicate&&o.upsert){oneDuplicate=false;const e=Error();e.code=11000;e.keyPattern={_id:1};throw e;}
      let row=rows.get(q._id);if(!row&&!o.upsert)return null;
      const set=p[0].$set;
      assert.deepEqual(set.count.$cond[0].$lte[1],'$$NOW');
      assert.deepEqual(set.expiresAt.$cond[1].$add[0],'$$NOW');
      const win=set.expiresAt.$cond[1].$add[1];
      if(!row||+row.expiresAt<=ms) row={count:1,expiresAt:new Date(ms+win)};
      else row={count:row.count+1,expiresAt:row.expiresAt};
      rows.set(q._id,row);return {...row};
    },
    async updateOne(q,u,o){ const row=rows.get(q._id);if(row&&+row.expiresAt===+q.expiresAt&&row.count>0){row.count+=u.$inc.count;return {modifiedCount:1};}return{modifiedCount:0}; }
  };
  return{coll,rows,setTime:x=>ms=x,fail:()=>down=true,duplicate:()=>oneDuplicate=true,calls:()=>calls};
}
const counter=db=>createSharedCounter({collection:async()=>db.coll,secret:()=> 'fixture-key-'.repeat(6)});
test('25 parallel takes on two simulated instances share a single atomic counter, scopes and identities isolated',async()=>{
 const db=fakeDB(), a=counter(db), b=counter(db);
 const tickets=await Promise.all(Array.from({length:25},(_,i)=>(i%2?a:b).take('login','fixture-ip',60000)));
 assert.deepEqual(tickets.map(t=>t.count).sort((a,b)=>a-b),Array.from({length:25},(_,i)=>i+1));
 assert.equal(new Set(tickets.map(t=>t.id)).size,1);
 assert.match(tickets[0].id,/^[a-f0-9]{64}$/);assert.ok(!JSON.stringify([...db.rows]).includes('fixture-ip'));
 assert.equal((await a.take('other','fixture-ip',60000)).count,1);
 assert.equal((await b.take('login','other-ip',60000)).count,1);
});
test('server clock expires logical bucket before TTL sweep and late success cannot decrement new window',async()=>{
 const db=fakeDB(),a=counter(db); const first=await a.take('auth','fixture',5000);
 const second=await a.take('auth','fixture',5000);await a.release(second);
 assert.equal((await a.take('auth','fixture',5000)).count,2);
 db.setTime(6000);const next=await a.take('auth','fixture',5000);assert.equal(next.count,1);
 await a.release(first);assert.equal((await a.take('auth','fixture',5000)).count,2);
 db.rows.clear();assert.equal((await a.take('auth','fixture',5000)).count,1);
});
test('duplicate key collision retries without upsert; unknown error fails closed',async()=>{
 const db=fakeDB(),a=counter(db);await a.take('auth','fixture',5000);db.duplicate();
 assert.equal((await a.take('auth','fixture',5000)).count,2);
 db.fail();await assert.rejects(a.take('auth','fixture',5000));
});
test('index attestation fails closed for absent TTL, nonzero TTL, partial index and no connection',async()=>{
 assert.equal(exactIndexes(indexes),true);
 for(const bad of [[],[indexes[0]],[indexes[0],{...indexes[1],expireAfterSeconds:1}],[indexes[0],{...indexes[1],partialFilterExpression:{fixture:true}}]]) assert.equal(exactIndexes(bad),false);
 let active=null,calls=0;
 const provider=createCollectionProvider({getDb:()=>active});
 await assert.rejects(provider());
 const coll={listIndexes:()=>({toArray:async()=>{calls++;return indexes;}})};
 active={collection:n=>{assert.equal(n,COLL);return coll;}};
 assert.equal((await Promise.all([provider(),provider(),provider()])).length,3);assert.equal(calls,1);
 active={collection:()=>({listIndexes:()=>({toArray:async()=>[]})})};
 await assert.rejects(provider());
});
test('shared limiter returns 429, 503 and avoids route execution on denial; success release only on successful response',async()=>{
 const db=fakeDB(),a=counter(db);
 const opts={max:2,windowMs:5000,standardHeaders:true,legacyHeaders:false,skipSuccessfulRequests:true,message:{success:false}};
 const f=createAuthLimiter('auth',opts,{isProduction:true,shared:a,now:()=>1000});
 function res(){const r=new EventEmitter();return Object.assign(r,{headers:{},statusCode:200,setHeader(k,v){this.headers[k]=v;},status(c){this.statusCode=c;return this;},json(b){this.body=b;return this;}});}
 let invoked=0;const req={ip:'192.0.2.10'};
 const r1=res();await f(req,r1,()=>++invoked);r1.statusCode=401;r1.emit('finish');assert.equal(invoked,1);
 const r2=res();await f(req,r2,()=>++invoked);r2.statusCode=200;r2.emit('finish');await new Promise(setImmediate);assert.equal(invoked,2);
 const r3=res();await f(req,r3,()=>++invoked);assert.equal(invoked,3);
 const r4=res();await f(req,r4,()=>++invoked);assert.equal(r4.statusCode,429);assert.equal(r4.headers['Retry-After'],'5');assert.equal(invoked,3);
 const invalid=res();await f({ip:'not-an-ip'},invalid,()=>++invoked);assert.equal(invalid.statusCode,503);
 db.fail();const down=res();await f(req,down,()=>++invoked);assert.equal(down.statusCode,503);assert.equal(invoked,3);
});
test('real express-rate-limit key helper available, admin identity scope and safe IPv6 grouping',async()=>{
 const db=fakeDB(),a=counter(db);const opts={max:1,windowMs:5000,message:{success:false}};
 const admin=createAuthLimiter('admin-2fa-change',{...opts,keyGenerator:req=>String(req.user?.id||'')},{isProduction:true,shared:a,now:()=>1000});
 const ip=createAuthLimiter('auth',opts,{isProduction:true,shared:a,now:()=>1000});
 const res=()=>({statusCode:200,headers:{},setHeader(k,v){this.headers[k]=v;},status(v){this.statusCode=v;return this;},json(b){this.body=b;return this;}});
 let next=0;let r=res();await admin({user:{id:'fixture1'}},r,()=>++next);assert.equal(next,1);
 r=res();await admin({user:{id:'fixture2'}},r,()=>++next);assert.equal(next,2);
 r=res();await admin({user:{id:'fixture1'}},r,()=>++next);assert.equal(r.statusCode,429);
 r=res();await ip({ip:'2001:db8:0:1::1'},r,()=>++next);assert.equal(next,3);
 r=res();await ip({ip:'2001:db8:0:1::2'},r,()=>++next);assert.equal(r.statusCode,429);
});
