'use strict';
const {parseImageDataUrl}=require('./imageUpload');
const MAX_AVATAR_BYTES=256*1024;
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const invalid=(field,message,status=400,code='PROFILE_INVALID')=>({error:{status,body:{success:false,code,field,message}}});
const text=(input,max,min=0)=>{
  if(typeof input!=='string'||/[\u0000-\u001F\u007F]/.test(input))return null;
  const value=input.trim();
  return value.length>=min&&value.length<=max?value:null;
};
function buildProfileUpdates(body, user) {
  if(!body||typeof body!=='object'||Array.isArray(body))return invalid('profile','Profil invalide.');
  const updates={};
  if(own(body,'email')){
    if(typeof body.email!=='string')return invalid('email','Adresse e-mail invalide.');
    if(body.email.trim().toLowerCase()!==String(user.email||'').trim().toLowerCase())
      return invalid('email',"La modification de l’adresse e-mail nécessite une vérification de la nouvelle adresse.",403,'EMAIL_CHANGE_VERIFICATION_REQUIRED');
  }
  if(own(body,'name')){
    const value=text(body.name,120,2);if(value===null)return invalid('name','Le nom doit contenir entre 2 et 120 caractères.');
    updates.name=value;
  }
  if(own(body,'phone')){
    const raw=text(body.phone,40);if(raw===null||!/^\+?[0-9 ()-]*$/.test(raw))return invalid('phone','Numéro de téléphone invalide.');
    const value=raw.replace(/[ ()-]/g,'');
    if(raw&& !/^\+?\d{7,15}$/.test(value))return invalid('phone','Le téléphone doit contenir entre 7 et 15 chiffres.');
    updates.phone=value;
  }
  for(const [key,max] of [['address',300],['country',100],['nationality',100],['pushToken',200]]){
    if(!own(body,key))continue;
    const value=text(body[key],max);if(value===null)return invalid(key,'Valeur invalide.');
    updates[key]=value;
  }
  if(own(body,'avatarDataUrl')){
    if(body.avatarDataUrl===''){updates.profileAvatarData='';updates.profileImage='';}
    else {
      if(typeof body.avatarDataUrl!=='string')return invalid('avatarDataUrl','Image invalide.',422,'IMAGE_FORMAT');
      if(body.avatarDataUrl.length>Math.ceil(MAX_AVATAR_BYTES/3)*4+128)return invalid('avatarDataUrl','Photo trop lourde (256 Ko maximum).',413,'IMAGE_TOO_LARGE');
      const parsed=parseImageDataUrl(body.avatarDataUrl);
      if(parsed.error)return invalid('avatarDataUrl','Image invalide (JPEG, PNG ou WebP).',parsed.error==='IMAGE_TOO_LARGE'?413:422,parsed.error);
      if(parsed.data.length>MAX_AVATAR_BYTES)return invalid('avatarDataUrl','Photo trop lourde (256 Ko maximum).',413,'IMAGE_TOO_LARGE');
      updates.profileAvatarData='data:'+parsed.contentType+';base64,'+parsed.data.toString('base64');
      updates.profileImage=''; // legacy photo is replaced, not kept as a fallback
    }
  }
  return {updates};
}
module.exports={buildProfileUpdates,MAX_AVATAR_BYTES};
