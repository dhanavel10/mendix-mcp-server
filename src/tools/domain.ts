import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  json,
  ok,
  pedCheckErrors,
  pedCreate,
  pedRead,
  pedUpdate,
  safe,
  splitQualifiedName,
  type PedUpdateOperation,
} from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Domain model facade over Studio Pro's local ped_* API.
//
// Two shapes are in play (see the Maia schemas):
//   - CREATE (ped_create_document) uses a *simplified* $constructor schema:
//       Entity attributes are inline { name, type, enumerationName? } objects.
//   - UPDATE (ped_update_document) adds *full* elements with a $Type, e.g.
//       DomainModels$Attribute { type: {$Type: ...}, value: {$Type: StoredValue} }.
//
// A domain model is addressed by its MODULE NAME only (never "Module.DomainModel").
// ---------------------------------------------------------------------------

const DM_TYPE = "DomainModels$DomainModel";

const ATTR_TYPES = [
  "String",
  "Integer",
  "Long",
  "Decimal",
  "Boolean",
  "DateTime",
  "Enumeration",
  "AutoNumber",
  "Binary",
  "HashedString",
] as const;
type AttrType = (typeof ATTR_TYPES)[number];

const DELETE_BEHAVIORS = [
  "DeleteMeAndReferences",
  "DeleteMeButKeepReferences",
  "DeleteMeIfNoReferences",
] as const;

interface Stub {
  $Type: string;
  $QualifiedName: string;
}
interface DomainModelRoot {
  entities: Stub[];
  associations: Stub[];
}

/** Extracts the simple (unqualified) name from a "$QualifiedName" like "Module.Entity". */
function stubName(qualifiedName: string): string {
  const idx = qualifiedName.indexOf(".");
  return idx === -1 ? qualifiedName : qualifiedName.slice(idx + 1);
}

/** Reads the domain model root of a module and returns its entity/association stub lists. */
async function readDomainModel(moduleName: string): Promise<DomainModelRoot> {
  const res = await pedRead<{ results: { path: string; result: DomainModelRoot }[] }>(DM_TYPE, moduleName, ["/"]);
  const root = res.results?.[0]?.result;
  if (!root) throw new Error(`Could not read domain model for module "${moduleName}"`);
  return root;
}

/** Returns the index of an entity within the module's domain model, throwing if absent. */
async function entityIndex(moduleName: string, entityName: string): Promise<number> {
  const root = await readDomainModel(moduleName);
  const idx = (root.entities ?? []).findIndex((e) => stubName(e.$QualifiedName) === entityName);
  if (idx === -1) throw new Error(`Entity "${entityName}" not found in module "${moduleName}"`);
  return idx;
}

/** Resolves a "Module.Entity" qualified name to a $id(/entities/N) reference within that module's domain model. */
async function entityIdRef(qualifiedName: string, expectedModule: string): Promise<string> {
  const { moduleName, name } = splitQualifiedName(qualifiedName);
  if (moduleName !== expectedModule) {
    throw new Error(
      `Cross-module associations (parent/child in "${moduleName}" vs document module "${expectedModule}") ` +
        "are not supported by this facade; create the association in Studio Pro or via ped_update_document."
    );
  }
  const idx = await entityIndex(moduleName, name);
  return `$id(/entities/${idx})`;
}

/**
 * Builds the SIMPLIFIED attribute object the engine expects when adding to an
 * entity's /attributes array: { name, type: "<TypeName>", enumerationName? }.
 * (The engine expands the concrete AttributeType/StoredValue internally; the full
 * $Type element form is rejected here.)
 */
function buildAttributeValue(
  attrName: string,
  attrType: AttrType,
  opts: { enumQualifiedName?: string }
): Record<string, unknown> {
  const value: Record<string, unknown> = { name: attrName, type: attrType };
  if (attrType === "Enumeration") {
    if (!opts.enumQualifiedName) throw new Error('attr_type "Enumeration" requires enum_qualified_name');
    value.enumerationName = opts.enumQualifiedName;
  }
  return value;
}

/** Returns the index of a named attribute within an entity, throwing if absent. */
async function attributeIndex(moduleName: string, entityIdx: number, attrName: string): Promise<number> {
  const res = await pedRead<{ results: { result: { attributes?: { $QualifiedName: string }[] } }[] }>(
    DM_TYPE,
    moduleName,
    [`/entities/${entityIdx}`]
  );
  const stubs = res.results?.[0]?.result?.attributes ?? [];
  // Attribute qualified names have three parts (Module.Entity.Attr) — match the LAST segment.
  const idx = stubs.findIndex((a) => a.$QualifiedName.split(".").pop() === attrName);
  if (idx === -1) throw new Error(`Attribute "${attrName}" not found on entity index ${entityIdx}`);
  return idx;
}

/** Returns the index of a named association within a module's domain model, throwing if absent. */
async function associationIndex(moduleName: string, assocName: string): Promise<number> {
  const root = await readDomainModel(moduleName);
  const idx = (root.associations ?? []).findIndex((a) => stubName(a.$QualifiedName) === assocName);
  if (idx === -1) throw new Error(`Association "${assocName}" not found in module "${moduleName}"`);
  return idx;
}

/** Runs the consistency checker for a module's domain model and appends the result to a message. */
async function withCheck(moduleName: string, message: string): Promise<string> {
  const check = await pedCheckErrors([{ documentType: DM_TYPE, documentName: moduleName }]);
  const checkText = typeof check === "string" ? check : JSON.stringify(check);
  return `${message}\nConsistency check: ${checkText}`;
}

export function registerDomainTools(server: McpServer) {
  server.registerTool(
    "entity_create",
    {
      description:
        "Create a new entity in a module's domain model (in the project open in Studio Pro). " +
        "Optionally give a parent entity to extend (generalization) and an initial set of attributes.",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
        generalization: z
          .string()
          .optional()
          .describe('Qualified name of a parent entity to extend, e.g. "MyModule.BaseEntity" or "System.User"'),
        attributes: z
          .array(
            z.object({
              name: z.string(),
              type: z.enum(ATTR_TYPES).optional().default("String"),
              enum_qualified_name: z.string().optional().describe('Required when type is "Enumeration"'),
            })
          )
          .optional()
          .describe("Optional initial attributes to create with the entity"),
      },
    },
    safe(async ({ module_name, entity_name, generalization, attributes }) => {
      const root = await readDomainModel(module_name);
      if ((root.entities ?? []).some((e) => stubName(e.$QualifiedName) === entity_name)) {
        throw new Error(`Entity "${entity_name}" already exists in module "${module_name}"`);
      }
      const idx = (root.entities ?? []).length;
      const entityElement: Record<string, unknown> = {
        $Type: "DomainModels$Entity",
        name: entity_name,
        location: { x: 100 + (idx % 5) * 220, y: 100 + Math.floor(idx / 5) * 120 },
      };
      if (generalization) entityElement.generalization = generalization;
      if (attributes?.length) {
        entityElement.attributes = attributes.map((a) => ({
          name: a.name,
          type: a.type ?? "String",
          ...(a.enum_qualified_name ? { enumerationName: a.enum_qualified_name } : {}),
        }));
      }
      const op: PedUpdateOperation = { path: "/entities", operation: { type: "add", value: entityElement } };
      await pedUpdate(DM_TYPE, module_name, [op]);
      return ok(await withCheck(module_name, `Created entity "${module_name}.${entity_name}".`));
    })
  );

  server.registerTool(
    "entity_add_attribute",
    {
      description: "Add an attribute (with optional default value and String length) to an existing entity",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
        attr_name: z.string(),
        attr_type: z.enum(ATTR_TYPES),
        enum_qualified_name: z.string().optional().describe('Required when attr_type is "Enumeration"'),
      },
    },
    safe(async ({ module_name, entity_name, attr_name, attr_type, enum_qualified_name }) => {
      const idx = await entityIndex(module_name, entity_name);
      const attrValue = buildAttributeValue(attr_name, attr_type, { enumQualifiedName: enum_qualified_name });
      const op: PedUpdateOperation = {
        path: `/entities/${idx}/attributes`,
        operation: { type: "add", value: attrValue },
      };
      await pedUpdate(DM_TYPE, module_name, [op]);
      return ok(await withCheck(module_name, `Added attribute "${attr_name}" (${attr_type}) to "${module_name}.${entity_name}".`));
    })
  );

  server.registerTool(
    "entity_update_attribute",
    {
      description:
        "Apply scalar property updates to an existing attribute (e.g. rename via {\"name\":\"NewName\"}, or " +
        "documentation). Note: changing the attribute's data TYPE is not supported here — delete and re-add it.",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
        attr_name: z.string(),
        updates: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ module_name, entity_name, attr_name, updates }) => {
      const eIdx = await entityIndex(module_name, entity_name);
      const aIdx = await attributeIndex(module_name, eIdx, attr_name);
      const ops: PedUpdateOperation[] = Object.entries(updates).map(([key, value]) => ({
        path: `/entities/${eIdx}/attributes/${aIdx}/${key}`,
        operation: { type: "set", value },
      }));
      if (ops.length === 0) throw new Error("No updates provided");
      await pedUpdate(DM_TYPE, module_name, ops);
      return ok(await withCheck(module_name, `Updated attribute "${attr_name}" on "${module_name}.${entity_name}".`));
    })
  );

  server.registerTool(
    "entity_delete_attribute",
    {
      description: "Delete an attribute from an entity",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
        attr_name: z.string(),
      },
    },
    safe(async ({ module_name, entity_name, attr_name }) => {
      const eIdx = await entityIndex(module_name, entity_name);
      const aIdx = await attributeIndex(module_name, eIdx, attr_name);
      await pedUpdate(DM_TYPE, module_name, [
        { path: `/entities/${eIdx}/attributes`, operation: { type: "remove", index: aIdx } },
      ]);
      return ok(`Deleted attribute "${attr_name}" from "${module_name}.${entity_name}".`);
    })
  );

  server.registerTool(
    "entity_set_access_rules",
    {
      description:
        "Add an access rule granting a module role CRUD access to an entity. read/write map to the rule's default " +
        "member access (None/ReadOnly/ReadWrite). Roles are referenced by name.",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
        role_name: z.string().describe("Module role name"),
        create: z.boolean().optional().default(false),
        read: z.boolean().optional().default(true),
        write: z.boolean().optional().default(false),
        delete: z.boolean().optional().default(false),
        xpath: z.string().optional(),
      },
    },
    safe(async ({ module_name, entity_name, role_name, create, read, write, delete: allowDelete, xpath }) => {
      const idx = await entityIndex(module_name, entity_name);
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
        await withCheck(
          module_name,
          `Added access rule for role "${role_name}" on "${module_name}.${entity_name}" ` +
            `(create=${create}, read=${read}, write=${write}, delete=${allowDelete}).`
        )
      );
    })
  );

  server.registerTool(
    "entity_copy",
    {
      description:
        "Copy an entity within the same module: creates a new entity with the same attributes (name + type, " +
        "including enumeration references). Access rules, validation rules and generalization are NOT copied.",
      inputSchema: {
        module_name: z.string(),
        source_entity: z.string(),
        new_entity_name: z.string(),
      },
    },
    safe(async ({ module_name, source_entity, new_entity_name }) => {
      const root = await readDomainModel(module_name);
      if ((root.entities ?? []).some((e) => stubName(e.$QualifiedName) === new_entity_name)) {
        throw new Error(`Entity "${new_entity_name}" already exists in module "${module_name}"`);
      }
      const srcIdx = await entityIndex(module_name, source_entity);
      const srcRes = await pedRead<{ results: { result: { attributes?: { $QualifiedName: string }[] } }[] }>(
        DM_TYPE,
        module_name,
        [`/entities/${srcIdx}`]
      );
      const stubs = srcRes.results?.[0]?.result?.attributes ?? [];
      const attributes: Record<string, unknown>[] = [];
      for (let i = 0; i < stubs.length; i++) {
        const aRes = await pedRead<{ results: { result: { name: string; type?: { $Type: string; enumeration?: string } } }[] }>(
          DM_TYPE,
          module_name,
          [`/entities/${srcIdx}/attributes/${i}`]
        );
        const a = aRes.results?.[0]?.result;
        const friendly = (a?.type?.$Type ?? "").replace(/^DomainModels\$/, "").replace(/AttributeType$/, "");
        const attr: Record<string, unknown> = { name: a?.name, type: friendly || "String" };
        if (friendly === "Enumeration" && a?.type?.enumeration) attr.enumerationName = a.type.enumeration;
        attributes.push(attr);
      }
      const targetIdx = (root.entities ?? []).length;
      const entityElement = {
        $Type: "DomainModels$Entity",
        name: new_entity_name,
        location: { x: 100 + (targetIdx % 5) * 220, y: 100 + Math.floor(targetIdx / 5) * 120 },
        attributes,
      };
      await pedUpdate(DM_TYPE, module_name, [{ path: "/entities", operation: { type: "add", value: entityElement } }]);
      return ok(
        await withCheck(
          module_name,
          `Copied "${module_name}.${source_entity}" to "${new_entity_name}" (${attributes.length} attribute(s)).`
        )
      );
    })
  );

  server.registerTool(
    "entity_list_attributes",
    {
      description: "List the attributes of an entity with their names and types",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
      },
    },
    safe(async ({ module_name, entity_name }) => {
      const idx = await entityIndex(module_name, entity_name);
      const res = await pedRead<{ results: { result: { attributes?: { $QualifiedName: string }[] } }[] }>(
        DM_TYPE,
        module_name,
        [`/entities/${idx}`]
      );
      const stubs = res.results?.[0]?.result?.attributes ?? [];
      const attributes = [];
      for (let i = 0; i < stubs.length; i++) {
        const attrRes = await pedRead<{ results: { result: { name: string; type?: { $Type: string } } }[] }>(
          DM_TYPE,
          module_name,
          [`/entities/${idx}/attributes/${i}`]
        );
        const attr = attrRes.results?.[0]?.result;
        attributes.push({
          name: attr?.name,
          type: (attr?.type?.$Type ?? "").replace(/^DomainModels\$/, "").replace(/AttributeType$/, ""),
        });
      }
      return json(attributes);
    })
  );

  server.registerTool(
    "entity_delete",
    {
      description: "Delete an entity from a module's domain model (by index within the domain model)",
      inputSchema: {
        module_name: z.string(),
        entity_name: z.string(),
      },
    },
    safe(async ({ module_name, entity_name }) => {
      const idx = await entityIndex(module_name, entity_name);
      const op: PedUpdateOperation = { path: "/entities", operation: { type: "remove", index: idx } };
      await pedUpdate(DM_TYPE, module_name, [op]);
      return ok(`Deleted entity "${module_name}.${entity_name}".`);
    })
  );

  server.registerTool(
    "association_create",
    {
      description:
        "Create an association between two entities in the SAME module. parent/child are qualified entity " +
        "names within module_name. Cross-module associations are not supported by this facade.",
      inputSchema: {
        module_name: z.string().describe("Module the association and both entities live in"),
        parent_entity: z.string().describe('Qualified name, e.g. "MyModule.Customer"'),
        child_entity: z.string().describe('Qualified name, e.g. "MyModule.Order"'),
        assoc_name: z.string(),
        type: z.enum(["Reference", "ReferenceSet"]).optional().default("Reference"),
        owner: z.enum(["Default", "Both"]).optional().default("Default"),
        on_delete_parent: z.enum(DELETE_BEHAVIORS).optional().default("DeleteMeButKeepReferences"),
        on_delete_child: z.enum(DELETE_BEHAVIORS).optional().default("DeleteMeButKeepReferences"),
      },
    },
    safe(async ({ module_name, parent_entity, child_entity, assoc_name, type, owner, on_delete_parent, on_delete_child }) => {
      const parentRef = await entityIdRef(parent_entity, module_name);
      const childRef = await entityIdRef(child_entity, module_name);
      const assocElement = {
        $Type: "DomainModels$Association",
        name: assoc_name,
        type,
        owner,
        parent: parentRef,
        child: childRef,
        deleteBehavior: {
          $Type: "DomainModels$AssociationDeleteBehavior",
          parentDeleteBehavior: on_delete_parent,
          childDeleteBehavior: on_delete_child,
        },
      };
      const op: PedUpdateOperation = { path: "/associations", operation: { type: "add", value: assocElement } };
      await pedUpdate(DM_TYPE, module_name, [op]);
      return ok(
        await withCheck(
          module_name,
          `Created ${type} association "${assoc_name}" from "${parent_entity}" to "${child_entity}".`
        )
      );
    })
  );

  server.registerTool(
    "association_set_properties",
    {
      description:
        "Apply scalar property updates to an existing association (e.g. {\"type\":\"ReferenceSet\"}, " +
        "{\"owner\":\"Both\"}). Deep nested changes (delete behavior) should use ped_update_document.",
      inputSchema: {
        module_name: z.string(),
        assoc_name: z.string(),
        updates: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ module_name, assoc_name, updates }) => {
      const idx = await associationIndex(module_name, assoc_name);
      const ops: PedUpdateOperation[] = Object.entries(updates).map(([key, value]) => ({
        path: `/associations/${idx}/${key}`,
        operation: { type: "set", value },
      }));
      if (ops.length === 0) throw new Error("No updates provided");
      await pedUpdate(DM_TYPE, module_name, ops);
      return ok(await withCheck(module_name, `Updated association "${assoc_name}" in "${module_name}".`));
    })
  );

  server.registerTool(
    "domain_model_export",
    {
      description: "Export a summary of a module's domain model: entities and associations",
      inputSchema: {
        module_name: z.string(),
      },
    },
    safe(async ({ module_name }) => {
      const res = await pedRead(DM_TYPE, module_name, ["/"]);
      // Pass the engine's own JSON straight through (entity/association stubs with qualified names).
      return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }] };
    })
  );

  server.registerTool(
    "domain_model_read",
    {
      description:
        "Read raw domain-model JSON for a module at optional JSON-pointer paths (thin passthrough to the local engine). " +
        'Example paths: ["/entities/0", "/associations"].',
      inputSchema: {
        module_name: z.string(),
        paths: z.array(z.string()).optional(),
      },
    },
    safe(async ({ module_name, paths }) => {
      const res = await pedRead(DM_TYPE, module_name, paths ?? ["/"]);
      return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }] };
    })
  );
}
