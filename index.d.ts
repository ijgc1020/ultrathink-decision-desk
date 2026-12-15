// Structural types keep Node and DOM ambient declarations optional for consumers.
export interface DeskFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}
export type DeskFetch = typeof globalThis extends { fetch: infer F } ? F : (
  (url: string, init: { method?: string; body?: string; headers: Record<string, string>; signal: unknown }) => Promise<DeskFetchResponse>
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

export interface UltrathinkResponse<T = any> {
  ok: boolean;
  status: number;
  latencyMs: number;
  cache: string | null;
  serverTiming: string | null;
  version: string | null;
  data: T;
  raw: any;
}

export declare class UltrathinkClient {
  baseUrl: string;
  apiKey: string;
  paymentSignature: string;
  constructor(options?: UltrathinkClientOptions);
  equityDD(ticker: string, opts?: { limit?: number; forcePaid?: boolean }): Promise<UltrathinkResponse>;
  insiderTrades(ticker: string, opts?: { limit?: number }): Promise<UltrathinkResponse>;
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
