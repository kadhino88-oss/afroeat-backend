'use strict';
// UI regression on the deployed TEST web app, using only the repository's fixture accounts.
// No production access, no card charges, no invitations or emails. Logs contain no credentials.
const assert=require('node:assert/strict');
const { chromium }=require('playwright');
const { assertTestApiReady }=require('../utils/testEnvironmentGuard');
const WEB='https://afroeat-app-test.vercel.app';
const API='https://afroeat-api-test.vercel.app/api';
const orderId='6b316b227ad8e52a8c3835ed';
const orderRef='3835ED';
const password=process.env.TEST_OWNER_PASSWORD;
const check=async()=> {
 assert.ok(password,'Fixture test credential missing');
 await assertTestApiReady(API,process.env.HEALTH_DETAILS_TOKEN);
 const flag=await (await fetch(API+'/restaurants/commerce-status',{redirect:'error'})).json();
 assert.equal(flag.marketplaceCommerceEnabled,false); assert.equal(flag.marketplaceTestCommerceEnabled,true);
 console.log('PASS Test API attested and production commerce closed');
 const browser=await chromium.launch({headless:true});
 const contexts=[];
 const open=async(role,email)=>{
  const ctx=await browser.newContext({locale:'en-US',viewport:{width:1280,height:850}});
  contexts.push(ctx);
  // Network requests to the two exact sandbox origins only; no live services.
  await ctx.route('**/*',route=>{
    const u=new URL(route.request().url());
    return [WEB,new URL(API).origin].includes(u.origin)||['blob:','data:'].includes(u.protocol)?route.continue():route.abort();
  });
  const page=await ctx.newPage();
  const dialogs=[];
  page.on('dialog',async d=>{dialogs.push(d.type());await d.dismiss()});
  await page.goto(WEB+'/auth/login?role='+role,{waitUntil:'domcontentloaded'});
  await page.getByText('MODE TEST · Aucun paiement réel / No real payment').first().waitFor({timeout:30000});
  assert.equal(new URL(page.url()).origin,WEB);
  await page.getByPlaceholder('nom@email.com').fill(email);
  await page.locator('input[type=password]').fill(password);
  await page.locator('input[type=password]').press('Enter');
  const needed=role==='livreur'?'/livraison':role==='restaurant'?'/restaurant':'/admin';
  await page.waitForURL(url=>url.origin===WEB&&url.pathname.startsWith(needed),{timeout:45000});
  assert.equal(dialogs.length,0,'Unexpected login dialog');
  console.log('PASS '+role+' login via actual test web interface');
  return {page,dialogs};
 };
 const waitText=async(page,pattern)=>{
  const loc=page.getByText(pattern,{exact:false}).first();
  await loc.waitFor({state:'visible',timeout:45000});
 };
 const orderPage=async(page,path)=>{
  const resp=await page.goto(WEB+path,{waitUntil:'domcontentloaded'});
  assert.equal(resp.status(),200,'Order route HTTP status');
  assert.equal(new URL(page.url()).origin,WEB);
  await page.getByText('MODE TEST · Aucun paiement réel / No real payment').first().waitFor({timeout:30000});
  await waitText(page,new RegExp(orderRef,'i'));
 };
 try {
  const admin=await open('admin','admin-test@afroeat.test');
  await orderPage(admin.page,'/admin/orders-details/'+orderId);
  await waitText(admin.page,/29[.,]00/);
  console.log('PASS Administrator can open exact synthetic order #'+orderRef+' (29 CHF)');
  const merchant=await open('restaurant','restaurant-test@afroeat.test');
  await orderPage(merchant.page,'/restaurant/restaurant-orders-details/'+orderId);
  await waitText(merchant.page,/Poulet yassa \(TEST\)/);
  await waitText(merchant.page,/Alloco \(TEST\)/);
  await waitText(merchant.page,/29[.,]00/);
  const prepare=merchant.page.getByRole('button',{name:/^(Start preparing|Lancer la préparation)$/i});
  await prepare.waitFor({timeout:30000});
  await prepare.click();
  await waitText(merchant.page,/^En préparation$/);
  console.log('PASS Restaurant starts preparation through the order UI');
  await merchant.page.getByRole('button',{name:/^(Assign a courier|Assigner un livreur)$/i}).click();
  await merchant.page.getByRole('button',{name:/Livreur TEST/i}).waitFor({timeout:30000});
  await merchant.page.getByRole('button',{name:/Livreur TEST/i}).click();
  await waitText(merchant.page,/(Courier|Livreur)\s*:\s*Livreur TEST/i);
  assert.equal(merchant.dialogs.length,0,'Unexpected restaurant dialog');
  console.log('PASS Restaurant assigns the verified synthetic courier through the UI');
  const courier=await open('livreur','livreur-test@afroeat.test');
  await orderPage(courier.page,'/livraison/'+orderId);
  const start=courier.page.getByText(/^(Start delivery|Démarrer la livraison)$/i);
  await start.waitFor({timeout:30000}); await start.click();
  const deliver=courier.page.getByText(/^(Deliver and confirm cash received|Livrer et confirmer le paiement espèces)$/i);
  await deliver.waitFor({timeout:30000});
  console.log('PASS Courier starts delivery through the UI');
  await deliver.click();
  await waitText(courier.page,/^(Delivered|Livrée)$/i);
  assert.equal(courier.dialogs.length,0,'Unexpected courier dialog');
  console.log('PASS Courier marks delivery and confirms fictitious cash via UI');
  await admin.page.reload({waitUntil:'domcontentloaded'});
  await waitText(admin.page,/^(Delivered|Livrée)$/i);
  console.log('PASS Admin observes delivered status for same synthetic order');
  console.log('UI ROLE RECIPE PASS — test only, no real payment.');
 } finally {for(const ctx of contexts)await ctx.close();await browser.close();}
};
check().catch(error=>{console.error('UI ROLE RECIPE FAILED '+error.name+': '+String(error.message).split('\n')[0].slice(0,200));process.exitCode=1;});
