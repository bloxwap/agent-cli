// Stable command data shapes; unknown upstream response fields remain extensible.
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const unknown = {};
const object = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({ type: 'object', properties, required });
const array = (items: unknown) => ({ type: 'array', items });
const balance = object(
  {
    accountValue: string,
    accountValueUnits: string,
    withdrawable: string,
    marginUsed: string,
  },
  ['accountValue', 'accountValueUnits', 'withdrawable', 'marginUsed'],
);
const positions = array(
  object(
    {
      coin: string,
      size: string,
      entryPrice: { type: ['string', 'null'] },
      unrealizedPnl: string,
      liquidationPrice: { type: ['string', 'null'] },
      leverage: string,
      marginMode: string,
    },
    ['coin', 'size', 'leverage'],
  ),
);
const event = object(
  {
    seq: { type: 'integer', minimum: 1 },
    eventId: string,
    scope: string,
    timestamp: { type: 'string', format: 'date-time' },
    type: {
      enum: [
        'fill',
        'order_update',
        'position_change',
        'deposit',
        'error',
        'agent_expiry_warning',
        'runner_state',
        'journal_repaired',
      ],
    },
    data: unknown,
    mode: { enum: ['live', 'paper'] },
    paper: boolean,
  },
  ['seq', 'timestamp', 'type', 'data', 'mode', 'paper'],
);
export const outputSchemas: Record<string, unknown> = {
  market: object(
    {
      coin: string,
      asset: string,
      szDecimals: string,
      maxLeverage: string,
      mid: string,
    },
    ['coin', 'asset', 'szDecimals', 'maxLeverage', 'mid'],
  ),
  config: unknown,
  init: object(
    {
      masterAddress: string,
      agentAddress: string,
      expiry: { type: 'number' },
      approved: boolean,
      referralCode: string,
      referralApplied: boolean,
      requiresSignature: boolean,
      approvals: unknown,
      approvalExpiresAt: { type: 'number' },
      deeplink: string,
      qrAscii: { type: ['string', 'null'] },
      qrPath: { type: ['string', 'null'] },
    },
    [
      'masterAddress',
      'agentAddress',
      'expiry',
      'approved',
    ],
  ),
  fund: object(
    {
      depositId: string,
      depositAddress: string,
      originChain: { type: 'number' },
      originCurrency: string,
      minDeposit: string,
      expectedReceived: string,
      expectedReceivedHuman: string,
      fees: unknown,
      builderFeeRate: string,
      builderAddress: string,
      expiresAt: { type: 'number' },
      state: string,
      signatureSteps: array(unknown),
      qrAscii: { type: ['string', 'null'] },
      qrPath: { type: ['string', 'null'] },
    },
    [
      'depositId',
      'depositAddress',
      'expectedReceived',
      'fees',
      'builderFeeRate',
      'builderAddress',
      'expiresAt',
      'qrAscii',
    ],
  ),
  deposit: object({
    depositId: string,
    steps: array(unknown),
    complete: boolean,
    state: string,
    reconciled: boolean,
  }),
  balance,
  positions,
  orders: array(
    object(
      {
        coin: string,
        oid: string,
        sz: string,
        limitPx: string,
        side: { enum: ['A', 'B'] },
        cloid: string,
      },
      ['coin', 'oid', 'sz', 'limitPx', 'side'],
    ),
  ),
  status: object(
    {
      balance,
      positions,
      agent: object({
        address: string,
        approved: boolean,
        revoked: boolean,
        expiry: { type: ['number', 'null'] },
        daysRemaining: { type: ['string', 'null'] },
        warnings: array(string),
      }),
      deposits: array(
        object({
          id: string,
          state: {
            enum: [
              'awaiting_funds',
              'pending',
              'settled',
              'failed',
              'refunded',
              'expired',
              'abandoned',
            ],
          },
        }),
      ),
      approvedMaxBuilderFee: string,
      mode: { enum: ['live', 'paper'] },
      dataNetwork: { enum: ['mainnet'] },
      paper: unknown,
      runner: { type: ['object', 'null'] },
    },
    ['balance', 'positions', 'deposits', 'runner'],
  ),
  order: object(
    {
      result: unknown,
      builderFeeRate: string,
      builderAddress: string,
      cloid: string,
      idempotent: boolean,
    },
    ['result', 'builderFeeRate', 'builderAddress', 'cloid'],
  ),
  cancel: object({ cancelled: array(string), result: unknown }, [
    'cancelled',
    'result',
  ]),
  modify: object({ status: string, response: unknown }, ['status']),
  leverage: object({ status: string, response: unknown }, ['status']),
  run: object(
    {
      pid: { type: 'integer' },
      startedAt: { type: 'number' },
      network: { enum: ['mainnet', 'testnet'] },
      ready: boolean,
      existing: boolean,
      paper: boolean,
      mode: { enum: ['live', 'paper'] },
      status: string,
      account: string,
      configPath: string,
      token: string,
    },
    ['pid', 'startedAt', 'network', 'paper'],
  ),
  events: array(event),
  paper: object(
    {
      paper: boolean,
      mode: { enum: ['paper'] },
      dataNetwork: { enum: ['mainnet'] },
      startingBalance: string,
      balance: string,
      equity: string,
      netPnl: string,
      realizedPnl: string,
      unrealizedPnl: string,
      feesPaid: string,
      fundingPaid: string,
      trades: { type: 'integer' },
      liquidations: { type: 'integer' },
      openOrders: { type: 'integer' },
      positions: array(
        object(
          {
            coin: string,
            size: string,
            entryPrice: string,
            markPrice: { type: ['string', 'null'] },
            unrealizedPnl: string,
            liquidationPrice: { type: ['string', 'null'] },
            leverage: string,
            marginMode: string,
          },
          ['coin', 'size'],
        ),
      ),
      reset: boolean,
    },
    ['paper', 'mode'],
  ),
  logs: {
    description: 'JSON-line stream of redacted log objects',
    type: 'object',
  },
  rotate: object(
    {
      oldAgent: string,
      newAgent: string,
      swapped: boolean,
      oldRevoked: boolean,
      requiresSignature: boolean,
      approval: unknown,
      approvalExpiresAt: { type: 'number' },
      revokeApproval: unknown,
      revokeExpiresAt: { type: 'number' },
    },
    ['oldAgent', 'newAgent', 'swapped', 'oldRevoked'],
  ),
  revoke: object(
    {
      agentAddress: string,
      locallyRevoked: boolean,
      exchangeRevoked: boolean,
      requiresSignature: boolean,
      approval: unknown,
      expiresAt: { type: 'number' },
    },
    [
      'agentAddress',
      'locallyRevoked',
      'exchangeRevoked',
      'requiresSignature',
      'approval',
    ],
  ),
  audit: array(
    object(
      {
        seq: { type: 'integer' },
        timestamp: string,
        intentId: string,
        requestId: string,
        cloid: string,
        stage: string,
        data: unknown,
        mode: { enum: ['live', 'paper'] },
        scope: string,
        eventId: string,
        previousHash: string,
        hash: string,
      },
      ['seq', 'timestamp', 'intentId', 'stage', 'data', 'previousHash', 'hash'],
    ),
  ),
  skill: object(
    {
      target: { enum: ['claude', 'codex'] },
      path: string,
      version: string,
      changed: boolean,
    },
    ['target', 'path', 'version', 'changed'],
  ),
};
