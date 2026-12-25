# Funding and signatures

Run `fund --amount 10 --origin-chain 42161` and show the returned QR/address to the
user. Inspect the origin token, minimum, fees and quote expiry before sending.
Amounts are decimal strings; HyperCore perps amounts use 8 decimals, EVM USDC 6.

Some routes return one or more external master-wallet signature steps (such as
origin-chain ERC-20/Permit2 permits or Relay authorizations). The exact payloads
come from the quote; never synthesize them or sign them using the trade-only
agent. Every Relay signature step is validated before presentation and
submission: it must be origin-chain EIP-712 typed data (`signatureKind: "eip712"`,
`domain.chainId === originChainId`), ERC-20 and Permit2 permits must match the
quoted origin token and stay within the quoted deposit amount, `owner`/`from`
fields (when present) and the locally recovered signer must match
`deposit.recipient`, and untrusted Hyperliquid custody domains/types
(`HyperliquidSignTransaction`, `Exchange`, any domain or type containing
`hyperliquid`) and chain ID `1337` are rejected with `POLICY_REJECTED`.

`fund` emits `signatureSteps` with payloads and `requiresSignature`. Query
`deposit --deposit-id ID` to resume; submit each in order with
`--step-id ID --signature 0x...`. A durable claim is recorded before each
submission; completed steps are then persisted. Concurrent callers cannot post
the same step twice. Relay signature submission keeps the quoted POST body intact
and adds the signature as a query parameter, per the
[step execution contract](https://docs.relay.link/references/api/api_core_concepts/step-execution).
Submission and status endpoints are restricted to `/execute`, `/authorize`, and
`/intents/status` on the configured Relay API origin, and HTTP 3xx redirects are
blocked (`POLICY_REJECTED`). Completed flows return their existing state. If a
submission outcome is unknown, the CLI checks the quoted status endpoint and
refuses another POST until success is positively reconciled. Terminal deposits
and expired unstarted quotes reject new signatures.

Poll `status` until the deposit is settled. Settlement requires Relay success and
a destination transaction hash that identifies a sufficient Hyperliquid ledger
credit for the selected account. An unrelated balance increase cannot settle a
deposit, and one ledger credit cannot be assigned to multiple deposits.

Started transfers remain pending through unavailable or retriable failure status.
Only never-started quotes expire automatically, after a 15-minute grace. Relay
refund is terminal. Missing destination hashes or a regenerated request ID without
an attributable transfer stay pending; `deposit --abandon` explicitly stops local
tracking and does not cancel or reverse a transfer. These choices follow the
[Relay status contract](https://docs.relay.link/references/api/get-intents-status-v3).

Every fresh or reused quote is checked against the complete origin/destination,
amount, units, recipient and expiry. When Relay supplies no expiry, the CLI assigns
a 30-second local quote TTL once. Persisted quotes are never refreshed just by
reading them. Testnet uses Relay's
testnet API and may require a mocked quote if that route is unavailable.
