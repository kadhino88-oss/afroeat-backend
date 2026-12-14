const mongoose = require('mongoose');

// Lieux publics importés d'OpenStreetMap (restaurants, fast-foods, épiceries).
const placeSchema = new mongoose.Schema(
  {
    osmKey: { type: String, required: true, unique: true }, // ex. node/123456
    kind: { type: String, enum: ['restaurant', 'fast_food', 'grocery', 'shop'], required: true, index: true },
    subtype: { type: String, default: '' }, // valeur OSM « shop » (coiffure, mode...)
    name: { type: String, required: true, trim: true },
    cuisine: { type: String, default: '' },
    discoveryDescription: { type: String, default: '', select: false },
    discoveryProducts: { type: String, default: '', select: false },
    address: { type: String, default: '' },
    city: { type: String, default: '' },
    phone: { type: String, default: '' },
    website: { type: String, default: '' },
    openingHours: { type: String, default: '' },
    // Visuels repris du site du commerce (image de partage og:image et icône), en attendant son affiliation.
    imageUrl: { type: String, default: '' },
    logoUrl: { type: String, default: '' },
    mediaCheckedAt: { type: Date, default: null },
    // Fiche reprise par un commerce partenaire : masquée de l'annuaire dès que sa fiche AFROEAT est visible.
    claimedRestaurant: { type: mongoose.Schema.Types.ObjectId, ref: 'Restaurant', default: null, index: true },
    isAfrican: { type: Boolean, default: false, index: true },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    region: { type: String, default: '', index: true },
    importedAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

placeSchema.index({ location: '2dsphere' });

module.exports = mongoose.models.Place || mongoose.model('Place', placeSchema);
