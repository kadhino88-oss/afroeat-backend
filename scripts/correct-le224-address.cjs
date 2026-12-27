'use strict';
// Exact public business address correction. No owner data, order or payment changes.
const mongoose=require('mongoose');const Restaurant=require('../models/Restaurant');
const {assertDatabaseEnvironment}=require('../utils/databaseEnvironment');
const id='6b099881046072242ae8621e';
const old={name:'Le 224',address:'1 Rue du Docteur Charles Favre, 74100, Annemasse',latitude:46.1975939,longitude:6.2382536};
const next={address:'16 Place de l’Hôtel de Ville, 74100 Annemasse, France',postalCode:'74100',latitude:46.1927827,longitude:6.2343794};
const base='https://afroeat-api-staging.vercel.app/api';
const must=(ok,c)=>{if(!ok)throw Error(c)};
async function main(){
 const e=process.env;must(e.PLACES_MONGO_URI&&e.PLACES_MONGO_URI!==e.TEST_MONGO_URI,'PRODUCTION_DB_URI_NOT_CONFIRMED');
 const s=await fetch(base+'/restaurants/commerce-status',{redirect:'error',signal:AbortSignal.timeout(10000)});const status=await s.json();must(s.ok&&status.marketplaceCommerceEnabled===false&&status.marketplaceTestCommerceEnabled===false,'COMMERCE_NOT_CLOSED');
 const official='https://le224.fr/';const page=await fetch(official,{redirect:'error',signal:AbortSignal.timeout(15000)});must(page.ok&&/16 Pl\.[\s\S]{0,120}Hôtel de ville/i.test(await page.text()),'SOURCE_ADDRESS_UNCONFIRMED');
 const map=await fetch('https://maps.app.goo.gl/nDfsS8hFsMjPMFPt7',{method:'HEAD',redirect:'manual',signal:AbortSignal.timeout(15000)});const redir=map.headers.get('location')||'';must(map.status===302&&redir.startsWith('https://www.google.com/maps/place/')&&redir.includes('!3d46.1927827!4d6.2343794'),'SOURCE_COORDINATES_UNCONFIRMED');
 console.log('PASS official address and coordinates verified; commerce closed');
 await mongoose.connect(e.PLACES_MONGO_URI,{autoIndex:false,autoCreate:false});
 try{
  assertDatabaseEnvironment({deployEnvironment:'production',expectedDatabaseName:'afroeatDB',actualDatabaseName:mongoose.connection.name});
  const fields='name address postalCode latitude longitude location isActive';const before=await Restaurant.findById(id).select(fields).lean();must(before?.name===old.name&&before?.isActive===true,'RESTAURANT_IDENTITY_REFUSED');
  if(before.address===next.address&&before.latitude===next.latitude&&before.longitude===next.longitude){console.log('PASS address already current, no write');return;}
  must(before.address===old.address&&before.latitude===old.latitude&&before.longitude===old.longitude&&before.location?.latitude===old.latitude&&before.location?.longitude===old.longitude,'STALE_PRECONDITION_REFUSED');
  console.log('Previous public address: '+before.address+' ['+before.latitude+','+before.longitude+']');
  const result=await Restaurant.updateOne({_id:id,name:old.name,address:old.address,latitude:old.latitude,longitude:old.longitude,'location.latitude':old.latitude,'location.longitude':old.longitude,isActive:true},{$set:{...next,'location.latitude':next.latitude,'location.longitude':next.longitude,'location.updatedAt':new Date()}},{runValidators:true});must(result.matchedCount===1&&result.modifiedCount===1,'UPDATE_PRECONDITION_REFUSED');
  const after=await Restaurant.findById(id).select(fields).lean();must(after?.address===next.address&&after.latitude===next.latitude&&after.longitude===next.longitude&&after.location.latitude===next.latitude&&after.location.longitude===next.longitude,'VERIFY_FAILED');console.log('PASS corrected one exact restaurant public address: '+after.address+' ['+after.latitude+','+after.longitude+']');
 }finally{await mongoose.disconnect()}
}
main().catch(e=>{console.error('CORRECTION_FAILED '+(/^[A-Z_0-9]+$/.test(e.message)?e.message:'GUARD_OR_NETWORK'));process.exitCode=1;});
