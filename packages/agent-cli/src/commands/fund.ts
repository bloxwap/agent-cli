import { collateralBalance } from '../core/account.js';
import { z } from 'zod';
import { register } from '../core/router.js';
import { loadConfig, type Config } from '../core/config.js';
import { hlInfo } from '../core/http.js';
import {
  RelayClient,
  PERPS_USDC,
  validateQuote,
  type QuoteRequest,
} from '../funding/relay.js';
import { parseUsdc, formatUsdc } from '../funding/amounts.js';
import { renderQr } from '../funding/qr.js';
import { assertLiveMode } from '../core/trading.js';
import { readDeposits, updateDeposits } from '../funding/store.js';
import { signatureSteps } from '../funding/signatures.js';
import { builderRate } from '../core/builder.js';
import { AgentCliError } from '../errors/index.js';
export const fundSchema = z.object({
  originChain: z.number().int().positive().default(42161),
  originCurrency: z
    .string()
    .default('0xaf88d065e77c8cC2239327C5EDb3A432268e5831'),
  originDecimals: z.number().int().min(0).max(30).default(6),
  amount: z.string().default('10'),
  qr: z.boolean().default(true),
  qrPath: z.string().optional(),
});
export async function fund(
  config: Config,
  input: z.infer<typeof fundSchema>,
  dependencies: {
    relay?: RelayClient;
    path?: string;
    baseline?: () => Promise<string>;
    qr?: typeof renderQr;
  } = {},
) {
  assertLiveMode(config, 'fund');
  if (!config.masterAddress)
    throw new AgentCliError('AGENT_NOT_APPROVED', 'Initialize master address');
  const amount = parseUsdc(input.amount, input.originDecimals);
  if (amount <= 0n)
    throw new AgentCliError('INVALID_SIZE', 'Positive funding amount required');
  const route = JSON.stringify([
    config.network,
    config.masterAddress.toLowerCase(),
    input.originChain,
    input.originCurrency.toLowerCase(),
    input.originDecimals,
    amount.toString(),
  ]);
  const request: QuoteRequest = {
    user: config.masterAddress,
    recipient: config.masterAddress,
    originChainId: input.originChain,
    originCurrency: input.originCurrency,
    amount: amount.toString(),
    destinationChainId: 1337,
    destinationCurrency: PERPS_USDC,
    useDepositAddress: true,
    tradeType: 'EXACT_INPUT',
  };
  const deposits = await readDeposits(dependencies.path);
  let deposit = deposits.find(
    (d) =>
      d.route === route &&
      d.expiresAt > Date.now() &&
      d.state === 'awaiting_funds',
  );
  let parsed: ReturnType<typeof validateQuote> | undefined;
  if (!deposit) {
    const quote = await (
      dependencies.relay ??
      new RelayClient(
        config.network === 'testnet'
          ? 'https://api.testnets.relay.link'
          : 'https://api.relay.link',
      )
    ).quote(request);
    parsed = validateQuote(quote, request, input.originDecimals);
    if (amount < BigInt(parsed.minAmount))
      throw new AgentCliError('INVALID_SIZE', 'Below minimum deposit', {
        minimum: parsed.minAmount,
      });
    const baseline = dependencies.baseline
      ? await dependencies.baseline()
      : collateralBalance(
          await hlInfo(config.network, 'clearinghouseState', {
            user: config.masterAddress,
          }),
        );
    deposit = {
      id: parsed.depositId,
      network: config.network,
      recipient: config.masterAddress,
      route,
      quote,
      expiresAt: parsed.expiresAt,
      state: 'awaiting_funds',
      baseline,
      createdAt: Date.now(),
      completedSteps: [],
    };
    await updateDeposits(dependencies.path, (fresh) => {
      const raced = fresh.find(
        (item) =>
          item.route === route &&
          item.expiresAt > Date.now() &&
          item.state === 'awaiting_funds',
      );
      if (raced) {
        deposit = raced;
        parsed = undefined;
      } else fresh.push(deposit!);
    });
  }
  parsed ??= validateQuote(deposit.quote, request, input.originDecimals);
  const received = formatUsdc(
    BigInt(parsed.expectedReceived),
    parsed.receivedDecimals,
  );
  return {
    ...parsed,
    expectedReceived: parseUsdc(received, 8).toString(),
    expectedReceivedHuman: received,
    originChain: input.originChain,
    originCurrency: input.originCurrency,
    minDeposit: formatUsdc(BigInt(parsed.minAmount), input.originDecimals),
    builderFeeRate: builderRate(config),
    builderAddress: config.builder.address,
    state: deposit.state,
    signatureSteps: signatureSteps(deposit),
    ...(await (dependencies.qr ?? renderQr)(parsed.depositAddress, {
      enabled: input.qr,
      path: input.qrPath,
    })),
  };
}
register('fund', {
  description: 'Quote funding with address, QR and transparent fees',
  schema: fundSchema,
  execute: async (input, context) => {
    const config = await loadConfig(context.configPath);
    if (context.paper !== undefined)
      config.mode = context.paper ? 'paper' : 'live';
    assertLiveMode(config, 'fund');
    if (context.network) config.network = context.network;
    return fund(config, input as z.infer<typeof fundSchema>);
  },
});
