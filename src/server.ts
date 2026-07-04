import "dotenv/config";
import http, { IncomingMessage, ServerResponse } from "http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { registerFilesystemTools } from "./tools/filesystem.js";
import { registerKnowledgeTools } from "./tools/knowledge.js";
import { registerPedTools } from "./tools/ped.js";
import { registerOqlTools } from "./tools/oql.js";
import { registerPageTools } from "./tools/pages.js";
import { registerFlowTools } from "./tools/flows.js";
import { registerDomainTools } from "./tools/domain.js";
import { registerSecurityTools } from "./tools/security.js";
import { registerNavigationTools } from "./tools/navigation.js";
import { registerRestTools } from "./tools/rest.js";
import { registerEnumTools } from "./tools/enums.js";
import { registerDeploymentTools } from "./tools/deployment.js";

function buildServer(): McpServer {
  const server = new McpServer({ name: "mendix-studio", version: "2.0.0" });

  registerFilesystemTools(server);
  registerKnowledgeTools(server);
  registerPedTools(server);
  registerOqlTools(server);
  registerPageTools(server);
  registerFlowTools(server);
  registerDomainTools(server);
  registerSecurityTools(server);
  registerNavigationTools(server);
  registerRestTools(server);
  registerEnumTools(server);
  registerDeploymentTools(server);

  return server;
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (!data) return resolve(undefined);
      try {
        resolve(JSON.parse(data));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const PORT = parseInt(process.env.PORT ?? "3001", 10);

http
  .createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. POST to /mcp." }));
      return;
    }
    try {
      const parsedBody = req.method === "POST" ? await readJsonBody(req) : undefined;
      // Stateless mode: a McpServer/Transport pair can only be connected once, so a
      // fresh pair is built per request rather than reused (reuse crashes on the
      // second call - the underlying Protocol throws on a second connect()).
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        })
      );
    }
  })
  .listen(PORT, () => {
    console.log(`Mendix MCP -> http://localhost:${PORT}/mcp`);
  });
