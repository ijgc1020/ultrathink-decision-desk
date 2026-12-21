/**
 * Shift-Left Starter: Anthropic Claude Tool Use + Ultrathink Agent Decision Desk
 * Zero API keys required for flagship demos (NVDA/AAPL/MSFT/GOOGL/TSLA, bitcoin/fed/ai, SOL/USDC/WETH, mistral, eurocompliancestudio.com).
 *
 * Run:
 *   npm install ultrathink-decision-desk @anthropic-ai/sdk
 *   ANTHROPIC_API_KEY=... node examples/claude-agent-sdk.mjs
 */
import { UltrathinkClient, createAnthropicTools } from '../index.mjs';

const client = new UltrathinkClient();
const { tools, execute: executeTool } = createAnthropicTools(client);

// Quick local verification without calling Claude (dry-run demo):
if (!process.env.ANTHROPIC_API_KEY) {
  console.log(`Loaded ${tools.length} Anthropic-compatible tools:`, tools.map((t) => t.name).join(', '));
  const nvda = await executeTool('equity_due_diligence', { ticker: 'NVDA' });
  console.log('Live NVDA SEC XBRL + Form 4 check:', {
    verdict: nvda.data?.verdict,
    revenue_usd: nvda.data?.fundamentals?.annual_revenue_usd ?? nvda.data?.fundamentals?.revenue_usd,
    receipt_sha256: nvda.data?.receipt_sha256?.slice(0, 16),
  });
  process.exit(0);
}

const { default: Anthropic } = await import('@anthropic-ai/sdk');
const anthropic = new Anthropic();

const messages = [{ role: 'user', content: 'Check NVDA SEC fundamentals and recent Form 4 insider activity, and check Polymarket bitcoin market depth.' }];
for (let step = 0; step < 4; step++) {
  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    tools,
    messages,
  });
  const toolUses = response.content.filter((b) => b.type === 'tool_use');
  if (!toolUses.length) {
    console.log(response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
    break;
  }
  messages.push({ role: 'assistant', content: response.content });
  const results = await Promise.all(toolUses.map(async (tu) => {
    const out = await executeTool(tu.name, tu.input);
    return { type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(out) };
  }));
  messages.push({ role: 'user', content: results });
}
