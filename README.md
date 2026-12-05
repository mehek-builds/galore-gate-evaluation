# Galore Gate: public local evaluation

> **Galore runs live with real money.** Add `https://connect.trygalore.com/mcp` to Claude, ChatGPT or any MCP client and sign in. Every trade your AI sends is checked against rules you approved before it reaches your brokerage. Supported: Alpaca, Robinhood, Interactive Brokers, Kalshi and Polymarket. Start at [trygalore.com](https://trygalore.com/) or read the [MCP server docs](https://trygalore.com/developers/mcp).

Evaluate the actual Galore Gate permission checks, SQLite order state, MCP handlers and Night Stop protective-exit runner against an in-process broker simulator. This is a local copy to try first. The live service is the one above.

**Version: 0.1.0-eval.1.** The documented launcher creates synthetic accounts, scripted prices and a simulated clock. It does not load broker or notification credentials from your environment. The launcher listens only on `127.0.0.1`; broker connection and OAuth routes are unavailable. No live broker is connected by these commands.

## Run the evaluation

Requires Node.js 22.13 or later and npm. Node's SQLite module can print an experimental-module notice.

```sh
git clone https://github.com/mehek-builds/galore-gate-evaluation.git
cd galore-gate-evaluation
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run evaluate
```

Or download the versioned source package from [the Galore Gate evaluation page](https://trygalore.com/developers/gate-evaluation). The package includes compiled JavaScript, TypeScript source, tests, pinned dependency lock, technical contract and captured evidence. Dependency installation can contact the npm registry. The evaluation itself uses localhost and synthetic broker objects.

`npm run evaluate` runs real HTTP/MCP requests from the official MCP SDK client. It creates isolated temporary synthetic accounts, acts as both fixture member and fixture agent, and checks exact outcomes. It writes `evaluation-results/verification.json`, `integration-contract.json` and `tools.json`. A failed assertion exits nonzero. This is software conformance evidence, not proof of human attention or real broker execution.

To run the included component and regression suite:

```sh
npm test
```

## Operate the synthetic fixture yourself

Terminal 1:

```sh
npm start
```

The server stays on `http://127.0.0.1:8787`. Its clock begins on Monday, 7 December 2026 at 15:00 UTC, during the regular session. It does not follow today's market. Initial AAPL/MSFT/SPY/QQQ quotes are scripted around $100. A simulated symbol is not an investment recommendation.

Terminal 2:

```sh
npm run draft
```

This creates an unsigned permission for the synthetic account and prints its actual stored card. It cannot trade. Copy its `mandateId` into:

```sh
npm run member -- confirm EXACT_MANDATE_ID
```

The terminal fetches and displays the stored permission directly. Review it and type the exact `SIGN ...` phrase requested. Piped input is refused. The agent bridge cannot sign permissions or obtain a member confirmation token.

After confirming that exact synthetic permission:

```sh
npm run submit -- --mandate EXACT_MANDATE_ID
```

This proposes five synthetic AAPL shares with the fixture's explicit entry and protection levels. Inspect `outcome` and `status`. A check is separate from an order fill. Repeating this command keeps the same event ID, `manual-entry-1`, and does not create a second buy. An intentional new fixture intent needs its own `--event` value and must remain within the signed limits.

Inspect the fixture and trigger a synthetic protective exit:

```sh
npm run member -- control '{"action":"inspect"}'
npm run member -- control '{"action":"advance","milliseconds":5000}'
npm run member -- control '{"action":"market","symbol":"AAPL","bid":97.5,"ask":97.6}'
npm run member -- control '{"action":"tick"}'
```

The final inspection includes the simulator orders, actual Gate entries, protection states and remaining synthetic positions. Changing the fixture price does not submit an order to an external broker.

State lives under `.gate-evaluation/` in the current working directory. It contains local credentials and synthetic data, with restrictive file permissions. Agent configuration is in `agent.json`; the separate operator `connection.json` contains the member-signing secret. Give the agent only its agent configuration. The same operating-system owner can read these files; this is not protection against a compromised host.

Stop the server with Ctrl-C. Restarting `npm start` reuses its SQLite state and simulator snapshot. Use `--state` with a different empty directory for another isolated fixture. No automatic reset deletes an existing evaluation.

## Connect an MCP client

Start the local server first. Use this stdio entry in an MCP client, replacing both absolute paths:

```json
{
  "mcpServers": {
    "galore-gate-evaluation": {
      "command": "node",
      "args": [
        "/absolute/path/galore-gate-evaluation/dist/evaluation/cli.js",
        "agent",
        "--state",
        "/absolute/path/galore-gate-evaluation/.gate-evaluation"
      ]
    }
  }
}
```

The bridge reads only `agent.json`. It forwards the same twelve-tool surface as HTTP, with agent authority. Member-only operations remain refused. `npm run example` prints the current fixture inputs without signing or submitting them.

## Run in Docker

```sh
docker build -t galore-gate-evaluation .
docker run -i --rm galore-gate-evaluation
```

The container starts the local server with practice accounts and the simulated broker, then serves the agent's MCP tools over stdio. State lives inside the container and is discarded when it stops.

## Hosted Galore

To use Galore with a real brokerage, connect your AI to `https://connect.trygalore.com/mcp` (listed in the official MCP registry as `com.trygalore/galore`). Setup: [trygalore.com/developers/mcp](https://trygalore.com/developers/mcp).

## Integration contract and evidence

- [Complete supported evaluation contract](INTEGRATION.md): transports, authentication, roles, tool inputs and outputs, units, lifecycle, retry semantics, errors and limits.
- [Machine-readable contract](contract/integration-contract.json), generated input schemas and published output-data schemas.
- [Runtime tools/list snapshot](contract/tools.json).
- [Reproducible scenario evidence](evidence/verification.json), with local fixture review tokens removed.
- [Component regression summary](evidence/regression-summary.json).

The contract covers this version's eleven Gate tools and one simulator-control tool. Legacy protection, broker connection, interpretation-review, scheduled-automation and copy-reconciliation APIs are outside this public evaluation surface. The underlying source is included for inspection; their existence in source does not add them to this contract.

## What this release establishes

You can run the real Gate locally, inspect its implementation, reproduce accepted and refused decisions, inspect the permission-to-order record, and verify the tested restart and exit paths through MCP. Source is derived from Gate runtime revision `15f10c5066fb381c0033246c81e200cf0c569ee7`, with an evaluation launcher, explicit surface selection and simulator snapshots.

## Limits and availability

All fills in this local evaluator are simulated; the hosted service at connect.trygalore.com trades with real money. This local evaluator does not certify Alpaca or other broker connectivity, production reliability, live-money readiness, regulatory compliance, an immutable external audit archive, or guaranteed stop execution. The simulator snapshot is a fixture, not an independent broker record or proof of arbitrary crash durability. Synthetic protection requires the service and valid data; a minimum price can leave an exit unfilled.

The live service needs a Galore account and a connected brokerage: add `https://connect.trygalore.com/mcp` to your AI and sign in. Galore does not choose investments or hold customer funds.

The upstream package's `UNLICENSED` designation is retained. This is not an open-source license grant. Contact Galore for production licensing and deployment terms.

[Current product](https://trygalore.com/about) | [Developer documentation](https://trygalore.com/developers) | [Contact](https://trygalore.com/contact)
