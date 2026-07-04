import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { microflows, domainmodels, datatypes, texts, rest, type IModel } from "mendixmodelsdk";
import {
  commitWC,
  findDocument,
  findModule,
  getModel,
  getWorkingCopy,
  json,
  ok,
  safe,
  setText,
  splitQualifiedName,
} from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const PositionShape = z.object({ x: z.number(), y: z.number() }).optional();
type Position = { x: number; y: number };

/** Loads a document that is expected to be a Microflow or Nanoflow, throwing a descriptive error otherwise. */
async function getFlowBase(model: IModel, moduleName: string, flowName: string): Promise<microflows.MicroflowBase> {
  const doc = findDocument(model, moduleName, flowName);
  if (
    doc.structureTypeName !== microflows.Microflow.structureTypeName &&
    doc.structureTypeName !== microflows.Nanoflow.structureTypeName
  ) {
    throw new Error(`"${flowName}" in module "${moduleName}" is a ${doc.structureTypeName}, not a Microflow or Nanoflow`);
  }
  return (await doc.load()) as unknown as microflows.MicroflowBase;
}

/** Sets an element's canvas position if one was given. */
function setPosition(node: microflows.MicroflowObject, position?: Position) {
  if (position) node.relativeMiddlePoint = { x: position.x, y: position.y };
}

/** Recursively searches a MicroflowObjectCollection (and any nested loop bodies) for a node by id. */
function findNodeRecursive(collection: microflows.MicroflowObjectCollection, id: string): microflows.MicroflowObject | undefined {
  for (const obj of collection.objects) {
    if (obj.id === id) return obj;
    if (obj instanceof microflows.LoopedActivity && obj.objectCollection) {
      const found = findNodeRecursive(obj.objectCollection, id);
      if (found) return found;
    }
  }
  return undefined;
}

/** Finds a node by id anywhere in the flow, throwing a descriptive error if it does not exist. */
function requireNode(flow: microflows.MicroflowBase, id: string): microflows.MicroflowObject {
  const node = findNodeRecursive(flow.objectCollection, id);
  if (!node) throw new Error(`Activity/node "${id}" not found in flow "${flow.name}"`);
  return node;
}

/** Resolves a "Module.Entity" qualified name to a loaded domain model entity. */
async function resolveEntity(model: IModel, entityPath: string): Promise<domainmodels.IEntity> {
  const { moduleName, name } = splitQualifiedName(entityPath);
  const module = findModule(model, moduleName);
  const domainModel = await module.domainModel.load();
  const entity = domainModel.entities.find((e) => e.name === name);
  if (!entity) throw new Error(`Entity "${name}" not found in module "${moduleName}"`);
  return entity;
}

/**
 * Sets the message of a ShowMessageAction. A ShowMessage caption is a real `texts.Text`
 * (reached via ShowMessageAction.template -> TextTemplate.text), so the shared `setText`
 * helper is used to populate it for every configured project language. Async - await it.
 */
async function setShowMessageText(model: IModel, action: microflows.ShowMessageAction, message: string): Promise<void> {
  const template = microflows.TextTemplate.createInShowMessageActionUnderTemplate(action);
  const text = texts.Text.createInTextTemplateUnderText(template);
  await setText(model, text, message);
}

const ACTIVITY_TYPES = [
  "CreateObject",
  "ChangeObject",
  "DeleteObject",
  "RetrieveObjects",
  "CommitObject",
  "RollbackObject",
  "CreateVariable",
  "ChangeVariable",
  "CallMicroflow",
  "ShowMessage",
  "LogMessage",
  "AggregateList",
  "ChangeList",
] as const;
type ActivityType = (typeof ACTIVITY_TYPES)[number];

/**
 * Optional per-activity details the generic flow_add_activity tool can pass through so each
 * created action has its required properties filled in (rather than a bare skeleton that trips
 * Studio Pro consistency checks). Anything not supplied falls back to a safe default.
 */
interface ActionOptions {
  model: IModel;
  /** Resolved domain entity (for CreateObject / RetrieveObjects). */
  entity?: domainmodels.IEntity;
  /** Local (unqualified) entity name, used to build default variable names. */
  entityName?: string;
  /** The subject variable the action operates on (change/delete/commit/rollback/aggregate-input/change-list). */
  variableName?: string;
  /** The result/output variable name the action produces. */
  outputVariableName?: string;
  /** A microflow expression (change-variable value, change-list value, create-variable initial value). */
  expression?: string;
  /** User-visible message text (ShowMessage / LogMessage). */
  message?: string;
  /** Primitive type for a created variable. */
  varType?: VariableType;
}

/**
 * Creates the concrete microflow action object (e.g. CreateObjectAction) inside `activity`, wires it
 * in (the SDK's createIn() factories store the result on the container) and sets the properties Studio
 * Pro requires for the activity to be valid: target entity/variable names, an output/result variable
 * name (defaulted when the caller gave none), required nested source objects (e.g. a RetrieveAction's
 * DatabaseRetrieveSource + Range, a MicroflowCallAction's MicroflowCall, a ShowMessage's TextTemplate),
 * and sensible enum defaults. Reference-typed targets that cannot be defaulted (an entity for a create,
 * or the called microflow) are only set when supplied - use the dedicated tools or flow_configure_activity
 * to finish those. Async because ShowMessage text is written for every project language.
 */
async function createActionOfType(
  activityType: ActivityType,
  activity: microflows.ActionActivity,
  opts: ActionOptions
): Promise<microflows.MicroflowAction> {
  switch (activityType) {
    case "CreateObject": {
      const action = microflows.CreateObjectAction.createIn(activity);
      // entity is required for a valid Create; only settable when the caller passed entity_path.
      if (opts.entity) action.entity = opts.entity;
      // outputVariableName is required (empty = consistency error) - default from the entity name.
      action.outputVariableName = opts.outputVariableName ?? (opts.entityName ? `New${opts.entityName}` : "NewObject");
      return action;
    }
    case "ChangeObject": {
      const action = microflows.ChangeObjectAction.createIn(activity);
      // changeVariableName is the object being changed; no meaningful default beyond the caller's value.
      action.changeVariableName = opts.variableName ?? "";
      // NOTE: a fully valid change also needs at least one member change (items); those require an
      // attribute + value pair this generic tool has no inputs for - add them via flow_configure_activity.
      return action;
    }
    case "DeleteObject": {
      const action = microflows.DeleteAction.createIn(activity);
      action.deleteVariableName = opts.variableName ?? "";
      return action;
    }
    case "RetrieveObjects": {
      const action = microflows.RetrieveAction.createIn(activity);
      // retrieveSource is a required non-null child - always create it.
      const source = microflows.DatabaseRetrieveSource.createIn(action);
      if (opts.entity) source.entity = opts.entity;
      // Range is required on a DatabaseRetrieveSource; default to "retrieve the full list".
      microflows.ConstantRange.createInDatabaseRetrieveSourceUnderRange(source).singleObject = false;
      action.outputVariableName = opts.outputVariableName ?? (opts.entityName ? `${opts.entityName}List` : "ObjectList");
      return action;
    }
    case "CommitObject": {
      const action = microflows.CommitAction.createIn(activity);
      action.commitVariableName = opts.variableName ?? "";
      return action;
    }
    case "RollbackObject": {
      const action = microflows.RollbackAction.createIn(activity);
      action.rollbackVariableName = opts.variableName ?? "";
      return action;
    }
    case "CreateVariable": {
      const action = microflows.CreateVariableAction.createIn(activity);
      action.variableName = opts.variableName ?? opts.outputVariableName ?? "NewVariable";
      // variableType is a required non-null child - default to String.
      setVariableType(action, opts.varType ?? "String");
      if (opts.expression !== undefined) action.initialValue = opts.expression;
      return action;
    }
    case "ChangeVariable": {
      const action = microflows.ChangeVariableAction.createIn(activity);
      action.changeVariableName = opts.variableName ?? "";
      // value is the (required) new-value expression.
      if (opts.expression !== undefined) action.value = opts.expression;
      return action;
    }
    case "CallMicroflow": {
      const action = microflows.MicroflowCallAction.createIn(activity);
      // microflowCall is a required non-null child - create it so the structure is valid. The called
      // microflow itself cannot be defaulted here; use flow_call_microflow to wire a target + arguments.
      microflows.MicroflowCall.createIn(action);
      return action;
    }
    case "ShowMessage": {
      const action = microflows.ShowMessageAction.createIn(activity);
      await setShowMessageText(opts.model, action, opts.message ?? "");
      return action;
    }
    case "LogMessage": {
      const action = microflows.LogMessageAction.createIn(activity);
      // messageTemplate is a required non-null StringTemplate whose value is a plain .text string.
      const template = microflows.StringTemplate.createInLogMessageActionUnderMessageTemplate(action);
      template.text = opts.message ?? "";
      return action;
    }
    case "AggregateList": {
      const action = microflows.AggregateListAction.createIn(activity);
      action.inputListVariableName = opts.variableName ?? "";
      // aggregateFunction defaults to Count, which needs no attribute (so it stays valid with no extra input).
      action.aggregateFunction = microflows.AggregateFunctionEnum.Count;
      action.outputVariableName = opts.outputVariableName ?? "TotalCount";
      return action;
    }
    case "ChangeList": {
      const action = microflows.ChangeListAction.createIn(activity);
      action.changeVariableName = opts.variableName ?? "";
      // type defaults to Add; the value expression is required for Add/Remove/Set.
      action.type = microflows.ChangeListActionType.Add;
      if (opts.expression !== undefined) action.value = opts.expression;
      return action;
    }
  }
}

const VARIABLE_TYPES = ["String", "Integer", "Boolean", "DateTime", "Decimal", "Float"] as const;
type VariableType = (typeof VARIABLE_TYPES)[number];

/** Assigns a primitive datatypes.DataType to a CreateVariableAction's variableType property. */
function setVariableType(action: microflows.CreateVariableAction, varType: VariableType) {
  switch (varType) {
    case "String":
      datatypes.StringType.createInCreateVariableActionUnderVariableType(action);
      return;
    case "Integer":
      datatypes.IntegerType.createInCreateVariableActionUnderVariableType(action);
      return;
    case "Boolean":
      datatypes.BooleanType.createInCreateVariableActionUnderVariableType(action);
      return;
    case "DateTime":
      datatypes.DateTimeType.createInCreateVariableActionUnderVariableType(action);
      return;
    case "Decimal":
      datatypes.DecimalType.createInCreateVariableActionUnderVariableType(action);
      return;
    case "Float":
      datatypes.FloatType.createInCreateVariableActionUnderVariableType(action);
      return;
  }
}

const ERROR_HANDLING_TYPES = ["Rollback", "Custom", "CustomWithoutRollBack", "Continue", "Abort"] as const;
type ErrorHandlingTypeName = (typeof ERROR_HANDLING_TYPES)[number];

function toErrorHandlingType(handlerType: ErrorHandlingTypeName): microflows.ErrorHandlingType {
  switch (handlerType) {
    case "Rollback":
      return microflows.ErrorHandlingType.Rollback;
    case "Custom":
      return microflows.ErrorHandlingType.Custom;
    case "CustomWithoutRollBack":
      return microflows.ErrorHandlingType.CustomWithoutRollBack;
    case "Continue":
      return microflows.ErrorHandlingType.Continue;
    case "Abort":
      return microflows.ErrorHandlingType.Abort;
  }
}

export function registerFlowTools(server: McpServer) {
  // 1. flow_add_activity ----------------------------------------------------
  server.registerTool(
    "flow_add_activity",
    {
      description:
        "Add a generic activity (action node) to a microflow/nanoflow. Creates an ActionActivity wrapping " +
        "the matching concrete action (e.g. CreateObjectAction for \"CreateObject\") with its required " +
        "properties filled in - pass the optional detail inputs (entity_path, variable_name, " +
        "output_variable_name, expression, message, var_type) that apply to the chosen activity_type so the " +
        "activity is complete; anything omitted gets a safe default (and reference targets like an entity or " +
        "a called microflow can be finished later via flow_configure_activity). Some activity types have " +
        "dedicated, more complete tools (flow_add_retrieve, flow_add_commit, flow_call_microflow, " +
        "flow_add_variable) which are preferred when the needed inputs are known up front.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        activity_type: z.enum(ACTIVITY_TYPES),
        entity_path: z
          .string()
          .optional()
          .describe('Qualified entity name for CreateObject/RetrieveObjects, e.g. "MyModule.Customer"'),
        variable_name: z
          .string()
          .optional()
          .describe(
            "Subject variable the action operates on: the object for ChangeObject/DeleteObject/CommitObject/" +
              "RollbackObject, the list for AggregateList/ChangeList, or the new variable's name for CreateVariable"
          ),
        output_variable_name: z
          .string()
          .optional()
          .describe("Result variable name for CreateObject/RetrieveObjects/AggregateList (defaulted when omitted)"),
        expression: z
          .string()
          .optional()
          .describe("Microflow expression: value for ChangeVariable/ChangeList, or initial value for CreateVariable"),
        message: z.string().optional().describe("Message text for ShowMessage / LogMessage"),
        var_type: z.enum(VARIABLE_TYPES).optional().describe("Primitive type for CreateVariable (defaults to String)"),
        position: PositionShape,
      },
    },
    safe(async ({ app_id, module_name, flow_name, activity_type, entity_path, variable_name, output_variable_name, expression, message, var_type, position }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      let entity: domainmodels.IEntity | undefined;
      let entityName: string | undefined;
      if (entity_path !== undefined) {
        entity = await resolveEntity(model, entity_path);
        entityName = splitQualifiedName(entity_path).name;
      }

      const activity = microflows.ActionActivity.createIn(flow.objectCollection);
      await createActionOfType(activity_type, activity, {
        model,
        entity,
        entityName,
        variableName: variable_name,
        outputVariableName: output_variable_name,
        expression,
        message,
        varType: var_type,
      });
      setPosition(activity, position);

      await commitWC(wc, model, `Add ${activity_type} activity to "${flow_name}" in ${module_name}`);
      return ok(`Created ${activity_type} activity (id: ${activity.id}) in "${module_name}.${flow_name}"`);
    })
  );

  // 2. flow_add_decision ------------------------------------------------------
  server.registerTool(
    "flow_add_decision",
    {
      description: "Add an exclusive split (decision) node with an expression condition to a microflow",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        expression: z.string().describe('Boolean microflow expression, e.g. "$Customer/Active = true"'),
        position: PositionShape,
      },
    },
    safe(async ({ app_id, module_name, flow_name, expression, position }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const split = microflows.ExclusiveSplit.createIn(flow.objectCollection);
      // splitCondition is a required non-null child; createIn stores it on the split automatically.
      const condition = microflows.ExpressionSplitCondition.createIn(split);
      condition.expression = expression;
      // Give the decision a non-empty caption (Studio Pro shows this as the decision's question).
      split.caption = expression;
      setPosition(split, position);

      await commitWC(wc, model, `Add decision to "${flow_name}" in ${module_name}`);
      return ok(`Created decision (id: ${split.id}) with condition "${expression}" in "${module_name}.${flow_name}"`);
    })
  );

  // 3. flow_connect_activities -------------------------------------------------
  server.registerTool(
    "flow_connect_activities",
    {
      description:
        "Connect two nodes in a microflow with a sequence flow. If `condition` is given, it is applied as " +
        "an enumeration case value on the sequence flow (the standard way boolean split branches, e.g. " +
        '"true"/"false", are represented) - meaningful when `from_id` is a decision (exclusive split) node.',
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        from_id: z.string(),
        to_id: z.string(),
        condition: z.string().optional().describe('Case value for a split branch, e.g. "true" or "false"'),
      },
    },
    safe(async ({ app_id, module_name, flow_name, from_id, to_id, condition }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const origin = requireNode(flow, from_id);
      const destination = requireNode(flow, to_id);

      const seqFlow = microflows.SequenceFlow.createIn(flow);
      seqFlow.origin = origin;
      seqFlow.destination = destination;
      if (condition !== undefined) {
        const caseValue = microflows.EnumerationCase.createInSequenceFlowUnderCaseValues(seqFlow);
        caseValue.value = condition;
      }

      await commitWC(wc, model, `Connect "${from_id}" to "${to_id}" in "${flow_name}"`);
      return ok(`Connected ${from_id} -> ${to_id} (sequence flow id: ${seqFlow.id})${condition ? ` with case "${condition}"` : ""}`);
    })
  );

  // 4. flow_configure_activity --------------------------------------------------
  server.registerTool(
    "flow_configure_activity",
    {
      description:
        "Apply a set of property updates (key-value pairs) to the concrete action inside an existing " +
        "ActionActivity, e.g. { entityQualifiedName: \"MyModule.Customer\", outputVariableName: \"NewCustomer\" }. " +
        "Only scalar/reference properties can be set this way - nested objects (e.g. a ShowMessage's " +
        "text template) are not supported by this generic setter.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        activity_id: z.string(),
        config: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ app_id, module_name, flow_name, activity_id, config }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const node = requireNode(flow, activity_id);
      if (!(node instanceof microflows.ActionActivity)) {
        throw new Error(`Node "${activity_id}" is a ${node.structureTypeName}, not an ActionActivity`);
      }
      const action = node.action;
      if (!action) throw new Error(`ActionActivity "${activity_id}" has no action configured yet`);

      for (const [key, value] of Object.entries(config)) {
        (action as unknown as Record<string, unknown>)[key] = value;
      }

      await commitWC(wc, model, `Configure activity "${activity_id}" in "${flow_name}"`);
      return ok(`Updated activity "${activity_id}" (${action.structureTypeName}) with ${Object.keys(config).length} propert${Object.keys(config).length === 1 ? "y" : "ies"}`);
    })
  );

  // 5. flow_add_variable ------------------------------------------------------
  server.registerTool(
    "flow_add_variable",
    {
      description: "Add a create-variable activity to a microflow",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        var_name: z.string(),
        var_type: z.enum(VARIABLE_TYPES),
        initial_value: z.string().optional().describe("Microflow expression for the initial value"),
      },
    },
    safe(async ({ app_id, module_name, flow_name, var_name, var_type, initial_value }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const activity = microflows.ActionActivity.createIn(flow.objectCollection);
      const action = microflows.CreateVariableAction.createIn(activity);
      action.variableName = var_name;
      setVariableType(action, var_type);
      if (initial_value !== undefined) action.initialValue = initial_value;

      await commitWC(wc, model, `Add variable "${var_name}" to "${flow_name}" in ${module_name}`);
      return ok(`Created ${var_type} variable "${var_name}" (activity id: ${activity.id}) in "${module_name}.${flow_name}"`);
    })
  );

  // 6. flow_add_retrieve --------------------------------------------------------
  server.registerTool(
    "flow_add_retrieve",
    {
      description: "Add a database retrieve activity (retrieve a list of objects by entity) to a microflow",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.Customer"'),
        xpath: z.string().optional().describe('XPath constraint, e.g. "[Active = true()]"'),
        range: z.number().optional().describe("If given, limits the retrieve to this many objects (offset 0). Omit to retrieve the full list."),
        position: PositionShape,
      },
    },
    safe(async ({ app_id, module_name, flow_name, entity_path, xpath, range, position }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);
      const entity = await resolveEntity(model, entity_path);

      const activity = microflows.ActionActivity.createIn(flow.objectCollection);
      const action = microflows.RetrieveAction.createIn(activity);
      const source = microflows.DatabaseRetrieveSource.createIn(action);
      source.entity = entity;
      if (xpath !== undefined) source.xPathConstraint = xpath;
      if (range !== undefined) {
        const customRange = microflows.CustomRange.createInDatabaseRetrieveSourceUnderRange(source);
        customRange.limitExpression = String(range);
        customRange.offsetExpression = "0";
      } else {
        microflows.ConstantRange.createInDatabaseRetrieveSourceUnderRange(source).singleObject = false;
      }
      const { name: entityName } = splitQualifiedName(entity_path);
      action.outputVariableName = `${entityName}List`;
      setPosition(activity, position);

      await commitWC(wc, model, `Add retrieve of "${entity_path}" to "${flow_name}" in ${module_name}`);
      return ok(`Created retrieve of "${entity_path}" into "${action.outputVariableName}" (activity id: ${activity.id})`);
    })
  );

  // 7. flow_add_commit ----------------------------------------------------------
  server.registerTool(
    "flow_add_commit",
    {
      description: "Add a commit-object activity to a microflow",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        variable_name: z.string(),
        position: PositionShape,
      },
    },
    safe(async ({ app_id, module_name, flow_name, variable_name, position }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const activity = microflows.ActionActivity.createIn(flow.objectCollection);
      const action = microflows.CommitAction.createIn(activity);
      action.commitVariableName = variable_name;
      setPosition(activity, position);

      await commitWC(wc, model, `Add commit of "${variable_name}" to "${flow_name}" in ${module_name}`);
      return ok(`Created commit of "${variable_name}" (activity id: ${activity.id}) in "${module_name}.${flow_name}"`);
    })
  );

  // 8. flow_add_loop --------------------------------------------------------------
  server.registerTool(
    "flow_add_loop",
    {
      description: "Add a loop (looped activity) over a list variable to a microflow. The loop body is empty; " +
        "add activities to it with flow_add_activity using an id returned by flow_get_activities for the loop node.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        iterator_name: z.string().describe("Name of the loop variable exposed inside the loop body"),
        list_var: z.string().describe("Name of the list variable being iterated"),
        position: PositionShape,
      },
    },
    safe(async ({ app_id, module_name, flow_name, iterator_name, list_var, position }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const loop = microflows.LoopedActivity.createIn(flow.objectCollection);
      microflows.MicroflowObjectCollection.createInLoopedActivityUnderObjectCollection(loop);
      const loopSource = microflows.IterableList.createIn(loop);
      loopSource.listVariableName = list_var;
      loopSource.variableName = iterator_name;
      setPosition(loop, position);

      await commitWC(wc, model, `Add loop over "${list_var}" to "${flow_name}" in ${module_name}`);
      return ok(`Created loop (id: ${loop.id}) iterating "${list_var}" as "${iterator_name}" in "${module_name}.${flow_name}"`);
    })
  );

  // 9. flow_add_error_handler --------------------------------------------------------
  server.registerTool(
    "flow_add_error_handler",
    {
      description:
        "Set the error-handling type of an existing ActionActivity's action. Note: \"Custom\" and " +
        "\"CustomWithoutRollBack\" additionally require a dedicated error-handling sequence flow leaving the " +
        "activity (create one with flow_connect_activities and mark it as the error path); this tool only sets " +
        "the errorHandlingType property itself.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        activity_id: z.string(),
        handler_type: z.enum(ERROR_HANDLING_TYPES),
      },
    },
    safe(async ({ app_id, module_name, flow_name, activity_id, handler_type }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const node = requireNode(flow, activity_id);
      if (!(node instanceof microflows.ActionActivity)) {
        throw new Error(`Node "${activity_id}" is a ${node.structureTypeName}, not an ActionActivity`);
      }
      const action = node.action;
      if (!action) throw new Error(`ActionActivity "${activity_id}" has no action configured yet`);
      action.errorHandlingType = toErrorHandlingType(handler_type);

      await commitWC(wc, model, `Set error handling on "${activity_id}" to "${handler_type}"`);
      return ok(`Set error handling on activity "${activity_id}" to "${handler_type}"`);
    })
  );

  // 10. flow_call_microflow --------------------------------------------------------
  server.registerTool(
    "flow_call_microflow",
    {
      description: "Add an activity that calls another microflow, with optional parameter argument mappings",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        target_mf: z.string().describe('Qualified microflow name, e.g. "MyModule.SubMicroflow"'),
        param_mapping: z
          .record(z.string(), z.string())
          .optional()
          .describe("Map of target microflow parameter name -> microflow expression argument"),
        position: PositionShape,
      },
    },
    safe(async ({ app_id, module_name, flow_name, target_mf, param_mapping, position }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const { moduleName: targetModule, name: targetName } = splitQualifiedName(target_mf);
      const targetDoc = findDocument(model, targetModule, targetName);
      if (targetDoc.structureTypeName !== microflows.Microflow.structureTypeName) {
        throw new Error(`"${target_mf}" is a ${targetDoc.structureTypeName}, not a Microflow`);
      }
      const targetFlow = (await targetDoc.load()) as unknown as microflows.Microflow;

      const activity = microflows.ActionActivity.createIn(flow.objectCollection);
      const action = microflows.MicroflowCallAction.createIn(activity);
      const call = microflows.MicroflowCall.createIn(action);
      call.microflow = targetFlow;

      for (const [paramName, argument] of Object.entries(param_mapping ?? {})) {
        const paramNode = targetFlow.objectCollection.objects.find(
          (o) =>
            o.structureTypeName === microflows.MicroflowParameterObject.structureTypeName &&
            (o as unknown as microflows.MicroflowParameterObject).name === paramName
        );
        if (!paramNode) throw new Error(`Parameter "${paramName}" not found in target microflow "${target_mf}"`);
        const mapping = microflows.MicroflowCallParameterMapping.createIn(call);
        mapping.parameter = paramNode as unknown as microflows.IMicroflowParameter;
        mapping.argument = argument;
      }

      // When the target microflow returns a value, Studio Pro expects the call to capture it in an
      // output variable; when it returns nothing (Void), no output variable must be set. Default the
      // captured-variable name from the target's own name so the activity is complete either way.
      const returnsValue = !(targetFlow.microflowReturnType instanceof datatypes.VoidType);
      action.useReturnVariable = returnsValue;
      if (returnsValue) action.outputVariableName = `${targetName}_Result`;

      setPosition(activity, position);

      await commitWC(wc, model, `Add call to "${target_mf}" in "${flow_name}"`);
      return ok(
        `Created call to "${target_mf}" (activity id: ${activity.id}) in "${module_name}.${flow_name}"` +
          (returnsValue ? `, capturing the return value in "${action.outputVariableName}"` : "")
      );
    })
  );

  // 11. flow_call_rest_service --------------------------------------------------------
  server.registerTool(
    "flow_call_rest_service",
    {
      description:
        "Add an activity that calls an operation on an already-published consumed REST service " +
        "(RestOperationCallAction). Best-effort: the ConsumedRestService document named `service_name` must " +
        "already exist in `module_name` with an operation named `operation_name` (e.g. created via Studio Pro " +
        "or a REST-import tool) - this tool does not create REST services or map individual operation " +
        "parameters, it only wires the call and an output variable.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
        service_name: z.string().describe("Name of the ConsumedRestService document, expected in module_name"),
        operation_name: z.string(),
        position: PositionShape,
      },
    },
    safe(async ({ app_id, module_name, flow_name, service_name, operation_name, position }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const flow = await getFlowBase(model, module_name, flow_name);

      const serviceDoc = findDocument(model, module_name, service_name);
      if (serviceDoc.structureTypeName !== rest.ConsumedRestService.structureTypeName) {
        throw new Error(`"${service_name}" is a ${serviceDoc.structureTypeName}, not a ConsumedRestService`);
      }
      const service = (await serviceDoc.load()) as unknown as rest.ConsumedRestService;
      const operation = service.operations.find((o) => o.name === operation_name);
      if (!operation) throw new Error(`Operation "${operation_name}" not found on consumed REST service "${service_name}"`);

      const activity = microflows.ActionActivity.createIn(flow.objectCollection);
      const action = microflows.RestOperationCallAction.createIn(activity);
      action.operation = operation;
      const outputVariable = microflows.OutputVariable.createIn(action);
      outputVariable.variableName = `${operation_name}Result`;
      setPosition(activity, position);

      await commitWC(wc, model, `Add REST call to "${service_name}.${operation_name}" in "${flow_name}"`);
      return ok(
        `Created REST call to "${service_name}.${operation_name}" (activity id: ${activity.id}), ` +
          `output variable "${outputVariable.variableName}". Parameter values were not mapped - use ` +
          `flow_configure_activity or edit the operation's parameterMappings/queryParameterMappings directly if needed.`
      );
    })
  );

  // 12. flow_get_activities --------------------------------------------------------
  server.registerTool(
    "flow_get_activities",
    {
      description: "List all nodes (activities, splits, events, loops, ...) in a microflow/nanoflow with their id, type and position",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        flow_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, flow_name }) => {
      const model = await getModel(app_id);
      const flow = await getFlowBase(model, module_name, flow_name);

      const describe = (o: microflows.MicroflowObject): Record<string, unknown> => ({
        id: o.id,
        type: o.structureTypeName,
        position: { x: o.relativeMiddlePoint.x, y: o.relativeMiddlePoint.y },
        ...(o instanceof microflows.LoopedActivity && o.objectCollection
          ? { loopBody: o.objectCollection.objects.map(describe) }
          : {}),
      });

      return json({
        flow: flow_name,
        activities: flow.objectCollection.objects.map(describe),
      });
    })
  );

  // 13. flow_run_microflow --------------------------------------------------------
  server.registerTool(
    "flow_run_microflow",
    {
      description:
        "Run a microflow on a LIVE running Mendix app via its Runtime API (does not touch the Model SDK). " +
        "Requires MENDIX_RUNTIME_TOKEN to be set in the environment.",
      inputSchema: {
        app_id: z.string().describe("Mendix app id (kept for reference/consistency; not used to reach the runtime - app_url is)"),
        app_url: z.string().url().describe("Base URL of the running app, e.g. https://myapp.mendixcloud.com"),
        module_name: z.string(),
        flow_name: z.string(),
        params: z.record(z.string(), z.unknown()).optional().describe("Microflow parameter name -> value"),
      },
    },
    safe(async ({ app_url, module_name, flow_name, params }) => {
      const token = process.env.MENDIX_RUNTIME_TOKEN;
      if (!token) throw new Error("MENDIX_RUNTIME_TOKEN is not set in the environment");

      const endpoint = new URL("/rest/runtime/v1/microflows/run", app_url);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ microflow: `${module_name}.${flow_name}`, params: params ?? {} }),
      });
      if (!res.ok) throw new Error(`Microflow run failed: ${res.status} ${await res.text()}`);
      const data = await res.json();
      return ok(JSON.stringify(data, null, 2));
    })
  );
}
