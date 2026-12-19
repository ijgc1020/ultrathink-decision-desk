import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UltrathinkClient, createOpenAITools, verifyResult } from '../index.mjs';

function stamp(fields = {}) {
  const record = {
    provider:'ultrathink-labs', engine:'demo-equity-dd', company:{ticker:'NVDA', cik:'0001045810'},
    signal_score:61, tier:'free_sandbox_demo', schema_version:'1.0.0', fields_guaranteed:true,
    timestamp_utc:'2026-12-14T17:00:00.000Z', ...fields,
  };
  return {...record, receipt_sha256:createHash('sha256').update(JSON.stringify(record)).digest('hex')};
}
const ref = stamp();
const feedback = 'ut-' + ref.receipt_sha256.slice(0,12);
const client = fetch => new UltrathinkClient({apiKey:'',paymentSignature:'',fetch});
const response = (body, headers) => Response.json(body, {headers: {'x-ultrathink-version':'4.3.2', ...headers}});
const invalid = {code:'RESULT_INVALID'};

test('offline checks preserve public Unicode fields and partial coverage without mutating data',async()=>{
  const record = Object.freeze(stamp({partial:true, description:'Año — 担当'}));
  const proof = await verifyResult(record);
  assert.equal(proof.sha256,record.receipt_sha256);
  assert.equal(proof.status,'verified');
  assert.equal(proof.partial,true);
  const reply = await client(async()=>response(ref,{'x-feedback-code':feedback})).equityDD('nvda');
  assert.deepEqual(reply.receipt,await verifyResult(ref));
  assert.deepEqual(reply.data,ref);
});

test('changed results, missing receipts, incorrect labels and substituted issuer identities fail',async()=>{
  for(const body of [{...ref, signal_score:62}, {...ref,receipt_sha256:undefined},
    {...ref,company:{...ref.company,name:'changed'}}, {ok:true}, stamp({engine:'x402-insider-trades'}),
    stamp({company:{ticker:'TSLA',cik:'0001318605'}}), stamp({company:{ticker:'NVDA',cik:'0001318605'}})]) {
    await assert.rejects(client(async()=>response(body)).equityDD('nvda'),invalid);
  }
  await assert.rejects(client(async()=>response(ref,{'x-feedback-code':'ut-0123456789ab'})).equityDD('NVDA'),invalid);
  await assert.rejects(client(async()=>response(ref)).equityDD('0001318605'),invalid);
  await assert.rejects(verifyResult(stamp({timestamp_utc:'yesterday'})),invalid);
  await assert.rejects(verifyResult(stamp({fields_guaranteed:false})),invalid);
  await assert.rejects(verifyResult(null),invalid);
});

test('a delivery integrity error after payment authorization remains uncertain and cannot retry',async()=>{
  let calls = 0;
  const desk = new UltrathinkClient({apiKey:'',paymentSignature:'fixture',fetch:async()=>{
    calls++;
    return response({...ref,signal_score:88});
  }});
  await assert.rejects(desk.equityDD('nvda'),{code:'SETTLEMENT_UNKNOWN'});
  await assert.rejects(desk.equityDD('nvda'),/already attempted/);
  assert.equal(calls,1);
});

test('a token result must match both network and address',async()=>{
  const address='0x4200000000000000000000000000000000000006';
  const token=chain=>client(async()=>response(stamp({engine:'x402-token-verdict',chain,address})));
  assert.equal((await token('base').tokenVerdict(address,'8453')).receipt.status,'verified');
  await assert.rejects(token('ethereum').tokenVerdict(address,'base'),invalid);
});

const terms={network:'eip155:8453',scheme:'exact',amount:'20000',asset:'0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',payTo:'0x'+'2'.repeat(40)};
const second={network:'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',scheme:'exact',amount:'99000',asset:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',payTo:'K'.repeat(44)};
function quote(url, accepts=[terms], header=true) {
  const body={x402Version:2,resource:{url:url.split('?')[0]},accepts};
  const headers=header?{'payment-required':Buffer.from(JSON.stringify(body)).toString('base64')}:{};
  return Response.json(body,{status:402,headers});
}

test('SEC filters are identical on tool calls, execution and quote, including normalized aliases',async()=>{
  const seen=[];
  const c=client(async url=>{seen.push(new URL(url));return quote(url)});
  const q=await c.quote('insider-trades','nvda',{limit:3,formType:'4/A',transactionType:'P'});
  await c.insiderTrades('NVDA',{limit:3,form_type:'4/a',transaction_type:'p'});
  await createOpenAITools(c).execute('equity_due_diligence',{ticker:'NVDA',limit:3,form_type:'4/A',transaction_type:'p'});
  const selector={ticker:'NVDA',limit:3,form_type:'4/A',transaction_type:'p'};
  assert.deepEqual(q.request,{method:'GET',path:'/v1/x402/insider-trades',params:selector});
  assert.equal(seen.length,3);
  for(const u of seen) assert.deepEqual(Object.fromEntries(u.searchParams),{...selector,limit:'3'});
  for(const options of [{cursor:'x'}, {form_type:'4',formType:'4'}, {formType:'8'}, {transactionType:' '}, {limit:0}]) {
    await assert.rejects(c.equityDD('NVDA',options));
    await assert.rejects(c.quote('equity-dd','NVDA',options));
  }
  await assert.rejects(c.quote('prediction-edge','example',{unknown:'other'}));
  await assert.rejects(c.quote('prediction-edge','',{slug:'a',marketId:'1'}));
  assert.equal(seen.length,3);
  const slugQuote = await c.quote('prediction-edge','',{slug:'btc-100k'});
  assert.deepEqual(slugQuote.request,{method:'GET',path:'/v1/x402/prediction-edge',params:{slug:'btc-100k'}});
  const idQuote = await c.quote('prediction-edge','',{marketId:'12345'});
  assert.deepEqual(idQuote.request,{method:'GET',path:'/v1/x402/prediction-edge',params:{market_id:'12345'}});
});

test('quotes withhold private values and require a v2 header and one USDC amount',async()=>{
  const c=client(async url=>quote(url));
  const q=await c.quote('web-extract','https://example.org/private?query=hidden');
  assert.deepEqual(q.request.withheld,['url']);
  assert.ok(!JSON.stringify(q).includes('hidden'));
  assert.equal(q.request.params.max_chars,12000);
  for (const fetch of [async url=>quote(url,[terms,second]), async url=>quote(url,[terms],false)]) {
    await assert.rejects(client(fetch).quote('equity-dd','NVDA'),/No valid/);
  }
});

test('CLI verifies direct and Desk JSON over stdin and withholds invalid input',()=>{
  const entry=fileURLToPath(new URL('../bin/cli.mjs',import.meta.url));
  const run=input=>spawnSync(process.execPath,[entry,'verify','--json'],{
    encoding:'utf8',input,env:{ULTRATHINK_BASE_URL:'not-a-url',X402_PAYMENT_SIGNATURE:'unused-credential'},
  });
  const envelope={ok:true,status:200,raw:ref,data:ref,feedbackCode:feedback};
  for(const sample of [ref,envelope]) {
    const r=run(JSON.stringify(sample,null,2));
    assert.equal(r.status,0);
    assert.equal(JSON.parse(r.stdout).feedbackCode,feedback);
  }
  for(const text of ['untrusted-input',JSON.stringify({...envelope,data:{secret:'untrusted-input'}})]) {
    const r=run(text);
    assert.equal(r.status,1);
    assert.equal(JSON.parse(r.stdout).code,'RESULT_INVALID');
    assert.doesNotMatch(r.stdout+r.stderr,/untrusted-input|unused-credential/);
  }
});
