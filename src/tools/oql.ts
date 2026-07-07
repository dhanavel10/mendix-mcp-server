import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callStudioProTool, safe } from "../mendix-client.js";

/**
 * OQL / view-entity tools, proxied to the local Studio Pro engine.
 *
 * These adopt Studio Pro's semantics: oql_generate produces an OQL query for a
 * module + natural-language intent (optionally writing it into a
 * ViewEntitySourceDocument), and oql_read reads the OQL back out of one.
 */
export function registerOqlTools(server: McpServer) {
  server.registerTool(
    "oql_generate",
    {
      description:
        "Generate an OQL query for a module and natural-language intent. Use whenever the user asks to write, " +
        "generate, or fix an OQL query for a view entity. When documentName is given, the result is written " +
        "into that ViewEntitySourceDocument; otherwise it is returned as text.",
      inputSchema: {
        moduleName: z.string().describe('Module whose domain model to use, e.g. "MyModule"'),
        userIntent: z.string().describe("Natural-language description of the desired OQL query"),
        currentOql: z.string().optional().describe("Existing OQL to refine or extend"),
        documentName: z
          .string()
          .optional()
          .describe('Fully-qualified ViewEntitySourceDocument to write the OQL into, e.g. "MyModule.MyEntityView"'),
      },
    },
    safe(async ({ moduleName, userIntent, currentOql, documentName }) =>
      callStudioProTool("oql_generate", {
        moduleName,
        userIntent,
        ...(currentOql !== undefined ? { currentOql } : {}),
        ...(documentName !== undefined ? { documentName } : {}),
      })
    )
  );

  server.registerTool(
    "oql_read",
    {
      description:
        "Read the current OQL query from a ViewEntitySourceDocument. Use to retrieve existing OQL before refining it.",
      inputSchema: {
        documentName: z.string().describe('Fully-qualified ViewEntitySourceDocument, e.g. "MyModule.MyView"'),
      },
    },
    safe(async ({ documentName }) => callStudioProTool("oql_read", { documentName }))
  );
}
