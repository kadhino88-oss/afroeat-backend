const mongoose = require('mongoose');
const {readCurrentOrder,stillOwnsOrder,orderActorFilter}=require('../utils/currentOrderAccess');
const { isRestaurantOpenNow } = require('../utils/openingHours');
const {
  normalizeIdempotencyKey,
  createOrderRequestFingerprint,
} = require('../utils/orderIdempotency');

const Order = require('../models/Order');
const User = require('../models/User');
const Restaurant = require('../models/Restaurant');
const MenuItem = require('../models/MenuItem');
const {
  normalizeRequestedOrderItems,
  buildTrustedOrderItems,
  calculateRestaurantPricing,
} = require('../utils/orderPricing');

const { sendPushToUser } = require('../utils/pushNotifications');
const { parseTip, applyTipToSplit } = require('../utils/tips');
const { readPartnerOfferClock, ratesForOfferClock, isCommercialActivated, courierMinimumFor } = require('../utils/partnerOffer');
const { parseScheduledFor } = require('../utils/scheduling');
const { refundCancelledOrder } = require('../utils/orderRefund');
const PromoCode = require('../models/PromoCode');
const { resolvePromo, claimPromoUse } = require('./promoController');
const { releasePromoForOrder } = require('../utils/promoCodes');
const { maybeExpireStaleOrders } = require('../utils/staleOrders');
const { orderContainsAlcohol, isAgeConfirmed, ageCheckError } = require('../utils/alcohol');

const { validateLiveMerchantSettlement } = require('../utils/liveMerchantSettlement');
const stripeClient = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null;

// Le propriétaire de la fiche doit avoir un compte actif (suspension, suppression de compte).
const isRestaurantOwnerActive = async (restaurant) => {
  if (!restaurant?.owner) return !isRealProduction(); // an ownerless public listing may never accept a live order
  const owner = await User.findById(restaurant.owner).select('accountStatus role isIdentityVerified isWorkAuthorized').lean();
  if (!owner) return false;
  if (isRealProduction()) return isVerifiedRestaurantOwner(owner);
  return !['suspended', 'deleted', 'rejected'].includes(String(owner.accountStatus || ''));
};

// Annule (et rembourse) les commandes sans suite à l'occasion des consultations de listes.
const expireStaleOrdersOpportunistically = () =>
  maybeExpireStaleOrders({
    Order,
    PromoCode,
    stripe: stripeClient,
    notify: async (order) =>
      sendPushToUser(order.user, {
        title: 'Afroeat',
        body: 'Ta commande a été annulée car le restaurant n’a pas répondu. Si tu avais payé, tu es remboursé automatiquement.',
        data: { orderId: String(order._id), type: 'order_status', status: 'Annulée' },
      }).catch(() => {}),
  });
const { evaluateDeliveryPayment } = require('../utils/orderGuards');
const { checkDeliveryZone } = require('../utils/deliveryZone');
const { getMarketplaceRates } = require('../config/marketplaceRates');
const { calculateMarketplaceSplit } = require('../utils/marketplaceAccounting');
const { sanitizeOrderForViewer } = require('../utils/orderResponseSanitizer');
const { evaluateCourierAssignmentEligibility } = require('../utils/courierAssignmentEligibility');
const { isConnectPayoutsEnabled } = require('../utils/marketplacePayouts');
const { createDeliveredOrderTransfers } = require('../utils/marketplacePayouts');
const { isProductionLocked, isRealProduction, isLiveCommerceOpen, isLiveRestaurantListed, isVerifiedRestaurantOwner } = require('../utils/runtimeEnvironment');
const { buildManualDeliveryAssignmentFilter } = require('../utils/manualDeliveryAssignment');
const { isOrderIdempotencyReady } = require('../utils/orderIndexReadiness');

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

const allowedStatuses = [
  'En attente',
  'Confirmée',
  'En préparation',
  'En livraison',
  'Livrée',
  'Annulée',
];

const DELIVERY_FLOW_STATUSES = [
  'Confirmée',
  'En préparation',
  'En livraison',
  'Livrée',
];

const normalizeString = (value, fallback = '') => {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
};

const normalizeLowerString = (value, fallback = '') =>
  normalizeString(value, fallback).toLowerCase();

const normalizeNumber = (value, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const normalizeBoolean = (value) => Boolean(value);

const roundMoney = (value) => Number(normalizeNumber(value, 0).toFixed(2));

const normalizeCoordinates = (value) => {
  const lat = normalizeNumber(value?.lat ?? value?.latitude, NaN);
  const lng = normalizeNumber(value?.lng ?? value?.longitude, NaN);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }

  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }

  return {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    updatedAt: new Date(),
  };
};

const toRad = (value) => (value * Math.PI) / 180;

const calculateDistanceKm = (from, to) => {
  const start = normalizeCoordinates(from);
  const end = normalizeCoordinates(to);

  if (!start || !end) {
    return null;
  }

  const earthRadiusKm = 6371;
  const dLat = toRad(end.lat - start.lat);
  const dLng = toRad(end.lng - start.lng);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(start.lat)) *
      Math.cos(toRad(end.lat)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Number((earthRadiusKm * c).toFixed(2));
};

const calculateEtaMinutes = (distanceKm) => {
  const safeDistance = normalizeNumber(distanceKm, NaN);

  if (!Number.isFinite(safeDistance) || safeDistance < 0) {
    return null;
  }

  const averageSpeedKmH = 22;
  return Math.max(3, Math.ceil((safeDistance / averageSpeedKmH) * 60));
};

const buildEtaLabel = (etaMinutes) => {
  const safeEta = normalizeNumber(etaMinutes, NaN);

  if (!Number.isFinite(safeEta) || safeEta <= 0) {
    return '';
  }

  if (safeEta < 60) {
    return `${safeEta} min`;
  }

  const hours = Math.floor(safeEta / 60);
  const minutes = safeEta % 60;

  if (!minutes) {
    return `${hours}h`;
  }

  return `${hours}h${String(minutes).padStart(2, '0')}`;
};

const extractMenuItemId = (item) => {
  const raw =
    item?.menuItem?._id ||
    item?.menuItem?.id ||
    item?.menuItemId ||
    item?.productId ||
    item?.dishId ||
    item?.menuItem ||
    item?._id ||
    item?.id ||
    null;

  if (!raw) return null;
  return typeof raw === 'object' ? raw.toString?.() || null : raw;
};

const normalizeDeliveryAddress = (deliveryAddress) => {
  if (typeof deliveryAddress === 'string') {
    return normalizeString(deliveryAddress);
  }

  if (deliveryAddress && typeof deliveryAddress === 'object') {
    const parts = [
      deliveryAddress.label,
      deliveryAddress.street,
      deliveryAddress.address,
      deliveryAddress.addressLine1,
      deliveryAddress.addressLine2,
      deliveryAddress.city,
      deliveryAddress.postalCode,
      deliveryAddress.zipCode,
      deliveryAddress.country,
    ]
      .map((part) => normalizeString(part))
      .filter(Boolean);

    return normalizeString(parts.join(', '));
  }

  return '';
};

const normalizeItems = (items = []) => {
  const safeItems = Array.isArray(items) ? items : [];

  return safeItems.map((item) => ({
    menuItem: extractMenuItemId(item),
    name: normalizeString(item?.name || item?.title || item?.menuItem?.name),
    quantity: normalizeNumber(item?.quantity, 0),
    price: roundMoney(item?.price ?? item?.unitPrice ?? item?.menuItem?.price),
    image: normalizeString(item?.image || item?.menuItem?.image),
    notes: normalizeString(item?.notes || item?.specialInstructions),
  }));
};

const populateOrder = (query) => {
  return query
    .populate('user', 'name email role phone address accountStatus')
    .populate(
      'restaurant',
      'name image coverImage cuisine owner address city country latitude longitude location'
    )
    .populate(
      'deliveryPerson',
      [
        'name',
        'email',
        'role',
        'phone',
        'accountStatus',
        'isAvailable',
        'deliveryProfile.vehicleType',
        'deliveryProfile.vehicleBrand',
        'deliveryProfile.vehicleColor',
        'deliveryProfile.plateNumber',
        'deliveryProfile.currentLat',
        'deliveryProfile.currentLng',
        'deliveryProfile.lastLocationUpdateAt',
      ].join(' ')
    );
};

const pushStatusHistoryEntry = (order, { status, updatedBy, updatedByRole, note = '' }) => {
  if (!order) return;

  if (!Array.isArray(order.statusHistory)) {
    order.statusHistory = [];
  }

  const normalizedStatus = normalizeString(status);
  if (!normalizedStatus) return;

  const lastEntry = order.statusHistory[order.statusHistory.length - 1];
  const lastStatus = normalizeString(lastEntry?.status);

  if (lastStatus === normalizedStatus && !normalizeString(note)) {
    return;
  }

  order.statusHistory.push({
    status: normalizedStatus,
    updatedBy: updatedBy || null,
    updatedByRole: normalizeString(updatedByRole),
    note: normalizeString(note),
    at: new Date(),
  });
};

const syncTrackingLocations = (order, driverLocationInput = null) => {
  if (!order) return;

  const safeDriverLocation = driverLocationInput
    ? normalizeCoordinates(driverLocationInput)
    : normalizeCoordinates(order.driverLocation) ||
      normalizeCoordinates(order.deliveryLocation);

  if (!safeDriverLocation) {
    return;
  }

  order.driverLocation = {
    lat: safeDriverLocation.lat,
    lng: safeDriverLocation.lng,
    updatedAt: safeDriverLocation.updatedAt || new Date(),
  };

  order.deliveryLocation = {
    latitude: safeDriverLocation.lat,
    longitude: safeDriverLocation.lng,
    updatedAt: safeDriverLocation.updatedAt || new Date(),
  };

  order.lastTrackingEventAt =
    safeDriverLocation.updatedAt || order.lastTrackingEventAt || new Date();
};

const buildOrderTrackingPayload = (order) => {
  if (!order) {
    return null;
  }

  const customerLocation = normalizeCoordinates(order?.customerLocation);
  const driverLocation =
    normalizeCoordinates(order?.driverLocation) ||
    normalizeCoordinates(order?.deliveryLocation);
  const restaurantLocation = normalizeCoordinates(order?.restaurantLocation);

  let distanceKm = null;
  let etaMinutes = null;
  let estimatedDeliveryTime = '';

  if (driverLocation && customerLocation) {
    distanceKm = calculateDistanceKm(driverLocation, customerLocation);
    etaMinutes = calculateEtaMinutes(distanceKm);
    estimatedDeliveryTime = buildEtaLabel(etaMinutes);
  }

  return {
    trackingEnabled: normalizeBoolean(order?.status === 'En livraison'),
    status: normalizeString(order?.status, 'En attente'),
    customerLocation,
    driverLocation,
    restaurantLocation,
    distanceKm,
    etaMinutes,
    estimatedDeliveryTime,
    lastLocationUpdateAt:
      driverLocation?.updatedAt ||
      order?.driverLocation?.updatedAt ||
      order?.deliveryLocation?.updatedAt ||
      order?.updatedAt ||
      null,
  };
};

const sanitizeOrderForResponse = (orderDocument, viewerRole = '') => {
  if (!orderDocument) {
    return null;
  }

  const rawOrder =
    typeof orderDocument.toObject === 'function'
      ? orderDocument.toObject({ virtuals: true })
      : { ...orderDocument };
  const order = sanitizeOrderForViewer(rawOrder, viewerRole);
  const tracking = buildOrderTrackingPayload(order);
  const financials = {
    totalPrice: roundMoney(order?.totalPrice),
    deliveryFee: roundMoney(order?.deliveryFee),
    donationAmount: roundMoney(order?.donationAmount),
    tipAmount: roundMoney(order?.tipAmount),
    currency: normalizeString(order?.currency, 'EUR'),
  };
  const role = String(viewerRole || '').trim().toLowerCase();

  if (role === 'admin') {
    financials.platformCommissionAmount = roundMoney(order?.platformCommissionAmount);
    financials.restaurantEarning = roundMoney(order?.restaurantEarning);
    financials.driverEarning = roundMoney(order?.driverEarning);
    financials.platformDeliveryEarning = roundMoney(order?.platformDeliveryEarning);
  } else if (role === 'restaurant') {
    financials.platformCommissionAmount = roundMoney(order?.platformCommissionAmount);
    financials.restaurantEarning = roundMoney(order?.restaurantEarning);
  } else if (role === 'livreur') {
    financials.driverEarning = roundMoney(order?.driverEarning);
  }

  return {
    ...order,
    tracking,
    customerLocation: tracking?.customerLocation || order?.customerLocation || null,
    driverLocation: tracking?.driverLocation || order?.driverLocation || null,
    restaurantLocation:
      tracking?.restaurantLocation || order?.restaurantLocation || null,
    deliveryLocation: order?.deliveryLocation || null,
    distanceKm: tracking?.distanceKm ?? null,
    etaMinutes: tracking?.etaMinutes ?? null,
    estimatedDeliveryTime: tracking?.estimatedDeliveryTime || '',
    trackingEnabled: tracking?.trackingEnabled || false,
    financials,
  };
};

const sanitizeOrdersForResponse = (orders = [], viewerRole = '') => {
  const safeOrders = Array.isArray(orders) ? orders : [];
  return safeOrders.map((order) => sanitizeOrderForResponse(order, viewerRole)).filter(Boolean);
};

const canTransitionStatus = (currentStatus, nextStatus, role, { selfDelivery = false, pickup = false } = {}) => {
  if (role === 'admin') return true;

  if (currentStatus === 'Livrée' || currentStatus === 'Annulée') {
    return false;
  }

  if (role === 'client') {
    return nextStatus === 'Annulée' && currentStatus === 'En attente';
  }

  if (role === 'restaurant') {
    if (currentStatus === 'En attente' && nextStatus === 'Confirmée') return true;
    if (currentStatus === 'Confirmée' && nextStatus === 'En préparation') return true;

    // À emporter : le commerce remet la commande au client au comptoir.
    if (pickup) {
      return (
        (['Confirmée', 'En préparation'].includes(currentStatus) && nextStatus === 'Livrée') ||
        (['En attente', 'Confirmée', 'En préparation'].includes(currentStatus) && nextStatus === 'Annulée')
      );
    }

    // Livraison assurée par le restaurant : il part en livraison puis confirme la remise.
    if (selfDelivery) {
      if (['Confirmée', 'En préparation'].includes(currentStatus) && nextStatus === 'En livraison') return true;
      if (currentStatus === 'En livraison' && nextStatus === 'Livrée') return true;
    }

    if (
      ['En attente', 'Confirmée', 'En préparation'].includes(currentStatus) &&
      nextStatus === 'Annulée'
    ) {
      return true;
    }

    return false;
  }

  if (role === 'livreur') {
    if (selfDelivery) return false;
    if (
      (currentStatus === 'Confirmée' || currentStatus === 'En préparation') &&
      nextStatus === 'En livraison'
    ) {
      return true;
    }

    if (currentStatus === 'En livraison' && nextStatus === 'Livrée') {
      return true;
    }

    return false;
  }

  return false;
};

const canAccessOrder = async (req, res, next) => {
  try {
    if (!req.user?._id || !['admin', 'client', 'livreur', 'restaurant'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Accès refusé.' });
    }

    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'ID commande invalide.',
      });
    }

    const order = await Order.findById(id).populate('restaurant', 'owner');

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Commande introuvable.',
      });
    }

    const isAdmin = req.user.role === 'admin';
    const isClientOwner =
      req.user.role === 'client' &&
      order.user && order.user.toString() === req.user._id.toString();
    const isDeliveryPerson =
      req.user.role === 'livreur' &&
      order.deliveryPerson &&
      order.deliveryPerson.toString() === req.user._id.toString();
    const isRestaurantOwner =
      req.user.role === 'restaurant' &&
      order.restaurant &&
      order.restaurant.owner &&
      order.restaurant.owner.toString() === req.user._id.toString();

    if (!isAdmin && !isClientOwner && !isDeliveryPerson && !isRestaurantOwner) {
      return res.status(403).json({
        success: false,
        message: 'Vous n’avez pas accès à cette commande.',
      });
    }

    req.order = order;
    return next();
  } catch (error) {
    console.error('CAN ACCESS ORDER ERROR =>', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const getOrders = async (req, res) => {
  try {
    if (!req.user?._id || !['admin', 'client', 'livreur', 'restaurant'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Accès refusé.' });
    }

    const filter = {};
    const requestedStatus = normalizeString(req.query?.status);
    const requestedPaymentStatus = normalizeString(req.query?.paymentStatus);

    if (requestedStatus && allowedStatuses.includes(requestedStatus)) {
      filter.status = requestedStatus;
    }

    if (
      requestedPaymentStatus &&
      allowedPaymentStatuses.includes(requestedPaymentStatus)
    ) {
      filter.paymentStatus = requestedPaymentStatus;
    }

    if (req.user.role === 'client') {
      filter.user = req.user._id;
    } else if (req.user.role === 'livreur') {
      filter.deliveryPerson = req.user._id;
    } else if (req.user.role === 'restaurant') {
      const restaurants = await Restaurant.find({ owner: req.user._id }).select('_id');
      const restaurantIds = restaurants.map((restaurant) => restaurant._id);
      filter.restaurant = { $in: restaurantIds };
    }

    const orders = await populateOrder(Order.find(filter).sort({ createdAt: -1 }));
    const safeOrders = sanitizeOrdersForResponse(orders, req.user?.role);

    return res.status(200).json({
      success: true,
      count: safeOrders.length,
      orders: safeOrders,
    });
  } catch (error) {
    console.error('Erreur récupération commandes :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const getOrdersByUser = async (req, res) => {
  try {
    if (!req.user?._id || req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Accès refusé.' });
    }
    const { userId } = req.params;

    if (!isValidObjectId(userId)) {
      return res.status(400).json({
        success: false,
        message: 'ID utilisateur invalide.',
      });
    }

    await expireStaleOrdersOpportunistically();
    const orders = await populateOrder(
      Order.find({ user: userId }).sort({ createdAt: -1 })
    );

    const safeOrders = sanitizeOrdersForResponse(orders, req.user?.role);

    return res.status(200).json({
      success: true,
      count: safeOrders.length,
      orders: safeOrders,
    });
  } catch (error) {
    console.error('Erreur récupération commandes utilisateur :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const getOrdersByRestaurant = async (req, res) => {
  try {
    if (!req.user?._id || !['admin', 'restaurant'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Accès refusé.' });
    }
    const { restaurantId } = req.params;

    if (!isValidObjectId(restaurantId)) {
      return res.status(400).json({
        success: false,
        message: 'ID restaurant invalide.',
      });
    }

    const restaurant = await Restaurant.findById(restaurantId).select(
      '_id owner latitude longitude location address city country'
    );

    if (!restaurant) {
      return res.status(404).json({
        success: false,
        message: 'Restaurant introuvable.',
      });
    }

    if (
      req.user.role === 'restaurant' &&
      (!restaurant.owner || restaurant.owner.toString() !== req.user._id.toString())
    ) {
      return res.status(403).json({
        success: false,
        message: 'Vous n’avez pas accès aux commandes de ce restaurant.',
      });
    }

    // Background maintenance must never be triggered by an unauthorized request.
    await expireStaleOrdersOpportunistically();
    const orders = await populateOrder(
      Order.find({ restaurant: restaurantId }).sort({ createdAt: -1 })
    );

    const safeOrders = sanitizeOrdersForResponse(orders, req.user?.role);

    return res.status(200).json({
      success: true,
      count: safeOrders.length,
      orders: safeOrders,
    });
  } catch (error) {
    console.error('Erreur récupération commandes restaurant :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const getOrderById = async (req, res) => {
  try {
    const order = await readCurrentOrder(req,populateOrder);
    if(!order)return res.status(403).json({success:false,message:'Accès refusé.'});
    const safeOrder = sanitizeOrderForResponse(order, req.user?.role);

    return res.status(200).json({
      success: true,
      order: safeOrder,
    });
  } catch (error) {
    console.error('Erreur récupération commande :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const createOrder = async (req, res) => {
  let orderUser = null;
  let idempotencyKey = null;
  let requestFingerprint = null;

  const respondWithExistingOrder = async (existingOrder) => {
    if (!existingOrder) return false;

    if (existingOrder.status === 'Annulée' || !requestFingerprint || existingOrder.requestFingerprint !== requestFingerprint) {
      res.status(409).json({
        success: false,
        code: 'IDEMPOTENCY_KEY_REUSED',
        // The lookup is scoped to user + idempotency key. No payment fields are disclosed.
        existingOrderId: String(existingOrder._id),
        message: 'Une commande peut déjà exister pour cette demande. Consulte tes commandes avant de réessayer.',
      });
      return true;
    }

    const populatedOrder = await populateOrder(Order.findById(existingOrder._id));
    res.status(200).json({
      success: true,
      duplicate: true,
      message: 'Cette commande avait déjà été enregistrée.',
      order: sanitizeOrderForResponse(populatedOrder, req.user?.role),
    });
    return true;
  };

  try {
    const {
      user,
      restaurant,
      items,
      deliveryAddress,
      notes,
      customerLocation,
      donationAmount,
    } = req.body || {};

    orderUser = req.user.role === 'client' ? req.user._id : user;

    if (!orderUser || !restaurant || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_ORDER_REQUEST',
        message: 'Les champs user, restaurant et items sont obligatoires.',
      });
    }

    if (!isValidObjectId(orderUser)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_USER_ID',
        message: 'ID utilisateur invalide.',
      });
    }

    if (!isValidObjectId(restaurant)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_RESTAURANT_ID',
        message: 'ID restaurant invalide.',
      });
    }

    const pickup = req.body?.fulfillment === 'pickup';
    let safeDeliveryAddress = pickup ? 'pickup' : normalizeDeliveryAddress(deliveryAddress);
    if (!safeDeliveryAddress) {
      return res.status(400).json({
        success: false,
        code: 'DELIVERY_ADDRESS_REQUIRED',
        message: 'Le champ deliveryAddress est obligatoire.',
      });
    }

    const keyResult = normalizeIdempotencyKey(
      req.get?.('Idempotency-Key') || req.body?.idempotencyKey
    );
    if (!keyResult.ok) {
      return res.status(400).json({
        success: false,
        code: keyResult.code,
        message: keyResult.message,
      });
    }
    idempotencyKey = keyResult.key;

    if (isRealProduction() && !isProductionLocked() && !idempotencyKey) {
      return res.status(400).json({ success: false, code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'La clé de commande est obligatoire.' });
    }
    if (isRealProduction() && idempotencyKey && !(await isOrderIdempotencyReady({ fresh: true }))) {
      return res.status(503).json({ success: false, code: 'ORDER_IDEMPOTENCY_NOT_READY', message: 'La prise de commande est temporairement indisponible.' });
    }

    const requestedResult = normalizeRequestedOrderItems(items, isValidObjectId);
    if (!requestedResult.ok) {
      return res.status(400).json({
        success: false,
        code: requestedResult.code,
        message: requestedResult.message,
      });
    }

    const safeNotes = normalizeString(notes).slice(0, 500);
    if (idempotencyKey) {
      requestFingerprint = createOrderRequestFingerprint({
        restaurant: String(restaurant),
        items: requestedResult.items,
        deliveryAddress: safeDeliveryAddress,
        notes: safeNotes,
        fulfillment: pickup ? 'pickup' : 'delivery',
        scheduledFor: req.body?.scheduledFor,
        tipAmount: req.body?.tipAmount,
        promoCode: req.body?.promoCode,
        ageConfirmed: req.body?.ageConfirmed,
        donationAmount,
        quotedTotal: req.body?.quotedTotal,
        quotedCurrency: req.body?.quotedCurrency,
        customerLocation,
      });

      const previousOrder = await Order.findOne({ user: orderUser, idempotencyKey });
      if (previousOrder) {
        await respondWithExistingOrder(previousOrder);
        return;
      }
    }

    const restaurantExists = await Restaurant.findById(restaurant).select(
      '_id owner latitude longitude location address city country currency deliveryFee deliveryRadiusKm minimumOrderAmount isActive isOpen openingHours selfDelivery pickupEnabled commercialActivatedAt'
    );

    if (!restaurantExists) {
      return res.status(404).json({
        success: false,
        code: 'RESTAURANT_NOT_FOUND',
        message: 'Restaurant introuvable.',
      });
    }

    if (restaurantExists.isActive === false) {
      return res.status(409).json({
        success: false,
        code: 'RESTAURANT_INACTIVE',
        message: 'Ce restaurant ne prend pas de commandes pour le moment.',
      });
    }

    if (isProductionLocked()) {
      return res.status(503).json({ success: false, code: 'MARKETPLACE_COMMERCE_NOT_READY',
        message: 'La prise de commandes sera activée après validation des paiements et des versements partenaires.' });
    }
    // En production, une liste explicite limite le pilote aux partenaires validés.
    if (isRealProduction() && !isLiveRestaurantListed(restaurantExists._id)) {
      return res.status(409).json({ success: false, code: 'RESTAURANT_ONLINE_ORDERS_NOT_READY',
        message: 'Ce restaurant ne prend pas encore de commandes en ligne.' });
    }

    // Un propriétaire suspendu ou supprimé ne reçoit plus de commandes, même si sa fiche est encore visible.
    if (!(await isRestaurantOwnerActive(restaurantExists))) {
      return res.status(409).json({
        success: false,
        code: 'RESTAURANT_INACTIVE',
        message: 'Ce restaurant ne prend pas de commandes pour le moment.',
      });
    }

    const offerClock = await readPartnerOfferClock(Restaurant, restaurantExists._id);
    if (isRealProduction() && !isCommercialActivated(offerClock, offerClock.now)) {
      return res.status(409).json({success:false,code:'RESTAURANT_ONLINE_ORDERS_NOT_READY',message:'Ce restaurant ne prend pas encore de commandes en ligne.'});
    }

    if (!(await validateLiveMerchantSettlement({restaurantId:restaurantExists._id, Restaurant, User, stripe:stripeClient}))) {
      return res.status(409).json({success:false,code:'RESTAURANT_SETTLEMENT_NOT_READY',
        message:'Les versements de ce restaurant ne sont pas encore prêts.'});
    }

    if (!pickup) {
      const zone = await checkDeliveryZone({ restaurant: restaurantExists, address: safeDeliveryAddress });
      if (!zone.ok) {
        return res.status(422).json({
          success: false,
          code: 'OUT_OF_DELIVERY_ZONE',
          radiusKm: zone.radiusKm,
          distanceKm: zone.distanceKm,
          message: `Cette adresse est hors de la zone de livraison de ce commerce (${zone.radiusKm} km).`,
        });
      }
    }

    // Commande programmée : le commerce peut être fermé maintenant, pas à l'heure prévue.
    const schedule = parseScheduledFor(req.body?.scheduledFor, restaurantExists);
    if (!schedule.ok) {
      return res.status(400).json({ success: false, code: schedule.code, message: schedule.message });
    }
    if (!schedule.date && !isRestaurantOpenNow(restaurantExists)) {
      return res.status(409).json({
        success: false,
        code: 'RESTAURANT_CLOSED',
        message: 'Ce restaurant est actuellement fermé.',
      });
    }

    const requestedDonation =
      donationAmount === undefined || donationAmount === null ? 0 : Number(donationAmount);

    if (!Number.isFinite(requestedDonation) || requestedDonation < 0 || requestedDonation > 100) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_DONATION_AMOUNT',
        message: 'Le montant du don est invalide.',
      });
    }

    // Donations stay unavailable until a beneficiary, accounting and settlement
    // flow is configured and publicly disclosed.
    if (requestedDonation > 0) {
      return res.status(409).json({
        success: false,
        code: 'DONATIONS_NOT_CONFIGURED',
        message: 'Les dons Afroeat Impact sont temporairement indisponibles.',
      });
    }

    const menuItems = await MenuItem.find({
      _id: { $in: requestedResult.menuItemIds },
      restaurant: restaurantExists._id,
      available: { $ne: false },
    })
      .select('_id restaurant name price image available containsAlcohol')
      .lean();

    const trustedItemsResult = buildTrustedOrderItems({
      requestedItems: requestedResult.items,
      menuItems,
      restaurantId: restaurantExists._id,
    });

    const containsAlcohol = orderContainsAlcohol(menuItems);
    if (containsAlcohol && !isAgeConfirmed(req.body?.ageConfirmed)) {
      return res.status(400).json(ageCheckError());
    }

    if (!trustedItemsResult.ok) {
      const statusCode = trustedItemsResult.code === 'MENU_ITEM_UNAVAILABLE' ? 409 : 400;
      return res.status(statusCode).json({
        success: false,
        code: trustedItemsResult.code,
        message: trustedItemsResult.message,
      });
    }

    if (pickup && restaurantExists.pickupEnabled === false) {
      return res.status(409).json({
        success: false,
        code: 'PICKUP_UNAVAILABLE',
        message: 'Ce commerce ne propose pas la vente à emporter.',
      });
    }
    if (pickup) {
      safeDeliveryAddress = `À emporter — ${normalizeString(restaurantExists.address) || normalizeString(restaurantExists.city) || 'au comptoir du commerce'}`;
    }

    // À emporter : pas de frais de livraison ni de minimum de commande.
    const pricing = calculateRestaurantPricing({
      items: trustedItemsResult.items,
      restaurant: pickup
        ? { currency: restaurantExists.currency, deliveryFee: 0, minimumOrderAmount: 0, selfDelivery: true }
        : restaurantExists,
    });

    if (!pricing.ok) {
      return res.status(pricing.code === 'MINIMUM_ORDER_NOT_MET' ? 409 : 400).json({
        success: false,
        code: pricing.code,
        message: pricing.message,
        ...(pricing.subtotal !== undefined ? { subtotal: pricing.subtotal } : {}),
        ...(pricing.minimumOrderAmount !== undefined
          ? { minimumOrderAmount: pricing.minimumOrderAmount }
          : {}),
        ...(pricing.currency ? { currency: pricing.currency } : {}),
      });
    }

    let marketplaceRates;
    try {
      marketplaceRates = getMarketplaceRates(pricing.currency);
    } catch (configurationError) {
      console.error('AFROEAT MARKETPLACE RATE CONFIG ERROR =>', configurationError?.message);
      return res.status(503).json({
        success: false,
        code: 'MARKETPLACE_RATES_UNAVAILABLE',
        message: 'Les taux de répartition des paiements ne sont pas configurés correctement.',
      });
    }

    if ((isRealProduction() || isConnectPayoutsEnabled()) && !marketplaceRates) {
      return res.status(503).json({
        success: false,
        code: 'MARKETPLACE_RATES_UNAVAILABLE',
        message: 'Les taux de répartition ne sont pas configurés pour cette devise.',
      });
    }

    // À emporter : le commerce remet lui-même la commande (aucun livreur), commission réduite.
    const selfDelivery = restaurantExists.selfDelivery === true || pickup;
    const tip = parseTip(req.body?.tipAmount);
    if (!tip.ok) {
      return res.status(400).json({ success: false, code: tip.code, message: tip.message });
    }
    const baseSplit = calculateMarketplaceSplit({
      itemsSubtotal: pricing.subtotal,
      deliveryFee: pricing.deliveryFee,
      rates: ratesForOfferClock(marketplaceRates, offerClock, selfDelivery),
      selfDelivery,
      courierMinimum: courierMinimumFor(pricing.currency),
    });

    // Code promo : remise financée par la plateforme, plafonnée sur sa marge.
    const promoResult = await resolvePromo({
      rawCode: req.body?.promoCode,
      userId: orderUser,
      subtotal: pricing.subtotal,
      deliveryFee: pricing.deliveryFee,
      currency: pricing.currency,
      split: baseSplit,
    });
    if (!promoResult.ok) {
      return res.status(409).json({ success: false, code: promoResult.code, message: promoResult.message });
    }
    // Le pourboire s'ajoute après la remise : il n'entre ni dans la commission ni dans le calcul du code promo.
    const marketplaceSplit = applyTipToSplit(baseSplit, tip.amount, selfDelivery);
    const discountAmount = promoResult.discount || 0;
    const finalTotal = roundMoney(pricing.totalPrice - discountAmount + tip.amount);

    // Le client affiche un devis avant de valider : si le serveur recalcule autre chose
    // (prix modifié, frais de livraison changés), on refuse et on lui renvoie le nouveau devis.
    if (req.body?.quotedTotal !== undefined && req.body?.quotedTotal !== null) {
      const quotedTotal = Number(req.body.quotedTotal);
      const quotedCurrency = String(req.body.quotedCurrency || pricing.currency).trim().toUpperCase();
      if (
        !Number.isFinite(quotedTotal) ||
        Math.abs(quotedTotal - finalTotal) > 0.005 ||
        quotedCurrency !== pricing.currency
      ) {
        return res.status(409).json({
          success: false,
          code: 'QUOTE_CHANGED',
          message: 'Le montant de la commande a changé. Vérifie le nouveau total.',
        });
      }
    }

    const safeCustomerLocation = normalizeCoordinates(customerLocation);
    const safeRestaurantLocation = normalizeCoordinates({
      lat: restaurantExists?.location?.latitude ?? restaurantExists?.latitude,
      lng: restaurantExists?.location?.longitude ?? restaurantExists?.longitude,
    });

    // Client-supplied status, payment state, currency, item prices, delivery
    // fees and courier earnings are deliberately ignored.
    const initialStatus = 'En attente';
    const newOrder = new Order({
      user: orderUser,
      restaurant: restaurantExists._id,
      items: trustedItemsResult.items,
      totalPrice: pricing.totalPrice,
      currency: pricing.currency,
      deliveryAddress: safeDeliveryAddress,
      status: initialStatus,
      paymentStatus: 'Non payé',
      paymentMethod: null,
      deliveryPerson: null,
      notes: safeNotes,
      customerLocation: safeCustomerLocation,
      restaurantLocation: safeRestaurantLocation,
      deliveryFee: pricing.deliveryFee,
      donationAmount: 0,
      tipAmount: tip.amount,
      promoCode: promoResult.promo?.code || '',
      discountAmount,
      containsAlcohol,
      ageConfirmedAt: containsAlcohol ? new Date() : null,
      selfDelivery,
      fulfillment: pickup ? 'pickup' : 'delivery',
      scheduledFor: schedule.date,
      driverEarning: marketplaceSplit.driverEarning,
      marketplaceSplitCalculated: true,
      commissionRateBps: marketplaceSplit.commissionRateBps,
      courierPayoutRateBps: marketplaceSplit.courierPayoutRateBps,
      platformCommissionAmount: marketplaceSplit.platformCommissionAmount,
      restaurantEarning: marketplaceSplit.restaurantEarning,
      platformDeliveryEarning: marketplaceSplit.platformDeliveryEarning,
      ...(idempotencyKey ? { idempotencyKey, requestFingerprint } : {}),
      statusHistory: [
        {
          status: initialStatus,
          updatedBy: req.user?._id || null,
          updatedByRole: req.user?.role || '',
          note: 'Création de commande',
          at: new Date(),
        },
      ],
    });

    // Réserve l'utilisation du code (atomique), libérée si la commande n'est pas enregistrée.
    if (promoResult.promo && !(await claimPromoUse(promoResult.promo))) {
      return res.status(409).json({ success: false, code: 'PROMO_EXHAUSTED', message: 'Ce code promo a atteint son nombre maximal d’utilisations.' });
    }

    let savedOrder;
    try {
      savedOrder = await newOrder.save();
    } catch (error) {
      if (promoResult.promo) {
        await PromoCode.updateOne({ _id: promoResult.promo._id, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }).catch(() => {});
      }
      // Concurrent retries can pass the first lookup together; the compound
      // unique index makes only one insert win and the loser returns that order.
      if (idempotencyKey && error?.code === 11000) {
        const existingOrder = await Order.findOne({ user: orderUser, idempotencyKey });
        if (existingOrder) {
          await respondWithExistingOrder(existingOrder);
          return;
        }
      }
      throw error;
    }

    const populatedOrder = await populateOrder(Order.findById(savedOrder._id));
    const safeOrder = sanitizeOrderForResponse(populatedOrder, req.user?.role);

    return res.status(201).json({
      success: true,
      message: 'Commande créée avec les prix et disponibilités confirmés par le serveur.',
      order: safeOrder,
    });
  } catch (error) {
    console.error('Erreur création commande :', {
      message: error.message,
      stack: error.stack,
      userId: req.user?._id || null,
      restaurant: req.body?.restaurant || null,
      itemsCount: Array.isArray(req.body?.items) ? req.body.items.length : 0,
    });

    return res.status(500).json({
      success: false,
      code: 'ORDER_CREATION_FAILED',
      message: 'Impossible de créer la commande. Réessaie plus tard.',
    });
  }
};

const updateOrderStatus = async (req, res) => {
  try {
    const nextStatus = normalizeString(req.body?.status);
    const note = normalizeString(req.body?.note);

    if (!nextStatus || !allowedStatuses.includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        message: 'Statut invalide.',
      });
    }

    if (!canTransitionStatus(req.order.status, nextStatus, req.user.role, { selfDelivery: req.order.selfDelivery === true, pickup: req.order.fulfillment === 'pickup' })) {
      return res.status(403).json({
        success: false,
        message: 'Transition de statut non autorisée.',
      });
    }

    const order = await readCurrentOrder(req);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Commande introuvable.',
      });
    }

    if(!canTransitionStatus(order.status,nextStatus,req.user.role,{selfDelivery:order.selfDelivery===true,pickup:order.fulfillment==='pickup'}))
      return res.status(409).json({success:false,message:'Le statut de la commande a changé.'});
    const deliveryPayment = evaluateDeliveryPayment({
      nextStatus,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
    });

    if (!deliveryPayment.allowed) {
      return res.status(409).json({
        success: false,
        code: deliveryPayment.code,
        message: deliveryPayment.message,
      });
    }

    order.$where={...orderActorFilter(req),status:order.status,paymentStatus:order.paymentStatus,paymentMethod:order.paymentMethod,selfDelivery:order.selfDelivery,fulfillment:order.fulfillment};
    order.status = nextStatus;

    if (deliveryPayment.cashPaymentCollected) {
      order.paymentStatus = 'Payé';
      order.paidAt = new Date();
    }

    if (nextStatus === 'En livraison') {
      if (!order.deliveryStartedAt) {
        order.deliveryStartedAt = new Date();
      }
      if (!order.pickedUpAt) {
        order.pickedUpAt = new Date();
      }
    }

    if (nextStatus === 'Livrée') {
      if (!order.deliveredAt) {
        order.deliveredAt = new Date();
      }
      if (!order.completedAt) {
        order.completedAt = new Date();
      }
    }

    pushStatusHistoryEntry(order, {
      status: nextStatus,
      updatedBy: req.user?._id || null,
      updatedByRole: req.user?.role || '',
      note: deliveryPayment.cashPaymentCollected
        ? normalizeString(note, 'Paiement à la livraison perçu')
        : note,
    });

    if(!await stillOwnsOrder(req,order))return res.status(403).json({success:false,message:'Accès refusé.'});
    try { await order.save(); } catch(error) {
      if(error?.name==='DocumentNotFoundError')return res.status(409).json({success:false,message:'La commande a changé.'});
      throw error;
    }
    delete order.$where;

    if (nextStatus === 'Livrée') {
      try {
        await createDeliveredOrderTransfers(order._id);
      } catch (payoutError) {
        // Delivery remains saved; payout reconciliation is retried through admin endpoints.
        console.error('AFROEAT PAYOUT RECONCILIATION ERROR =>', payoutError?.message);
      }
      // Ledger : espèces encaissées (échec ouvert, ne lève jamais ; sans effet hors paiement en espèces).
      await require('../utils/ledger').recordCashCollected(order);
      // Parrainage : récompense du parrain quand la commande de son ami est livrée.
      await require('../utils/referral').rewardReferrerForOrder(order, require('../models/PromoCode')).catch((e) => console.error('Parrainage :', e.message));
    }

    if (nextStatus === 'Annulée') {
      await releasePromoForOrder(order, PromoCode).then((released) => (released ? order.save() : null)).catch(() => {});
      // Commande payée par carte puis annulée : remboursement immédiat.
      const refund = await refundCancelledOrder(order, stripeClient);
      if (refund.refunded) {
        sendPushToUser(order.user, {
          title: 'Afroeat',
          body: 'Ta commande est annulée. Le remboursement est en cours (quelques jours selon ta banque).',
          data: { orderId: String(order._id), type: 'order_status', status: 'Annulée' },
        }).catch(() => {});
      }
    }

    sendPushToUser(order.user, {
      title: 'Afroeat',
      body: `Ta commande est maintenant "${nextStatus}".`,
      data: {
        orderId: String(order._id),
        type: 'order_status',
        status: nextStatus,
      },
    }).catch(() => {});

    const updatedOrder = await readCurrentOrder(req,populateOrder);
    const safeOrder = sanitizeOrderForResponse(updatedOrder, req.user?.role);

    return res.status(200).json({
      success: true,
      message: 'Statut de commande mis à jour avec succès.',
      order: safeOrder,
    });
  } catch (error) {
    console.error('Erreur mise à jour statut commande :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const assignDriverToOrder = async (req, res) => {
  try {
    const current=await readCurrentOrder(req);
    if(!current)return res.status(403).json({success:false,message:'Accès refusé.'});
    req.order=current;
    const { deliveryPerson } = req.body;

    if (!deliveryPerson || !isValidObjectId(deliveryPerson)) {
      return res.status(400).json({
        success: false,
        message: 'ID livreur invalide.',
      });
    }

    if (['Livrée', 'Annulée'].includes(req.order.status)) {
      return res.status(400).json({
        success: false,
        message: 'Impossible d’assigner un livreur à cette commande.',
      });
    }

    if (req.order.selfDelivery === true) {
      return res.status(409).json({
        success: false,
        code: 'SELF_DELIVERY_ORDER',
        message: 'Ce commerce livre lui-même ses commandes : aucun livreur à assigner.',
      });
    }

    const courier = await User.findById(deliveryPerson).select(
      '_id role accountStatus isIdentityVerified isWorkAuthorized isAvailable name'
    );

    const courierEligibility = evaluateCourierAssignmentEligibility(courier);
    if (!courierEligibility.ok) {
      return res.status(courierEligibility.status).json({
        success: false,
        code: courierEligibility.code,
        message: courierEligibility.message,
      });
    }

    const previousCourierId = req.order.deliveryPerson || null;
    if (previousCourierId?.toString() === courier._id.toString()) {
      const currentOrder = await readCurrentOrder(req,populateOrder);
      if(!currentOrder||String(currentOrder.deliveryPerson?._id||currentOrder.deliveryPerson)!==String(courier._id))return res.status(409).json({success:false,message:'La commande ou son livreur a changé.'});
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: 'Ce livreur est déjà assigné à la commande.',
        order: sanitizeOrderForResponse(currentOrder, req.user?.role),
      });
    }

    if(!await stillOwnsOrder(req,req.order))return res.status(403).json({success:false,message:'Accès refusé.'});
    const order = await Order.findOneAndUpdate(
      {...buildManualDeliveryAssignmentFilter(req.order._id, previousCourierId),...orderActorFilter(req)},
      {
        $set: { deliveryPerson: courier._id },
        $push: {
          statusHistory: {
            status: req.order.status,
            updatedBy: req.user?._id || null,
            updatedByRole: normalizeString(req.user?.role),
            note: `${previousCourierId ? 'Livreur réassigné' : 'Livreur assigné'}: ${courier.name || courier._id}`,
            at: new Date(),
          },
        },
      },
      { new: true, runValidators: true }
    );

    if (!order) {
      const currentOrder = await readCurrentOrder(req);

      if (!currentOrder) {
        return res.status(404).json({
          success: false,
          message: 'Commande introuvable.',
        });
      }

      if (
        currentOrder.deliveryPerson?.toString() === courier._id.toString() &&
        !['Livrée', 'Annulée'].includes(currentOrder.status) &&
        currentOrder.selfDelivery !== true
      ) {
        const populatedOrder = await readCurrentOrder(req,populateOrder);
        if(!populatedOrder||String(populatedOrder.deliveryPerson?._id||populatedOrder.deliveryPerson)!==String(courier._id))return res.status(409).json({success:false,message:'La commande ou son livreur a changé.'});
        return res.status(200).json({
          success: true,
          duplicate: true,
          message: 'Ce livreur est déjà assigné à la commande.',
          order: sanitizeOrderForResponse(populatedOrder, req.user?.role),
        });
      }

      return res.status(409).json({
        success: false,
        code: 'DELIVERY_ASSIGNMENT_CONFLICT',
        message: 'La commande ou son livreur a changé. Actualise la commande avant de réessayer.',
      });
    }

    sendPushToUser(courier._id, {
      title: 'Afroeat',
      body: 'Une nouvelle course vient de t’être assignée.',
      data: {
        orderId: String(order._id),
        type: 'order_assigned',
      },
    }).catch(() => {});

    const updatedOrder = await readCurrentOrder(req,populateOrder);
    const safeOrder = sanitizeOrderForResponse(updatedOrder, req.user?.role);

    return res.status(200).json({
      success: true,
      message: 'Livreur assigné avec succès.',
      order: safeOrder,
    });
  } catch (error) {
    console.error('Erreur assignation livreur :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const getOrderTracking = async (req, res) => {
  try {
    const order = await readCurrentOrder(req,populateOrder);
    if(!order)return res.status(403).json({success:false,message:'Accès refusé.'});
    const safeOrder = sanitizeOrderForResponse(order, req.user?.role);

    return res.status(200).json({
      success: true,
      tracking: safeOrder?.tracking || null,
      order: safeOrder,
    });
  } catch (error) {
    console.error('Erreur récupération tracking commande :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const updateDriverLocation = async (req, res) => {
  try {
    if (!req.order?._id) {
      return res.status(404).json({
        success: false,
        message: 'Commande introuvable.',
      });
    }

    const isAdmin = req.user.role === 'admin';
    const isAssignedDriver =
      req.user.role === 'livreur' &&
      req.order.deliveryPerson &&
      req.order.deliveryPerson.toString() === req.user._id.toString();

    if (!isAdmin && !isAssignedDriver) {
      return res.status(403).json({
        success: false,
        message: 'Seul le livreur assigné peut mettre à jour sa position.',
      });
    }

    if (!DELIVERY_FLOW_STATUSES.includes(req.order.status)) {
      return res.status(400).json({
        success: false,
        message: 'Le tracking GPS n’est pas disponible pour ce statut de commande.',
      });
    }

    const rawCoordinates = req.body?.driverLocation || req.body;
    const gpsNumber = x => typeof x==='number'||(typeof x==='string'&&/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(x.trim()));
    const validTypes = gpsNumber(rawCoordinates?.lat??rawCoordinates?.latitude)&&gpsNumber(rawCoordinates?.lng??rawCoordinates?.longitude);
    const safeDriverLocation = validTypes ? normalizeCoordinates(rawCoordinates) : null;

    if (!safeDriverLocation) {
      return res.status(400).json({
        success: false,
        message: 'Coordonnées GPS invalides.',
      });
    }

    const order = await readCurrentOrder(req);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Commande introuvable.',
      });
    }

    if(!DELIVERY_FLOW_STATUSES.includes(order.status))return res.status(409).json({success:false,message:'Le statut de la commande a changé.'});
    order.$where={...orderActorFilter(req),status:order.status};
    syncTrackingLocations(order, safeDriverLocation);
    pushStatusHistoryEntry(order, {
      status: order.status,
      updatedBy: req.user?._id || null,
      updatedByRole: req.user?.role || '',
      note: 'Position GPS mise à jour',
    });

    try { await order.save(); } catch(error) {
      if(error?.name==='DocumentNotFoundError')return res.status(409).json({success:false,message:'La commande a changé.'});
      throw error;
    }
    const updatedOrder = await readCurrentOrder(req,populateOrder);
    const safeOrder = sanitizeOrderForResponse(updatedOrder, req.user?.role);

    return res.status(200).json({
      success: true,
      message: 'Position livreur mise à jour avec succès.',
      order: safeOrder,
      tracking: safeOrder?.tracking || null,
    });
  } catch (error) {
    console.error('Erreur update position livreur :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

const deleteOrder = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'ID commande invalide.',
      });
    }

    const deletedOrder = await Order.findByIdAndDelete(id);

    if (!deletedOrder) {
      return res.status(404).json({
        success: false,
        message: 'Commande introuvable.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Commande supprimée avec succès.',
    });
  } catch (error) {
    console.error('Erreur suppression commande :', error);

    return res.status(500).json({
      success: false,
      message: error.message || 'Erreur serveur.',
    });
  }
};

/**
 * POST /orders/quote
 * Calcule le devis (articles, livraison, total) à partir des prix du serveur.
 * Ne crée aucune commande et ne dépend pas du verrou de production.
 */
const getOrderQuote = async (req, res) => {
  try {
    const { restaurant, items } = req.body || {};

    if (!restaurant || !isValidObjectId(restaurant)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_RESTAURANT_ID',
        message: 'ID restaurant invalide.',
      });
    }

    const requestedResult = normalizeRequestedOrderItems(items, isValidObjectId);
    if (!requestedResult.ok) {
      return res.status(400).json({
        success: false,
        code: requestedResult.code,
        message: requestedResult.message,
      });
    }

    const restaurantDoc = await Restaurant.findById(restaurant).select(
      '_id owner latitude longitude location country currency deliveryFee deliveryRadiusKm minimumOrderAmount isActive isOpen openingHours selfDelivery pickupEnabled commercialActivatedAt'
    );

    if (!restaurantDoc) {
      return res.status(404).json({
        success: false,
        code: 'RESTAURANT_NOT_FOUND',
        message: 'Restaurant introuvable.',
      });
    }

    if (restaurantDoc.isActive === false) {
      return res.status(409).json({
        success: false,
        code: 'RESTAURANT_INACTIVE',
        message: 'Ce restaurant ne prend pas de commandes pour le moment.',
      });
    }

    // Keep read-only quotes available while the global marketplace is closed.
    // During a live pilot, only its explicitly listed merchants may quote delivery.
    if (isRealProduction() && isLiveCommerceOpen() && !isLiveRestaurantListed(restaurantDoc._id)) {
      return res.status(409).json({ success: false, code: 'RESTAURANT_ONLINE_ORDERS_NOT_READY',
        message: 'Ce restaurant ne prend pas encore de commandes en ligne.' });
    }
    if (!(await isRestaurantOwnerActive(restaurantDoc))) {
      return res.status(409).json({
        success: false,
        code: 'RESTAURANT_INACTIVE',
        message: 'Ce restaurant ne prend pas de commandes pour le moment.',
      });
    }

    const offerClock = await readPartnerOfferClock(Restaurant, restaurantDoc._id);
    if (isRealProduction() && isLiveCommerceOpen() && !isCommercialActivated(offerClock, offerClock.now)) {
      return res.status(409).json({success:false,code:'RESTAURANT_ONLINE_ORDERS_NOT_READY',message:'Ce restaurant ne prend pas encore de commandes en ligne.'});
    }

    if (req.body?.fulfillment !== 'pickup') {
      const quoteAddress = normalizeDeliveryAddress(req.body?.deliveryAddress);
      if (quoteAddress) {
        const zone = await checkDeliveryZone({ restaurant: restaurantDoc, address: quoteAddress });
        if (!zone.ok) {
          return res.status(422).json({
            success: false,
            code: 'OUT_OF_DELIVERY_ZONE',
            radiusKm: zone.radiusKm,
            distanceKm: zone.distanceKm,
            message: `Cette adresse est hors de la zone de livraison de ce commerce (${zone.radiusKm} km).`,
          });
        }
      }
    }

    const quoteSchedule = parseScheduledFor(req.body?.scheduledFor, restaurantDoc);
    if (!quoteSchedule.ok) {
      return res.status(400).json({ success: false, code: quoteSchedule.code, message: quoteSchedule.message });
    }
    if (!quoteSchedule.date && !isRestaurantOpenNow(restaurantDoc)) {
      return res.status(409).json({
        success: false,
        code: 'RESTAURANT_CLOSED',
        message: 'Ce restaurant est actuellement fermé.',
      });
    }

    const menuItems = await MenuItem.find({
      _id: { $in: requestedResult.menuItemIds },
      restaurant: restaurantDoc._id,
      available: { $ne: false },
    })
      .select('_id restaurant name price image available containsAlcohol')
      .lean();

    const trusted = buildTrustedOrderItems({
      requestedItems: requestedResult.items,
      menuItems,
      restaurantId: restaurantDoc._id,
    });

    if (!trusted.ok) {
      return res.status(trusted.code === 'MENU_ITEM_UNAVAILABLE' ? 409 : 400).json({
        success: false,
        code: trusted.code,
        message: trusted.message,
      });
    }

    const quotePickup = req.body?.fulfillment === 'pickup';
    if (quotePickup && restaurantDoc.pickupEnabled === false) {
      return res.status(409).json({ success: false, code: 'PICKUP_UNAVAILABLE', message: 'Ce commerce ne propose pas la vente à emporter.' });
    }
    const pricing = calculateRestaurantPricing({
      items: trusted.items,
      restaurant: quotePickup
        ? { currency: restaurantDoc.currency, deliveryFee: 0, minimumOrderAmount: 0, selfDelivery: true }
        : restaurantDoc,
    });

    if (!pricing.ok) {
      return res.status(pricing.code === 'MINIMUM_ORDER_NOT_MET' ? 409 : 400).json({
        success: false,
        code: pricing.code,
        message: pricing.message,
        ...(pricing.subtotal !== undefined ? { subtotal: pricing.subtotal } : {}),
        ...(pricing.minimumOrderAmount !== undefined
          ? { minimumOrderAmount: pricing.minimumOrderAmount }
          : {}),
        ...(pricing.currency ? { currency: pricing.currency } : {}),
      });
    }

    // Code promo facultatif : le devis affiche la remise réelle, ou l'erreur précise du code.
    let promoQuote = { discount: 0, promo: null };
    if (req.body?.promoCode) {
      let rates = null;
      try {
        rates = getMarketplaceRates(pricing.currency);
      } catch {
        rates = null;
      }
      const split = calculateMarketplaceSplit({ itemsSubtotal: pricing.subtotal, deliveryFee: pricing.deliveryFee, rates: ratesForOfferClock(rates, offerClock, restaurantDoc.selfDelivery === true || quotePickup), selfDelivery: restaurantDoc.selfDelivery === true || quotePickup, courierMinimum: courierMinimumFor(pricing.currency) });
      const resolved = await resolvePromo({
        rawCode: req.body.promoCode,
        userId: req.user?._id,
        subtotal: pricing.subtotal,
        deliveryFee: pricing.deliveryFee,
        currency: pricing.currency,
        split,
      });
      if (!resolved.ok) {
        return res.status(409).json({ success: false, code: resolved.code, message: resolved.message });
      }
      promoQuote = resolved;
    }

    const quoteTip = parseTip(req.body?.tipAmount);
    if (!quoteTip.ok) {
      return res.status(400).json({ success: false, code: quoteTip.code, message: quoteTip.message });
    }

    return res.status(200).json({
      success: true,
      quote: {
        restaurant: String(restaurantDoc._id),
        items: trusted.items.map((item) => ({
          menuItem: item.menuItem,
          name: item.name,
          quantity: item.quantity,
          price: item.price,
          image: item.image,
        })),
        itemsSubtotal: pricing.subtotal,
        deliveryFee: pricing.deliveryFee,
        discountAmount: promoQuote.discount || 0,
        promoCode: promoQuote.promo?.code || '',
        tipAmount: quoteTip.amount,
        totalPrice: roundMoney(pricing.totalPrice - (promoQuote.discount || 0) + quoteTip.amount),
        currency: pricing.currency,
        containsAlcohol: orderContainsAlcohol(menuItems),
        fulfillment: quotePickup ? 'pickup' : 'delivery',
        scheduledFor: quoteSchedule.date,
        pickupAvailable: restaurantDoc.pickupEnabled !== false,
      },
    });
  } catch (error) {
    console.error('AFROEAT ORDER QUOTE ERROR =>', error?.message);
    return res.status(500).json({
      success: false,
      message: 'Impossible de calculer le devis pour le moment.',
    });
  }
};

module.exports = {
  canAccessOrder,
  canTransitionStatus,
  getOrders,
  getOrdersByUser,
  getOrdersByRestaurant,
  getOrderById,
  createOrder,
  getOrderQuote,
  updateOrderStatus,
  assignDriverToOrder,
  getOrderTracking,
  updateDriverLocation,
  deleteOrder,
};
