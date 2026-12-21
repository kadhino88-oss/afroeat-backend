'use strict';

// Unit tests can use loopback fixtures, never external HTTP services.
const http = require('node:http');
const https = require('node:https');
const local = (hostname) => ['127.0.0.1','localhost','[::1]','::1'].includes(hostname);
const fetchOriginal = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input?.url || input);
  if (!local(url.hostname)) return Promise.reject(new Error('Test isolé : destination externe désactivée'));
  return fetchOriginal(input, { ...options, redirect: 'error' });
};
for (const mod of [http, https]) {
  for (const fn of ['request','get']) {
    const original = mod[fn];
    mod[fn] = function (input, ...rest) {
      const client = typeof input === 'string' ? new URL(input) : input;
      if (!local(client?.hostname || client?.host || 'localhost')) {
        throw new Error('Test isolé : destination externe désactivée');
      }
      return original.call(this, input, ...rest);
    };
  }
}
