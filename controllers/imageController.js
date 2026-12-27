'use strict';

const mongoose = require('mongoose');
const UploadedImage = require('../models/UploadedImage');
const Restaurant = require('../models/Restaurant');
const MenuItem = require('../models/MenuItem');
const { readPartnerImageFallback } = require('../utils/partnerImageFallback');
const { parseImageDataUrl, IMAGE_MESSAGES, MAX_IMAGES_PER_USER } = require('../utils/imageUpload');

const { publicApiOrigin: publicBase } = require('../utils/publicApiOrigin');

/** POST /api/images — { dataUrl } -> { url } (restaurant, admin). */
const uploadImage = async (req, res) => {
  try {
    const parsed = parseImageDataUrl(req.body?.dataUrl);
    if (parsed.error) {
      return res.status(parsed.error === 'IMAGE_TOO_LARGE' ? 413 : 422).json({
        success: false,
        code: parsed.error,
        message: IMAGE_MESSAGES[parsed.error],
      });
    }
    const base = publicBase();
    if (!base) {
      return res.status(503).json({
        success: false,
        code: 'IMAGE_ORIGIN_UNAVAILABLE',
        message: 'L’hébergement des images est momentanément indisponible.',
      });
    }
    const count = await UploadedImage.countDocuments({ owner: req.user._id });
    if (count >= MAX_IMAGES_PER_USER) {
      return res.status(409).json({ success: false, code: 'IMAGE_QUOTA', message: IMAGE_MESSAGES.IMAGE_QUOTA });
    }
    const image = await UploadedImage.create({
      owner: req.user._id,
      contentType: parsed.contentType,
      data: parsed.data,
      size: parsed.data.length,
    });
    return res.status(201).json({
      success: true,
      id: String(image._id),
      url: `${base}/api/images/${image._id}`,
    });
  } catch (error) {
    console.error('Upload image error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

/** GET /api/images/:id — public, mis en cache (les images sont immuables). */
const getImage = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) {
      return res.status(404).json({ success: false, message: 'Image introuvable.' });
    }
    const stored = await UploadedImage.findById(req.params.id).select('contentType data');
    const image = stored || await readPartnerImageFallback(req.params.id, { Restaurant, MenuItem });
    if (!image) return res.status(404).json({ success: false, message: 'Image introuvable.' });
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', stored ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.send(image.data);
  } catch (error) {
    console.error('Get image error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

module.exports = { uploadImage, getImage, publicBase };
