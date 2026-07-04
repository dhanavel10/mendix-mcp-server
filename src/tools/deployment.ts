import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getModel, getWorkingCopy, commitWC, json, ok, safe, mendix } from "../mendix-client.js";

function deployHeaders() {
  const username = process.env.MENDIX_USERNAME;
  const apiKey = process.env.MENDIX_API_KEY;
  if (!username || !apiKey) {
    throw new Error("MENDIX_USERNAME and MENDIX_API_KEY must be set in the environment for deploy operations");
  }
  return {
    "Mendix-Username": username,
    "Mendix-ApiKey": apiKey,
    "Content-Type": "application/json",
  };
}

export function registerDeploymentTools(server: McpServer) {
  server.registerTool(
    "project_commit",
    {
      description: "Open a working copy and immediately commit it (no changes) with a message - useful to checkpoint history",
      inputSchema: {
        app_id: z.string(),
        message: z.string(),
        branch: z.string().optional().default("main"),
      },
    },
    safe(async ({ app_id, message, branch }) => {
      const wc = await getWorkingCopy(app_id, branch);
      const model = await wc.openModel();
      await commitWC(wc, model, message, branch);
      return ok(`Committed to "${branch}": ${message}`);
    })
  );

  server.registerTool(
    "project_create_branch",
    {
      description:
        "Create a new branch from an existing one. Implemented by opening a working copy on the " +
        "source branch and committing it to the new branch name (the Model SDK has no direct create-branch call).",
      inputSchema: {
        app_id: z.string(),
        branch_name: z.string(),
        from_branch: z.string().optional().default("main"),
      },
    },
    safe(async ({ app_id, branch_name, from_branch }) => {
      const app = mendix.getApp(app_id);
      const wc = await app.createTemporaryWorkingCopy(from_branch);
      const model = await wc.openModel();
      await model.flushChanges();
      await wc.commitToRepository(branch_name, {
        commitMessage: `Create branch "${branch_name}" from "${from_branch}"`,
        force: true,
      });
      return ok(`Created branch "${branch_name}" from "${from_branch}"`);
    })
  );

  server.registerTool(
    "project_get_revisions",
    {
      description: "Get the commit history of a branch via the Team Server API",
      inputSchema: {
        app_id: z.string(),
        branch: z.string().optional().default("main"),
        limit: z.number().optional().default(20),
      },
    },
    safe(async ({ app_id, branch, limit }) => {
      const repo = mendix.getApp(app_id).getRepository();
      const commits = await repo.getBranchCommits(branch, { limit });
      return json(commits.items);
    })
  );

  server.registerTool(
    "project_deploy",
    {
      description: "Deploy the Mendix app to a cloud environment via the Deploy API",
      inputSchema: {
        app_id: z.string(),
        environment: z.enum(["Sandbox", "Test", "Acceptance", "Production"]).optional().default("Sandbox"),
        version: z.string().optional(),
      },
    },
    safe(async ({ app_id, environment, version }) => {
      const res = await fetch(`https://deploy.mendix.com/api/v2/apps/${app_id}/deployments/`, {
        method: "POST",
        headers: deployHeaders(),
        body: JSON.stringify({ environment_mode: environment, ...(version ? { version } : {}) }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(`Deploy request failed: ${res.status} ${JSON.stringify(body)}`);
      return json(body);
    })
  );

  server.registerTool(
    "project_get_deploy_status",
    {
      description: "Get the status of a deployment started via project_deploy",
      inputSchema: {
        app_id: z.string(),
        deployment_id: z.string(),
      },
    },
    safe(async ({ app_id, deployment_id }) => {
      const res = await fetch(`https://deploy.mendix.com/api/v2/apps/${app_id}/deployments/${deployment_id}`, {
        headers: deployHeaders(),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(`Status request failed: ${res.status} ${JSON.stringify(body)}`);
      return json(body);
    })
  );

  server.registerTool(
    "project_export_mpk",
    {
      description: "Export the app model as an .mpk file to a local path",
      inputSchema: {
        app_id: z.string(),
        output_path: z.string(),
      },
    },
    safe(async ({ app_id, output_path }) => {
      const model = await getModel(app_id);
      await model.exportMpk(output_path);
      return ok(`Exported .mpk to ${output_path}`);
    })
  );

  server.registerTool(
    "project_get_settings",
    {
      description: "Get the app's project settings document",
      inputSchema: {
        app_id: z.string(),
      },
    },
    safe(async ({ app_id }) => {
      const model = await getModel(app_id);
      const [settings] = model.allProjectSettings();
      if (!settings) throw new Error("No project settings document found");
      const loaded = await settings.load();
      return json(loaded.toJSON());
    })
  );
}
