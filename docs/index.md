# agent-cli documentation

Use the [command reference](commands.md) for JSON schemas, [configuration](config.md)
for state/env settings, [paper trading](paper.md) for risk-free simulation against
real market data, [funding](funding.md) for deposits/signatures,
[errors](errors.md) for recovery, [events](events.md) for streaming,
[custody](custody.md) and [security](security.md) for key boundaries.
Start with [working with a coding agent](agent-workflow.md) to configure your own
EOA agent key and understand approvals, funding and completion checks.

Development progress is recorded in [PROGRESS](PROGRESS.md). GitHub Actions runs
CI, docs, versioning, Linux install smoke, and release build/publish jobs on
GitHub-hosted `ubuntu-24.04`, while macOS install/binary smokes, nightly testnet
lifecycle runs, and org security scans run on the self-hosted Mac mini fleet; see
[CI runners](ci-runners.md). Documentation is built with `bun run docs:build`
into `apps/docs/out`. Use `bun run docs:dev` for port 3903 at `/`, or
`bun run docs:preview` for the static export.
The command reference (`docs/commands.md` and `apps/docs/content/docs/commands.mdx`)
and skill MDX are synchronized with `bun run docs:generate`.
