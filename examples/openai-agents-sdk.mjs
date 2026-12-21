/**
 * Shift-Left Starter: OpenAI Function Calling + Ultrathink Agent Decision Desk
 * Works with zero API keys on flagship assets, and supports x402 Base/Solana USDC or Tempo MPP on any asset.
 *
 * Run:
 *   npm install ultrathink-decision-desk openai
 *   OPENAI_API_KEY=... node examples/openai-agents-sdk.mjs
 */
import { UltrathinkClient, createOpenAITools } from '../index.mjs';

const client = new UltrathinkClient();
const { tools, execute: executeTool } = createOpenAITools(client);

if (!process.env.OPENAI_API_KEY) {
  console.log(`Loaded ${tools.length} OpenAI-compatible tools:`, tools.map((t) => t.function.name).join(', '));
  const poly = await executeTool('prediction_market_edge', { query: 'bitcoin' });
  console.log('Live Polymarket CLOB depth check:', {
    market: poly.data?.market?.question?.slice(0, 80),
    yes_midpoint: poly.data?.orderbooks?.yes?.midpoint,
    receipt_sha256: poly.data?.receipt_sha256?.slice(0, 16),
  });
  process.exit(0);
}

const { default: OpenAI } = await import('openai');
const openai = new OpenAI();

const messages = [{ role: 'user', content: 'Evaluate NVDA SEC filings and Polymarket bitcoin CLOB slippage.' }];
for (let step = 0; step < 4; step++) {
  const completion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    tools,
    messages,
  });
  const msg = completion.choices[0].message;
  messages.push(msg);
  if (!msg.tool_calls?.length) {
    console.log(msg.content);
    break;
  }
  for (const tc of msg.tool_calls) {
    const out = await executeTool(tc.function.name, JSON.parse(tc.function.arguments || '{}'));
    messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) });
  }
}
