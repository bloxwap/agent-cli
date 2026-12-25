# Configuration

Default path: `~/.bloxwap/config.json`. `--config` selects another file.
All command JSON objects reject unknown fields to catch intent-changing typos.
Version 1 is validated on read and write; versionless config migrates to version 1.
Unknown versions fail closed. Writes use a private temporary file and atomic rename.

`BLOXWAP_NETWORK`, `BLOXWAP_MODE`, `BLOXWAP_LOG_LEVEL` and
`BLOXWAP_MASTER_ADDRESS` override stored values in commands. `config get` shows
persisted values; `config validate` validates them without overrides.
Runtime runner IPC overrides: `BLOXWAP_DIRECT=1` forces direct mode, bypassing
runner IPC completely (equivalent to `--direct`); `BLOXWAP_ALLOW_WINDOWS_PIPE=1`
explicitly opts into Windows named-pipe runner startup on trusted single-user
hosts (otherwise Windows runner startup fails closed with `POLICY_REJECTED`).
No wallet or credentials are bundled: bring your own agent wallet. Set
`eoaKeyRef` to an `env:` reference such as `env:BLOXWAP_EOA_KEY` or a private
`file:/absolute/private/path` reference. The referenced key must belong to a
dedicated agent EOA, never the master wallet. Raw keys are forbidden in CLI input
and are never stored in config.

Configs written by releases that offered a managed Privy signer still load; the
removed fields (`signerType`, `privyAppId`, `privyAppSecretRef`, `privyWalletId`,
`authorizationKeyRef`, `policyId`, `policyVersion`) are dropped on the next write.
An agent approved through Privy can no longer sign: move to your own key with
`rotate --eoa-key-ref env:NEW_EOA_KEY`, or `revoke` it.

`mode` is `live` (default) or `paper`. Paper mode simulates orders against real
mainnet Hyperliquid public market data and never signs or submits; see
[paper trading](paper.md). `config set mode paper` enters paper mode, and
`config set mode live --yes` is the explicit confirmation to go back. The paper
starting virtual balance is `paper.startingBalance` (default 10000), also
settable via `paper reset --balance N --yes`.

The default builder address is `0x71b09A08257078A4d642F7Dd7315e656c837329a`
(Bloxwap), with `builder.fee:0`: no builder fee is charged and orders omit the
builder field. Hyperliquid uses tenths of a basis point for optional overrides
(`f=10` = 1 bp = **0.01%**). Configure `builder.address` and `builder.fee`, or
`BLOXWAP_BUILDER_ADDRESS` and `BLOXWAP_BUILDER_FEE`; fees must be integers from
0 to 100. For a non-zero fee, `init` requests an external master-wallet
`approveBuilderFee` signature and each order checks the approved maximum before
attaching `{b,f}`. Fund and order JSON expose `builderAddress` and
`builderFeeRate` (`"0%"` by default). Funding reports the trading builder rate
separately from Relay fees.

`referralCode` defaults to `BLOXWAP`. Override it with `config set referralCode
CODE` or `BLOXWAP_REFERRAL_CODE`. After agent approval, `init` submits Hyperliquid's
`setReferrer` action when the master account has no referral. This provides the
exchange's referral fee discount without adding a Bloxwap builder fee. Existing
referrals are left unchanged; re-run `init` on an approved account to apply the
configured code.

## Defaults and limits

The default network is `testnet`, `agentName` is `bloxwap` (up to 16 characters,
used when approving Hyperliquid agents), `logLevel` is `info`, and `runnerFallback` is
`true`. `allowedMarkets` defaults to an empty list (no market allowlist). Local
risk limits are optional until configured:

```sh
agent-cli config set allowedMarkets '["BTC","ETH"]'
agent-cli config set limits.maxNotional 100
agent-cli config set limits.maxPositionNotional 500
agent-cli config set limits.maxOrderSize 0.01
agent-cli config set limits.maxLeverage 5
agent-cli config set limits.dailyLoss 20
agent-cli config set limits.maxOpenOrders 3
agent-cli config validate
```

Limits are local checks; no remote service inspects an action hash. Agent
expiry must be within 180 days; warning thresholds default to 14, 3, and 1 days.
Use `config get` to inspect the current persisted configuration.

`--config` changes the config file only. Logs, events, audit, nonce and runner state
remain in `~/.bloxwap`, including `run.sock`, `events.jsonl`, and `audit.jsonl`.
