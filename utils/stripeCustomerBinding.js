'use strict';

const { createHash } = require('node:crypto');
const ID_PATTERN = /^cus_[A-Za-z0-9_]{1,120}$/;

const stripeKeyMode = (key) => {
  const match = /^(?:sk|rk)_(live|test)_/.exec(String(key || ''));
  return match ? match[1] === 'live' : null;
};

class CustomerBindingError extends Error {
  constructor(code = 'CARD_CUSTOMER_UNVERIFIED') {
    super('La référence de paiement n’est pas vérifiée.');
    this.name = 'CustomerBindingError';
    this.code = code;
  }
}

// The SDK call is explicitly customers.retrieve(id), using the active platform
// credentials. Never treat generic 404, auth, rate limit, timeout or malformed
// resource errors as permission to replace a stored Customer.
const isExactMissingCustomer = (error) =>
  error?.type === 'StripeInvalidRequestError' &&
  error?.code === 'resource_missing' &&
  ['id', 'customer'].includes(error?.param);

const assertMode = (expectedLivemode) => {
  if (typeof expectedLivemode !== 'boolean') throw new CustomerBindingError('CARD_SETUP_UNAVAILABLE');
};

const verifyCustomer = (customer, customerId, userId, expectedLivemode) => {
  assertMode(expectedLivemode);
  if (!ID_PATTERN.test(String(customerId || '')) || !customer || customer.deleted ||
      customer.id !== customerId || customer.livemode !== expectedLivemode ||
      customer.metadata?.platform !== 'afroeat' || customer.metadata?.userId !== String(userId)) {
    throw new CustomerBindingError();
  }
  return customer;
};

const inspectCustomer = async ({ stripe, customerId, userId, expectedLivemode }) => {
  assertMode(expectedLivemode);
  if (!customerId) return { state: 'empty', customer: null };
  if (!ID_PATTERN.test(String(customerId))) throw new CustomerBindingError();
  let customer;
  try { customer = await stripe.customers.retrieve(customerId); }
  catch (error) {
    if (isExactMissingCustomer(error)) return { state: 'missing', customer: null };
    throw error;
  }
  return { state: 'verified', customer: verifyCustomer(customer, customerId, userId, expectedLivemode) };
};

const createCustomerBinding = ({ stripe, User, expectedLivemode }) => {
  const read = async (userId) => {
    const user = await User.findById(userId).select('stripeCustomerId');
    if (!user) return { state: 'user_missing', customer: null, customerId: null };
    const customerId = user.stripeCustomerId || null;
    return { customerId, ...(await inspectCustomer({ stripe, customerId, userId, expectedLivemode })) };
  };

  const ensure = async (userId, { allowCreate = false, allowRepair = false } = {}) => {
    const prior = await read(userId);
    if (prior.state === 'user_missing') return null;
    if (prior.state === 'verified') return prior.customer.id;
    if (!allowCreate || (prior.state === 'missing' && !allowRepair)) throw new CustomerBindingError('CARD_CUSTOMER_RELINK_REQUIRED');

    // Stripe account scoping is enforced by the active SDK credentials. Key is
    // deterministic per user, prior reference and mode; no email/name in params
    // since mutable PII would cause a mismatch on an idempotent retry.
    const generation = createHash('sha256').update(JSON.stringify([
      'afroeat-customer-v1', String(userId), prior.customerId || '', expectedLivemode,
    ])).digest('hex');
    const created = await stripe.customers.create({
      metadata: { userId: String(userId), platform: 'afroeat' },
    }, { idempotencyKey: `afroeat-customer-${generation}` });
    const customer = verifyCustomer(created, created?.id, userId, expectedLivemode);
    const predicate = prior.customerId
      ? { _id: userId, stripeCustomerId: prior.customerId }
      : { _id: userId, $or: [{ stripeCustomerId: { $exists: false } }, { stripeCustomerId: null }, { stripeCustomerId: '' }] };
    const updated = await User.findOneAndUpdate(predicate, { stripeCustomerId: customer.id }, {
      new: true, writeConcern: { w: 'majority' },
    });
    if (updated?.stripeCustomerId === customer.id) return customer.id;

    // Never delete a candidate on CAS loss: same idempotent response may be the
    // winner, or a different concurrent flow may already be using the Customer.
    const winner = await read(userId);
    if (winner.state !== 'verified') throw new CustomerBindingError('CARD_CUSTOMER_RELINK_REQUIRED');
    return winner.customer.id;
  };
  return { read, ensure };
};

const verifyCheckoutSessionBinding = (session, { sessionId, customerId, orderId, userId, expectedLivemode }) => {
  assertMode(expectedLivemode);
  const owner = typeof session?.customer === 'string' ? session.customer : session?.customer?.id;
  if (session?.id !== sessionId || owner !== customerId || session?.livemode !== expectedLivemode ||
      session?.metadata?.platform !== 'afroeat' || session?.metadata?.orderId !== String(orderId) ||
      session?.metadata?.userId !== String(userId)) throw new CustomerBindingError();
  return session;
};
module.exports = { stripeKeyMode, CustomerBindingError, isExactMissingCustomer, verifyCustomer, inspectCustomer, createCustomerBinding, verifyCheckoutSessionBinding };
