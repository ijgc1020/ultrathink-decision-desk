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
  fetch?: typeof globalThis.fetch;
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
  predictionEdge(query: string, opts?: { limit?: number; forcePaid?: boolean }): Promise<UltrathinkResponse>;
  tokenVerdict(address: string, chain?: string, opts?: { forcePaid?: boolean }): Promise<UltrathinkResponse>;
  companyComplianceDD(company: string, opts?: { country?: string; vat?: string; domain?: string; forcePaid?: boolean }): Promise<UltrathinkResponse>;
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
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}): import('node:readline').Interface;
