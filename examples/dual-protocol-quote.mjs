/**
 * Shift-Left Starter: Dual-Protocol x402 v2 (Base + Solana USDC) & MPP (Tempo USDC.e) Quote Inspector
 * Inspects exact unsigned payment terms across both protocols without spending funds.
 */
import { UltrathinkClient } from '../index.mjs';

const client = new UltrathinkClient();

// Inspect both x402 v2 (Base + Solana USDC) and Tempo MPP offers from a single unsigned quote (zero spend)
const quote = await client.quote('equity-dd', 'AMD');
console.log('x402 v2 offers for AMD equity-dd:', quote.offers);
console.log('Tempo MPP offers for AMD equity-dd:', quote.mppOffers ?? '(not advertised on this gateway)');
