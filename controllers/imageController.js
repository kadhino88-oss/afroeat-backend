'use strict';

const mongoose = require('mongoose');
const UploadedImage = require('../models/UploadedImage');
const { parseImageDataUrl, IMAGE_MESSAGES, MAX_IMAGES_PER_USER } = require('../utils/imageUpload');

// Never derive a persisted asset URL from request headers.
const publicBase = (env = process.env) => {
  const hosted = env.NODE_ENV === 'production' || env.VERCEL === '1';
  const deploymentHost = env.VERCEL_ENV === 'production'
    ? env.VERCEL_PROJECT_PRODUCTION_URL || env.VERCEL_URL
    : env.VERCEL_URL;
  const port = String(env.PORT || '5000');
  const value = String(env.PUBLIC_API_URL || '').trim()
    || (deploymentHost ? 'https://' + deploymentHost : '')
    || (!hosted && /^\d{1,5}$/.test(port) ? 'http://localhost:' + port : '');
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && (hosted || url.protocol !== 'http:')) return null;
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
};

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
    const image = await UploadedImage.findById(req.params.id).select('contentType data');
    if (!image) return res.status(404).json({ success: false, message: 'Image introuvable.' });
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.send(image.data);
  } catch (error) {
    console.error('Get image error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

module.exports = { uploadImage, getImage, publicBase };
