import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ok, safe } from "../mendix-client.js";

export function registerKnowledgeTools(server: McpServer) {
  server.registerTool(
    "search_mendix_knowledge_base",
    {
      description: "Search Mendix documentation and knowledge base (docs.mendix.com)",
      inputSchema: {
        query: z.string(),
        max_results: z.number().optional().default(5),
      },
    },
    safe(async ({ query, max_results }) => {
      const url = `https://docs.mendix.com/search/?q=${encodeURIComponent(query)}&limit=${max_results}`;
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      const text = await res.text();
      return ok(text);
    })
  );
}
