import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { json, ok, pedCreate, pedFind, pedRead, pedUpdate, safe } from "../mendix-client.js";

const VARIABLE_TYPES = ["String", "Integer", "Boolean", "DateTime", "Decimal", "Float"] as const;
const ERROR_HANDLING = ["Rollback", "Custom", "CustomWithoutRollBack", "Continue", "Abort"] as const;

// ---------------------------------------------------------------------------
// Microflow facade over Studio Pro's local ped_* API.
//
// CREATE (ped_create_document, simplified schema): { name, objects: [...], flows: [...] }
//   where a flow is { originId: "$id(/objects/N)", destinationId: "$id(/objects/M)", caseValue? }.
// READ/UPDATE (the real model), nodes live under objectCollection:
//   - nodes:   /objectCollection/objects
//   - flows:   /flows            (by-id refs use $id(/objectCollection/objects/N))
// Nodes are $abstractElement (StartEvent, EndEvent, ActionActivity, ExclusiveSplit,
// LoopedActivity, ExclusiveMerge, ...). See the "microflow-common" skill (via read_skill)
// for the full connection rules.
//
// This facade covers create + read + structural editing (connect/decision/delete).
// For rich per-activity construction (create/change/retrieve/commit/call), build the
// ActionActivity element with ped_get_schema + ped_update_document — that is how
// Studio Pro's own engine expects microflow bodies to be assembled.
// ---------------------------------------------------------------------------

const MF_TYPE = "Microflows$Microflow";

const START_X = 60;
const END_X = 480;
const ROW_Y = 100;

const OBJECTS_PATH = "/objectCollection/objects";

/** Adds an ActionActivity wrapping `action` to a microflow's object collection. */
async function addActivity(qn: string, action: Record<string, unknown>, position?: { x: number; y: number }) {
  const activity = {
    $Type: "Microflows$ActionActivity",
    relativeMiddlePoint: position ?? { x: 260, y: ROW_Y },
    action,
  };
  await pedUpdate(MF_TYPE, qn, [{ path: OBJECTS_PATH, operation: { type: "add", value: activity } }]);
}

/** Reads a microflow's node list (index + type) from /objectCollection/objects. */
async function readObjects(qualifiedName: string): Promise<{ type: string; index: number }[]> {
  const res = await pedRead<{ results: { result: { objects?: { $Type: string }[] } }[] }>(
    MF_TYPE,
    qualifiedName,
    ["/objectCollection"]
  );
  const objects = res.results?.[0]?.result?.objects ?? [];
  return objects.map((o, index) => ({ type: o.$Type, index }));
}

export function registerFlowTools(server: McpServer) {
  server.registerTool(
    "flow_create",
    {
      description:
        "Create a new microflow, pre-populated with a Start event, an End event, and the sequence flow between " +
        "them (a valid empty flow ready for activities). Convention: names start with ACT_.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        folder_path: z.string().optional(),
      },
    },
    safe(async ({ module_name, flow_name, folder_path }) => {
      const found = await pedFind(module_name, MF_TYPE);
      if (found.foundDocuments?.some((d) => d.qualifiedName === `${module_name}.${flow_name}`)) {
        throw new Error(`Microflow "${flow_name}" already exists in module "${module_name}"`);
      }
      const content = {
        name: flow_name,
        objects: [
          { $Type: "Microflows$StartEvent", relativeMiddlePoint: { x: START_X, y: ROW_Y }, size: { width: 30, height: 30 } },
          { $Type: "Microflows$EndEvent", relativeMiddlePoint: { x: END_X, y: ROW_Y }, size: { width: 30, height: 30 } },
        ],
        flows: [{ originId: "$id(/objects/0)", destinationId: "$id(/objects/1)", originConnectionIndex: 1, destinationConnectionIndex: 3 }],
      };
      await pedCreate([
        {
          documentType: MF_TYPE,
          moduleName: module_name,
          documentName: flow_name,
          documentContent: content,
          ...(folder_path ? { folderPath: folder_path } : {}),
        },
      ]);
      return ok(`Created microflow "${module_name}.${flow_name}" (Start -> End).`);
    })
  );

  server.registerTool(
    "flow_get_activities",
    {
      description: "List all nodes in a microflow with their index, id and type.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
      },
    },
    safe(async ({ module_name, flow_name }) => {
      const objects = await readObjects(`${module_name}.${flow_name}`);
      return json({ flow: `${module_name}.${flow_name}`, objects });
    })
  );

  server.registerTool(
    "flow_add_decision",
    {
      description:
        "Add an ExclusiveSplit (decision) node with a boolean/enum condition to a microflow. Remember: after " +
        "adding, you must add outgoing flows covering every case (true/false for boolean; every value + '(empty)' " +
        "for enums) via flow_connect_activities.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        expression: z.string().describe('Condition expression, e.g. "$Customer/Active"'),
        caption: z.string().optional(),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, expression, caption, position }) => {
      const split = {
        $Type: "Microflows$ExclusiveSplit",
        caption: caption ?? expression,
        relativeMiddlePoint: position ?? { x: 260, y: ROW_Y },
        expressionSplitCondition: expression,
      };
      await pedUpdate(MF_TYPE, `${module_name}.${flow_name}`, [
        { path: OBJECTS_PATH, operation: { type: "add", value: split } },
      ]);
      return ok(`Added decision (condition "${expression}") to "${module_name}.${flow_name}". Now add its outgoing case flows.`);
    })
  );

  server.registerTool(
    "flow_connect_activities",
    {
      description:
        "Connect two nodes with a sequence flow (by their zero-based /objects index). For a decision (ExclusiveSplit) " +
        "branch, pass case_value ('true'/'false', an enum value, or '(empty)').",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        from_index: z.number().int().min(0),
        to_index: z.number().int().min(0),
        case_value: z.string().optional(),
      },
    },
    safe(async ({ module_name, flow_name, from_index, to_index, case_value }) => {
      const flow: Record<string, unknown> = {
        $Type: "Microflows$SequenceFlow",
        originId: `$id(${OBJECTS_PATH}/${from_index})`,
        destinationId: `$id(${OBJECTS_PATH}/${to_index})`,
        originConnectionIndex: 1,
        destinationConnectionIndex: 3,
      };
      if (case_value !== undefined) flow.caseValue = { enumerationCase: case_value };
      await pedUpdate(MF_TYPE, `${module_name}.${flow_name}`, [
        { path: "/flows", operation: { type: "add", value: flow } },
      ]);
      return ok(
        `Connected /objects/${from_index} -> /objects/${to_index} in "${module_name}.${flow_name}"` +
          (case_value !== undefined ? ` (case "${case_value}")` : "") + "."
      );
    })
  );

  server.registerTool(
    "flow_delete_element",
    {
      description:
        "Delete a node (by /objects index) or a flow (by /flows index) from a microflow. Deleting a node auto-removes " +
        "its connected flows. Use flow_get_activities / ped_read_document to find indices first.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        object_index: z.number().int().min(0).optional(),
        flow_index: z.number().int().min(0).optional(),
      },
    },
    safe(async ({ module_name, flow_name, object_index, flow_index }) => {
      const qn = `${module_name}.${flow_name}`;
      if (object_index !== undefined) {
        await pedUpdate(MF_TYPE, qn, [{ path: OBJECTS_PATH, operation: { type: "remove", index: object_index } }]);
        return ok(`Deleted node ${object_index} from "${qn}".`);
      }
      if (flow_index !== undefined) {
        await pedUpdate(MF_TYPE, qn, [{ path: "/flows", operation: { type: "remove", index: flow_index } }]);
        return ok(`Deleted /flows/${flow_index} from "${qn}".`);
      }
      throw new Error("Provide either object_index or flow_index");
    })
  );

  server.registerTool(
    "flow_add_activity",
    {
      description:
        "Add a simple ActionActivity to a microflow. Supported here: ShowMessage and LogMessage (a message string). " +
        "For data activities (create/change/retrieve/commit/call-microflow), assemble the ActionActivity with " +
        "ped_get_schema + ped_update_document (see the microflow-common skill) — those actions have required nested " +
        "structure beyond a simple message.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        activity_type: z.enum(["ShowMessage", "LogMessage"]),
        message: z.string(),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, activity_type, message, position }) => {
      const action =
        activity_type === "ShowMessage"
          ? { $Type: "Microflows$ShowMessageAction", type: "Information", template: { text: message, arguments: [] } }
          : { $Type: "Microflows$LogMessageAction", level: "Info", messageTemplate: { text: message, arguments: [] } };
      const activity = {
        $Type: "Microflows$ActionActivity",
        relativeMiddlePoint: position ?? { x: 260, y: ROW_Y },
        action,
      };
      await pedUpdate(MF_TYPE, `${module_name}.${flow_name}`, [
        { path: OBJECTS_PATH, operation: { type: "add", value: activity } },
      ]);
      return ok(`Added ${activity_type} activity to "${module_name}.${flow_name}". Connect it with flow_connect_activities.`);
    })
  );

  server.registerTool(
    "flow_add_variable",
    {
      description: "Add a Create Variable activity (a typed variable with an optional initial-value expression).",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        var_name: z.string(),
        var_type: z.enum(VARIABLE_TYPES),
        initial_value: z.string().optional().describe("Microflow expression for the initial value"),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, var_name, var_type, initial_value, position }) => {
      await addActivity(
        `${module_name}.${flow_name}`,
        {
          $Type: "Microflows$CreateVariableAction",
          variableName: var_name,
          variableType: var_type,
          ...(initial_value !== undefined ? { initialValue: initial_value } : {}),
        },
        position
      );
      return ok(`Added variable "${var_name}" (${var_type}) to "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_add_retrieve",
    {
      description: "Add a database Retrieve activity (retrieve objects of an entity, optional XPath).",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.Customer"'),
        xpath: z.string().optional().describe('XPath constraint, e.g. "[Active = true()]"'),
        output_variable_name: z.string().optional(),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, entity_path, xpath, output_variable_name, position }) => {
      const entityName = entity_path.split(".").pop() ?? "Object";
      await addActivity(
        `${module_name}.${flow_name}`,
        {
          $Type: "Microflows$RetrieveAction",
          outputVariableName: output_variable_name ?? `${entityName}List`,
          byDatabaseQuery: { entity: entity_path, ...(xpath ? { xPathConstraint: xpath } : {}) },
        },
        position
      );
      return ok(`Added retrieve of "${entity_path}" to "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_add_commit",
    {
      description: "Add a Commit activity that commits the object(s) held by a variable.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        variable_name: z.string(),
        with_events: z.boolean().optional().default(true),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, variable_name, with_events, position }) => {
      await addActivity(
        `${module_name}.${flow_name}`,
        { $Type: "Microflows$CommitAction", commitVariableName: variable_name, withEvents: with_events },
        position
      );
      return ok(`Added commit of "${variable_name}" to "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_call_microflow",
    {
      description: "Add an activity that calls another microflow.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        target_mf: z.string().describe('Qualified microflow name, e.g. "MyModule.SubFlow"'),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, target_mf, position }) => {
      await addActivity(
        `${module_name}.${flow_name}`,
        { $Type: "Microflows$MicroflowCallAction", microflowCall: { $Type: "Microflows$MicroflowCall", microflow: target_mf } },
        position
      );
      return ok(`Added call to "${target_mf}" in "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_add_loop",
    {
      description:
        "Add a Loop (LoopedActivity) iterating a list variable. The loop body starts empty; add activities to it " +
        "via ped_update_document at /objectCollection/objects/<loopIndex>/objects (see microflow-common skill).",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        list_var: z.string().describe("Name of the list variable to iterate"),
        iterator_name: z.string().describe("Name of the loop iterator variable"),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, list_var, iterator_name, position }) => {
      await pedUpdate(MF_TYPE, `${module_name}.${flow_name}`, [
        {
          path: OBJECTS_PATH,
          operation: {
            type: "add",
            value: {
              $Type: "Microflows$LoopedActivity",
              relativeMiddlePoint: position ?? { x: 260, y: ROW_Y },
              iterableListSource: { $Type: "Microflows$ListIterationSource", listVariableName: list_var, iteratorVariableName: iterator_name },
              objects: [],
            },
          },
        },
      ]);
      return ok(`Added loop over "${list_var}" (iterator "${iterator_name}") to "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_add_error_handler",
    {
      description:
        "Set the error-handling type of an existing activity's action (by /objects index). Custom types also need " +
        "a dedicated error-path sequence flow (add via flow_connect_activities).",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        object_index: z.number().int().min(0),
        handler_type: z.enum(ERROR_HANDLING),
      },
    },
    safe(async ({ module_name, flow_name, object_index, handler_type }) => {
      await pedUpdate(MF_TYPE, `${module_name}.${flow_name}`, [
        { path: `${OBJECTS_PATH}/${object_index}/action/errorHandlingType`, operation: { type: "set", value: handler_type } },
      ]);
      return ok(`Set error handling on node ${object_index} to "${handler_type}" in "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_configure_activity",
    {
      description:
        "Apply scalar property updates to an existing activity's action (by /objects index), e.g. " +
        '{"outputVariableName":"NewCustomer"}. Nested elements should use ped_update_document.',
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        object_index: z.number().int().min(0),
        config: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ module_name, flow_name, object_index, config }) => {
      const ops = Object.entries(config).map(([key, value]) => ({
        path: `${OBJECTS_PATH}/${object_index}/action/${key}`,
        operation: { type: "set" as const, value },
      }));
      if (ops.length === 0) throw new Error("No config provided");
      await pedUpdate(MF_TYPE, `${module_name}.${flow_name}`, ops);
      return ok(`Configured node ${object_index} in "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_call_rest_service",
    {
      description:
        "Add an activity calling an operation of a consumed REST service. Best-effort: the service/operation must " +
        "already exist. Complex parameter mapping should be finished via ped_update_document or Studio Pro.",
      inputSchema: {
        module_name: z.string(),
        flow_name: z.string(),
        service_name: z.string(),
        operation_name: z.string(),
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      },
    },
    safe(async ({ module_name, flow_name, service_name, operation_name, position }) => {
      await addActivity(
        `${module_name}.${flow_name}`,
        {
          $Type: "Microflows$RestCallAction",
          operation: `${module_name}.${service_name}.${operation_name}`,
        },
        position
      );
      return ok(`Added REST call to "${service_name}.${operation_name}" in "${module_name}.${flow_name}".`);
    })
  );

  server.registerTool(
    "flow_run_microflow",
    {
      description:
        "Run a microflow on a LIVE running app via its Runtime API (does not touch the model). Requires " +
        "MENDIX_RUNTIME_TOKEN and the app URL (e.g. local http://localhost:8080).",
      inputSchema: {
        app_url: z.string().describe("Base URL of the running app, e.g. http://localhost:8080"),
        module_name: z.string(),
        flow_name: z.string(),
        params: z.record(z.string(), z.unknown()).optional(),
      },
    },
    safe(async ({ app_url, module_name, flow_name, params }) => {
      const token = process.env.MENDIX_RUNTIME_TOKEN;
      if (!token) throw new Error("MENDIX_RUNTIME_TOKEN is not set in the environment");
      const endpoint = new URL("/rest/runtime/v1/microflows/run", app_url);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ microflow: `${module_name}.${flow_name}`, params: params ?? {} }),
      });
      if (!res.ok) throw new Error(`Microflow run failed: ${res.status} ${await res.text()}`);
      return ok(JSON.stringify(await res.json(), null, 2));
    })
  );
}
