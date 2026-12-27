'use strict';
const {isLiveRestaurantListed}=require('./runtimeEnvironment');
// Official source: https://le224.fr/ contact section and its exact map pin.
// Public display only while a non-orderable listing still carries the exact obsolete data.
// Never overwrite a merchant update or use this override for delivery/payout computations.
const VERIFIED_CORRECTION=Object.freeze({id:'6b099881046072242ae8621e',name:'Le 224',oldAddress:'1 Rue du Docteur Charles Favre, 74100, Annemasse',oldLat:46.1975939,oldLng:6.2382536,address:'16 Place de l’Hôtel de Ville, 74100 Annemasse, France',postalCode:'74100',latitude:46.1927827,longitude:6.2343794,source:'https://le224.fr/'});
const withVerifiedDiscoveryLocation=(record,env=process.env)=>{
 const c=VERIFIED_CORRECTION;
 if(!record||String(record._id)!==c.id||record.name!==c.name||record.isActive!==true||record.address!==c.oldAddress||record.latitude!==c.oldLat||record.longitude!==c.oldLng||record.location?.latitude!==c.oldLat||record.location?.longitude!==c.oldLng||isLiveRestaurantListed(record._id,env))return record;
 return {...record,address:c.address,postalCode:c.postalCode,latitude:c.latitude,longitude:c.longitude,location:{...record.location,latitude:c.latitude,longitude:c.longitude}};
};
module.exports={withVerifiedDiscoveryLocation,VERIFIED_CORRECTION};
