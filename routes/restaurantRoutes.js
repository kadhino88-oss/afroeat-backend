const express = require('express');
const mongoose = require('mongoose');
const { getMarketplaceCommerceStatus, liveRestaurantIds, isLiveRestaurantListed, isRealProduction } = require('../utils/runtimeEnvironment');
const { isOrderIdempotencyReady } = require('../utils/orderIndexReadiness');

const Restaurant = require('../models/Restaurant');
const router = express.Router();

const {
  getRestaurants,
  getNearbyRestaurants,
  getMyRestaurant,
  getRestaurantById,
  createRestaurant,
  updateRestaurant,
  deleteRestaurant,
} = require('../controllers/restaurantController');

const { protect } = require('../middleware/authMiddleware');
const { allowRoles } = require('../middleware/roleMiddleware');

/**
 * =========================================================
 * RESTAURANT ROUTES
 * =========================================================
 */

router.get('/', getRestaurants);

router.get('/nearby', getNearbyRestaurants);

// The global commerce switch is separate from opening hours and does not authorize an individual order.
router.get('/commerce-status', async (req, res) => {
  const status = getMarketplaceCommerceStatus(process.env, mongoose.connection);
  if (req.query.restaurantId !== undefined) {
    const id = String(req.query.restaurantId || '');
    status.marketplaceCommerceEnabled = status.marketplaceCommerceEnabled && isLiveRestaurantListed(id);
    status.marketplaceTestCommerceEnabled = status.marketplaceTestCommerceEnabled && /^[a-f0-9]{24}$/i.test(id);
  }
  // Generic readiness flag reveals no database name, index specification, customer data or secrets.
  if (isRealProduction()) {
    status.marketplaceOrderSafetyReady = await isOrderIdempotencyReady();
    status.marketplaceCommerceEnabled = status.marketplaceCommerceEnabled && status.marketplaceOrderSafetyReady;
    // Global/individual commercial availability is only advertised after at least
    // one selected, active restaurant has an immutable real activation record.
    if (status.marketplaceCommerceEnabled) {
      const ids = req.query.restaurantId === undefined ? liveRestaurantIds() : [String(req.query.restaurantId)];
      try {
        status.marketplaceCommerceEnabled = Boolean(await Restaurant.collection.findOne({
          _id: { $in: ids.map(id=>new mongoose.Types.ObjectId(id)) },
          isActive:true, owner:{$type:'objectId'}, businessType:'restaurant',
          commercialActivatedAt:{$type:'date'},
          $expr:{$and:[{$gt:['$commercialActivatedAt',new Date(0)]},{$lte:['$commercialActivatedAt','$$NOW']}]},
        }, {projection:{_id:1}}));
      } catch { status.marketplaceCommerceEnabled=false; }
    }
  }
  return res.set('Cache-Control', 'no-store').status(200).json(status);
});

router.get(
  '/my',
  protect,
  allowRoles('restaurant', 'admin'),
  getMyRestaurant
);

router.get('/:id/reviews', require('../controllers/reviewController').getRestaurantReviews);
router.get('/:id', getRestaurantById);

router.post(
  '/',
  protect,
  allowRoles('restaurant', 'admin'),
  createRestaurant
);

router.put(
  '/:id',
  protect,
  allowRoles('restaurant', 'admin'),
  updateRestaurant
);

router.delete(
  '/:id',
  protect,
  allowRoles('restaurant', 'admin'),
  deleteRestaurant
);

module.exports = router;