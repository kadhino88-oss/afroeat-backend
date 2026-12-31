'use strict';
const Order=require('../models/Order');
const Restaurant=require('../models/Restaurant');
const idOf=value=>value?String(value._id||value):'';
const same=(a,b)=>!!idOf(a)&&idOf(a)===idOf(b);
function orderActorFilter(req){
 const id=req.order?._id, actor=req.user?._id, role=req.user?.role;
 if(!id||!actor)return null;
 if(role==='admin')return {_id:id};
 if(role==='client')return {_id:id,user:actor};
 if(role==='livreur')return {_id:id,deliveryPerson:actor};
 if(role==='restaurant'){
  const restaurant=idOf(req.order.restaurant);return restaurant?{_id:id,restaurant}:null;
 }
 return null;
}
async function stillOwnsOrder(req,order){
 if(!order||!same(order._id,req.order?._id)||!req.user?._id)return false;
 switch(req.user.role){
 case 'admin':return true;
 case 'client':return same(order.user,req.user._id);
 case 'livreur':return same(order.deliveryPerson,req.user._id);
 case 'restaurant': {
  const restaurant=idOf(order.restaurant);
  return !!restaurant && same(restaurant,req.order?.restaurant) &&
   !!await Restaurant.exists({_id:restaurant,owner:req.user._id});
 }
 default:return false;
 }
}
async function readCurrentOrder(req,populate=q=>q){
 const f=orderActorFilter(req);if(!f)return null;
 if(req.user.role==='restaurant'&&!await Restaurant.exists({_id:f.restaurant,owner:req.user._id}))return null;
 const order=await populate(Order.findOne(f));
 return await stillOwnsOrder(req,order)?order:null;
}
module.exports={orderActorFilter,stillOwnsOrder,readCurrentOrder};
