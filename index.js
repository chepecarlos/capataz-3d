// CapaTaz 3D: MCP server (Streamable HTTP, stateless) on PORT (3010), without authentication:
// publish it on 127.0.0.1 or the local network only.
const express = require("express");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { ListToolsRequestSchema, CallToolRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { tools, INSTRUCTIONS } = require("./src/tools.js");
const { version } = require("./package.json");

const byName = new Map(tools.map((t) => [t.name, t]));

function createMcpServer() {
  const server = new Server(
    { name: "capataz-3d", title: "CapaTaz 3D", version },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ handler, ...t }) => t),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = byName.get(req.params.name);
    if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }] };
    try {
      const result = await tool.handler(req.params.arguments || {});
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      console.error(`Error in ${tool.name}:`, e.message);
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  });
  return server;
}

async function handleMcp(req, res) {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("Error in /mcp:", e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
}

function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.all("/mcp", express.json({ limit: "4mb" }), handleMcp);
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use((_req, res) => res.status(404).end());
  return app;
}

if (require.main === module) {
  const port = process.env.PORT || 3010;
  createApp().listen(port, () => console.error(`CapaTaz 3D MCP on port ${port}`));
}

module.exports = { createMcpServer, createApp };
