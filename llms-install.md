# Installing Galore Gate (evaluation) for an AI coding agent

This server runs the Galore Gate locally with practice accounts and a simulated broker. It needs no API keys and never contacts a real brokerage.

## Requirements

- Docker

## Steps

1. Clone and build the image:

   ```sh
   git clone https://github.com/mehek-builds/galore-gate-evaluation
   cd galore-gate-evaluation
   docker build -t galore-gate-evaluation .
   ```

2. Add this entry to the MCP settings file:

   ```json
   {
     "mcpServers": {
       "galore-gate-evaluation": {
         "command": "docker",
         "args": ["run", "-i", "--rm", "galore-gate-evaluation"]
       }
     }
   }
   ```

3. Restart the MCP connection. The server exposes 12 tools, including `gate_status`, `draft_order_mandate`, `preview_checked_order`, `submit_checked_order` and `halt_entries`.

## Check it works

Call `gate_status`. On a fresh start it returns empty `mandates`, `entries` and `incidents`, plus the draft rate limits. Rules are drafted by the agent and signed by the member; the agent cannot sign or widen them.

State lives inside the container and is discarded when it stops. To run without Docker, see "Connect an MCP client" in README.md.

## Real brokerages

For Alpaca, Robinhood, Interactive Brokers or Kalshi, use the hosted server instead: `https://connect.trygalore.com/mcp` (setup: https://trygalore.com/developers/mcp).
