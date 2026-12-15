import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {UltrathinkClient, exportTradesCsv, verifyResult} from '../index.mjs';

const entry = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
const run = (input, ...args) => spawnSync(process.execPath, [entry, ...args], {
  encoding:'utf8', env:{ULTRATHINK_BASE_URL:'not-a-url'}, timeout:5000,
  input:typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input),
});
const filing = 'https://www.sec.gov/Archives/edgar/data/1045810/000124382126000011/0001243821-26-000011-index.htm';
const trade = {
  ticker:'NVDA', name:'Ana, "A" López', title:'Director', table:'non_derivative',
  transaction_type:'Sale', transaction_code:'S', transaction_shares:0.125,
  transaction_price_per_share:12.32, transaction_value_usd:1.54, shares_owned_after:null,
  transaction_date:'2026-12-09', filing_date:'2026-12-11', filing_url:filing,
};
const summary = {filings_parsed:1, filings_unavailable:0};
function stamp(overrides = {}) {
  const r = {
    provider:'ultrathink-labs', engine:'demo-equity-dd', tier:'free_sandbox_demo',
    company:{ticker:'NVDA', cik:'0001045810', name:'Example Corp'},
    cluster_summary:summary, insider_trades:[trade], schema_version:'1.0.0',
    fields_guaranteed:true, timestamp_utc:'2026-12-14T17:00:00.000Z', ...overrides,
  };
  return {...r,receipt_sha256:createHash('sha256').update(JSON.stringify(r)).digest('hex')};
}
const raw = stamp();
const text = JSON.stringify(raw);
const invalid = {code:'RESULT_INVALID'}, badTable = {code:'SEC_TABLE_INVALID'};

test('saved response, original JSON and a nested integration round-trip through the SDK and both commands', async()=>{
  const expected = await exportTradesCsv(raw);
  assert.equal(expected, await exportTradesCsv(text));
  assert.equal(expected.split('\r\n').length,3);
  assert.match(expected,/^row,issuer_ticker,issuer_cik,/);
  assert.ok(expected.includes('"Ana, ""A"" López"'));
  assert.ok(expected.includes(',0.125,12.32,1.54,,"0001243821-26-000011"'));
  assert.ok(expected.includes(filing) && expected.includes(raw.receipt_sha256));
  for (const body of [raw, {data:[raw]}]) {
    const client = new UltrathinkClient({apiKey:'',paymentSignature:'',fetch:async()=>Response.json(body)});
    const reply = await client.equityDD('NVDA');
    assert.equal(await exportTradesCsv(reply),expected);
    const verified = run(reply,'verify','--json');
    assert.equal(verified.status,0);
    assert.deepEqual(JSON.parse(verified.stdout),await verifyResult(raw));
    const saved = run(reply,'trades-csv');
    assert.equal(saved.status,0);
    assert.equal(saved.stdout,expected);
    assert.equal(saved.stderr,'');
  }
});

test('one checksum covers the record actually exported, even when caller data changes during export', async()=>{
  const copy = structuredClone(raw);
  const pending = exportTradesCsv(copy);
  copy.insider_trades[0].name = 'modified';
  assert.equal(await pending,await exportTradesCsv(raw));
  const envelope = {ok:true,status:200,raw,data:raw};
  for(const bad of [
    {...raw,insider_trades:[]}, {...envelope,ok:false}, {...envelope,status:402},
    {...envelope,data:{...raw,partial:true}}, {...envelope,raw:{data:[raw,raw]}},
    {...envelope,raw:{partial:true,data:[raw]}}, {...envelope,raw:{data:[raw],error:'failed'}},
    {...envelope,payment:{status:'unknown'}}, {...envelope,receipt:{status:'verified'}},
    {...envelope,feedbackCode:'ut-aaaaaaaabbbb'}, {...envelope,partial:true},
  ]) await assert.rejects(exportTradesCsv(bad),invalid);
});

test('repeated JSON keys anywhere are rejected, including escaped names. Quoted text is harmless', async()=>{
  const repeated = [
    text.replace('"engine":','"engine":"bad","engine":'),
    text.replace('"ticker":','"\\u0074icker":"bad","ticker":'),
    text.replace('"transaction_code":','"transaction_code":"P","transaction_code":'),
    '{"ok":false,"\\u006fk":true,"status":200,"raw":'+text+',"data":'+text+'}',
  ];
  for(const input of repeated) await assert.rejects(exportTradesCsv(input),invalid);
  const duplicate = run(repeated[1],'verify','--json');
  assert.equal(duplicate.status,1);
  assert.equal(JSON.parse(duplicate.stdout).code,'RESULT_INVALID');
  const client = new UltrathinkClient({apiKey:'',paymentSignature:'',fetch:async()=>new Response(repeated[1])});
  await assert.rejects(client.equityDD('NVDA'),invalid);
  const withText = stamp({notice:'Escaped \\ "key": { "key": "inside text" }', metadata:[{x:1},{x:2}]});
  assert.equal(await exportTradesCsv(JSON.stringify(withText)),await exportTradesCsv(withText));
});

test('text preserves equivalent decimal values and rejects silently rounded numbers', async()=>{
  const original = await exportTradesCsv(raw);
  assert.equal(await exportTradesCsv('\uFEFF' + text.replace('0.125','1250e-4')),original);
  assert.equal(await exportTradesCsv(text.replace('12.32','12.32000')),original);
  await assert.rejects(exportTradesCsv(text.replace('0.125','0.125000000000000001')),invalid);
  await assert.rejects(exportTradesCsv(text.replace('null','1e500')),invalid);
});

test('complete empty selection writes only a header, partial data is labeled and partial empty fails', async()=>{
  const empty = stamp({insider_trades:[]});
  const complete = run(empty,'trades-csv');
  assert.equal(complete.status,0);
  assert.equal(complete.stdout,(await exportTradesCsv(raw)).split('\r\n')[0]+'\r\n');
  assert.match(complete.stderr,/No transactions/);
  for(const fields of [{partial:true},{cluster_summary:{...summary,filings_unavailable:1}}]){
    assert.equal((await verifyResult(stamp(fields))).partial,true);
    const partial = run(stamp(fields),'trades-csv');
    assert.equal(partial.status,0);
    assert.match(partial.stdout,/,"partial",/);
    assert.match(partial.stderr,/partial/i);
    const missing = stamp({...fields,insider_trades:[]});
    await assert.rejects(exportTradesCsv(missing),badTable);
    const blocked = run(missing,'trades-csv');
    assert.equal(blocked.status,1);
    assert.equal(blocked.stdout,'');
    assert.match(blocked.stderr,/partial/i);
  }
});

test('invalid rows, wrong issuers and non-SEC records fail before any CSV is written', async()=>{
  for(const t of [
    {filing_url:filing.replace('/1045810/','/320193/')}, {filing_url:filing.replace('11-index','12-index')},
    {filing_url:filing+'?private'}, {filing_date:'2026-02-30'}, {transaction_shares:'5'}, {transaction_code:'wrong'},
  ]) await assert.rejects(exportTradesCsv(stamp({insider_trades:[trade,{...trade,...t}]})),badTable);
  await assert.rejects(exportTradesCsv(stamp({engine:'x402-token-verdict'})),badTable);
  for (const [input,...extra] of [[text,'--json'],[text,'unexpected'],['private-input'],[Buffer.from([0xc0,0xff])],
    [stamp({insider_trades:[trade,{...trade,filing_url:'private-input'}]})]]) {
    const failed = run(input,'trades-csv',...extra);
    assert.equal(failed.status,1);
    assert.equal(failed.stdout,'');
    assert.doesNotMatch(failed.stderr,/private-input/);
  }
});

test('paid shapes, optional old columns, zeros, repeated links and formula-like text preserve transaction details', async()=>{
  for(const engine of ['x402-insider-trades','x402-equity-dd']){
    const first = {...trade,form_type:'4/A',filing_row:1,acquired_disposed:'D',security_title:'Common shares'};
    const second = {...first,filing_row:2,transaction_date:null,transaction_price_per_share:0,transaction_value_usd:0,
      transaction_type:'Conversion',transaction_code:'C',table:'derivative',ticker:'CLASS.B',name:'\t＝SUM(1,2)\r\nowner'};
    const csv = await exportTradesCsv(stamp({engine,tier:'paid',insider_trades:[first,second]}));
    assert.equal(csv.split('\r\n').length,4);
    assert.ok(csv.includes('"CLASS.B"') && csv.includes('"4/A",2,,') && csv.includes('"\' ＝SUM(1,2)  owner"'));
    assert.ok(csv.includes(',0.125,0,0,,'));
  }
});
