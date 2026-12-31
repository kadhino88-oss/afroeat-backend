'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeIdempotencyKey,
  createOrderRequestFingerprint,
} = require('../utils/orderIdempotency');

const sample = () => ({
  restaurant: '650000000000000000000001',
  items: [
    { menuItem: '650000000000000000000011', quantity: 2, notes: 'sans piment' },
  ],
  deliveryAddress: 'Rue du Lac 10, Genève',
  notes: 'Sonner à la porte',
});

test('accepts a stable, bounded idempotency key', () => {
  assert.deepEqual(normalizeIdempotencyKey('checkout-abc-123'), {
    ok: true,
    key: 'checkout-abc-123',
  });
  assert.equal(normalizeIdempotencyKey('x'.repeat(129)).code, 'INVALID_IDEMPOTENCY_KEY');
  assert.equal(normalizeIdempotencyKey('key\nsecond-line').code, 'INVALID_IDEMPOTENCY_KEY');
});

test('omits optional idempotency when the caller supplies no key', () => {
  assert.deepEqual(normalizeIdempotencyKey(undefined), { ok: true, key: null });
  assert.deepEqual(normalizeIdempotencyKey('  '), { ok: true, key: null });
});

test('same normalized order request has the same fingerprint', () => {
  assert.equal(
    createOrderRequestFingerprint(sample()),
    createOrderRequestFingerprint(sample())
  );
});

test('changed item quantity, address or notes changes the request fingerprint', () => {
  const original = createOrderRequestFingerprint(sample());
  assert.notEqual(createOrderRequestFingerprint({
    ...sample(),
    items: [{ ...sample().items[0], quantity: 3 }],
  }), original);
  assert.notEqual(createOrderRequestFingerprint({
    ...sample(),
    deliveryAddress: 'Another street 5',
  }), original);
  assert.notEqual(createOrderRequestFingerprint({
    ...sample(),
    notes: 'Different delivery note',
  }), original);
});

test('client-supplied prices and labels do not affect the request fingerprint', () => {
  const first = sample();
  const second = sample();
  first.items[0].price = 0.01;
  first.items[0].name = 'Fake name';
  second.items[0].price = 9000;
  second.items[0].name = 'Other fake name';
  assert.equal(
    createOrderRequestFingerprint(first),
    createOrderRequestFingerprint(second)
  );
});

test('order intent fingerprint includes all material options and preserves canonical equivalents', () => {
  const original = {...sample(), fulfillment:'pickup', scheduledFor:'2026-12-29T18:30:00Z', tipAmount:2, promoCode:'TEST10', ageConfirmed:true, donationAmount:0, quotedTotal:28, quotedCurrency:'CHF', customerLocation:{lat:46.2,lng:6.14}};
  const hash = createOrderRequestFingerprint(original);
  for (const [key,value] of Object.entries({fulfillment:'delivery',scheduledFor:'2026-12-29T19:30:00Z',tipAmount:5,promoCode:'TEST20',ageConfirmed:false,donationAmount:1,quotedTotal:31,quotedCurrency:'EUR',customerLocation:{lat:46.3,lng:6.14}}))
    assert.notEqual(createOrderRequestFingerprint({...original,[key]:value}),hash,key);
  assert.match(hash,/^[a-f0-9]{64}$/);
  assert.equal(createOrderRequestFingerprint({...original,tipAmount:'2.00',promoCode:'test10',ageConfirmed:'true',donationAmount:'0',quotedTotal:'28.00',quotedCurrency:'chf',scheduledFor:'2026-12-29T19:30:00+01:00',customerLocation:{latitude:46.2,longitude:6.14}}),hash);
  assert.notEqual(createOrderRequestFingerprint({...original,tipAmount:'invalid'}),hash);
  // An old fingerprint is never silently accepted as a v2 semantic match.
  const crypto=require('node:crypto');
  const legacy=crypto.createHash('sha256').update(JSON.stringify({restaurant:original.restaurant,items:original.items.map(x=>({menuItem:x.menuItem,quantity:x.quantity,notes:x.notes})),deliveryAddress:original.deliveryAddress,notes:original.notes})).digest('hex');
  assert.notEqual(hash,legacy);
});
test('existing order handler: changed/legacy/cancelled refuse, same intent recovers once, no payment calls', async()=>{
  const fs=require('node:fs'),path=require('node:path');
  const source=fs.readFileSync(path.join(__dirname,'../controllers/orderController.js'),'utf8');
  const start=source.indexOf('  const respondWithExistingOrder = async (existingOrder) => {');
  const stop=source.indexOf('\n\n  try {',start);
  assert.ok(start>=0&&stop>start);
  const block=source.slice(start,stop);
  async function run(existing,fp){
    let populated=0;const res={statusCode:0,body:null,status(c){this.statusCode=c;return this},json(o){this.body=o;return this}};
    const respond=new Function('requestFingerprint','res','req','populateOrder','Order','sanitizeOrderForResponse',block+'\nreturn respondWithExistingOrder;')(fp,res,{user:{role:'client'}},async x=>{populated++;return x},{findById:id=>({_id:id})},x=>x);
    await respond(existing);return {res,populated};
  }
  const id='650000000000000000000012', fingerprint=createOrderRequestFingerprint(sample());
  for(const row of [{_id:id,requestFingerprint:'a'.repeat(64),status:'En attente'},{_id:id,requestFingerprint:fingerprint,status:'Annulée'}]){
    const {res,populated}=await run(row,fingerprint);assert.equal(res.statusCode,409);assert.equal(res.body.code,'IDEMPOTENCY_KEY_REUSED');assert.equal(res.body.existingOrderId,id);assert.equal(populated,0);assert.equal('canResetPendingOrder' in res.body,false);
  }
  const {res,populated}=await run({_id:id,requestFingerprint:fingerprint,status:'En attente'},fingerprint);
  assert.equal(res.statusCode,200);assert.equal(res.body.duplicate,true);assert.equal(populated,1);
  assert.match(source,/scheduledFor: req\.body\?\.scheduledFor,[\s\S]*?tipAmount: req\.body\?\.tipAmount,[\s\S]*?quotedTotal: req\.body\?\.quotedTotal/);
});
