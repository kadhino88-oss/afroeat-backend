const express = require('express');
const mongoose = require('mongoose');
const { getMarketplaceCommerceStatus } = require('../utils/runtimeEnvironment');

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
router.get('/commerce-status', (_req, res) =>
  res.set('Cache-Control', 'no-store').status(200).json(getMarketplaceCommerceStatus(process.env, mongoose.connection))
);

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