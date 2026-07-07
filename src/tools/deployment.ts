import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { execFile } from "child_process";
import { promisify } from "util";
import { callStudioProTool, ok, json, safe } from "../mendix-client.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Deployment / project tools (local).
//
// The Mendix project on disk is a Git repository, so commit / branch / revisions
// are reinterpreted as LOCAL git operations (pass the project's folder as project_path).
// Cloud operations (deploy to an environment, deploy status) and .mpk export / project
// settings are not available through the local API and report so.
// ---------------------------------------------------------------------------

/** Runs a git command in the given repo directory and returns stdout. */
async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 });
    return stdout.trim();
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new Error(`git ${args.join(" ")} failed: ${(e.stderr || e.message || "").trim()}`);
  }
}

export function registerDeploymentTools(server: McpServer) {
  server.registerTool(
    "project_commit",
    {
      description:
        "Commit the current changes of the local Mendix project (a Git repo) with a message. " +
        "Studio Pro writes .mpr changes to disk; this stages and commits them via local git.",
      inputSchema: {
        project_path: z.string().describe("Absolute path to the Mendix project folder (contains the .mpr)"),
        message: z.string(),
      },
    },
    safe(async ({ project_path, message }) => {
      await git(project_path, ["add", "-A"]);
      const out = await git(project_path, ["commit", "-m", message]);
      return ok(`Committed local project changes:\n${out}`);
    })
  );

  server.registerTool(
    "project_create_branch",
    {
      description: "Create (and check out) a new local git branch in the Mendix project.",
      inputSchema: {
        project_path: z.string(),
        branch_name: z.string(),
        from_branch: z.string().optional().describe("Base branch/ref; defaults to current HEAD"),
      },
    },
    safe(async ({ project_path, branch_name, from_branch }) => {
      const args = from_branch ? ["checkout", "-b", branch_name, from_branch] : ["checkout", "-b", branch_name];
      const out = await git(project_path, args);
      return ok(`Created and switched to branch "${branch_name}".\n${out}`);
    })
  );

  server.registerTool(
    "project_get_revisions",
    {
      description: "Get recent local git commit history of the Mendix project.",
      inputSchema: {
        project_path: z.string(),
        limit: z.number().int().positive().optional().default(20),
      },
    },
    safe(async ({ project_path, limit }) => {
      const out = await git(project_path, ["log", `-n${limit}`, "--pretty=format:%h|%an|%ad|%s", "--date=short"]);
      const commits = out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [hash, author, date, ...msg] = line.split("|");
          return { hash, author, date, message: msg.join("|") };
        });
      return json(commits);
    })
  );

  server.registerTool(
    "project_check_errors",
    {
      description:
        'Run Studio Pro\'s consistency checker over the given documents. Returns "No errors found." when clean.',
      inputSchema: {
        documents: z
          .array(z.object({ documentType: z.string(), documentName: z.string() }))
          .min(1),
      },
    },
    safe(async ({ documents }) => callStudioProTool("ped_check_errors", { documents }))
  );

  const cloudStub = (name: string, description: string, inputSchema: Record<string, z.ZodTypeAny>, msg: string) =>
    server.registerTool(name, { description, inputSchema }, safe(async () => ok(msg)));

  cloudStub(
    "project_deploy",
    "Deploy to a cloud environment. Not available in local mode (deployment targets the Mendix cloud).",
    { environment: z.string().optional(), version: z.string().optional() },
    "Cloud deployment is not available in local mode. Deploy from Studio Pro (Run/Publish) or the Mendix Developer Portal. To run the app locally, use Studio Pro's Run Locally."
  );
  cloudStub(
    "project_get_deploy_status",
    "Get a cloud deployment's status. Not available in local mode.",
    { deployment_id: z.string().optional() },
    "Cloud deployment status is not available in local mode."
  );
  cloudStub(
    "project_export_mpk",
    "Export the app as an .mpk. Not exposed by the local API — use Studio Pro (App > Export app package).",
    { output_path: z.string().optional() },
    "Exporting an .mpk is not exposed by Studio Pro's local API. Use Studio Pro > App > Export app package."
  );
  cloudStub(
    "project_get_settings",
    "Read project settings. Not exposed as a ped document by the local API.",
    {},
    "Project settings are not exposed by Studio Pro's local model API. View them in Studio Pro > Settings."
  );

  server.registerTool(
    "project_info",
    {
      description:
        "Report how this server reaches the model: it edits the project open in Studio Pro via its local engine. " +
        "Commit/branch/revisions run against the project's local git repo; deploy is done in Studio Pro / the portal.",
      inputSchema: {},
    },
    safe(async () =>
      ok(
        "This server edits the project open in Studio Pro through its local engine (no cloud). " +
          "project_commit/create_branch/get_revisions use the project's local git repo (pass project_path); " +
          "deploy/export/settings are done in Studio Pro."
      )
    )
  );
}
