'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createMongoReadiness}=require('../utils/mongoReadiness');

test('réutilise une connexion saine, mais pas une ancienne promesse après déconnexion',async()=>{
 let state=0, connects=0, checks=0;
 const ready=createMongoReadiness({getState:()=>state,connect:async()=>{connects++;state=1},verify:()=>{checks++}});
 await ready();await ready();
 assert.equal(connects,1);assert.equal(checks,2);
 state=0;await ready();
 assert.equal(connects,2);assert.equal(checks,3);
});

test('deux invocations partagent la tentative en cours',async()=>{
 let state=0, attempts=0, finish;
 const wait=new Promise(r=>finish=r);
 const ready=createMongoReadiness({getState:()=>state,connect:async()=>{attempts++;await wait;state=1},verify:()=>{}});
 const a=ready(),b=ready();await Promise.resolve();assert.equal(attempts,1);finish();
 await Promise.all([a,b]);assert.equal(attempts,1);
});

test('un échec ne bloque pas la prochaine tentative',async()=>{
 let state=0,attempts=0;
 const ready=createMongoReadiness({getState:()=>state,connect:async()=>{if(++attempts===1)throw Error('fixture panne');state=1},verify:()=>{}});
 await assert.rejects(ready(),/fixture panne/);await ready();assert.equal(attempts,2);
});

test('une résolution ne vaut pas disponibilité si Mongo reste déconnecté',async()=>{
 const ready=createMongoReadiness({getState:()=>0,connect:async()=>{},verify:()=>assert.fail('identité vérifiée hors connexion')});
 await assert.rejects(ready(),/non prête/);
});

test('une identité de base invalide ou une déconnexion pendant le contrôle reste bloquante',async()=>{
 let state=1;
 const a=createMongoReadiness({getState:()=>state,connect:async()=>{},verify:()=>{throw Error('mauvaise identité fictive')}});
 await assert.rejects(a(),/mauvaise identité/);
 const b=createMongoReadiness({getState:()=>state,connect:async()=>{},verify:()=>{state=0}});
 await assert.rejects(b(),/interrompue/);
});
