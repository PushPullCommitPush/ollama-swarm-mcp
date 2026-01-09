import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "child_process";
import { z } from "zod";

const server = new McpServer({
  name: "ollama-swarm-mcp",
  version: "0.2.0",
});

const nodes = new Map(); // port -> { id, port, pid, startedAt, proc }
let rrCounter = 0;

// Graceful shutdown handler
function setupShutdownHandlers() {
  const shutdown = () => {
    console.error("Shutting down swarm...");
    killAll();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", killAll);
}

function nodeInfo(record) {
  return {
    id: record.id,
    port: record.port,
    pid: record.pid,
    startedAt: record.startedAt,
  };
}

async function waitForNode(port, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/tags`, {
        method: "GET",
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function startNode(port, modelsDir) {
  if (nodes.has(port)) {
    throw new Error(`Port ${port} is already in use by this swarm`);
  }

  const env = {
    ...process.env,
    OLLAMA_HOST: `127.0.0.1:${port}`,
  };
  if (modelsDir) env.OLLAMA_MODELS = modelsDir;

  const proc = spawn("ollama", ["serve"], {
    env,
    stdio: "ignore",
    detached: false,
  });

  const record = {
    id: `node-${port}`,
    port,
    pid: proc.pid ?? null,
    startedAt: new Date().toISOString(),
    proc,
  };

  proc.on("exit", (code, signal) => {
    nodes.delete(port);
    console.error(`ollama node ${port} exited (${signal ?? code ?? "unknown"})`);
  });

  proc.on("error", (err) => {
    nodes.delete(port);
    console.error(`Failed to start node ${port}:`, err);
  });

  nodes.set(port, record);
  
  // Wait for node to be ready
  const ready = await waitForNode(port);
  if (!ready) {
    console.error(`Node ${port} failed to become ready, removing`);
    try { proc.kill(); } catch {}
    nodes.delete(port);
    return null;
  }
  
  return record;
}

function killAll() {
  for (const record of nodes.values()) {
    try {
      record.proc.kill("SIGTERM");
    } catch (err) {
      console.error(`Failed to kill node ${record.port}:`, err);
    }
  }
  nodes.clear();
}

async function probe(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/tags`, {
      method: "GET",
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

server.registerTool(
  "spawn_swarm",
  {
    description: "Start N Ollama nodes on sequential ports. Waits for each node to be ready before returning.",
    inputSchema: z.object({
      count: z.number().int().min(1).max(12).default(3),
      basePort: z.number().int().min(1025).max(65000).default(43100),
      modelsDir: z.string().trim().optional(),
    }),
  },
  async ({ count, basePort, modelsDir }) => {
    const spawned = [];
    const failed = [];
    
    for (let i = 0; i < count; i++) {
      const port = basePort + i;
      const record = await startNode(port, modelsDir);
      if (record) {
        spawned.push(nodeInfo(record));
      } else {
        failed.push(port);
      }
    }
    
    const msg = `Spawned ${spawned.length}/${count} node(s) starting at port ${basePort}`;
    const failMsg = failed.length ? `. Failed: ${failed.join(", ")}` : "";
    
    return {
      content: [{ type: "text", text: msg + failMsg }],
      data: { spawned, failed },
    };
  }
);

server.registerTool(
  "list_swarm",
  {
    description: "List running nodes with optional health probe.",
    inputSchema: z.object({ includeHealth: z.boolean().default(false) }),
  },
  async ({ includeHealth }) => {
    const entries = [];
    for (const record of nodes.values()) {
      const base = nodeInfo(record);
      if (includeHealth) {
        base.healthy = await probe(record.port);
      }
      entries.push(base);
    }
    return {
      content: [
        {
          type: "text",
          text: entries.length
            ? `Nodes: ${entries.map((n) => `${n.id}@${n.port}${n.healthy !== undefined ? (n.healthy ? " ✓" : " ✗") : ""}`).join(", ")}`
            : "No nodes running",
        },
      ],
      data: entries,
    };
  }
);

server.registerTool(
  "chat",
  {
    description: "Send a chat to the next healthy node (round-robin). Automatically removes failed nodes.",
    inputSchema: z.object({
      model: z.string(),
      messages: z.array(
        z.object({
          role: z.enum(["system", "user", "assistant"]),
          content: z.string(),
        })
      ),
      options: z
        .object({
          temperature: z.number().min(0).max(2).optional(),
          num_predict: z.number().int().optional(),
        })
        .optional(),
    }),
  },
  async ({ model, messages, options }) => {
    const available = [...nodes.values()];
    if (!available.length) {
      throw new Error("No nodes running. Use spawn_swarm first.");
    }

    let lastError = null;
    for (let attempt = 0; attempt < available.length; attempt++) {
      const idx = rrCounter++ % available.length;
      const node = available[idx];
      
      // Skip if node was removed during iteration
      if (!nodes.has(node.port)) continue;
      
      try {
        const res = await fetch(`http://127.0.0.1:${node.port}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages, stream: false, options }),
          signal: AbortSignal.timeout(120000), // 2 min timeout
        });

        if (!res.ok) {
          const body = await res.text();
          throw new Error(`Node ${node.port} returned ${res.status}: ${body}`);
        }

        const json = await res.json();
        return {
          content: [{ type: "text", text: json.message?.content ?? "" }],
          data: { ...json, node: node.port },
        };
      } catch (err) {
        lastError = err;
        console.error(`Node ${node.port} failed:`, err.message || err);
        
        // Only kill if it's a connection error, not a model error
        if (err.code === "ECONNREFUSED" || err.name === "AbortError") {
          try { node.proc.kill(); } catch {}
          nodes.delete(node.port);
          console.error(`Removed dead node ${node.port} from pool`);
        }
      }
    }

    throw lastError ?? new Error("All nodes failed");
  }
);

server.registerTool(
  "pull_model",
  {
    description: "Pull a model to a specific node or all nodes.",
    inputSchema: z.object({
      model: z.string(),
      port: z.number().int().optional(),
    }),
  },
  async ({ model, port }) => {
    const targets = port ? [nodes.get(port)].filter(Boolean) : [...nodes.values()];
    
    if (!targets.length) {
      throw new Error(port ? `Node ${port} not found` : "No nodes running");
    }
    
    const results = [];
    for (const node of targets) {
      try {
        const res = await fetch(`http://127.0.0.1:${node.port}/api/pull`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: model, stream: false }),
          signal: AbortSignal.timeout(600000), // 10 min for large models
        });
        
        if (res.ok) {
          results.push({ port: node.port, status: "ok" });
        } else {
          const body = await res.text();
          results.push({ port: node.port, status: "error", error: body });
        }
      } catch (err) {
        results.push({ port: node.port, status: "error", error: err.message });
      }
    }
    
    const ok = results.filter((r) => r.status === "ok").length;
    return {
      content: [{ type: "text", text: `Pulled ${model} to ${ok}/${targets.length} node(s)` }],
      data: results,
    };
  }
);

server.registerTool(
  "teardown_swarm",
  { 
    description: "Stop and clear all managed nodes.",
    inputSchema: z.object({}),
  },
  async () => {
    const count = nodes.size;
    killAll();
    return { content: [{ type: "text", text: `Stopped ${count} node(s)` }] };
  }
);

setupShutdownHandlers();

const transport = new StdioServerTransport();
await server.connect(transport);
