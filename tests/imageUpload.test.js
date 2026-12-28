'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseImageDataUrl, MAX_IMAGE_BYTES } = require('../utils/imageUpload');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOsNBdmYGBgYmBgYGBgAAAJtADH5zIf6QAAAABJRU5ErkJggg==','base64');
const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDhqKKK8U+gP//Z','base64');
const progressive = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAVAQEBAAAAAAAAAAAAAAAAAAAEBf/aAAwDAQACEAMQAAABhAVD/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABDz/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=','base64');
const webp = Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAADwAQCdASoCAAIAAUAmJaACdLoB+AAETAAA/vS+7/tyZecEf/JTX+NuOwAAAA==','base64');
const webpLossless = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAAAfQm+Z1ov+BiOh/AAA=','base64');
const url = (type, buf) => `data:${type};base64,${buf.toString('base64')}`;

test('accepte un PNG et un JPEG valides', () => {
  assert.equal(parseImageDataUrl(url('image/png', png)).contentType, 'image/png');
  assert.equal(parseImageDataUrl(url('image/jpeg', jpg)).contentType, 'image/jpeg');
});

test('refuse un fichier dont le contenu ne correspond pas au type annoncé', () => {
  assert.equal(parseImageDataUrl(url('image/png', jpg)).error, 'IMAGE_FORMAT');
  assert.equal(parseImageDataUrl(url('image/jpeg', Buffer.from('<svg onload=alert(1)>'))).error, 'IMAGE_FORMAT');
});

test('refuse SVG, HTML et texte arbitraire', () => {
  assert.equal(parseImageDataUrl('data:image/svg+xml;base64,PHN2Zy8+').error, 'IMAGE_FORMAT');
  assert.equal(parseImageDataUrl('data:text/html;base64,PGgxPg==').error, 'IMAGE_FORMAT');
  assert.equal(parseImageDataUrl('https://exemple.ch/a.png').error, 'IMAGE_FORMAT');
  assert.equal(parseImageDataUrl('').error, 'IMAGE_FORMAT');
});

test('refuse une image trop lourde', () => {
  const big = Buffer.concat([jpg, Buffer.alloc(MAX_IMAGE_BYTES)]);
  assert.equal(parseImageDataUrl(url('image/jpeg', big)).error, 'IMAGE_TOO_LARGE');
});

test('routes : envoi réservé aux restaurateurs et admins, lecture publique', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'imageRoutes.js'), 'utf8');
  assert.match(src, /router\.post\('\/', protect, allowRoles\('restaurant', 'admin'\), uploadImage\)/);
  assert.match(src, /router\.get\('\/:id', getImage\)/);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /app\.use\('\/api\/images'/);
});


test('validates generated actual progressive JPEG and both WebP formats', () => {
  assert.equal(parseImageDataUrl(url('image/jpeg',progressive)).contentType,'image/jpeg');
  assert.equal(parseImageDataUrl(url('image/webp',webp)).contentType,'image/webp');
  assert.equal(parseImageDataUrl(url('image/webp',webpLossless)).contentType,'image/webp');
});
test('refuses fake signatures, truncated image chunks and trailing bytes', () => {
  for (const [type, img] of [['image/png',png],['image/jpeg',jpg],['image/webp',webp]]) {
    assert.equal(parseImageDataUrl(url(type,img.subarray(0,12))).error,'IMAGE_FORMAT');
    assert.equal(parseImageDataUrl(url(type,img.subarray(0,img.length-1))).error,'IMAGE_FORMAT');
    assert.equal(parseImageDataUrl(url(type,Buffer.concat([img,Buffer.from('fixture')]))).error,'IMAGE_FORMAT');
  }
  const corrupted=Buffer.from(png);corrupted[33]^=1;
  assert.equal(parseImageDataUrl(url('image/png',corrupted)).error,'IMAGE_FORMAT');
  assert.equal(parseImageDataUrl('data:image/jpeg;base64,eA===').error,'IMAGE_FORMAT');
});
