import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callStudioProTool, safe } from "../mendix-client.js";

/**
 * File / skill tools.
 *
 * These proxy Studio Pro's local file domain tools. Unlike the previous cloud
 * version (which touched the real OS filesystem), these operate on the *virtual*
 * file domains the open project exposes (e.g. /jsactions, /themes) — consistent
 * with editing the app model that is open in Studio Pro.
 */
export function registerFilesystemTools(server: McpServer) {
  server.registerTool(
    "glob",
    {
      description:
        "List files matching a glob pattern within the open project's file domains. " +
        "The pattern MUST start with a registered root path (e.g. '/themes/*.scss', '/jsactions/**/*.js').",
      inputSchema: {
        pattern: z.string(),
      },
    },
    safe(async ({ pattern }) => callStudioProTool("glob", { pattern }))
  );

  server.registerTool(
    "read_file",
    {
      description:
        "Read the content of a file at a virtual path in the open project (use glob to discover paths). " +
        "Optionally limit to a 1-based inclusive line range.",
      inputSchema: {
        path: z.string().describe("Full virtual path as returned by glob, e.g. '/themes/mytheme/main.scss'"),
        startLine: z.number().optional(),
        endLine: z.number().optional(),
      },
    },
    safe(async ({ path, startLine, endLine }) =>
      callStudioProTool("read_file", {
        path,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      })
    )
  );

  server.registerTool(
    "write_file",
    {
      description:
        "Create or update a file at a virtual path in the open project (only within writable file domains). " +
        "Omit `span` to replace the whole file, or give a 1-based line range to replace just that range.",
      inputSchema: {
        path: z.string(),
        newContent: z.string(),
        span: z
          .object({ startLine: z.number().optional(), endLine: z.number().optional() })
          .optional(),
      },
    },
    safe(async ({ path, newContent, span }) =>
      callStudioProTool("write_file", { path, newContent, ...(span ? { span } : {}) })
    )
  );

  server.registerTool(
    "read_skill",
    {
      description:
        "Load one or more Mendix authoring skills (domain-specific instructions) from the local engine. " +
        "Pass skillName only for the main content, or add resourcePath to load a referenced resource. " +
        'Example: read_skill({ skills: [{ skillName: "microflow-common" }] }).',
      inputSchema: {
        skills: z
          .array(z.object({ skillName: z.string(), resourcePath: z.string().optional() }))
          .min(1),
      },
    },
    safe(async ({ skills }) => callStudioProTool("read_skill", { skills }))
  );

  server.registerTool(
    "web_fetch",
    {
      description:
        "Fetch content from an HTTPS URL (HTML is converted to markdown). Intended for reading/analyzing " +
        "web content, not for calling APIs or submitting forms.",
      inputSchema: {
        url: z.string().url(),
        timeout: z.number().int().min(1).max(60).optional(),
      },
    },
    safe(async ({ url, timeout }) =>
      callStudioProTool("web_fetch", { url, ...(timeout !== undefined ? { timeout } : {}) })
    )
  );
}
