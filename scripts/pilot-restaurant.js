'use strict';

/**
 * Restaurant PILOTE pour le test réel (voir utils/pilotRestaurant.js). Simulation par défaut ; APPLY=true écrit,
 * uniquement sur la base officielle. Ne crée jamais de compte et ne touche à aucune autre fiche que la fiche pilote.
 *
 * Usage : MONGO_URI=... OWNER_EMAIL=... ACTION=create|open|close|remove [APPLY=true] \
 *         [PILOT_ADDRESS=... PILOT_CITY=... PILOT_COUNTRY=Suisse|France PILOT_POSTAL=... PILOT_PHONE=...] node scripts/pilot-restaurant.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Restaurant = require('../models/Restaurant');
const MenuItem = require('../models/MenuItem');
const User = require('../models/User');
const Order = require('../models/Order');
const { connectOfficialDatabase } = require('../utils/officialDatabase');
const { PILOT_NAME, buildPilotRestaurant, buildPilotMenu, planPilot } = require('../utils/pilotRestaurant');

const main = async () => {
  const action = String(process.env.ACTION || '').trim();
  const ownerEmail = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
  const apply = String(process.env.APPLY || '').toLowerCase() === 'true';
  if (!process.env.MONGO_URI || !ownerEmail || !action) {
    console.error('Usage : MONGO_URI=... OWNER_EMAIL=... ACTION=create|open|close|remove [APPLY=true] node scripts/pilot-restaurant.js');
    process.exit(1);
  }

  const dbName = await connectOfficialDatabase(mongoose, process.env.MONGO_URI);
  console.log(`Base : ${dbName} — ${apply ? 'ÉCRITURE' : 'SIMULATION (rien n’est écrit)'} — action : ${action}`);

  const owner = await User.findOne({ email: ownerEmail }).select('role accountStatus').lean();
  const pilot = owner ? await Restaurant.findOne({ owner: owner._id, name: PILOT_NAME }) : null;
  const itemCount = pilot ? await MenuItem.countDocuments({ restaurant: pilot._id }) : 0;
  const orderCount = pilot ? await Order.countDocuments({ restaurant: pilot._id }) : 0;
  const plan = planPilot({ action, owner, pilot, itemCount, orderCount });
  console.log(`Plan : ${plan.action}${plan.reason ? ` — ${plan.reason}` : ''}`);

  if (plan.action === 'skip') { await mongoose.disconnect(); process.exit(1); }
  if (plan.action === 'noop' || !apply) { await mongoose.disconnect(); return; }

  if (plan.action === 'create') {
    const address = String(process.env.PILOT_ADDRESS || '').trim();
    const city = String(process.env.PILOT_CITY || '').trim();
    if (address.length < 5 || !city) {
      console.error('Refusé : PILOT_ADDRESS (5 caractères minimum) et PILOT_CITY sont obligatoires pour créer la fiche.');
      await mongoose.disconnect();
      process.exit(1);
    }
    const doc = buildPilotRestaurant({
      ownerId: owner._id, address, city, country: process.env.PILOT_COUNTRY,
      postalCode: process.env.PILOT_POSTAL, phone: process.env.PILOT_PHONE,
    });
    const created = await Restaurant.create(doc);
    await MenuItem.insertMany(buildPilotMenu(created._id));
    console.log(`Fiche pilote créée (masquée, fermée) : ${created._id} — devise ${created.currency} — 2 plats (1 et 2).`);
  } else if (plan.action === 'open') {
    await Restaurant.updateOne({ _id: pilot._id }, { $set: { isActive: true, isOpen: true } });
    console.log('Fiche pilote OUVERTE (visible et commandable). Pense à la refermer après le test : action « close ».');
  } else if (plan.action === 'close') {
    await Restaurant.updateOne({ _id: pilot._id }, { $set: { isActive: false, isOpen: false } });
    console.log('Fiche pilote FERMÉE et masquée.');
  } else if (plan.action === 'remove') {
    await MenuItem.deleteMany({ restaurant: pilot._id });
    await Restaurant.deleteOne({ _id: pilot._id });
    console.log('Fiche pilote supprimée.');
  }
  await mongoose.disconnect();
};

if (require.main === module) {
  main().catch(async (error) => {
    console.error(error?.message || error);
    try { await mongoose.disconnect(); } catch (_) { /* déjà déconnecté */ }
    process.exit(1);
  });
}

module.exports = { main };
