import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { json, ok, pedCreate, pedFind, pedRead, pedUpdate, safe } from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Enumerations, constants and snippets — facade over Studio Pro's local ped_* API.
//
// Create paths use the simplified $constructor schema:
//   Enumerations$Enumeration : { name, values: [{ name, caption }] }
//   Enumerations$EnumerationValue : { name, caption }   (caption is a plain string)
//   Constants$Constant : { name, type, defaultValue, exposedToClient? }
//   Pages$Snippet : { name }
// ---------------------------------------------------------------------------

const ENUM_TYPE = "Enumerations$Enumeration";
const CONSTANT_TYPE = "Constants$Constant";
const SNIPPET_TYPE = "Pages$Snippet";

const CONSTANT_TYPES = ["String", "Integer", "Boolean", "Decimal", "DateTime"] as const;

/** Extracts the simple name from a "$QualifiedName" like "Module.Enum.Value". */
function lastSegment(qualifiedName: string): string {
  const parts = qualifiedName.split(".");
  return parts[parts.length - 1];
}

export function registerEnumTools(server: McpServer) {
  server.registerTool(
    "enum_create",
    {
      description: "Create a new Enumeration document, optionally with an initial set of values",
      inputSchema: {
        module_name: z.string(),
        enum_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        values: z
          .array(z.object({ name: z.string(), caption: z.string().optional() }))
          .optional(),
        folder_path: z.string().optional(),
      },
    },
    safe(async ({ module_name, enum_name, values, folder_path }) => {
      const found = await pedFind(module_name, ENUM_TYPE);
      if (found.foundDocuments?.some((d) => lastSegment(d.qualifiedName) === enum_name)) {
        throw new Error(`Enumeration "${enum_name}" already exists in module "${module_name}"`);
      }
      const content = {
        name: enum_name,
        values: (values ?? []).map((v) => ({ name: v.name, caption: v.caption ?? v.name })),
      };
      await pedCreate([
        {
          documentType: ENUM_TYPE,
          moduleName: module_name,
          documentName: enum_name,
          documentContent: content,
          ...(folder_path ? { folderPath: folder_path } : {}),
        },
      ]);
      return ok(`Created enumeration "${module_name}.${enum_name}" with ${values?.length ?? 0} value(s).`);
    })
  );

  server.registerTool(
    "enum_add_value",
    {
      description: "Add a new value to an existing Enumeration document",
      inputSchema: {
        module_name: z.string(),
        enum_name: z.string(),
        value_name: z.string(),
        caption: z.string().optional().describe("Display caption; defaults to value_name"),
      },
    },
    safe(async ({ module_name, enum_name, value_name, caption }) => {
      const qn = `${module_name}.${enum_name}`;
      await pedUpdate(ENUM_TYPE, qn, [
        {
          path: "/values",
          operation: {
            type: "add",
            value: { $Type: "Enumerations$EnumerationValue", name: value_name, caption: caption ?? value_name },
          },
        },
      ]);
      return ok(`Added value "${value_name}" to enumeration "${qn}".`);
    })
  );

  server.registerTool(
    "enum_update_value",
    {
      description:
        "Update an existing enumeration value: rename it and/or change its caption. " +
        "(Renaming updates the value's name; caption sets its display text.)",
      inputSchema: {
        module_name: z.string(),
        enum_name: z.string(),
        value_name: z.string(),
        new_name: z.string().optional(),
        caption: z.string().optional(),
      },
    },
    safe(async ({ module_name, enum_name, value_name, new_name, caption }) => {
      const qn = `${module_name}.${enum_name}`;
      const res = await pedRead<{ results: { result: { values?: { $QualifiedName: string }[] } }[] }>(
        ENUM_TYPE,
        qn,
        ["/"]
      );
      const values = res.results?.[0]?.result?.values ?? [];
      const idx = values.findIndex((v) => lastSegment(v.$QualifiedName) === value_name);
      if (idx === -1) throw new Error(`Value "${value_name}" not found in enumeration "${qn}"`);
      const ops = [];
      if (new_name !== undefined) ops.push({ path: `/values/${idx}/name`, operation: { type: "set" as const, value: new_name } });
      if (caption !== undefined) ops.push({ path: `/values/${idx}/caption`, operation: { type: "set" as const, value: caption } });
      if (ops.length === 0) throw new Error("Provide new_name and/or caption");
      await pedUpdate(ENUM_TYPE, qn, ops);
      return ok(`Updated value "${value_name}" in enumeration "${qn}".`);
    })
  );

  server.registerTool(
    "enum_list_values",
    {
      description: "List the value names of an Enumeration document",
      inputSchema: {
        module_name: z.string(),
        enum_name: z.string(),
      },
    },
    safe(async ({ module_name, enum_name }) => {
      const res = await pedRead<{ results: { result: { values?: { $QualifiedName: string }[] } }[] }>(
        ENUM_TYPE,
        `${module_name}.${enum_name}`,
        ["/"]
      );
      const values = (res.results?.[0]?.result?.values ?? []).map((v) => lastSegment(v.$QualifiedName));
      return json(values);
    })
  );

  server.registerTool(
    "constant_create",
    {
      description: "Create a new Constant document in a module",
      inputSchema: {
        module_name: z.string(),
        const_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        value_type: z.enum(CONSTANT_TYPES).optional().default("String"),
        default_value: z.string(),
        exposed_to_client: z.boolean().optional().default(false),
        folder_path: z.string().optional(),
      },
    },
    safe(async ({ module_name, const_name, value_type, default_value, exposed_to_client, folder_path }) => {
      await pedCreate([
        {
          documentType: CONSTANT_TYPE,
          moduleName: module_name,
          documentName: const_name,
          documentContent: {
            name: const_name,
            type: value_type,
            defaultValue: default_value,
            exposedToClient: exposed_to_client,
          },
          ...(folder_path ? { folderPath: folder_path } : {}),
        },
      ]);
      return ok(`Created constant "${module_name}.${const_name}" (${value_type} = "${default_value}").`);
    })
  );

  server.registerTool(
    "constant_set_value",
    {
      description: "Set the default value of an existing Constant document",
      inputSchema: {
        module_name: z.string(),
        const_name: z.string(),
        value: z.string(),
      },
    },
    safe(async ({ module_name, const_name, value }) => {
      await pedUpdate(CONSTANT_TYPE, `${module_name}.${const_name}`, [
        { path: "/defaultValue", operation: { type: "set", value } },
      ]);
      return ok(`Set default value of "${module_name}.${const_name}" to "${value}".`);
    })
  );

  server.registerTool(
    "snippet_create",
    {
      description:
        "Create a new (empty) Snippet document in a module. Populate its widgets afterwards with the page tools " +
        "or the generic ped_update_document (Snippet widget trees are built the same way as pages).",
      inputSchema: {
        module_name: z.string(),
        snippet_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        folder_path: z.string().optional(),
      },
    },
    safe(async ({ module_name, snippet_name, folder_path }) => {
      await pedCreate([
        {
          documentType: SNIPPET_TYPE,
          moduleName: module_name,
          documentName: snippet_name,
          documentContent: { name: snippet_name },
          ...(folder_path ? { folderPath: folder_path } : {}),
        },
      ]);
      return ok(`Created snippet "${module_name}.${snippet_name}".`);
    })
  );
}
