'use strict';
const bcrypt = require('bcryptjs');
// Public, synthetic bcrypt cost-12 digest. The random input was discarded.
// Never use the comparison result to authenticate a user.
const DUMMY_PASSWORD_HASH = '$2b$12$/whJ.lVOxh4PmHtQ1y.bGerE3nLLmsHTKKrl34WI7rhz7HukvOFli';
async function consumeDummyPasswordCheck(password) {
  await bcrypt.compare(String(password || ''), DUMMY_PASSWORD_HASH);
  return false;
}
function isBcryptHash(value) {
  return typeof value === 'string' && /^\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/.test(value);
}
module.exports = { consumeDummyPasswordCheck, isBcryptHash };
