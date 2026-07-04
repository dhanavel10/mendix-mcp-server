import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as fs from "fs/promises";
import * as path from "path";
import { glob as globFn } from "glob";
import { json, ok, safe } from "../mendix-client.js";

export function registerFilesystemTools(server: McpServer) {
  server.registerTool(
    "glob",
    {
      description: "Find files matching a glob pattern",
      inputSchema: {
        pattern: z.string(),
        cwd: z.string().optional().default("."),
      },
    },
    safe(async ({ pattern, cwd }) => {
      const files = await globFn(pattern, { cwd, absolute: true });
      return json(files);
    })
  );

  server.registerTool(
    "read_file",
    {
      description: "Read a file's contents",
      inputSchema: {
        file_path: z.string(),
      },
    },
    safe(async ({ file_path }) => {
      const content = await fs.readFile(file_path, "utf-8");
      return ok(content);
    })
  );

  server.registerTool(
    "write_file",
    {
      description: "Write or overwrite a file",
      inputSchema: {
        file_path: z.string(),
        content: z.string(),
        create_dirs: z.boolean().optional().default(true),
      },
    },
    safe(async ({ file_path, content, create_dirs }) => {
      if (create_dirs) await fs.mkdir(path.dirname(file_path), { recursive: true });
      await fs.writeFile(file_path, content, "utf-8");
      return ok(`Written: ${file_path}`);
    })
  );

  server.registerTool(
    "read_skill",
    {
      description: "Read a skill/snippet from the skills library",
      inputSchema: {
        skill_name: z.string(),
        skills_dir: z.string().optional().default("./skills"),
      },
    },
    safe(async ({ skill_name, skills_dir }) => {
      const p = path.join(skills_dir, `${skill_name}.md`);
      const content = await fs.readFile(p, "utf-8");
      return ok(content);
    })
  );

  server.registerTool(
    "web_fetch",
    {
      description: "Fetch content from a URL",
      inputSchema: {
        url: z.string().url(),
        method: z.enum(["GET", "POST"]).optional().default("GET"),
        body: z.string().optional(),
        headers: z.record(z.string(), z.string()).optional(),
      },
    },
    safe(async ({ url, method, body, headers }) => {
      const res = await fetch(url, { method, body, headers });
      const text = await res.text();
      return ok(text);
    })
  );
}
