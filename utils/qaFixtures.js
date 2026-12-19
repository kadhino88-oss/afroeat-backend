'use strict';
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Order = require('../models/Order');
const Restaurant = require('../models/Restaurant');
const Ledger = require('../models/LedgerEntry');
const send = (res, status, value) => {
  res.statusCode = status; res.setHeader('Content-Type','application/json'); res.setHeader('Cache-Control','no-store'); res.end(JSON.stringify(value));
};
module.exports = async (req,res,token) => {
  if (mongoose.connection?.name !== 'afroeat_test') return send(res,503,{error:'qa_database_not_verified'});
  const cleanup = async (ids) => {
    await Ledger.deleteMany({order:ids.order});
    await Order.deleteOne({_id:ids.order});
    await Restaurant.deleteOne({_id:ids.shop});
    await User.deleteMany({_id:{$in:[ids.rest,ids.admin,ids.courier,ids.customer]}});
  };
  if (req.method === 'DELETE') {
    try {
      const {ids}=jwt.verify(String(req.headers['x-afroeat-qa-fixture'] || ''), token, {audience:'qa-cleanup',algorithms:['HS256']});
      if (!ids || !['order','shop','rest','admin','courier','customer'].every(k=>/^[a-f0-9]{24}$/.test(ids[k]||''))) throw new Error('fixture');
      await cleanup(ids);
      return send(res,200,{cleaned:true});
    } catch { return send(res,400,{cleaned:false}); }
  }
  if (req.method !== 'POST') return send(res,405,{error:'method'});
  const ids=Object.fromEntries(['order','shop','rest','admin','courier','customer','menu'].map(k=>[k,new mongoose.Types.ObjectId().toString()]));
  const ref=k=>new mongoose.Types.ObjectId(ids[k]);
  try {
    await User.collection.insertMany([
      {_id:ref('rest'),email:ids.rest+'@qa.afroeat.invalid',name:'QA restaurant',role:'restaurant',accountStatus:'active'},
      {_id:ref('customer'),email:ids.customer+'@qa.afroeat.invalid',name:'QA client',role:'client',accountStatus:'active'},
      {_id:ref('courier'),email:ids.courier+'@qa.afroeat.invalid',name:'QA livreur',role:'livreur',accountStatus:'active',isAvailable:true,isIdentityVerified:true,isWorkAuthorized:true},
      {_id:ref('admin'),email:ids.admin+'@qa.afroeat.invalid',name:'QA admin',role:'admin',accountStatus:'active'}
    ]);
    await Restaurant.collection.insertOne({_id:ref('shop'),name:'QA temporaire',owner:ref('rest'),isOpen:false,isActive:false});
    await Order.create({_id:ref('order'),restaurant:ref('shop'),user:ref('customer'),items:[{menuItem:ref('menu'),name:'Plat QA',quantity:1,price:30}],totalPrice:30,currency:'CHF',deliveryAddress:'Adresse fictive de recette',status:'En attente',paymentMethod:'cash',paymentStatus:'Non payé'});
    const auth=Object.fromEntries(['rest','admin','courier'].map(k=>[k,jwt.sign({id:ids[k]},process.env.JWT_SECRET,{expiresIn:'4m'})]));
    return send(res,200,{ids:{order:ids.order,shop:ids.shop,courier:ids.courier},auth,cleanup:jwt.sign({ids},token,{audience:'qa-cleanup',expiresIn:'20m'})});
  } catch {
    try { await cleanup(ids); } catch {}
    return send(res,500,{error:'fixture_creation_failed'});
  }
};
