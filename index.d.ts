// Structural types keep Node and DOM ambient declarations optional for consumers.
export interface DeskFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly redirected?: boolean;
  readonly url?: string;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}
export type DeskFetch = typeof globalThis extends { fetch: infer F } ? F : (
  (url: string, init: { method?: string; redirect?: 'error'; credentials?: 'omit'; referrerPolicy?: 'no-referrer'; body?: string; headers: Record<string, string>; signal: unknown }) => Promise<DeskFetchResponse>
);

export interface DeskInput {
  on(event: string, listener: (...args: any[]) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}
export interface DeskOutput { write(chunk: string): unknown }
export interface DeskBridge {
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
  userAgent?: string;
  fetch?: DeskFetch;
  timeoutMs?: number;
}

export type QuoteProduct = 'equity-dd' | 'insider-trades' | 'prediction-edge' | 'token-verdict' | 'company-compliance-dd' | 'web-extract';
export interface PriceOffer {
  network: string;
  asset: string;
  payTo: string;
  amountAtomic: string;
  amountUsdc: string;
}
export interface SecFilters {
  limit?: number;
  formType?: '4' | '4/A' | '5' | '5/A';
  form_type?: SecFilters['formType'];
  transactionType?: string;
  transaction_type?: string;
}
export interface QuoteRequest {
  method: 'GET';
  path: string;
  params: Record<string,string|number>;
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
}
export type PaymentResult =
  | { status: 'quote'; offers: PriceOffer[]; request: QuoteRequest }
  | { status: 'gateway_reported'; network: string; transaction: string; amountUsdc: string }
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

export declare class UltrathinkClient {
  baseUrl: string;
  apiKey: string;
  paymentSignature: string;
  constructor(options?: UltrathinkClientOptions);
  /** Fetch public listings anonymously and filter locally. Never starts an Actor. */
  listActors(query?: string): Promise<ActorDirectory>;
  quote<P extends QuoteProduct>(product: P, value: string, options?:
    P extends 'company-compliance-dd' ? Omit<CompanyLookupOptions,'forcePaid'> :
    P extends 'insider-trades' | 'equity-dd' ? SecFilters :
    P extends 'token-verdict' ? {chain?: string} :
    P extends 'web-extract' ? {maxChars?: number} : Record<string,never>
  ): Promise<PriceQuote>;
  equityDD(ticker: string, opts?: SecFilters & { forcePaid?: boolean }): Promise<UltrathinkResponse>;
  insiderTrades(ticker: string, opts?: SecFilters): Promise<UltrathinkResponse>;
  predictionEdge(query: string, opts?: { forcePaid?: boolean }): Promise<UltrathinkResponse>;
  tokenVerdict(address: string, chain?: string, opts?: { forcePaid?: boolean }): Promise<UltrathinkResponse>;
  companyComplianceDD(company: string, opts?: CompanyLookupOptions): Promise<UltrathinkResponse>;
  webExtract(url: string, opts?: { maxChars?: number; forcePaid?: boolean }): Promise<UltrathinkResponse>;
  mcpRequest(payload: Record<string, any>): Promise<any>;
  listTools(): Promise<Array<{ name: string; description?: string; inputSchema?: any }>>;
  callTool(name: string, args?: Record<string, any>): Promise<any>;
}

export declare function createOpenAITools(client?: UltrathinkClient): {
  tools: Array<Record<string, any>>;
  execute: (name: string, args?: Record<string, any>) => Promise<UltrathinkResponse>;
};

export declare function startMcpStdioBridge(options?: UltrathinkClientOptions & {
  client?: UltrathinkClient;
  input?: DeskInput;
  output?: DeskOutput;
  stderr?: DeskOutput;
}): DeskBridge;
