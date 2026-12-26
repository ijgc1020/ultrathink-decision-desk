// Structural types keep Node and DOM ambient declarations optional for consumers.
export interface DeskFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly redirected?: boolean;
  readonly url?: string;
  readonly headers: { get(name: string): string | null };
  readonly body?: {
    getReader?: () => {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel?: () => Promise<unknown>;
      releaseLock?: () => void;
    };
    cancel?: () => Promise<unknown>;
  } | null;
  text(): Promise<string>;
}
export type DeskFetch = typeof globalThis extends { fetch: infer F } ? F : (
  (url: string, init: { method?: string; redirect?: 'error'; credentials?: 'omit'; referrerPolicy?: 'no-referrer'; body?: string; headers: Record<string, string>; signal: unknown }) => Promise<DeskFetchResponse>
);

export interface DeskAbortSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener?(...args: any[]): void;
  removeEventListener?(...args: any[]): void;
}

export interface DeskInput {
  on(event: string, listener: (...args: any[]) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}
export interface DeskOutput {
  write(chunk: string): unknown;
  once?(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}
export interface DeskBridge {
  readonly drained: Promise<void>;
  close(): void;
  pause(): unknown;
  resume(): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'line', listener: (line: string) => void): unknown;
}

export interface CompanyLookupOptions {
  country?: string;
  /** Compatibility alias for vatNumber. */
  vat?: string;
  vatNumber?: string;
  vatCountry?: string;
  domain?: string;
  forcePaid?: boolean;
  paymentAuthorization?: string;
  signal?: DeskAbortSignal;
}

export interface PredictionOptions {
  slug?: string;
  marketId?: string;
  market_id?: string;
  forcePaid?: boolean;
  paymentAuthorization?: string;
  signal?: DeskAbortSignal;
}

export declare const DEFAULT_BASE_URL: string;

export declare const DEMO_ALLOWLISTS: Readonly<{
  tickers: Set<string>;
  predictionQueries: Set<string>;
  tokenAddresses: Set<string>;
  companies: Set<string>;
  webHosts: Set<string>;
}>;

export interface UltrathinkClientOptions {
  baseUrl?: string;
  apiKey?: string;
  paymentSignature?: string;
  /** Optional Tempo MPP credential token sent as `Authorization: Payment <token>` on direct paid requests. */
  paymentAuthorization?: string;
  userAgent?: string;
  fetch?: DeskFetch;
  timeoutMs?: number;
  actorsCacheTtlMs?: number;
  toolsCacheTtlMs?: number;
  maxRetries?: number;
  /** Optional MCP vertical toolset ('desk' | 'sec' | 'markets' | 'crypto' | 'eu' | 'web' | 'all', or comma-separated toolsets). */
  toolset?: string;
}

export type QuoteProduct = 'equity-dd' | 'insider-trades' | 'prediction-edge' | 'token-verdict' | 'company-compliance-dd' | 'web-extract';
export interface PriceOffer {
  network: string;
  asset: string;
  payTo: string;
  amountAtomic: string;
  amountUsdc: string;
  extra?: Record<string, string | number | boolean>;
}
export interface MppOffer {
  protocol: 'mpp';
  method: 'tempo';
  intent: 'charge';
  chainId: number;
  network: string;
  asset: string;
  payTo: string;
  amountAtomic: string;
  amountUsdc: string;
  realm: string;
  challengeId: string;
  request: string;
  opaque?: string;
  description?: string;
  expires?: string;
}
export interface SecFilters {
  limit?: number;
  formType?: '4' | '4/A' | '5' | '5/A';
  form_type?: SecFilters['formType'];
  transactionType?: string;
  transaction_type?: string;
}
export interface EquityFundamentals {
  status: string;
  accounting_standard: string | null;
  revenue_latest_usd: number | null;
  revenue_period_start: string | null;
  revenue_period_end: string | null;
  revenue_yoy_pct: number | null;
  net_income_latest_usd: number | null;
  net_income_period_start: string | null;
  net_income_period_end: string | null;
  operating_income_period_start: string | null;
  operating_income_period_end: string | null;
  operating_margin_pct: number | null;
  cash_and_equivalents_usd: number | null;
  cash_period_end: string | null;
  long_term_debt_usd: number | null;
  debt_period_end: string | null;
  shares_outstanding: number | null;
  shares_period_end: string | null;
  period_end: string | null;
  latest_annual_filing_form: string | null;
  latest_annual_filing_date: string | null;
  latest_annual_report_date: string | null;
  xbrl_filing_lag_days: number | null;
  xbrl_data_stale: boolean | null;
  [key: string]: unknown;
}
export interface QuoteRequest {
  method: 'GET';
  path: string;
  params: Record<string, string | number>;
  /** Names of inputs withheld from display. */
  withheld?: string[];
}
export interface ResultReceipt {
  status: 'verified';
  sha256: string;
  feedbackCode: string;
  engine: string;
  timestampUtc: string;
  partial: boolean;
}
/** Checks the result checksum. No network requests or payment verification. */
export declare function verifyResult(record: unknown): Promise<ResultReceipt>;
/** Offline SEC export from JSON text, a raw stamped record or a successful Desk response.
 * Check the coverage column. A partial result without rows cannot be exported. */
export declare function exportTradesCsv(saved: unknown): Promise<string>;
export interface PriceQuote {
  request: QuoteRequest;
  product: QuoteProduct;
  status: 'quote';
  offers: PriceOffer[];
  mppOffers?: MppOffer[];
}
export interface X402PaymentReceipt {
  status: 'gateway_reported';
  protocol: 'x402';
  settled: true;
  network: string;
  transaction: string;
  txHash: string;
  reference: string;
  amountUsdc: string;
}
export interface MppPaymentReceipt {
  status: 'gateway_reported';
  protocol: 'mpp';
  method: 'tempo';
  settled: true;
  network: string;
  reference: string;
  txHash: string;
  transaction: string;
  amountUsdc?: string;
  timestamp?: string;
}
export type PaymentResult =
  | { status: 'quote'; offers: PriceOffer[]; mppOffers?: MppOffer[]; request: QuoteRequest }
  | X402PaymentReceipt
  | MppPaymentReceipt
  | { status: 'rejected' | 'not_settled' | 'unknown'; message: string };

export interface UltrathinkResponse<T = any> {
  ok: boolean;
  status: number;
  latencyMs: number;
  cache: string | null;
  serverTiming: string | null;
  version: string | null;
  data: T;
  raw: any;
  payment?: PaymentResult;
  feedbackCode?: string;
  receipt?: ResultReceipt;
}

export interface ActorListing {
  id: string;
  slug: string;
  title: string;
  category: string;
  summary: string;
  required: string[];
  inputs: string[];
  keywords: string[];
  build: string;
  /** USD per start event, or null when no separate start event was listed. */
  start_usd: number | null;
  event: string;
  event_usd: number;
  rate_basis: 'FREE' | 'flat';
  store: string;
  openapi: string;
  mcp_server: string;
}
export interface ActorDirectory {
  schema_version: 1;
  publisher: 'ultrathink-labs';
  as_of: string;
  pricing: string;
  directory: string;
  self: string;
  /** Number of local search matches. */
  count: number;
  actors: ActorListing[];
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}
export interface McpResource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  [key: string]: unknown;
}
export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  [key: string]: unknown;
}
export interface McpServerCard {
  schema_version?: string;
  name?: string;
  description?: string;
  endpoint?: string;
  transport?: string;
  tool_count?: number;
  tools?: Array<{ name: string; description?: string; readOnlyHint?: boolean }>;
  resources?: McpResource[];
  [key: string]: unknown;
}

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
}
export interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JsonSchemaObject;
  };
}
export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: JsonSchemaObject;
}

export declare class UltrathinkClient {
  baseUrl: string;
  apiKey: string;
  paymentSignature: string;
  paymentAuthorization: string;
  userAgent: string;
  fetchImpl: DeskFetch;
  timeoutMs: number;
  actorsCacheTtlMs: number;
  toolsCacheTtlMs: number;
  maxRetries: number;
  toolset: string;
  constructor(options?: UltrathinkClientOptions);
  /** Fetch public listings anonymously and filter locally. Never starts an Actor. */
  listActors(query?: string, options?: { signal?: DeskAbortSignal }): Promise<ActorDirectory>;
  /** Fetch the public SEP-1649 MCP server card anonymously (`GET /.well-known/mcp/server-card.json`). */
  serverCard(options?: { signal?: DeskAbortSignal }): Promise<McpServerCard>;
  quote<P extends QuoteProduct>(product: P, value: string, options?: (
    P extends 'company-compliance-dd' ? Omit<CompanyLookupOptions, 'forcePaid' | 'paymentAuthorization'> :
    P extends 'insider-trades' | 'equity-dd' ? SecFilters :
    P extends 'prediction-edge' ? Omit<PredictionOptions, 'forcePaid' | 'paymentAuthorization'> :
    P extends 'token-verdict' ? { chain?: string } :
    P extends 'web-extract' ? { maxChars?: number } : Record<string, never>
  ) & { signal?: DeskAbortSignal }): Promise<PriceQuote>;
  equityDD(ticker: string, opts?: SecFilters & { forcePaid?: boolean; paymentAuthorization?: string; signal?: DeskAbortSignal }): Promise<UltrathinkResponse>;
  insiderTrades(ticker: string, opts?: SecFilters & { paymentAuthorization?: string; signal?: DeskAbortSignal }): Promise<UltrathinkResponse>;
  predictionEdge(query?: string, opts?: PredictionOptions): Promise<UltrathinkResponse>;
  tokenVerdict(address: string, chain?: string, opts?: { forcePaid?: boolean; paymentAuthorization?: string; signal?: DeskAbortSignal }): Promise<UltrathinkResponse>;
  companyComplianceDD(company: string, opts?: CompanyLookupOptions): Promise<UltrathinkResponse>;
  webExtract(url: string, opts?: { maxChars?: number; forcePaid?: boolean; paymentAuthorization?: string; signal?: DeskAbortSignal }): Promise<UltrathinkResponse>;
  mcpRequest(payload: Record<string, any>, options?: { signal?: DeskAbortSignal }): Promise<any>;
  listTools(options?: { signal?: DeskAbortSignal }): Promise<McpToolDefinition[]>;
  listResources(options?: { signal?: DeskAbortSignal }): Promise<McpResource[]>;
  readResource(uri: string, options?: { signal?: DeskAbortSignal }): Promise<McpResourceContent[]>;
  callTool(name: string, args?: Record<string, any>, options?: { signal?: DeskAbortSignal }): Promise<any>;
}

export declare function createOpenAITools(client?: UltrathinkClient): {
  tools: OpenAITool[];
  execute: (name: string, args?: Record<string, any>) => Promise<UltrathinkResponse>;
};

export declare function createAnthropicTools(client?: UltrathinkClient): {
  tools: AnthropicTool[];
  execute: (name: string, args?: Record<string, any>) => Promise<UltrathinkResponse>;
};

export declare function startMcpStdioBridge(options?: UltrathinkClientOptions & {
  client?: UltrathinkClient;
  input?: DeskInput;
  output?: DeskOutput;
  stderr?: DeskOutput;
}): DeskBridge;
