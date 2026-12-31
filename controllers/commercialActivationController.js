'use strict';

const mongoose = require('mongoose');
const Restaurant = require('../models/Restaurant');
const User = require('../models/User');
const Order = require('../models/Order');
const MenuItem = require('../models/MenuItem');
const { isLiveCommerceOpen } = require('../utils/runtimeEnvironment');
const { isAdminOriginAllowed, listAdminOrigins } = require('../utils/adminOrigin');
const { isOrderIdempotencyReady } = require('../utils/orderIndexReadiness');
const { activateCommercialPartner } = require('../utils/commercialActivation');
const { checkCode } = require('./twoFactorController');

function createCommercialActivationHandler({ Restaurant, User, Order, MenuItem, checkCode, orderSafetyReady, stripeFactory, activate = activateCommercialPartner, env = process.env }) {
  return async (req,res) => {
    res.set('Cache-Control','no-store');
    const fail = (status, code) => res.status(status).json({success:false,code,message:'Activation commerciale non effectuée.'});
    if (!req.user) return fail(401,'ACTIVATION_AUTH_REQUIRED');
    if (req.user.role !== 'admin' || !listAdminOrigins(env).length || !isAdminOriginAllowed(req.headers?.origin,env)) return fail(403,'ACTIVATION_ADMIN_REQUIRED');
    const body=req.body;
    if (!/^[a-f0-9]{24}$/i.test(String(req.params?.id||'')) || !body || typeof body!=='object' || Array.isArray(body)
      || Object.keys(body).sort().join(',')!=='code,confirm' || body.confirm!=='ACTIVATE_COMMERCIAL' ||
      typeof body.code!=='string' || !body.code.trim() || body.code.length>20) return fail(400,'INVALID_ACTIVATION_REQUEST');
    if (!isLiveCommerceOpen(env)) return fail(409,'COMMERCIAL_ACTIVATION_CLOSED');
    try {
      // Fresh, one-time second factor, not merely an enrolled account or old session.
      const actor = await User.findById(req.user._id).select('+twoFactor.secret +twoFactor.backupCodeHashes +twoFactor.lastStep');
      if (!actor || actor.role!=='admin' || actor.accountStatus!=='active' || actor.twoFactor?.enabled!==true || !(await checkCode(actor,body.code))) return fail(403,'CODE_INVALID');
      const result = await activate({Restaurant, User, Order, MenuItem, orderSafetyReady, stripe:stripeFactory(), env,
        restaurantId:new mongoose.Types.ObjectId(req.params.id), actorId:actor._id});
      if (!result.ok) return fail(409,result.code);
      return res.status(200).json({success:true,commercialActivatedAt:result.commercialActivatedAt,created:result.created});
    } catch { return fail(503,'ACTIVATION_TEMPORARILY_UNAVAILABLE'); }
  };
}
const activateRestaurantCommercially = createCommercialActivationHandler({
  Restaurant, User, Order, MenuItem, checkCode, orderSafetyReady:isOrderIdempotencyReady,
  stripeFactory:()=>require('stripe')(process.env.STRIPE_SECRET_KEY),
});
module.exports={activateRestaurantCommercially,createCommercialActivationHandler};
