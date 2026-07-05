import "dotenv/config";
import http, { IncomingMessage, ServerResponse } from "http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { registerFilesystemTools } from "./tools/filesystem.js";
import { registerKnowledgeTools } from "./tools/knowledge.js";
import { registerPedTools } from "./tools/ped.js";
import { registerOqlTools } from "./tools/oql.js";
import { registerDomainTools } from "./tools/domain.js";
import { registerEnumTools } from "./tools/enums.js";
import { registerFlowTools } from "./tools/flows.js";
import { registerPageTools } from "./tools/pages.js";
import { registerNavigationTools } from "./tools/navigation.js";
import { registerSecurityTools } from "./tools/security.js";
import { registerRestTools } from "./tools/rest.js";
import { registerDeploymentTools } from "./tools/deployment.js";
import { STUDIO_PRO_MCP_URL } from "./mendix-client.js";

// NOTE: This server no longer touches Mendix cloud. Every tool delegates to the
// local Studio Pro MCP endpoint (see mendix-client.ts), which edits the project
// currently open in Studio Pro directly on disk.
//
// All tool suites now delegate to the local Studio Pro engine. Deep graph/tree edits
// (microflow bodies, page widget trees) are best assembled with the generic ped_* tools
// plus the authoring skills (read_skill) — that is how Studio Pro's own MCP does it.
// Navigation and user/module role management are not exposed by the local API and are
// handled in Studio Pro directly (their tools report this).
function buildServer(): McpServer {
  const server = new McpServer({ name: "mendix-studio-local", version: "3.0.0" });

  registerFilesystemTools(server);
  registerKnowledgeTools(server);
  registerPedTools(server);
  registerOqlTools(server);
  registerDomainTools(server);
  registerEnumTools(server);
  registerFlowTools(server);
  registerPageTools(server);
  registerNavigationTools(server);
  registerSecurityTools(server);
  registerRestTools(server);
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
      // fresh pair is built per request rather than reused.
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
    console.log(`Mendix MCP (local, via Studio Pro ${STUDIO_PRO_MCP_URL}) -> http://localhost:${PORT}/mcp`);
  });
