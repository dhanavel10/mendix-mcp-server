import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  rest,
  services,
  exportmappings,
  importmappings,
  microflows,
  domainmodels,
  type IModel,
} from "mendixmodelsdk";
import {
  commitWC,
  findDocument,
  findModule,
  getModel,
  getWorkingCopy,
  json,
  ok,
  safe,
  splitQualifiedName,
} from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Notes on the real shape of REST support in this mendixmodelsdk version
// (verified against node_modules/mendixmodelsdk/src/gen/rest.d.ts,
// microflows.d.ts, mappings.d.ts, importmappings.d.ts, exportmappings.d.ts):
//
// - Consumed REST (rest.ConsumedRestService, a projects.Document):
//     .baseUrl: a ValueTemplate (create via
//       rest.ValueTemplate.createInConsumedRestServiceUnderBaseUrl(service), set .value)
//     .authenticationScheme: rest.AuthenticationScheme | null (e.g. BasicAuthenticationScheme,
//       whose .username/.password are rest.Value instances - we use StringValue for simplicity)
//     .operations: IList<rest.RestOperation>, each with .path (ValueTemplate), .method
//       (RestOperationMethodWithBody | RestOperationMethodWithoutBody, carrying .httpMethod),
//       and .responseHandling (NoResponseHandling | ImplicitMappingResponseHandling).
//   IMPORTANT: a consumed RestOperation has NO field that calls a microflow. That relationship
//   is the other way around: a microflow contains a microflows.RestOperationCallAction (inside
//   an ActionActivity) whose .operation points at the RestOperation. rest_add_operation's
//   optional mf_name therefore creates a RestOperationCallAction inside the target microflow's
//   object collection, referencing the new operation - but it is left unconnected to any
//   sequence flow (building a full flow graph is out of scope here); wire it up in Studio Pro.
//
// - Published REST (rest.PublishedRestService, a projects.Document):
//     .resources: IList<rest.PublishedRestServiceResource> (just name + operations, no entity
//       binding - the older entity/CRUD-backed rest.PublishedRestResource type, OData-style,
//       was DELETED in meta-model version 10.4.0). Each PublishedRestServiceResource has
//       .operations: IList<PublishedRestServiceOperation>, and *that* is where a microflow is
//       wired (.microflow: microflows.IMicroflow | null), plus .httpMethod, .path,
//       .importMapping / .exportMapping.
//   So rest_add_published_resource cannot bind an entity directly to the resource; entity_path
//   is validated (the entity must exist) and recorded informationally in .documentation.
//
// - Mapping (rest_set_mapping): request bodies use rest.ImplicitMappingBody with a
//   .rootMappingElement of type exportmappings.ExportObjectMappingElement; response handling
//   uses rest.ImplicitMappingResponseHandling with a .rootMappingElement of type
//   importmappings.ImportObjectMappingElement. Both root-element getters are non-nullable, so
//   rather than risk reading an unset required property we always create-and-replace a fresh
//   body/responseHandling + root mapping element. Only the root element's .entity and arbitrary
//   scalar properties (via `updates`) are set generically; deep per-attribute mapping trees are
//   not built here - that remains a Studio Pro / further-tooling task.
// ---------------------------------------------------------------------------

const HTTP_METHOD_MAP = {
  GET: services.HttpMethod.Get,
  POST: services.HttpMethod.Post,
  PUT: services.HttpMethod.Put,
  PATCH: services.HttpMethod.Patch,
  DELETE: services.HttpMethod.Delete,
  HEAD: services.HttpMethod.Head,
  OPTIONS: services.HttpMethod.Options,
} as const;

type HttpMethodName = keyof typeof HTTP_METHOD_MAP;
const BODY_METHODS = new Set<HttpMethodName>(["POST", "PUT", "PATCH"]);

/** Creates a RestOperation with a path template and an appropriately-typed method + no-op response handling. */
function addOperation(
  model: IModel,
  service: rest.ConsumedRestService,
  name: string,
  method: HttpMethodName,
  path: string
): rest.RestOperation {
  const op = rest.RestOperation.createIn(service);
  op.name = name;
  const pathTemplate = rest.ValueTemplate.createInRestOperationUnderPath(op);
  pathTemplate.value = path;
  op.method = BODY_METHODS.has(method)
    ? rest.RestOperationMethodWithBody.create(model)
    : rest.RestOperationMethodWithoutBody.create(model);
  op.method.httpMethod = HTTP_METHOD_MAP[method];
  op.responseHandling = rest.NoResponseHandling.create(model);
  return op;
}

/** Turns an arbitrary string into a safe Mendix document/operation name. */
function sanitizeName(input: string): string {
  const cleaned = input.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^([^a-zA-Z_])/, "_$1");
  return cleaned.length > 0 ? cleaned.slice(0, 100) : "Unnamed";
}

interface OpenApiSpecLike {
  info?: { title?: string };
  servers?: { url?: string }[];
  host?: string;
  basePath?: string;
  schemes?: string[];
  paths?: Record<string, Record<string, { operationId?: string }> | undefined>;
}

/** Best-effort base URL resolution for OpenAPI v3 (`servers`) or Swagger v2 (`host`/`basePath`/`schemes`). */
function resolveBaseUrl(spec: OpenApiSpecLike): string {
  const fromServers = spec.servers?.[0]?.url;
  if (fromServers) return fromServers;
  if (spec.host) {
    const scheme = spec.schemes?.[0] ?? "https";
    return `${scheme}://${spec.host}${spec.basePath ?? ""}`;
  }
  return "";
}

export function registerRestTools(server: McpServer) {
  server.registerTool(
    "rest_create_consumed_service",
    {
      description:
        "Create a consumed REST service document in a module, with a base URL and optional Basic authentication " +
        "(placeholder empty username/password, to be filled in later via ped_update_document or Studio Pro).",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        service_name: z.string(),
        base_url: z.string(),
        auth_type: z.enum(["None", "Basic"]).optional().default("None"),
      },
    },
    safe(async ({ app_id, module_name, service_name, base_url, auth_type }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      if (module.documents.some((d) => d.name === service_name)) {
        throw new Error(`Document "${service_name}" already exists in module "${module_name}"`);
      }

      const service = rest.ConsumedRestService.createIn(module);
      service.name = service_name;
      const baseUrlTemplate = rest.ValueTemplate.createInConsumedRestServiceUnderBaseUrl(service);
      baseUrlTemplate.value = base_url;

      if (auth_type === "Basic") {
        const scheme = rest.BasicAuthenticationScheme.create(model);
        service.authenticationScheme = scheme;
        const username = rest.StringValue.createInBasicAuthenticationSchemeUnderUsername(scheme);
        username.value = "";
        const password = rest.StringValue.createInBasicAuthenticationSchemeUnderPassword(scheme);
        password.value = "";
      }

      await commitWC(wc, model, `Create consumed REST service "${service_name}" in ${module_name}`);
      return ok(`Created consumed REST service "${service_name}" in module "${module_name}" (id: ${service.id})`);
    })
  );

  server.registerTool(
    "rest_add_operation",
    {
      description:
        "Add an operation (HTTP method + path) to a consumed REST service. Note: consumed REST operations have no " +
        "field that directly calls a microflow - the real relationship is reversed (a microflow calls the " +
        "operation via a RestOperationCallAction). If mf_name is given, this tool appends such a call action into " +
        "the microflow's action flow, referencing the new operation, but leaves it unconnected to any sequence " +
        "flow - connect it visually in Studio Pro afterwards.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        service_name: z.string(),
        op_name: z.string(),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]),
        path: z.string(),
        mf_name: z
          .string()
          .optional()
          .describe("Optional microflow (in the same module) to insert an unwired RestOperationCallAction into"),
      },
    },
    safe(async ({ app_id, module_name, service_name, op_name, method, path, mf_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const doc = findDocument(model, module_name, service_name);
      const loaded = await doc.load();
      if (loaded.structureTypeName !== rest.ConsumedRestService.structureTypeName) {
        throw new Error(`Document "${service_name}" is not a ConsumedRestService (found ${loaded.structureTypeName})`);
      }
      const service = loaded as unknown as rest.ConsumedRestService;
      if (service.operations.some((o) => o.name === op_name)) {
        throw new Error(`Operation "${op_name}" already exists on service "${service_name}"`);
      }

      const op = addOperation(model, service, op_name, method, path);

      let mfNote = "";
      if (mf_name) {
        const mfDoc = findDocument(model, module_name, mf_name);
        const loadedMf = await mfDoc.load();
        if (loadedMf.structureTypeName !== microflows.Microflow.structureTypeName) {
          throw new Error(`Document "${mf_name}" is not a Microflow (found ${loadedMf.structureTypeName})`);
        }
        const mf = loadedMf as unknown as microflows.Microflow;
        const activity = microflows.ActionActivity.createIn(mf.objectCollection);
        const callAction = microflows.RestOperationCallAction.createIn(activity);
        callAction.operation = op;
        mfNote =
          ` A RestOperationCallAction referencing this operation was added (unconnected to any flow) to ` +
          `microflow "${mf_name}" - wire it into the flow in Studio Pro.`;
      }

      await commitWC(wc, model, `Add operation "${op_name}" to consumed REST service "${service_name}"`);
      return ok(`Added ${method} operation "${op_name}" (path: ${path}) to "${service_name}".${mfNote}`);
    })
  );

  server.registerTool(
    "rest_create_published_service",
    {
      description: "Create a published REST service document in a module, exposed at base_path",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        service_name: z.string(),
        base_path: z.string(),
        version: z.string().optional(),
      },
    },
    safe(async ({ app_id, module_name, service_name, base_path, version }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      if (module.documents.some((d) => d.name === service_name)) {
        throw new Error(`Document "${service_name}" already exists in module "${module_name}"`);
      }

      const service = rest.PublishedRestService.createIn(module);
      service.name = service_name;
      service.serviceName = service_name;
      service.path = base_path;
      if (version) service.version = version;
      service.authenticationTypes.push(rest.RestAuthenticationType.None);

      await commitWC(wc, model, `Create published REST service "${service_name}" in ${module_name}`);
      return ok(
        `Created published REST service "${service_name}" at path "${base_path}" in module "${module_name}" (id: ${service.id})`
      );
    })
  );

  server.registerTool(
    "rest_add_published_resource",
    {
      description:
        "Add a resource to a published REST service. NOTE: in this SDK version PublishedRestServiceResource is a " +
        "plain name + operations container with no entity-binding field (the older entity/CRUD-backed OData-style " +
        "resource type was removed in meta-model 10.4.0). entity_path is therefore only validated (the entity must " +
        "exist) and recorded informationally in the resource's documentation; actual data access must be wired " +
        "per-operation via a microflow (PublishedRestServiceOperation.microflow) once operations are added.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        service_name: z.string(),
        resource_name: z.string(),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.MyEntity"'),
      },
    },
    safe(async ({ app_id, module_name, service_name, resource_name, entity_path }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const doc = findDocument(model, module_name, service_name);
      const loaded = await doc.load();
      if (loaded.structureTypeName !== rest.PublishedRestService.structureTypeName) {
        throw new Error(`Document "${service_name}" is not a PublishedRestService (found ${loaded.structureTypeName})`);
      }
      const service = loaded as unknown as rest.PublishedRestService;
      if (service.resources.some((r) => r.name === resource_name)) {
        throw new Error(`Resource "${resource_name}" already exists on service "${service_name}"`);
      }

      const { moduleName: entityModuleName, name: entityName } = splitQualifiedName(entity_path);
      const entityModule = findModule(model, entityModuleName);
      const entity = entityModule.domainModel.entities.find((e) => e.name === entityName);
      if (!entity) throw new Error(`Entity "${entity_path}" not found`);

      const resource = rest.PublishedRestServiceResource.createIn(service);
      resource.name = resource_name;
      resource.documentation = `Associated entity (informational only, not a modeled reference): ${entity_path}`;

      await commitWC(wc, model, `Add resource "${resource_name}" to published REST service "${service_name}"`);
      return ok(
        `Added resource "${resource_name}" to "${service_name}" (entity "${entity_path}" validated but not directly ` +
          `bound - add operations and wire each one's microflow to work with that entity).`
      );
    })
  );

  server.registerTool(
    "rest_import_openapi",
    {
      description:
        "Fetch an OpenAPI/Swagger spec (from spec_url, or parse raw JSON text from spec_json) and create a " +
        "consumed REST service plus one operation per path+method found. Minimal/pragmatic parsing: reads " +
        "info.title, servers[0].url (OpenAPI v3) or host/basePath/schemes (Swagger v2), and paths.*.<method>." +
        "operationId - it is not a full OpenAPI parser (no $ref resolution, parameter/schema import, etc).",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        spec_url: z.string().optional(),
        spec_json: z.string().optional().describe("Raw OpenAPI/Swagger spec JSON text, used if spec_url is omitted"),
      },
    },
    safe(async ({ app_id, module_name, spec_url, spec_json }) => {
      if (!spec_url && !spec_json) throw new Error("Provide either spec_url or spec_json");

      let raw: string;
      if (spec_json) {
        raw = spec_json;
      } else {
        const res = await fetch(spec_url!);
        if (!res.ok) throw new Error(`Failed to fetch OpenAPI spec: ${res.status} ${res.statusText}`);
        raw = await res.text();
      }

      let spec: OpenApiSpecLike;
      try {
        spec = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Failed to parse OpenAPI spec as JSON: ${err instanceof Error ? err.message : String(err)}`);
      }

      const baseUrl = resolveBaseUrl(spec);
      const serviceName = sanitizeName(spec.info?.title ?? "ImportedService");

      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      if (module.documents.some((d) => d.name === serviceName)) {
        throw new Error(`Document "${serviceName}" already exists in module "${module_name}"`);
      }

      const service = rest.ConsumedRestService.createIn(module);
      service.name = serviceName;
      const baseUrlTemplate = rest.ValueTemplate.createInConsumedRestServiceUnderBaseUrl(service);
      baseUrlTemplate.value = baseUrl;

      let opCount = 0;
      const skipped: string[] = [];
      for (const [pathKey, pathItem] of Object.entries(spec.paths ?? {})) {
        if (!pathItem) continue;
        for (const [httpVerb, operation] of Object.entries(pathItem)) {
          const upperMethod = httpVerb.toUpperCase();
          if (!(upperMethod in HTTP_METHOD_MAP)) continue;
          const httpMethod = upperMethod as HttpMethodName;
          const opName = sanitizeName(operation?.operationId ?? `${httpVerb}_${pathKey}`);
          if (service.operations.some((o) => o.name === opName) || skipped.includes(opName)) {
            skipped.push(opName);
            continue;
          }
          addOperation(model, service, opName, httpMethod, pathKey);
          opCount++;
        }
      }

      await commitWC(wc, model, `Import OpenAPI spec as consumed REST service "${serviceName}"`);
      return json({
        service: serviceName,
        baseUrl,
        operationsCreated: opCount,
        skippedDuplicateNames: skipped,
      });
    })
  );

  server.registerTool(
    "rest_list_services",
    {
      description: "List all consumed and published REST services in the app model",
      inputSchema: {
        app_id: z.string(),
      },
    },
    safe(async ({ app_id }) => {
      const model = await getModel(app_id);
      const consumed = model.allConsumedRestServices().map((s) => ({
        name: s.name,
        id: s.id,
        module: (s.containerAsFolderBase as unknown as { name?: string })?.name ?? null,
      }));
      const published = model.allPublishedRestServices().map((s) => ({
        name: s.name,
        id: s.id,
        module: (s.containerAsFolderBase as unknown as { name?: string })?.name ?? null,
      }));
      return json({ consumed, published });
    })
  );

  server.registerTool(
    "rest_set_mapping",
    {
      description:
        "Best-effort request/response mapping setup for a consumed REST operation. direction 'request' creates & " +
        "attaches a fresh ImplicitMappingBody (with an ExportObjectMappingElement root) to the operation's method; " +
        "direction 'response' creates & attaches a fresh ImplicitMappingResponseHandling (with an " +
        "ImportObjectMappingElement root). entity_path optionally sets the root element's entity; updates is an " +
        "arbitrary key/value bag applied directly onto the root mapping element (e.g. objectHandling). This does " +
        "NOT build a full nested per-attribute mapping tree - use Studio Pro for deep field-level mapping.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        service_name: z.string(),
        op_name: z.string(),
        mapping_config: z.object({
          direction: z.enum(["request", "response"]),
          entity_path: z.string().optional().describe('Qualified entity name, e.g. "MyModule.MyEntity"'),
          updates: z.record(z.string(), z.unknown()).optional(),
        }),
      },
    },
    safe(async ({ app_id, module_name, service_name, op_name, mapping_config }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const doc = findDocument(model, module_name, service_name);
      const loaded = await doc.load();
      if (loaded.structureTypeName !== rest.ConsumedRestService.structureTypeName) {
        throw new Error(`Document "${service_name}" is not a ConsumedRestService (found ${loaded.structureTypeName})`);
      }
      const service = loaded as unknown as rest.ConsumedRestService;
      const op = service.operations.find((o) => o.name === op_name);
      if (!op) throw new Error(`Operation "${op_name}" not found on service "${service_name}"`);

      let entity: domainmodels.IEntity | null = null;
      if (mapping_config.entity_path) {
        const { moduleName, name } = splitQualifiedName(mapping_config.entity_path);
        const entityModule = findModule(model, moduleName);
        entity = entityModule.domainModel.entities.find((e) => e.name === name) ?? null;
        if (!entity) throw new Error(`Entity "${mapping_config.entity_path}" not found`);
      }

      if (mapping_config.direction === "request") {
        if (!(op.method instanceof rest.RestOperationMethodWithBody)) {
          throw new Error(`Operation "${op_name}"'s HTTP method does not support a request body`);
        }
        const body = rest.ImplicitMappingBody.create(model);
        op.method.body = body;
        const root = exportmappings.ExportObjectMappingElement.createInImplicitMappingBodyUnderRootMappingElement(body);
        if (entity) root.entity = entity;
        for (const [key, value] of Object.entries(mapping_config.updates ?? {})) {
          (root as unknown as Record<string, unknown>)[key] = value;
        }
      } else {
        const handling = rest.ImplicitMappingResponseHandling.create(model);
        op.responseHandling = handling;
        const root =
          importmappings.ImportObjectMappingElement.createInImplicitMappingResponseHandlingUnderRootMappingElement(
            handling
          );
        if (entity) root.entity = entity;
        for (const [key, value] of Object.entries(mapping_config.updates ?? {})) {
          (root as unknown as Record<string, unknown>)[key] = value;
        }
      }

      await commitWC(wc, model, `Set ${mapping_config.direction} mapping on operation "${op_name}" of "${service_name}"`);
      return ok(`Set ${mapping_config.direction} mapping on operation "${op_name}" of service "${service_name}".`);
    })
  );

  server.registerTool(
    "rest_test_operation",
    {
      description:
        "Call a LIVE running Mendix app's published REST endpoint directly (does not touch the Model SDK). " +
        "Builds the URL as `${app_url}${base_path ?? '/rest/' + service_name}/${op_name}` - this is a best-effort " +
        "guess since the real published REST base path is app-specific and configured via " +
        "rest_create_published_service's base_path, so pass base_path explicitly when known.",
      inputSchema: {
        app_url: z.string().describe("Base URL of the running app, e.g. https://myapp.mendixcloud.com"),
        service_name: z.string(),
        op_name: z.string(),
        base_path: z.string().optional().describe("Overrides the guessed `/rest/{service_name}` prefix"),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().default("GET"),
        params: z.record(z.string(), z.string()).optional().describe("Query parameters to append to the URL"),
      },
    },
    safe(async ({ app_url, service_name, op_name, base_path, method, params }) => {
      const trimmedBase = app_url.replace(/\/+$/, "");
      const prefix = base_path ? (base_path.startsWith("/") ? base_path : `/${base_path}`) : `/rest/${service_name}`;
      let url = `${trimmedBase}${prefix}/${op_name}`;
      if (params && Object.keys(params).length > 0) {
        url += `?${new URLSearchParams(params).toString()}`;
      }

      const res = await fetch(url, { method });
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Response wasn't JSON - keep the raw text.
      }

      return json({ url, method, status: res.status, ok: res.ok, body });
    })
  );
}
