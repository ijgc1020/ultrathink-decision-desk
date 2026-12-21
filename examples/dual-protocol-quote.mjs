/**
 * Shift-Left Starter: Dual-Protocol x402 v2 (Base + Solana USDC) & MPP (Tempo USDC.e) Quote Inspector
 * Inspects exact unsigned payment terms across both protocols without spending funds.
 */
import { UltrathinkClient } from '../index.mjs';

const client = new UltrathinkClient();

// 1. Standard x402 v2 quote via SDK (zero spend)
const quote = await client.quote('equity-dd', 'AMD');
console.log('x402 v2 offers for AMD equity-dd:', quote.offers);

// 2. Inspect raw dual-protocol HTTP 402 headers (x402 PAYMENT-REQUIRED + MPP WWW-Authenticate)
const res = await fetch('https://api.eurocompliancestudio.com/v1/x402/equity-dd?ticker=AMD');
console.log('HTTP status:', res.status);
console.log('Has x402 PAYMENT-REQUIRED:', Boolean(res.headers.get('payment-required')));
console.log('MPP WWW-Authenticate:', res.headers.get('www-authenticate') || '(enabled when MPP_SECRET_KEY is live)');
