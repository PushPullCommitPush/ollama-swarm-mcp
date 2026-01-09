# Ollama Swarm MCP

MCP server that spins up multiple local Ollama nodes and distributes chat requests across them with round-robin load balancing. Failed nodes are automatically removed from the pool.

## Features

- **Multi-node swarm** — Spawn 1-12 Ollama instances on sequential ports
- **Round-robin load balancing** — Distributes requests across healthy nodes
- **Auto-failover** — Dead nodes are detected and removed automatically
- **Health probing** — Check node status on demand
- **Model management** — Pull models to one or all nodes
- **Graceful shutdown** — All spawned processes are cleaned up on exit

## Requirements

- Node.js 18+
- `ollama` CLI available on PATH
- Available ports for the swarm (default: 43100+)

## Installation

```bash
git clone https://github.com/PushPullCommitPush/ollama-swarm-mcp.git
cd ollama-swarm-mcp
npm install
```

## Usage

### Standalone

```bash
npm start
# or
node src/server.js
```

### Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "ollama-swarm": {
      "command": "node",
      "args": ["/path/to/ollama-swarm-mcp/src/server.js"]
    }
  }
}
```

### Cursor / Other MCP Clients

Configure your client to run `node /path/to/ollama-swarm-mcp/src/server.js` as an MCP server.

## Tools

| Tool | Description |
|------|-------------|
| `spawn_swarm` | Start N Ollama nodes (default: 3, max: 12) on sequential ports |
| `list_swarm` | List running nodes with optional health check |
| `chat` | Send chat to next healthy node (round-robin) |
| `pull_model` | Pull a model to one or all nodes |
| `teardown_swarm` | Stop all managed nodes |

### spawn_swarm

```json
{
  "count": 3,
  "basePort": 43100,
  "modelsDir": "/optional/custom/models/path"
}
```

### chat

```json
{
  "model": "llama3.2",
  "messages": [
    { "role": "user", "content": "Hello" }
  ],
  "options": {
    "temperature": 0.7
  }
}
```

### pull_model

```json
{
  "model": "llama3.2",
  "port": 43100
}
```

Omit `port` to pull to all nodes.

## How It Works

1. `spawn_swarm` starts N `ollama serve` processes, each on its own port
2. Each node shares your local models directory (or custom `modelsDir`)
3. `chat` sends requests round-robin across healthy nodes
4. If a node fails (connection refused, timeout), it's killed and removed
5. `teardown_swarm` or process exit cleans up all spawned nodes

## Notes

- Nodes share your default Ollama models directory unless overridden
- All nodes run on `127.0.0.1` (localhost only)
- Logs go to stderr to avoid interfering with MCP stdout
- 2-minute timeout for chat, 10-minute timeout for model pulls

## License

MIT
