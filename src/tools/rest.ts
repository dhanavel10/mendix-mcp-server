import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { json, ok, pedCreate, pedFind, pedRead, pedUpdate, safe } from "../mendix-client.js";

// ---------------------------------------------------------------------------
// REST facade over Studio Pro's local ped_* API.
//
// REST documents are structurally deep (ValueTemplate elements, abstract method
// types, mapping trees). This facade covers the common operations; for deep
// request/response mapping trees use ped_update_document with ped_get_schema, or
// Studio Pro directly.
//
// Shapes (from ped_get_schema):
//   Rest$ConsumedRestService: { name, baseUrl: {value}, operations: [...] }
//   Rest$RestOperation: { name, path: {value}, method: WithBody|WithoutBody }
//   Rest$PublishedRestService: { name, path, serviceName, version, authenticationTypes: [...] }
// ---------------------------------------------------------------------------

const CONSUMED_TYPE = "Rest$ConsumedRestService";
const PUBLISHED_TYPE = "Rest$PublishedRestService";

const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

/** Builds a Rest$RestOperation element for a create/update. */
function operationElement(name: string, method: string, path: string): Record<string, unknown> {
  const upper = method.toUpperCase();
  const httpMethod = upper.charAt(0) + upper.slice(1).toLowerCase(); // GET -> Get
  const methodType = BODY_METHODS.has(upper)
    ? "Rest$RestOperationMethodWithBody"
    : "Rest$RestOperationMethodWithoutBody";
  return {
    $Type: "Rest$RestOperation",
    name,
    path: { $Type: "Rest$ValueTemplate", value: path },
    method: { $Type: methodType, httpMethod },
    responseHandling: { $Type: "Rest$NoResponseHandling" },
  };
}

export function registerRestTools(server: McpServer) {
  server.registerTool(
    "rest_create_consumed_service",
    {
      description: "Create a consumed REST service document with a base URL (auth/mapping added later via Studio Pro or ped_update_document).",
      inputSchema: {
        module_name: z.string(),
        service_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        base_url: z.string(),
        folder_path: z.string().optional(),
      },
    },
    safe(async ({ module_name, service_name, base_url, folder_path }) => {
      await pedCreate([
        {
          documentType: CONSUMED_TYPE,
          moduleName: module_name,
          documentName: service_name,
          documentContent: {
            name: service_name,
            baseUrl: { $Type: "Rest$ValueTemplate", value: base_url },
          },
          ...(folder_path ? { folderPath: folder_path } : {}),
        },
      ]);
      return ok(`Created consumed REST service "${module_name}.${service_name}" (base URL "${base_url}").`);
    })
  );

  server.registerTool(
    "rest_add_operation",
    {
      description: "Add an operation (HTTP method + path) to an existing consumed REST service.",
      inputSchema: {
        module_name: z.string(),
        service_name: z.string(),
        op_name: z.string(),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]),
        path: z.string(),
      },
    },
    safe(async ({ module_name, service_name, op_name, method, path }) => {
      await pedUpdate(CONSUMED_TYPE, `${module_name}.${service_name}`, [
        { path: "/operations", operation: { type: "add", value: operationElement(op_name, method, path) } },
      ]);
      return ok(`Added ${method} operation "${op_name}" (path "${path}") to "${module_name}.${service_name}".`);
    })
  );

  server.registerTool(
    "rest_create_published_service",
    {
      description: "Create a published REST service document exposed at a base path.",
      inputSchema: {
        module_name: z.string(),
        service_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        base_path: z.string(),
        version: z.string().optional().default("1.0.0"),
        folder_path: z.string().optional(),
      },
    },
    safe(async ({ module_name, service_name, base_path, version, folder_path }) => {
      await pedCreate([
        {
          documentType: PUBLISHED_TYPE,
          moduleName: module_name,
          documentName: service_name,
          documentContent: {
            name: service_name,
            serviceName: service_name,
            path: base_path,
            version,
            authenticationTypes: ["None"],
          },
          ...(folder_path ? { folderPath: folder_path } : {}),
        },
      ]);
      return ok(`Created published REST service "${module_name}.${service_name}" at path "${base_path}".`);
    })
  );

  server.registerTool(
    "rest_add_published_resource",
    {
      description:
        "Add a resource to a published REST service. Operations (with their microflow bindings) are added " +
        "afterwards via ped_update_document at /resources/<i>/operations or in Studio Pro.",
      inputSchema: {
        module_name: z.string(),
        service_name: z.string(),
        resource_name: z.string(),
        documentation: z.string().optional(),
      },
    },
    safe(async ({ module_name, service_name, resource_name, documentation }) => {
      await pedUpdate(PUBLISHED_TYPE, `${module_name}.${service_name}`, [
        {
          path: "/resources",
          operation: {
            type: "add",
            value: {
              $Type: "Rest$PublishedRestServiceResource",
              name: resource_name,
              ...(documentation ? { documentation } : {}),
              operations: [],
            },
          },
        },
      ]);
      return ok(`Added resource "${resource_name}" to published service "${module_name}.${service_name}".`);
    })
  );

  server.registerTool(
    "rest_import_openapi",
    {
      description:
        "Create a consumed REST service seeded with an OpenAPI/Swagger spec. Provide spec_url (fetched) or " +
        "spec_json. The spec is stored on the service's OpenAPI file; operations can then be generated in Studio " +
        "Pro or added with rest_add_operation.",
      inputSchema: {
        module_name: z.string(),
        service_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        spec_url: z.string().optional(),
        spec_json: z.string().optional(),
      },
    },
    safe(async ({ module_name, service_name, spec_url, spec_json }) => {
      if (!spec_url && !spec_json) throw new Error("Provide spec_url or spec_json");
      let raw = spec_json ?? "";
      if (!raw && spec_url) {
        const res = await fetch(spec_url);
        if (!res.ok) throw new Error(`Failed to fetch spec: ${res.status}`);
        raw = await res.text();
      }
      let baseUrl = "";
      try {
        const spec = JSON.parse(raw);
        baseUrl = spec.servers?.[0]?.url ?? (spec.host ? `${(spec.schemes?.[0] ?? "https")}://${spec.host}${spec.basePath ?? ""}` : "");
      } catch {
        // non-JSON (e.g. YAML) — still store the content
      }
      await pedCreate([
        {
          documentType: CONSUMED_TYPE,
          moduleName: module_name,
          documentName: service_name,
          documentContent: {
            name: service_name,
            baseUrl: { $Type: "Rest$ValueTemplate", value: baseUrl },
            openApiFile: { $Type: "Rest$OpenApiFile", content: raw },
          },
        },
      ]);
      return ok(`Created consumed REST service "${module_name}.${service_name}" from OpenAPI spec (base URL "${baseUrl}").`);
    })
  );

  server.registerTool(
    "rest_set_mapping",
    {
      description:
        "Attach request/response mapping to a consumed REST operation. Deep per-field mapping trees are complex; " +
        "this sets the mapping's target entity best-effort. For full mapping trees use ped_update_document or Studio Pro.",
      inputSchema: {
        module_name: z.string(),
        service_name: z.string(),
        op_name: z.string(),
        direction: z.enum(["request", "response"]),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.MyEntity"'),
      },
    },
    safe(async ({ module_name, service_name, op_name, direction, entity_path }) => {
      const res = await pedRead<{ results: { result: { operations?: { $QualifiedName: string }[] } }[] }>(
        CONSUMED_TYPE,
        `${module_name}.${service_name}`,
        ["/"]
      );
      const ops = res.results?.[0]?.result?.operations ?? [];
      const idx = ops.findIndex((o: { $QualifiedName: string }) => o.$QualifiedName.split(".").pop() === op_name);
      if (idx === -1) throw new Error(`Operation "${op_name}" not found on "${service_name}"`);
      const value =
        direction === "response"
          ? { $Type: "Rest$ImplicitMappingResponseHandling", rootMappingElement: { $Type: "ImportMappings$ImportObjectMappingElement", entity: entity_path } }
          : { $Type: "Rest$ImplicitMappingBody", rootMappingElement: { $Type: "ExportMappings$ExportObjectMappingElement", entity: entity_path } };
      const path = direction === "response" ? `/operations/${idx}/responseHandling` : `/operations/${idx}/method/body`;
      await pedUpdate(CONSUMED_TYPE, `${module_name}.${service_name}`, [{ path, operation: { type: "set", value } }]);
      return ok(`Set ${direction} mapping (entity ${entity_path}) on "${service_name}.${op_name}".`);
    })
  );

  server.registerTool(
    "rest_list_services",
    {
      description: "List consumed and published REST services in a module.",
      inputSchema: {
        module_name: z.string(),
      },
    },
    safe(async ({ module_name }) => {
      const consumed = await pedFind(module_name, CONSUMED_TYPE);
      const published = await pedFind(module_name, PUBLISHED_TYPE);
      return json({
        consumed: (consumed.foundDocuments ?? []).map((d) => d.qualifiedName),
        published: (published.foundDocuments ?? []).map((d) => d.qualifiedName),
      });
    })
  );

  server.registerTool(
    "rest_test_operation",
    {
      description:
        "Call a LIVE running app's published REST endpoint directly over HTTP (model-independent). " +
        "URL is `${app_url}${base_path ?? '/rest/' + service_name}/${op_name}`.",
      inputSchema: {
        app_url: z.string().describe("Base URL of the running app, e.g. http://localhost:8080"),
        service_name: z.string(),
        op_name: z.string(),
        base_path: z.string().optional(),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().default("GET"),
        params: z.record(z.string(), z.string()).optional(),
      },
    },
    safe(async ({ app_url, service_name, op_name, base_path, method, params }) => {
      const trimmedBase = app_url.replace(/\/+$/, "");
      const prefix = base_path ? (base_path.startsWith("/") ? base_path : `/${base_path}`) : `/rest/${service_name}`;
      let url = `${trimmedBase}${prefix}/${op_name}`;
      if (params && Object.keys(params).length > 0) url += `?${new URLSearchParams(params).toString()}`;
      const res = await fetch(url, { method });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // keep raw text
      }
      return json({ url, method, status: res.status, ok: res.ok, body });
    })
  );
}
