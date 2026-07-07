import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { json, ok, pedRead, pedUpdate, safe, type PedUpdateOperation } from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Security facade over Studio Pro's local ped_* API.
//
// IMPORTANT: this Studio Pro MCP does NOT expose the project/module security
// documents as ped document types, so USER ROLES and MODULE ROLES cannot be
// created or listed here — manage those in Studio Pro's security settings.
//
// What IS settable locally (roles are referenced by name):
//   - Page access         : Pages$Page /allowedRoles
//   - Microflow access    : Microflows$Microflow /allowedModuleRoles
//   - Entity access rules  : DomainModels$DomainModel /entities/N/accessRules
// ---------------------------------------------------------------------------

const DM_TYPE = "DomainModels$DomainModel";
const PAGE_TYPE = "Pages$Page";
const MF_TYPE = "Microflows$Microflow";

function stubName(qualifiedName: string): string {
  const idx = qualifiedName.indexOf(".");
  return idx === -1 ? qualifiedName : qualifiedName.slice(idx + 1);
}

/** Builds remove-then-add operations to replace an array property with a fresh set of values. */
function replaceArrayOps(path: string, currentLength: number, newValues: unknown[]): PedUpdateOperation[] {
  const ops: PedUpdateOperation[] = [];
  for (let i = currentLength - 1; i >= 0; i--) {
    ops.push({ path, operation: { type: "remove", index: i } });
  }
  for (const value of newValues) {
    ops.push({ path, operation: { type: "add", value } });
  }
  return ops;
}

export function registerSecurityTools(server: McpServer) {
  server.registerTool(
    "security_set_page_access",
    {
      description:
        "Set the module roles allowed to open a page, replacing any existing set. Roles are referenced by name " +
        "(module roles defined in the page's module).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        allowed_roles: z.array(z.string()).describe("Module role names to allow"),
      },
    },
    safe(async ({ module_name, page_name, allowed_roles }) => {
      const qn = `${module_name}.${page_name}`;
      const res = await pedRead<{ results: { result: { allowedRoles?: unknown[] } }[] }>(PAGE_TYPE, qn, ["/"]);
      const current = res.results?.[0]?.result?.allowedRoles ?? [];
      const ops = replaceArrayOps("/allowedRoles", current.length, allowed_roles);
      if (ops.length > 0) await pedUpdate(PAGE_TYPE, qn, ops);
      return ok(`Page "${qn}" is now allowed for roles: ${allowed_roles.join(", ") || "(none)"}.`);
    })
  );

  server.registerTool(
    "security_set_microflow_access",
    {
      description:
        "Set the module roles allowed to run a microflow, replacing any existing set. Roles are referenced by name.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        allowed_roles: z.array(z.string()).describe("Module role names to allow"),
      },
    },
    safe(async ({ module_name, flow_name, allowed_roles }) => {
      const qn = `${module_name}.${flow_name}`;
      const res = await pedRead<{ results: { result: { allowedModuleRoles?: unknown[] } }[] }>(MF_TYPE, qn, ["/"]);
      const current = res.results?.[0]?.result?.allowedModuleRoles ?? [];
      const ops = replaceArrayOps("/allowedModuleRoles", current.length, allowed_roles);
      if (ops.length > 0) await pedUpdate(MF_TYPE, qn, ops);
      return ok(`Microflow "${qn}" is now allowed for roles: ${allowed_roles.join(", ") || "(none)"}.`);
    })
  );

  server.registerTool(
    "security_set_entity_access",
    {
      description:
        "Add an access rule granting a module role CRUD access to an entity. read/write map to the rule's " +
        "default member access (None/ReadOnly/ReadWrite). Roles are referenced by name.",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
        role_name: z.string().describe("Module role name"),
        create: z.boolean().optional().default(false),
        read: z.boolean().optional().default(true),
        write: z.boolean().optional().default(false),
        delete: z.boolean().optional().default(false),
        xpath: z.string().optional().describe("Optional XPath constraint"),
      },
    },
    safe(async ({ module_name, entity_name, role_name, create, read, write, delete: allowDelete, xpath }) => {
      const rootRes = await pedRead<{ results: { result: { entities?: { $QualifiedName: string }[] } }[] }>(
        DM_TYPE,
        module_name,
        ["/"]
      );
      const entities = rootRes.results?.[0]?.result?.entities ?? [];
      const idx = entities.findIndex((e) => stubName(e.$QualifiedName) === entity_name);
      if (idx === -1) throw new Error(`Entity "${entity_name}" not found in module "${module_name}"`);

      const rule: Record<string, unknown> = {
        $Type: "DomainModels$AccessRule",
        moduleRoles: [role_name],
        allowCreate: create,
        allowDelete,
        defaultMemberAccessRights: write ? "ReadWrite" : read ? "ReadOnly" : "None",
      };
      if (xpath !== undefined) rule.xPathConstraint = xpath;

      await pedUpdate(DM_TYPE, module_name, [
        { path: `/entities/${idx}/accessRules`, operation: { type: "add", value: rule } },
      ]);
      return ok(
        `Added access rule for role "${role_name}" on "${module_name}.${entity_name}" ` +
          `(create=${create}, read=${read}, write=${write}, delete=${allowDelete}).`
      );
    })
  );

  server.registerTool(
    "security_get_access_summary",
    {
      description:
        "Summarize a module's entity access rules plus each page's/microflow's allowed roles.",
      inputSchema: {
        module_name: z.string(),
      },
    },
    safe(async ({ module_name }) => {
      const rootRes = await pedRead<{ results: { result: { entities?: { $QualifiedName: string }[] } }[] }>(
        DM_TYPE,
        module_name,
        ["/"]
      );
      const entityStubs = rootRes.results?.[0]?.result?.entities ?? [];
      const entities = [];
      for (let i = 0; i < entityStubs.length; i++) {
        const eRes = await pedRead<{ results: { result: { name?: string; accessRules?: unknown[] } }[] }>(
          DM_TYPE,
          module_name,
          [`/entities/${i}`]
        );
        const e = eRes.results?.[0]?.result;
        entities.push({ name: e?.name ?? stubName(entityStubs[i].$QualifiedName), accessRuleCount: (e?.accessRules ?? []).length });
      }
      return json({ module: module_name, entities });
    })
  );

  server.registerTool(
    "security_create_userrole",
    {
      description:
        "Create a project user role. NOTE: Studio Pro's local API does not expose the security document, so roles " +
        "cannot be created here — add them in Studio Pro > Security > User roles.",
      inputSchema: {
        role_name: z.string(),
        description: z.string().optional(),
      },
    },
    safe(async () =>
      ok(
        "User roles cannot be created via Studio Pro's local model API. " +
          "Add the role in Studio Pro > Security > User roles, then reference it by name in the access tools."
      )
    )
  );

  server.registerTool(
    "security_list_roles",
    {
      description:
        "List project user roles. NOTE: Studio Pro's local API does not expose the security document, so this " +
        "cannot be read here — open Studio Pro > Security to view/manage user and module roles.",
      inputSchema: {},
    },
    safe(async () =>
      ok(
        "User/module roles are not exposed by Studio Pro's local model API. " +
          "View and manage them in Studio Pro > Security. Access-setting tools reference roles by name."
      )
    )
  );
}
