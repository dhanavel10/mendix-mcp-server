import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callStudioProTool, safe } from "../mendix-client.js";

export function registerKnowledgeTools(server: McpServer) {
  server.registerTool(
    "search_mendix_knowledge_base",
    {
      description:
        "Search the Mendix knowledge base and official documentation for contextually relevant information. " +
        "Use when the user asks about Mendix features, best practices, technical details, or troubleshooting.",
      inputSchema: {
        query: z.string().describe("The specific question, keyword, or Mendix topic to search for"),
      },
    },
    safe(async ({ query }) => callStudioProTool("search_mendix_knowledge_base", { query }))
  );
}
