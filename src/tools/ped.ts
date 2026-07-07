import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callStudioProTool, safe } from "../mendix-client.js";

/**
 * PED (Progressive Element Discovery) tools.
 *
 * These are thin, faithful proxies of the generic document API that Studio Pro
 * exposes on its local MCP endpoint. They adopt Studio Pro's own signatures
 * (documentType / documentName / operations / JSON-pointer paths) so the full
 * generic power of the local engine is available. No app_id: the target is
 * whatever project Studio Pro currently has open.
 */
export function registerPedTools(server: McpServer) {
  server.registerTool(
    "ped_read_document",
    {
      description:
        "Read a Mendix document or nested elements at specified paths from the open project.\n" +
        "- documentName: domain model = module name only (\"MyModule\"); others = fully qualified (\"MyModule.MyMicroflow\")\n" +
        "- paths: JSON Pointer array ([\"/\"], [\"/entities/0\", \"/associations\"]); defaults to [\"/\"]\n" +
        "- Each result is expanded one level; children are stubs — re-read child paths to expand further.",
      inputSchema: {
        documentType: z
          .string()
          .describe('Full type name, e.g. "Microflows$Microflow", "Pages$Page", "DomainModels$DomainModel"'),
        documentName: z.string().describe("Fully qualified document name (module name only for domain models)"),
        paths: z.array(z.string()).optional().describe('JSON pointer paths, e.g. ["/entities/0", "/associations"]'),
      },
    },
    safe(async ({ documentType, documentName, paths }) =>
      callStudioProTool("ped_read_document", { documentType, documentName, ...(paths ? { paths } : {}) })
    )
  );

  server.registerTool(
    "ped_get_schema",
    {
      description:
        "Get creation/update schemas for one or more element types (mandatory before creating/adding). " +
        "elementTypes are exact $Type values, e.g. [\"DomainModels$Entity\", \"Microflows$ShowMessageAction\"]. " +
        "Fetch everything needed in a single call to reduce round-trips.",
      inputSchema: {
        elementTypes: z.array(z.string()).min(1),
      },
    },
    safe(async ({ elementTypes }) => callStudioProTool("ped_get_schema", { elementTypes }))
  );

  server.registerTool(
    "ped_find_document",
    {
      description:
        "Find documents by module and type (use before creating, to avoid duplicates). " +
        "Returns { foundDocuments: [{ qualifiedName, folderPath }] }. " +
        "Do NOT use 'DomainModels$DomainModel' — it always exists as a nameless document in a module.",
      inputSchema: {
        moduleName: z.string(),
        documentType: z.string().describe('Full type name, e.g. "Microflows$Microflow", "Pages$Page"'),
      },
    },
    safe(async ({ moduleName, documentType }) =>
      callStudioProTool("ped_find_document", { moduleName, documentType })
    )
  );

  server.registerTool(
    "ped_list_folder",
    {
      description:
        "List the immediate contents (documents + subfolders) of a module or a folder within it. " +
        "Only immediate children are returned — call again with a folder's path to go deeper.",
      inputSchema: {
        moduleName: z.string(),
        folderPath: z.string().optional().describe('Folder within the module, e.g. "FolderA/SubFolderB"; omit for module root'),
      },
    },
    safe(async ({ moduleName, folderPath }) =>
      callStudioProTool("ped_list_folder", { moduleName, ...(folderPath ? { folderPath } : {}) })
    )
  );

  server.registerTool(
    "ped_create_module",
    {
      description: "Create a new module in the open project. Do NOT create a module if one with the same name exists.",
      inputSchema: {
        moduleName: z
          .string()
          .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, "Must start with a letter/underscore; letters, digits, underscores only"),
      },
    },
    safe(async ({ moduleName }) => callStudioProTool("ped_create_module", { moduleName }))
  );

  server.registerTool(
    "ped_create_document",
    {
      description:
        "Create one or more documents in a single call. Never create domain models.\n" +
        "- documents: array of { documentType, moduleName, documentName, documentContent, folderPath? }\n" +
        "- Call ped_find_document first; if a match exists, do NOT create.\n" +
        "- Get schemas (ped_get_schema) before creating; include $Type for nested $constructor/$element; NEVER include $ID.\n" +
        "- Use $id(/path) for by-id references, e.g. \"owner\": \"$id(/entities/0)\".",
      inputSchema: {
        documents: z
          .array(
            z.object({
              documentType: z.string(),
              moduleName: z.string(),
              documentName: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
              documentContent: z.unknown(),
              folderPath: z.string().optional(),
            })
          )
          .min(1),
      },
    },
    safe(async ({ documents }) => callStudioProTool("ped_create_document", { documents }))
  );

  server.registerTool(
    "ped_update_document",
    {
      description:
        "Update an existing document with a set of set/add/remove operations, applied atomically.\n" +
        "- documentName: fully qualified (domain models: module name only)\n" +
        "- set: non-element, non-array properties only. add: append to arrays (path points at the array, no index). remove: by index.\n" +
        "- Include $Type when adding elements; NEVER include $ID. Get the element schema before adding.\n" +
        "- Order matters: add referenced elements before the elements that reference them.",
      inputSchema: {
        documentType: z.string(),
        documentName: z.string(),
        operations: z
          .array(
            z.object({
              path: z.string().describe("JSON pointer path to the property"),
              operation: z.union([
                z.object({ type: z.literal("set"), value: z.unknown() }),
                z.object({ type: z.literal("add"), value: z.unknown(), index: z.number().optional() }),
                z.object({ type: z.literal("remove"), index: z.number() }),
              ]),
            })
          )
          .min(1),
      },
    },
    safe(async ({ documentType, documentName, operations }) =>
      callStudioProTool("ped_update_document", { documentType, documentName, operations })
    )
  );

  server.registerTool(
    "ped_check_errors",
    {
      description:
        "Run Studio Pro's consistency checker over the given documents (mandatory after final create/update). " +
        'Returns "No errors found." when clean; otherwise lists the documents with errors.',
      inputSchema: {
        documents: z
          .array(z.object({ documentType: z.string(), documentName: z.string() }))
          .min(1),
      },
    },
    safe(async ({ documents }) => callStudioProTool("ped_check_errors", { documents }))
  );
}
