'use strict';
const {createHash}=require('node:crypto');
const EXTRA_KINDS=['address_proof','business_ownership','independent_registration','social_compliance','activity_insurance','driving_licence','vehicle_registration'];
const ALL_COUNTRIES=['CH','FR'];
const allowedExtraKinds=(role,status)=>{
 if(role==='restaurant'&&status==='business') return ['address_proof','business_ownership','activity_insurance'];
 if(role==='livreur'&&status==='employee') return ['address_proof','activity_insurance','driving_licence','vehicle_registration'];
 if(role==='livreur'&&status==='independent') return ['address_proof','independent_registration','social_compliance','activity_insurance','driving_licence','vehicle_registration'];
 return [];
};
const validRequest=({role,status,country,kind})=>ALL_COUNTRIES.includes(country)&&allowedExtraKinds(role,status).includes(kind);
const requestId=(userId,kind)=>createHash('sha256').update(String(userId)+'|'+kind).digest('hex');
const extraRequestsEnabled=(env=process.env)=>env.VERIFICATION_EXTRA_REQUESTS_ENABLED==='true';
const activeExtraRequest=(request,user,kind,now=new Date())=>Boolean(request&&String(request.user)===String(user._id)&&request.role===user.role&&request.kind===kind&&/^[a-f0-9-]{36}$/.test(String(request.requestVersion||''))&&!request.revokedAt&&validRequest({role:request.role,status:request.activityStatus,country:request.activityCountry,kind})&&new Date(request.expiresAt)>now);
module.exports={EXTRA_KINDS,allowedExtraKinds,validRequest,requestId,extraRequestsEnabled,activeExtraRequest};
