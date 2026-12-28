'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const bcrypt=require('bcryptjs'), User=require('../models/User');
test('real User pre-save hook hashes and salts passwords with cost 12',async()=>{
  const hook=User.schema.s.hooks._pres.get('save').find(x=>String(x.fn).includes('bcrypt.genSalt(12)')).fn;
  const pw='synthetic-test-password-42!';
  const a=new User({name:'Fixture A',email:'a@example.invalid',password:pw,role:'client'});
  const b=new User({name:'Fixture B',email:'b@example.invalid',password:pw,role:'client'});
  await Promise.all([hook.call(a),hook.call(b)]);
  assert.notEqual(a.password,pw);assert.notEqual(a.password,b.password);
  assert.equal(bcrypt.getRounds(a.password),12);
  assert.equal(await a.matchPassword(pw),true);assert.equal(await a.matchPassword('bad'),false);
  assert.equal(User.schema.path('password').options.select,false);
});
