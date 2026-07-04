import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ok, safe } from "../mendix-client.js";

export function registerOqlTools(server: McpServer) {
  // No API key needed: builds the OQL string locally via templating.
  server.registerTool(
    "oql_generate",
    {
      description: "Generate a Mendix OQL query string from parameters",
      inputSchema: {
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.Customer"'),
        attributes: z.array(z.string()).optional().describe("Attribute names; omit for SELECT *"),
        where_clause: z.string().optional().describe('e.g. "[Active = true]"'),
        order_by: z.string().optional(),
        limit: z.number().optional(),
      },
    },
    safe(async ({ entity_path, attributes, where_clause, order_by, limit }) => {
      const attrs = attributes?.length ? attributes.join(", ") : "*";
      let oql = `SELECT ${attrs} FROM ${entity_path}`;
      if (where_clause) oql += ` WHERE ${where_clause}`;
      if (order_by) oql += ` ORDER BY ${order_by}`;
      if (limit) oql += ` LIMIT ${limit}`;
      return ok(oql);
    })
  );

  // Calls the live Mendix runtime OQL/OData endpoint. Requires MENDIX_RUNTIME_TOKEN.
  server.registerTool(
    "oql_read",
    {
      description: "Run an OQL query against a live Mendix runtime and return the results",
      inputSchema: {
        oql: z.string(),
        app_url: z.string().url().describe("Base URL of the running app, e.g. https://myapp.mendixcloud.com"),
        offset: z.number().optional().default(0),
        limit: z.number().optional().default(50),
      },
    },
    safe(async ({ oql, app_url, offset, limit }) => {
      const token = process.env.MENDIX_RUNTIME_TOKEN;
      if (!token) throw new Error("MENDIX_RUNTIME_TOKEN is not set in the environment");

      const endpoint = new URL("/rest/oql/v1/query", app_url);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ query: oql, offset, limit }),
      });
      if (!res.ok) throw new Error(`OQL request failed: ${res.status} ${await res.text()}`);
      const data = await res.json();
      return ok(JSON.stringify(data, null, 2));
    })
  );
}
