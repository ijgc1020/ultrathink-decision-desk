import {
  DEFAULT_BASE_URL,
  DEMO_ALLOWLISTS,
  UltrathinkClient,
  createAnthropicTools,
  createOpenAITools,
  exportTradesCsv,
  startMcpStdioBridge,
  verifyResult,
  type ActorDirectory,
  type DeskAbortSignal,
  type EquityFundamentals,
  type McpServerCard,
  type McpToolDefinition,
  type MppOffer,
  type MppPaymentReceipt,
  type PaymentResult,
  type PriceQuote,
  type ResultReceipt,
  type SecFilters,
  type UltrathinkResponse,
  type X402PaymentReceipt,
} from 'ultrathink-decision-desk';

type AssertExact<T, U> = [T] extends [U] ? ([U] extends [T] ? true : never) : never;

// Verify all 24 SecResult.fundamentals fields match gateway OpenAPI v4.8.0/v4.9.0 exactly.
// Because EquityFundamentals includes an index signature, any missing field resolves to `unknown`
// and fails AssertExact immediately under `tsc --noEmit --strict`.
const _f01: AssertExact<EquityFundamentals['status'], string> = true;
const _f02: AssertExact<EquityFundamentals['accounting_standard'], string | null> = true;
const _f03: AssertExact<EquityFundamentals['revenue_latest_usd'], number | null> = true;
const _f04: AssertExact<EquityFundamentals['revenue_period_start'], string | null> = true;
const _f05: AssertExact<EquityFundamentals['revenue_period_end'], string | null> = true;
const _f06: AssertExact<EquityFundamentals['revenue_yoy_pct'], number | null> = true;
const _f07: AssertExact<EquityFundamentals['net_income_latest_usd'], number | null> = true;
const _f08: AssertExact<EquityFundamentals['net_income_period_start'], string | null> = true;
const _f09: AssertExact<EquityFundamentals['net_income_period_end'], string | null> = true;
const _f10: AssertExact<EquityFundamentals['operating_income_period_start'], string | null> = true;
const _f11: AssertExact<EquityFundamentals['operating_income_period_end'], string | null> = true;
const _f12: AssertExact<EquityFundamentals['operating_margin_pct'], number | null> = true;
const _f13: AssertExact<EquityFundamentals['cash_and_equivalents_usd'], number | null> = true;
const _f14: AssertExact<EquityFundamentals['cash_period_end'], string | null> = true;
const _f15: AssertExact<EquityFundamentals['long_term_debt_usd'], number | null> = true;
const _f16: AssertExact<EquityFundamentals['debt_period_end'], string | null> = true;
const _f17: AssertExact<EquityFundamentals['shares_outstanding'], number | null> = true;
const _f18: AssertExact<EquityFundamentals['shares_period_end'], string | null> = true;
const _f19: AssertExact<EquityFundamentals['period_end'], string | null> = true;
const _f20: AssertExact<EquityFundamentals['latest_annual_filing_form'], string | null> = true;
const _f21: AssertExact<EquityFundamentals['latest_annual_filing_date'], string | null> = true;
const _f22: AssertExact<EquityFundamentals['latest_annual_report_date'], string | null> = true;
const _f23: AssertExact<EquityFundamentals['xbrl_filing_lag_days'], number | null> = true;
const _f24: AssertExact<EquityFundamentals['xbrl_data_stale'], boolean | null> = true;

const sampleFundamentals: EquityFundamentals = {
  status: 'ok',
  accounting_standard: 'US-GAAP',
  revenue_latest_usd: 130_497_000_000,
  revenue_period_start: '2025-01-27',
  revenue_period_end: '2026-01-25',
  revenue_yoy_pct: 114.2,
  net_income_latest_usd: 72_880_000_000,
  net_income_period_start: '2025-01-27',
  net_income_period_end: '2026-01-25',
  operating_income_period_start: '2025-01-27',
  operating_income_period_end: '2026-01-25',
  operating_margin_pct: 62.4,
  cash_and_equivalents_usd: 8_589_000_000,
  cash_period_end: '2026-01-25',
  long_term_debt_usd: 8_463_000_000,
  debt_period_end: '2026-01-25',
  shares_outstanding: 24_477_000_000,
  shares_period_end: '2026-02-19',
  period_end: '2026-01-25',
  latest_annual_filing_form: '10-K',
  latest_annual_filing_date: '2026-02-26',
  latest_annual_report_date: '2026-01-25',
  xbrl_filing_lag_days: 32,
  xbrl_data_stale: false,
};

const client = new UltrathinkClient({
  baseUrl: DEFAULT_BASE_URL,
  maxRetries: 1,
  toolset: 'desk',
  paymentAuthorization: 'eyJ0ZXN0IjoxfQ',
});
const _toolset: AssertExact<typeof client.toolset, string> = true;
const _payAuth: AssertExact<typeof client.paymentAuthorization, string> = true;
const filters: SecFilters = { limit: 5, formType: '4', transactionType: 'buy' };
const _tickers: Set<string> = DEMO_ALLOWLISTS.tickers;
const _dd: Promise<UltrathinkResponse> = client.equityDD('NVDA', { ...filters, forcePaid: false, paymentAuthorization: 'tok' });
const _ins: Promise<UltrathinkResponse> = client.insiderTrades('NVDA', { ...filters, paymentAuthorization: 'tok' });
const _pred: Promise<UltrathinkResponse> = client.predictionEdge('bitcoin', { paymentAuthorization: 'tok' });
const _tok: Promise<UltrathinkResponse> = client.tokenVerdict('So11111111111111111111111111111111111111112', 'solana', { paymentAuthorization: 'tok' });
const _comp: Promise<UltrathinkResponse> = client.companyComplianceDD('Mistral', { country: 'FR', paymentAuthorization: 'tok' });
const _web: Promise<UltrathinkResponse> = client.webExtract('https://example.com', { maxChars: 4000, paymentAuthorization: 'tok' });
const _quote: Promise<PriceQuote> = client.quote('equity-dd', 'NVDA', filters);
const _mppCheck: MppOffer | undefined = undefined;
const _mppDesc: AssertExact<MppOffer['description'], string | undefined> = true;
const _mppReq: AssertExact<MppOffer['request'], string> = true;
const _mppOpaque: AssertExact<MppOffer['opaque'], string | undefined> = true;
const _mppSample: MppOffer = {
  protocol: 'mpp',
  method: 'tempo',
  intent: 'charge',
  chainId: 4217,
  network: 'eip155:4217',
  asset: '0x20C000000000000000000000b9537d11c60E8b50',
  payTo: '0x' + 'b'.repeat(40),
  amountAtomic: '20000',
  amountUsdc: '0.02',
  realm: 'api.eurocompliancestudio.com',
  challengeId: 'challengeId1234567890abcdef',
  request: 'eyJhbW91bnQiOiIyMDAwMCJ9',
  opaque: 'eyJyb3V0ZSI6Ii92MS94NDAyL2VxdWl0eS1kZCJ9',
};
const _toolTitle: AssertExact<McpToolDefinition['title'], string | undefined> = true;
const _toolOut: AssertExact<McpToolDefinition['outputSchema'], Record<string, unknown> | undefined> = true;
const _toolAnn: AssertExact<McpToolDefinition['annotations'], Record<string, unknown> | undefined> = true;
const _toolSample: McpToolDefinition = {
  name: 'equity_due_diligence',
  title: 'Equity Due Diligence',
  description: 'SEC XBRL fundamentals and insider trades',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  annotations: { readOnlyHint: true },
};
const _mppReceipt: MppPaymentReceipt = {
  status: 'gateway_reported',
  protocol: 'mpp',
  method: 'tempo',
  settled: true,
  network: 'eip155:4217',
  reference: '0x' + 'a'.repeat(64),
  txHash: '0x' + 'a'.repeat(64),
  transaction: '0x' + 'a'.repeat(64),
  amountUsdc: '0.02',
  timestamp: '2026-12-25T00:00:00.000Z',
};
const _x402Receipt: X402PaymentReceipt = {
  status: 'gateway_reported',
  protocol: 'x402',
  settled: true,
  network: 'eip155:8453',
  transaction: '0x' + 'b'.repeat(64),
  txHash: '0x' + 'b'.repeat(64),
  reference: '0x' + 'b'.repeat(64),
  amountUsdc: '0.02',
};
const _pr1: PaymentResult = _mppReceipt;
const _pr2: PaymentResult = _x402Receipt;
const _actors: Promise<ActorDirectory> = client.listActors('sec');
const _card: Promise<McpServerCard> = client.serverCard();
const _tools = client.listTools();
const _resources = client.listResources();
const _resource = client.readResource('https://api.eurocompliancestudio.com/actors.json');
const _receipt: Promise<ResultReceipt> = verifyResult({ ok: true });
const _csv: Promise<string> = exportTradesCsv({ ok: true });
const _openai = createOpenAITools(client);
const _anthropic = createAnthropicTools(client);

// Structural DeskAbortSignal works without ambient DOM or @types/node declarations,
// AND accepts real DOM AbortSignal when DOM lib is enabled.
const minimalSignal: DeskAbortSignal = { aborted: false };
const fullSignal: DeskAbortSignal = {
  aborted: false,
  reason: 'cancelled',
  addEventListener() {},
  removeEventListener() {},
};
type AmbientAbortSignal = typeof globalThis extends { AbortController: new () => { signal: infer S } } ? S : DeskAbortSignal;
declare const ambientSignal: AmbientAbortSignal;
const _ambientAssignable: DeskAbortSignal = ambientSignal;

const _ddSig: Promise<UltrathinkResponse> = client.equityDD('NVDA', { ...filters, signal: minimalSignal });
const _insSig: Promise<UltrathinkResponse> = client.insiderTrades('NVDA', { ...filters, signal: fullSignal });
const _predSig: Promise<UltrathinkResponse> = client.predictionEdge('bitcoin', { signal: minimalSignal });
const _tokSig: Promise<UltrathinkResponse> = client.tokenVerdict('So11111111111111111111111111111111111111112', 'solana', { signal: minimalSignal });
const _compSig: Promise<UltrathinkResponse> = client.companyComplianceDD('Mistral', { country: 'FR', signal: minimalSignal });
const _webSig: Promise<UltrathinkResponse> = client.webExtract('https://example.com', { maxChars: 4000, signal: minimalSignal });
const _quoteSig: Promise<PriceQuote> = client.quote('equity-dd', 'NVDA', { ...filters, signal: minimalSignal });
const _quoteTokSig: Promise<PriceQuote> = client.quote('token-verdict', 'So11111111111111111111111111111111111111112', { chain: 'solana', signal: fullSignal });
const _actorsSig: Promise<ActorDirectory> = client.listActors('sec', { signal: minimalSignal });
const _cardSig: Promise<McpServerCard> = client.serverCard({ signal: minimalSignal });
const _mcpReq: Promise<any> = client.mcpRequest({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: _ambientAssignable });
const _mcpReqNoOpts: Promise<any> = client.mcpRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
const _toolsSig = client.listTools({ signal: minimalSignal });
const _resourcesSig = client.listResources({ signal: minimalSignal });
const _resourceSig = client.readResource('https://api.eurocompliancestudio.com/actors.json', { signal: minimalSignal });
const _callSig = client.callTool('equity_due_diligence', { ticker: 'NVDA' }, { signal: minimalSignal });
const _bridge = () => startMcpStdioBridge({ client, toolset: 'sec,markets' });

void [
  _f01, _f02, _f03, _f04, _f05, _f06, _f07, _f08, _f09, _f10, _f11, _f12,
  _f13, _f14, _f15, _f16, _f17, _f18, _f19, _f20, _f21, _f22, _f23, _f24,
  sampleFundamentals, _toolset, _payAuth, _tickers, _dd, _ins, _pred, _tok, _comp, _web,
  _quote, _mppCheck, _mppDesc, _mppReq, _mppOpaque, _mppSample, _toolTitle, _toolOut, _toolAnn, _toolSample,
  _pr1, _pr2, _actors, _card, _tools,
  _resources, _resource, _receipt, _csv, _openai, _anthropic,
  minimalSignal, fullSignal, _ambientAssignable,
  _ddSig, _insSig, _predSig, _tokSig, _compSig, _webSig, _quoteSig, _quoteTokSig,
  _actorsSig, _cardSig, _mcpReq, _mcpReqNoOpts, _toolsSig, _resourcesSig, _resourceSig, _callSig, _bridge,
];
