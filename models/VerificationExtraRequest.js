'use strict';
const mongoose=require('mongoose');
const {EXTRA_KINDS}=require('../utils/extraVerificationPolicy');
const schema=new mongoose.Schema({
 _id:{type:String,required:true}, // deterministic user/kind key; native unique _id
 user:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true,index:true},
 role:{type:String,enum:['restaurant','livreur'],required:true},
 kind:{type:String,enum:EXTRA_KINDS,required:true},
 requestVersion:{type:String,required:true},
 activityCountry:{type:String,enum:['CH','FR'],required:true},
 activityStatus:{type:String,enum:['business','employee','independent'],required:true},
 requestedBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},
 expiresAt:{type:Date,required:true},
 revokedAt:{type:Date,default:null},
 revokedBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',default:null},
 lockUntil:{type:Date,default:new Date(0)},
 lockToken:{type:String,default:'',select:false},
},{timestamps:true});
schema.index({expiresAt:1},{expireAfterSeconds:0});
module.exports=mongoose.model('VerificationExtraRequest',schema);
