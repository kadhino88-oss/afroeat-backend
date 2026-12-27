'use strict';
// Repairs historical dangling image references without modifying existing DB records.
// A database image always wins, and a removed, changed or unavailable catalogue item never resurrects its old photo.
const fs=require('node:fs/promises');const path=require('node:path');const crypto=require('node:crypto');
const manifest=require('../data/partners/osaveurs-image-fallback.json');
const root=path.resolve(__dirname,'../data/partners/media');
const byId=new Map(manifest.items.map(row=>[row.imageId,row]));
async function readPartnerImageFallback(imageId,{Restaurant,MenuItem,readFile=fs.readFile}={}){
 const row=byId.get(String(imageId));if(!row)return null;
 const restaurant=await Restaurant.findOne({_id:manifest.merchantId,isActive:true}).select('image coverImage logo').lean();if(!restaurant)return null;
 if(row.kind==='logo') {if(restaurant.logo!==row.url)return null;}
 else if(row.kind==='cover') {if((restaurant.coverImage||restaurant.image)!==row.url)return null;}
 else {
  const dish=await MenuItem.findOne({_id:row.menuItemId,restaurant:manifest.merchantId,name:row.name,image:row.url,imageIsIllustration:true,available:true}).select('_id').lean();if(!dish)return null;
 }
 if(!/^osaveurs-(?:annemasse|official)\/[a-z0-9-]+\.jpg$/.test(row.file))return null;
 let data;try { data=await readFile(path.join(root,row.file)); } catch { return null; }
 if(!Buffer.isBuffer(data)||data.length<3||data[0]!==0xff||data[1]!==0xd8||data[2]!==0xff||crypto.createHash('sha256').update(data).digest('hex')!==row.sha256)return null;
 return {data,contentType:'image/jpeg'};
}
module.exports={readPartnerImageFallback};
