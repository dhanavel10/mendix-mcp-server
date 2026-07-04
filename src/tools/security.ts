import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pages, microflows, security, domainmodels } from "mendixmodelsdk";
import type { IModel } from "mendixmodelsdk";
import { commitWC, findDocument, findModule, getModel, getWorkingCopy, json, ok, safe } from "../mendix-client.js";

/** Returns the model's single project security document, loaded. There is exactly one per model. */
async function getProjectSecurity(model: IModel): Promise<security.ProjectSecurity> {
  const [projectSecurity] = model.allProjectSecurities();
  if (!projectSecurity) throw new Error("No project security document found in this model");
  return projectSecurity.load();
}

/** Returns a module's module security document, loaded. Every module always has exactly one. */
async function getModuleSecurity(model: IModel, moduleName: string): Promise<security.ModuleSecurity> {
  const module = findModule(model, moduleName);
  return (await module.moduleSecurity.load()) as security.ModuleSecurity;
}

/** Resolves a list of module role names to their ModuleRole instances, throwing if any name is unknown. */
function resolveModuleRoles(moduleSecurity: security.ModuleSecurity, roleNames: string[]): security.ModuleRole[] {
  return roleNames.map((name) => {
    const role = moduleSecurity.moduleRoles.find((r) => r.name === name);
    if (!role) {
      const available = moduleSecurity.moduleRoles.map((r) => r.name).join(", ") || "(none defined)";
      throw new Error(`Module role "${name}" not found in module "${moduleSecurity.containerAsModule.name}". Available: ${available}`);
    }
    return role;
  });
}

/** Loads a document that is expected to be a Page, throwing a descriptive error otherwise. */
async function loadPage(model: IModel, moduleName: string, pageName: string): Promise<pages.Page> {
  const doc = findDocument(model, moduleName, pageName);
  if (doc.structureTypeName !== pages.Page.structureTypeName) {
    throw new Error(`"${pageName}" in module "${moduleName}" is a ${doc.structureTypeName}, not a Page`);
  }
  return (await doc.load()) as unknown as pages.Page;
}

/** Loads a document that is expected to be a Microflow, throwing a descriptive error otherwise. */
async function loadMicroflow(model: IModel, moduleName: string, flowName: string): Promise<microflows.Microflow> {
  const doc = findDocument(model, moduleName, flowName);
  if (doc.structureTypeName !== microflows.Microflow.structureTypeName) {
    throw new Error(`"${flowName}" in module "${moduleName}" is a ${doc.structureTypeName}, not a Microflow`);
  }
  return (await doc.load()) as unknown as microflows.Microflow;
}

export function registerSecurityTools(server: McpServer) {
  server.registerTool(
    "security_create_userrole",
    {
      description: "Create a new project-level user role",
      inputSchema: {
        app_id: z.string(),
        role_name: z.string(),
        description: z.string().optional(),
      },
    },
    safe(async ({ app_id, role_name, description }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const projectSecurity = await getProjectSecurity(model);
      if (projectSecurity.userRoles.some((r) => r.name === role_name)) {
        throw new Error(`User role "${role_name}" already exists`);
      }
      const role = security.UserRole.createIn(projectSecurity);
      role.name = role_name;
      if (description) role.description = description;
      await commitWC(wc, model, `Create user role "${role_name}"`);
      return ok(`Created user role "${role_name}" (id: ${role.id})`);
    })
  );

  server.registerTool(
    "security_list_roles",
    {
      description: "List all project-level user roles",
      inputSchema: {
        app_id: z.string(),
      },
    },
    safe(async ({ app_id }) => {
      const model = await getModel(app_id);
      const projectSecurity = await getProjectSecurity(model);
      const roles = projectSecurity.userRoles.map((r) => ({ name: r.name, id: r.id }));
      return json(roles);
    })
  );

  server.registerTool(
    "security_set_page_access",
    {
      description: "Set the allowed module roles for a page, replacing any existing set",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        allowed_roles: z.array(z.string()).describe("Names of module roles (defined in this module's security) to allow"),
      },
    },
    safe(async ({ app_id, module_name, page_name, allowed_roles }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const moduleSecurity = await getModuleSecurity(model, module_name);
      const roles = resolveModuleRoles(moduleSecurity, allowed_roles);
      page.allowedRoles.replace(roles);
      await commitWC(wc, model, `Set allowed roles for page "${page_name}" in ${module_name}`);
      return ok(`Page "${page_name}" is now allowed for roles: ${allowed_roles.join(", ") || "(none)"}`);
    })
  );

  server.registerTool(
    "security_set_microflow_access",
    {
      description: "Set the allowed module roles for a microflow, replacing any existing set",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        allowed_roles: z.array(z.string()).describe("Names of module roles (defined in this module's security) to allow"),
      },
    },
    safe(async ({ app_id, module_name, flow_name, allowed_roles }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const microflow = await loadMicroflow(model, module_name, flow_name);
      const moduleSecurity = await getModuleSecurity(model, module_name);
      const roles = resolveModuleRoles(moduleSecurity, allowed_roles);
      microflow.allowedModuleRoles.replace(roles);
      await commitWC(wc, model, `Set allowed roles for microflow "${flow_name}" in ${module_name}`);
      return ok(`Microflow "${flow_name}" is now allowed for roles: ${allowed_roles.join(", ") || "(none)"}`);
    })
  );

  server.registerTool(
    "security_set_entity_access",
    {
      description:
        "Create or update an access rule granting a module role CRUD access to an entity. " +
        "If an access rule for that role already exists on the entity it is updated in place, otherwise a new one is created. " +
        "Read/write are applied as the rule's default member access (None/ReadOnly/ReadWrite) across all attributes and associations.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
        role_name: z.string().describe("Name of a module role (defined in this module's security)"),
        create: z.boolean(),
        read: z.boolean(),
        write: z.boolean(),
        delete: z.boolean(),
        xpath: z.string().optional().describe("Optional XPath constraint restricting which objects are accessible"),
      },
    },
    safe(async ({ app_id, module_name, entity_name, role_name, create, read, write, delete: allowDelete, xpath }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      const domainModel = await module.domainModel.load();
      const entity = domainModel.entities.find((e) => e.name === entity_name);
      if (!entity) throw new Error(`Entity "${entity_name}" not found in module "${module_name}"`);

      const moduleSecurity = await getModuleSecurity(model, module_name);
      const [role] = resolveModuleRoles(moduleSecurity, [role_name]);

      let rule = entity.accessRules.find((r) => r.moduleRoles.some((mr) => mr.name === role_name));
      let created = false;
      if (!rule) {
        rule = domainmodels.AccessRule.createInEntityUnderAccessRules(entity);
        rule.moduleRoles.push(role);
        created = true;
      }

      rule.allowCreate = create;
      rule.allowDelete = allowDelete;
      rule.defaultMemberAccessRights = write
        ? domainmodels.MemberAccessRights.ReadWrite
        : read
        ? domainmodels.MemberAccessRights.ReadOnly
        : domainmodels.MemberAccessRights.None;
      if (xpath !== undefined) rule.xPathConstraint = xpath;

      await commitWC(wc, model, `${created ? "Create" : "Update"} access rule for role "${role_name}" on entity "${entity_name}"`);
      return ok(
        `${created ? "Created" : "Updated"} access rule for role "${role_name}" on "${module_name}.${entity_name}" ` +
          `(create=${create}, read=${read}, write=${write}, delete=${allowDelete})`
      );
    })
  );

  server.registerTool(
    "security_get_access_summary",
    {
      description:
        "Get an aggregated security report for a module: which roles can access which entities (CRUD), " +
        "and which pages/microflows are allowed for which roles",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name }) => {
      const model = await getModel(app_id);
      const module = findModule(model, module_name);
      const domainModel = await module.domainModel.load();

      const entities = [];
      for (const entity of domainModel.entities) {
        const rules = [];
        for (const rule of entity.accessRules) {
          rules.push({
            roles: rule.moduleRolesQualifiedNames,
            create: rule.allowCreate,
            delete: rule.allowDelete,
            defaultMemberAccessRights: rule.defaultMemberAccessRights.toString(),
            xpathConstraint: rule.xPathConstraint || undefined,
          });
        }
        entities.push({ name: entity.name, accessRules: rules });
      }

      const pageSummaries = [];
      for (const doc of module.documents) {
        if (doc.structureTypeName !== pages.Page.structureTypeName) continue;
        const page = (await doc.load()) as unknown as pages.Page;
        pageSummaries.push({ name: page.name, allowedRoles: page.allowedRolesQualifiedNames });
      }

      const microflowSummaries = [];
      for (const doc of module.documents) {
        if (doc.structureTypeName !== microflows.Microflow.structureTypeName) continue;
        const mf = (await doc.load()) as unknown as microflows.Microflow;
        microflowSummaries.push({ name: mf.name, allowedRoles: mf.allowedModuleRolesQualifiedNames });
      }

      return json({
        module: module_name,
        entities,
        pages: pageSummaries,
        microflows: microflowSummaries,
      });
    })
  );
}
