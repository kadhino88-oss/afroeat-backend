'use strict';

const MAX_IMAGE_BYTES = 900 * 1024;
const MAX_IMAGES_PER_USER = 300;
const ALLOWED = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };

// Bound decoded dimensions in addition to bytes, and require a complete image container.
const MAX_PIXELS = 24_000_000;
const dimensionsAllowed = (w, h) => Number.isSafeInteger(w) && Number.isSafeInteger(h) && w > 0 && h > 0 && w <= 8192 && h <= 8192 && w * h <= MAX_PIXELS;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, idx) => {
  let n = idx;
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n >>> 0;
});
const crc32 = bytes => {
  let n = 0xffffffff;
  for (const byte of bytes) n = (n >>> 8) ^ CRC_TABLE[(n ^ byte) & 255];
  return (n ^ 0xffffffff) >>> 0;
};
const validPng = b => {
  if (b.length < 45 || !b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return false;
  let pos = 8, first = true, image = false;
  while (pos + 12 <= b.length) {
    const len = b.readUInt32BE(pos), end = pos + 12 + len;
    if (end > b.length) return false;
    const type = b.toString('ascii',pos+4,pos+8), data = b.subarray(pos+8,pos+8+len);
    if (!/^[A-Za-z]{4}$/.test(type) || crc32(b.subarray(pos+4,pos+8+len)) !== b.readUInt32BE(pos+8+len)) return false;
    if (first && (type !== 'IHDR' || len !== 13 || !dimensionsAllowed(data.readUInt32BE(0),data.readUInt32BE(4)))) return false;
    if (!first && type === 'IHDR') return false;
    if (['acTL','fcTL','fdAT'].includes(type)) return false; // no animated images
    if (type === 'IDAT' && len > 0) image = true;
    if (type === 'IEND') return len === 0 && image && end === b.length;
    pos = end; first = false;
  }
  return false;
};
const validJpeg = b => {
  if (b.length < 16 || b[0] !== 255 || b[1] !== 216) return false;
  let pos = 2, frame = false, scan = false, entropy = false;
  const frameMarkers = new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf]);
  while (pos < b.length) {
    if (entropy && b[pos] !== 255) {pos++; continue;}
    if (b[pos++] !== 255) return false;
    while (pos < b.length && b[pos] === 255) pos++;
    if (pos >= b.length) return false;
    const marker = b[pos++];
    if (entropy && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    entropy = false;
    if (marker === 0xd9) return frame && scan && pos === b.length;
    if (marker === 0 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return false;
    if (pos + 2 > b.length) return false;
    const len = b.readUInt16BE(pos);
    if (len < 2 || pos+len > b.length) return false;
    if (frameMarkers.has(marker)) {
      if (len < 8 || !dimensionsAllowed(b.readUInt16BE(pos+5),b.readUInt16BE(pos+3))) return false;
      frame = true;
    }
    if (marker === 0xda) {
      if (!frame || len < 6) return false;
      scan = true; entropy = true;
    }
    pos += len;
  }
  return false;
};
const validWebp = b => {
  if (b.length < 20 || b.toString('ascii',0,4) !== 'RIFF' || b.toString('ascii',8,12) !== 'WEBP' || b.readUInt32LE(4)+8 !== b.length) return false;
  let pos = 12, image = false, canvas = null, frameSize = null;
  while (pos + 8 <= b.length) {
    const type = b.toString('ascii',pos,pos+4), len = b.readUInt32LE(pos+4), end = pos+8+len, next = end+(len%2);
    if (next > b.length || (len%2 && b[end] !== 0)) return false;
    const d = b.subarray(pos+8,end);
    if (type === 'ANIM' || type === 'ANMF') return false;
    if (type === 'VP8X') {
      if (pos !== 12 || len !== 10 || d[0]&2) return false;
      canvas = [1+d.readUIntLE(4,3),1+d.readUIntLE(7,3)];
      if (!dimensionsAllowed(...canvas)) return false;
    }
    if (type === 'VP8 ' || type === 'VP8L') {
      if (image) return false;
      if (type === 'VP8 ') {
        if (len < 10 || d[0]&1 || d[3]!==0x9d || d[4]!==1 || d[5]!==0x2a) return false;
        frameSize = [d.readUInt16LE(6)&0x3fff,d.readUInt16LE(8)&0x3fff];
      } else {
        if (len < 5 || d[0]!==0x2f || (d[4]>>5)!==0) return false;
        const bits=d.readUInt32LE(1);
        frameSize=[1+(bits&0x3fff),1+((bits>>>14)&0x3fff)];
      }
      if (!dimensionsAllowed(...frameSize) || (canvas && (canvas[0]!==frameSize[0] || canvas[1]!==frameSize[1]))) return false;
      image = true;
    }
    pos=next;
  }
  return image && pos===b.length;
};
const VALIDATORS = {'image/jpeg':validJpeg,'image/png':validPng,'image/webp':validWebp};

/** Structural checks, not a full decode or malware scan. Never execute uploaded bytes. */
const parseImageDataUrl = (value) => {
  if (typeof value !== 'string') return { error: 'IMAGE_FORMAT' };
  if (value.length > Math.ceil(MAX_IMAGE_BYTES/3)*4 + 128) return {error:'IMAGE_TOO_LARGE'};
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[2].length%4 !== 0) return {error:'IMAGE_FORMAT'};
  const contentType=match[1], data=Buffer.from(match[2],'base64');
  if (!data.length || data.toString('base64')!==match[2]) return {error:'IMAGE_FORMAT'};
  if (data.length>MAX_IMAGE_BYTES) return {error:'IMAGE_TOO_LARGE'};
  if (!VALIDATORS[contentType](data)) return {error:'IMAGE_FORMAT'};
  return {contentType,data};
};

const IMAGE_MESSAGES = {
  IMAGE_FORMAT: 'Format d’image non pris en charge (JPEG, PNG ou WebP).',
  IMAGE_TOO_LARGE: 'Image trop lourde (900 Ko maximum).',
  IMAGE_QUOTA: 'Nombre maximum d’images atteint.',
};

module.exports = { MAX_IMAGE_BYTES, MAX_IMAGES_PER_USER, ALLOWED, parseImageDataUrl, IMAGE_MESSAGES };
