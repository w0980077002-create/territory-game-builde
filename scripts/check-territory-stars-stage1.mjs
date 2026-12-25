// Stage 1: real HTTP handler, completely synthetic Telegram/RPC adapters.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const entry = new URL('../supabase/functions/territory-stars/handler.ts', import.meta.url);
let createStarsHandler, purchasesEnabled;
if (Number(process.versions.node.split('.')[0]) >= 24) {
  ({ createStarsHandler, purchasesEnabled } = await import(entry.href));
} else {
  const { build } = await import('esbuild');
  const { outputFiles } = await build({ entryPoints: [entry.pathname], write: false, format: 'esm', bundle: true });
  ({ createStarsHandler, purchasesEnabled } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')));
}
const id = randomUUID(), operation = randomUUID(), secret = 'synthetic_' + randomUUID().replaceAll('-', '');
const base = 'https://test.invalid/functions/v1/territory-stars';
const calls = [], telegram = [];
let fail = false, badOrder = false, already = new Set();
const order = { orderId: id, payload: 'territory:' + id, title: 'Test package', description: 'Synthetic fixture', amount: 100, currency: 'XTR' };
const deps = {
  webhookSecret: secret, webhookUrl: base + '/webhook', retiredWebhookHost: 'retired.invalid', newPurchasesEnabled: true,
  authenticate: async bearer => bearer === 'synthetic-session',
  callerRpc: async (bearer, name, args) => {
    calls.push({ name, args, bearer });
    return name === 'territory_stars_order_v1' ? { ...order, ...(badOrder ? { payload: 'territory:' + randomUUID() } : {}) } : { status: 'pending' };
  },
  serverRpc: async (name, args) => {
    calls.push({name, args});
    if (fail) throw new Error('synthetic outage');
    if (name === 'territory_stars_precheckout_v1') return args.p_order === id && args.p_telegram === 123 && args.p_amount === 100;
    if (name === 'territory_stars_fulfill_v1') {
      // A fake adapter illustrating the required durable idempotency contract; not a SQL proof.
      already.add(args.p_charge); return { state: 'paid' };
    }
    if (name === 'territory_stars_refund_v1') return { state: 'refunded' };
    throw new Error('unexpected rpc');
  },
  telegram: async (name, args) => {
    telegram.push({name,args});
    return name === 'createInvoiceLink' ? 'https://t.me/$TEST_01' : name === 'getMe' ? { username: 'TestTerritoryBot' } : true;
  }
};
const send = (body, { webhook = false, token = 'synthetic-session', key = secret, config = deps, path, method = 'POST' } = {}) =>
  createStarsHandler(config)(new Request(base + (path ?? (webhook ? '/webhook' : '')), {
    method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'X-Telegram-Bot-Api-Secret-Token': key },
    ...(method === 'POST' ? {body: JSON.stringify(body)} : {})
  }));
const invoice = { action:'invoice', sku:'synthetic_pack', operationId:operation, amount:1, reward:99999 };
const checkout = {pre_checkout_query:{id:'test-query',from:{id:123},currency:'XTR',total_amount:100,invoice_payload:order.payload}};
const payment = {message:{from:{id:123},successful_payment:{currency:'XTR',total_amount:100,invoice_payload:order.payload,telegram_payment_charge_id:'synthetic_charge'}}};
let checks=0;
const status = async (label, body, options, expected, deltaCalls, deltaTelegram) => {
  const before = calls.length, tBefore = telegram.length;
  const result = await send(body, options);
  assert.equal(result.status,expected,label);
  assert.equal(calls.length-before,deltaCalls,label+': RPC calls');
  assert.equal(telegram.length-tBefore,deltaTelegram,label+': Bot API calls');
  checks++;
  return result;
};
await status('POST only', {}, {method:'GET'}, 405,0,0);
await status('wrong route', {}, {path:'/unknown'},404,0,0);
await status('unconfigured secret', payment, {webhook:true,config:{...deps,webhookSecret:'short'}},503,0,0);
await status('incorrect webhook key', payment, {webhook:true,key:'x'.repeat(32)},401,0,0);
await status('missing user authentication', invoice, {token:'wrong'},401,0,0);
await status('client cannot fulfill', payment, {},400,0,0);
for (const flag of [undefined, '', 'true', ' true ']) assert.equal(purchasesEnabled(flag), true);
for (const flag of ['false', 'FALSE', '0', 'off', 'no', 'True?']) assert.equal(purchasesEnabled(flag), false, 'pause: ' + flag);
checks++;
await status('new sales disabled', invoice, {config:{...deps,newPurchasesEnabled:false}},503,0,0);
await status('wrong SKU', {...invoice,sku:'invalid sku'}, {},400,0,0);
await status('invalid operation', {...invoice,operationId:'bad'}, {},400,0,0);
await status('catalog authenticated', {action:'catalog'}, {},200,1,0);
{
  const items = [{ sku: 'starter_stones', available: true }];
  const active = { ...deps, callerRpc: async () => ({ items }) };
  assert.deepEqual(await (await status('open shop lists active packs', {action:'catalog'}, {config:active},200,0,0)).json(), { items });
  const paused = { ...active, newPurchasesEnabled: false };
  assert.deepEqual(await (await status('paused shop lists nothing', {action:'catalog'}, {config:paused},200,0,0)).json(), { items: [] });
  await status('paused shop still needs a session', {action:'catalog'}, {config:paused,token:'wrong'},401,0,0);
  await status('paused shop sells nothing with active packs', invoice, {config:paused},503,0,0);
}
await status('receipt status during a pause', {action:'status',orderId:id}, {config:{...deps,newPurchasesEnabled:false}},200,1,0);
await status('status authenticated', {action:'status',orderId:id}, {},200,1,0);
badOrder = true;
await status('server payload mismatch', invoice, {},503,1,0);
badOrder = false;
const created = await status('server-priced invoice', invoice, {},200,1,1);
assert.deepEqual(calls.at(-1).args,{p_sku:'synthetic_pack',p_operation:operation});
assert.equal(telegram.at(-1).args.prices[0].amount,100);
assert.equal(telegram.at(-1).args.currency,'XTR');
assert.equal(telegram.at(-1).args.provider_token,'');
assert.equal((await created.json()).invoiceLink,'https://t.me/$TEST_01');
// The server connects its own bot: only our address, never over a webhook of another service, no secret in the answer.
{
  const bot = (url, accept = true) => { const log = []; let current = url;
    return { log, config: { ...deps, newPurchasesEnabled: false, telegram: async (name, args) => { log.push({ name, args });
      if (name === 'getWebhookInfo') return { url: current };
      if (name !== 'setWebhook') throw new Error('unexpected method');
      if (accept) current = args.url; return accept; } } }; };
  const call = handler => handler(new Request(base, { method: 'POST', body: JSON.stringify({ action: 'connect_bot', url: 'https://evil.invalid' }) }));
  for (const before of ['', base + '/webhook', 'https://retired.invalid/telegram/webhook']) {
    const free = bot(before), handler = createStarsHandler(free.config), result = await call(handler), text = await result.text();
    assert.equal(result.status, 200); assert.deepEqual(JSON.parse(text), { webhook: 'connected', sales: 'paused' }); assert.ok(!text.includes(secret));
    assert.deepEqual(free.log.filter(c => c.name === 'setWebhook').map(c => c.args),
      [{ url: base + '/webhook', secret_token: secret, allowed_updates: ['message', 'pre_checkout_query'] }]);
    const sent = free.log.length; await call(handler); assert.equal(free.log.length, sent, 'repeated calls do not reach Telegram');
  }
  for (const [url, host] of [['https://other.invalid/hook/private-path', 'other.invalid'], ['https://retired.invalid.other.invalid/telegram/webhook', 'retired.invalid.other.invalid']]) {
    const taken = bot(url), kept = await call(createStarsHandler(taken.config));
    assert.deepEqual(await kept.json(), { webhook: 'occupied', host, sales: 'paused' }); assert.ok(taken.log.every(c => c.name !== 'setWebhook'), 'another webhook is never replaced');
  }
  assert.equal((await call(createStarsHandler(bot('', false).config))).status, 503);
  checks += 6;
}
const hook={webhook:true};
order.amount=99;
await status('price floor invoice',invoice,{},503,1,0);
order.amount=100;
await status('price floor checkout',{pre_checkout_query:{...checkout.pre_checkout_query,total_amount:99}},hook,200,0,1);
assert.equal(telegram.at(-1).args.ok,false);
await status('one Star for an ordinary order: the database refuses the price',{pre_checkout_query:{...checkout.pre_checkout_query,total_amount:1}},hook,200,1,1);
assert.equal(telegram.at(-1).args.ok,false);
order.amount=1;
await status('one Star invoice of an ordinary pack',invoice,{},503,1,0);
await status('test pack invoice',{...invoice,sku:'test_stone'},{},200,1,1);
assert.equal(telegram.at(-1).args.prices[0].amount,1);
order.amount=2;
await status('test pack with another price',{...invoice,sku:'test_stone'},{},503,1,0);
order.amount=100;
await status('valid checkout', checkout, hook,200,1,1);
assert.equal(telegram.at(-1).args.ok,true);
await status('wrong fiat currency', {pre_checkout_query:{...checkout.pre_checkout_query,currency:'USD'}}, hook,200,0,1);
assert.equal(telegram.at(-1).args.ok,false);
await status('wrong payer', {pre_checkout_query:{...checkout.pre_checkout_query,from:{id:999}}}, hook,200,1,1);
assert.equal(telegram.at(-1).args.ok,false);
await status('sales paused checkout', checkout, {webhook:true,config:{...deps,newPurchasesEnabled:false}},200,0,1);
assert.equal(telegram.at(-1).args.ok,false);
await status('overflowed checkout amount', {pre_checkout_query:{...checkout.pre_checkout_query,total_amount:3_000_000_000}}, hook,200,0,1);
assert.equal(telegram.at(-1).args.ok,false);
fail=true;
await status('precheckout outage rejects', checkout, hook,200,1,1);
assert.equal(telegram.at(-1).args.ok,false);
await status('receipt outage causes retry', payment, hook,503,1,0);
fail=false;
await status('successful payment', payment, hook,200,1,0);
assert.deepEqual(calls.at(-1).args,{p_order:id,p_telegram:123,p_currency:'XTR',p_amount:100,p_charge:'synthetic_charge'});
await status('settle outstanding receipt when sales paused',payment,{webhook:true,config:{...deps,newPurchasesEnabled:false}},200,1,0);
assert.equal(already.size,1,'adapter receives identical charge key');
await status('payment with wrong currency', {message:{...payment.message,successful_payment:{...payment.message.successful_payment,currency:'USD'}}},hook,400,0,0);
await status('missing charge id', {message:{...payment.message,successful_payment:{...payment.message.successful_payment,telegram_payment_charge_id:''}}},hook,400,0,0);
await status('incomplete refund rejected', {message:{from:{id:123},refunded_payment:{currency:'XTR'}}},hook,400,0,0);
const refund = {message:{from:{id:123},refunded_payment:{currency:'XTR',total_amount:100,invoice_payload:order.payload,telegram_payment_charge_id:'synthetic_charge'}}};
for(const [body,results] of [[payment,[null,false,{}, {state:'pending'}]], [refund,[null,false,{}, {state:'paid'}]]]){
  for(const result of results)await status('unconfirmed receipt',body,{webhook:true,config:{...deps,serverRpc:async()=>result}},503,0,0);
  await status('durable review',body,{webhook:true,config:{...deps,serverRpc:async()=>({state:'review'})}},200,0,0);
}
await status('refund recorded on the server', refund, hook,200,1,0);
assert.deepEqual(calls.at(-1),{name:'territory_stars_refund_v1',args:{p_charge:'synthetic_charge',p_telegram:123,p_currency:'XTR',p_amount:100}});
fail=true;
await status('refund outage causes retry', refund, hook,503,1,0);
fail=false;
// Bot commands share the only webhook. They never call the database.
const chat = (text, extra = {}) => ({message:{message_id:1,chat:{id:555,type:'private'},from:{id:555,language_code:'ru'},text,...extra}});
const lastSend = () => telegram.filter(c => c.name === 'sendMessage').at(-1).args;
await status('/start without code', chat('/start'), hook,200,0,2);
await status('/game opens the game like the retired handler did', chat('/game'), hook,200,0,2);
assert.equal(lastSend().chat_id,555);
assert.equal(lastSend().reply_markup.inline_keyboard[0][0].url,'https://t.me/TestTerritoryBot?startapp=bot');
assert.match(lastSend().text,/TERRITORY/);
assert.doesNotMatch(lastSend().text,/пригласил/);
await status('/start keeps a valid referral', chat('/start ref_0123456789abcd'), hook,200,0,2);
assert.equal(lastSend().reply_markup.inline_keyboard[0][0].url,'https://t.me/TestTerritoryBot?startapp=ref_0123456789abcd');
assert.match(lastSend().text,/пригласил/);
for (const bad of ['ref_0123', 'ref_0123456789ABCD', 'ref_0123456789abcd&x=1', 'javascript:alert(1)']) {
  await status('/start drops invalid code '+bad, chat('/start '+bad), hook,200,0,2);
  assert.equal(lastSend().reply_markup.inline_keyboard[0][0].url,'https://t.me/TestTerritoryBot?startapp=bot');
}
await status('/start in English', chat('/start',{from:{id:555,language_code:'en'}}), hook,200,0,2);
assert.equal(lastSend().reply_markup.inline_keyboard[0][0].text,'▶️ Play');
await status('/paysupport answers without getMe', chat('/paysupport'), hook,200,0,1);
assert.equal(lastSend().reply_markup.inline_keyboard[0][0].url,'https://t.me/Territory_Chat');
await status('/terms', chat('/terms'), hook,200,0,1);
assert.match(lastSend().text,/Stars/);
await status('/help', chat('/help'), hook,200,0,2);
await status('/start@OtherBot ignored', chat('/start@OtherBot'), hook,200,0,1);
await status('/start@TestTerritoryBot', chat('/start@TestTerritoryBot'), hook,200,0,2);
await status('group chat ignored', chat('/start',{chat:{id:-100,type:'supergroup'}}), hook,200,0,0);
await status('bot sender ignored', chat('/start',{from:{id:9,is_bot:true}}), hook,200,0,0);
await status('plain text ignored', chat('hello'), hook,200,0,0);
await status('unknown command ignored', chat('/admin'), hook,200,0,0);
await status('non-text message ignored', {message:{chat:{id:555,type:'private'},from:{id:555},sticker:{}}}, hook,200,0,0);
await status('/start without webhook secret', chat('/start'), {webhook:true,key:'wrong_'+secret.slice(6)},401,0,0);
// A Bot API outage is acknowledged once: Telegram must not resend the update forever.
await status('/start Bot API outage is acknowledged', chat('/start'), {webhook:true,config:{...deps,telegram:async()=>{throw new Error('down');}}},200,0,0);
await status('/start refuses an unsafe bot username', chat('/start'), {webhook:true,config:{...deps,telegram:async(name,args)=>{telegram.push({name,args});return name==='getMe'?{username:'x/../evil'}:true;}}},200,0,1);
assert.equal(telegram.at(-1).name,'getMe');
await status('oversized body', {data:'a'.repeat(65537)}, {},413,0,0);
console.log('PASS '+checks+' TERRITORY Stars HTTP checks (synthetic adapters; no Telegram or database calls).');
