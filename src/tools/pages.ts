import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pages, domainmodels, texts, type IModel, type IList } from "mendixmodelsdk";
import {
  commitWC,
  findDocument,
  findModule,
  getWorkingCopy,
  ok,
  safe,
  setText,
  splitQualifiedName,
} from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Widget type support
// ---------------------------------------------------------------------------
// A curated, useful subset of the Mendix widget palette. Every factory method
// name below was confirmed against node_modules/mendixmodelsdk/src/gen/pages.d.ts
// before being used - the SDK's widget classes each expose a verbose,
// per-container-type set of `createIn<Container>UnderWidgets` factories rather
// than a single generic "add child" API.
const WIDGET_TYPES = [
  "TextBox",
  "Label",
  "DynamicText",
  "TextArea",
  "CheckBox",
  "DropDown",
  "DataView",
  "ListView",
  "DataGrid",
  "DivContainer",
  "GroupBox",
  "ActionButton",
] as const;
type WidgetType = (typeof WIDGET_TYPES)[number];

interface WidgetFactories {
  arg: (container: pages.LayoutCallArgument) => pages.Widget;
  div: (container: pages.DivContainer) => pages.Widget;
  group: (container: pages.GroupBox) => pages.Widget;
}

const WIDGET_FACTORIES: Record<WidgetType, WidgetFactories> = {
  TextBox: {
    arg: pages.TextBox.createInLayoutCallArgumentUnderWidgets,
    div: pages.TextBox.createInDivContainerUnderWidgets,
    group: pages.TextBox.createInGroupBoxUnderWidgets,
  },
  Label: {
    arg: pages.Label.createInLayoutCallArgumentUnderWidgets,
    div: pages.Label.createInDivContainerUnderWidgets,
    group: pages.Label.createInGroupBoxUnderWidgets,
  },
  DynamicText: {
    arg: pages.DynamicText.createInLayoutCallArgumentUnderWidgets,
    div: pages.DynamicText.createInDivContainerUnderWidgets,
    group: pages.DynamicText.createInGroupBoxUnderWidgets,
  },
  TextArea: {
    arg: pages.TextArea.createInLayoutCallArgumentUnderWidgets,
    div: pages.TextArea.createInDivContainerUnderWidgets,
    group: pages.TextArea.createInGroupBoxUnderWidgets,
  },
  CheckBox: {
    arg: pages.CheckBox.createInLayoutCallArgumentUnderWidgets,
    div: pages.CheckBox.createInDivContainerUnderWidgets,
    group: pages.CheckBox.createInGroupBoxUnderWidgets,
  },
  DropDown: {
    arg: pages.DropDown.createInLayoutCallArgumentUnderWidgets,
    div: pages.DropDown.createInDivContainerUnderWidgets,
    group: pages.DropDown.createInGroupBoxUnderWidgets,
  },
  DataView: {
    arg: pages.DataView.createInLayoutCallArgumentUnderWidgets,
    div: pages.DataView.createInDivContainerUnderWidgets,
    group: pages.DataView.createInGroupBoxUnderWidgets,
  },
  ListView: {
    arg: pages.ListView.createInLayoutCallArgumentUnderWidgets,
    div: pages.ListView.createInDivContainerUnderWidgets,
    group: pages.ListView.createInGroupBoxUnderWidgets,
  },
  DataGrid: {
    arg: pages.DataGrid.createInLayoutCallArgumentUnderWidgets,
    div: pages.DataGrid.createInDivContainerUnderWidgets,
    group: pages.DataGrid.createInGroupBoxUnderWidgets,
  },
  DivContainer: {
    arg: pages.DivContainer.createInLayoutCallArgumentUnderWidgets,
    div: pages.DivContainer.createInDivContainerUnderWidgets,
    group: pages.DivContainer.createInGroupBoxUnderWidgets,
  },
  GroupBox: {
    arg: pages.GroupBox.createInLayoutCallArgumentUnderWidgets,
    div: pages.GroupBox.createInDivContainerUnderWidgets,
    group: pages.GroupBox.createInGroupBoxUnderWidgets,
  },
  ActionButton: {
    arg: pages.ActionButton.createInLayoutCallArgumentUnderWidgets,
    div: pages.ActionButton.createInDivContainerUnderWidgets,
    group: pages.ActionButton.createInGroupBoxUnderWidgets,
  },
};

/** Containers that this file supports recursing/nesting into. Only DivContainer and GroupBox
 *  expose a plain `.widgets` list among the widget types we support creating. */
type NestableContainer = pages.DivContainer | pages.GroupBox;

function isNestableContainer(widget: pages.Widget): widget is NestableContainer {
  return widget instanceof pages.DivContainer || widget instanceof pages.GroupBox;
}

function createWidget(type: WidgetType, target: pages.LayoutCallArgument | NestableContainer): pages.Widget {
  const factories = WIDGET_FACTORIES[type];
  if (target instanceof pages.LayoutCallArgument) return factories.arg(target);
  if (target instanceof pages.DivContainer) return factories.div(target);
  return factories.group(target);
}

// ---------------------------------------------------------------------------
// Page / widget lookup helpers
// ---------------------------------------------------------------------------

/** Loads a Page document by name, typed as the concrete SDK Page class. */
async function loadPage(model: IModel, moduleName: string, pageName: string): Promise<pages.Page> {
  const doc = findDocument(model, moduleName, pageName);
  if (!doc.structureTypeName.includes("Pages$Page")) {
    throw new Error(`Document "${pageName}" in module "${moduleName}" is a ${doc.structureTypeName}, not a Page`);
  }
  return (doc as unknown as pages.IPage).load();
}

/** Depth-first collection of every widget list reachable from the page's layout call arguments,
 *  recursing into DivContainer and GroupBox children (the two supported nesting containers). */
function collectWidgetLists(page: pages.Page): IList<pages.Widget>[] {
  const lists: IList<pages.Widget>[] = [];
  const visit = (list: IList<pages.Widget>) => {
    lists.push(list);
    for (const widget of list) {
      if (isNestableContainer(widget)) visit(widget.widgets);
    }
  };
  for (const arg of page.layoutCall.arguments) visit(arg.widgets);
  return lists;
}

/** Finds a widget anywhere on the page by id, along with the IList it directly lives in. */
function findWidgetById(page: pages.Page, widgetId: string): { widget: pages.Widget; list: IList<pages.Widget> } {
  for (const list of collectWidgetLists(page)) {
    const found = list.find((w) => w.id === widgetId);
    if (found) return { widget: found, list };
  }
  throw new Error(`Widget "${widgetId}" not found on page "${page.name}"`);
}

/** Resolves a container's `.widgets` list by id: either an explicit LayoutCallArgument id,
 *  a nested DivContainer/GroupBox id found anywhere on the page, or (if `containerId` is
 *  omitted) the page's first layout-call argument, created on demand. */
function resolveContainerList(page: pages.Page, containerId: string | undefined): IList<pages.Widget> {
  if (!containerId) return getOrCreateFirstArgument(page).widgets;

  const arg = page.layoutCall.arguments.find((a) => a.id === containerId);
  if (arg) return arg.widgets;

  for (const list of collectWidgetLists(page)) {
    const found = list.find((w) => w.id === containerId);
    if (found) {
      if (!isNestableContainer(found)) {
        throw new Error(
          `Widget "${containerId}" is a ${found.structureTypeName}, which cannot contain other widgets ` +
            `(only DivContainer and GroupBox are supported as nesting containers)`
        );
      }
      return found.widgets;
    }
  }
  throw new Error(`Container "${containerId}" not found on page "${page.name}"`);
}

/**
 * Returns the page's first LayoutCallArgument, creating one if the page has none yet.
 *
 * LIMITATION: LayoutCallArgument.parameter (an ILayoutParameter) is typed as required/non-null,
 * but this SDK version (mendixmodelsdk 4.113.0) exposes no public factory to construct a fresh
 * ILayoutParameter - `pages.LayoutParameter` has no `createIn`/`create` static at all. So a
 * LayoutCallArgument created here will have an unset `.parameter`. In practice this only matters
 * for pages that have never had any content added (e.g. freshly created via ped_create_document);
 * pages built through Studio Pro already have a populated LayoutCallArgument and take the fast
 * path above. Widgets are still added successfully to `.widgets` in either case.
 */
function getOrCreateFirstArgument(page: pages.Page): pages.LayoutCallArgument {
  const existing = page.layoutCall.arguments[0];
  if (existing) return existing;
  return pages.LayoutCallArgument.createIn(page.layoutCall);
}

/** Resolves an entity from a "Module.Entity" qualified path. */
async function resolveEntity(model: IModel, entityPath: string): Promise<domainmodels.Entity> {
  const { moduleName, name } = splitQualifiedName(entityPath);
  const mod = findModule(model, moduleName);
  const domainModel = await mod.domainModel.load();
  const entity = domainModel.entities.find((e) => e.name === name);
  if (!entity) throw new Error(`Entity "${name}" not found in module "${moduleName}"'s domain model`);
  return entity;
}

/** Widget classes that can hold a data source (DataView, ListView, DataGrid all descend from EntityWidget). */
function asEntityWidget(widget: pages.Widget): pages.EntityWidget {
  if (widget instanceof pages.DataView || widget instanceof pages.ListView || widget instanceof pages.DataGrid) {
    return widget;
  }
  throw new Error(`Widget "${widget.id}" is a ${widget.structureTypeName}, expected DataView, ListView or DataGrid`);
}

/** Wires up a database data source on a DataView/ListView/DataGrid widget for the given entity. */
async function setDatabaseDataSource(model: IModel, widget: pages.Widget, entityPath: string): Promise<void> {
  const entity = await resolveEntity(model, entityPath);
  const entityWidget = asEntityWidget(widget);

  let source: pages.EntityPathSource;
  if (entityWidget instanceof pages.DataView) {
    source = pages.DataViewSource.createInEntityWidgetUnderDataSource(entityWidget);
  } else if (entityWidget instanceof pages.ListView) {
    source = pages.ListViewDatabaseSource.createInEntityWidgetUnderDataSource(entityWidget);
  } else {
    source = pages.GridDatabaseSource.createInEntityWidgetUnderDataSource(entityWidget);
  }

  const ref = domainmodels.DirectEntityRef.createInEntityPathSourceUnderEntityRef(source);
  ref.entity = entity;
}

// ---------------------------------------------------------------------------
// Widget naming
// ---------------------------------------------------------------------------
// Most widgets require a non-empty, page-unique name (Studio Pro flags an empty
// or duplicate name as a consistency error). These helpers turn any requested
// caption/name into a valid, unique Mendix identifier.

/** Coerces an arbitrary string into a valid Mendix identifier (letters, digits, underscore; not leading-digit). */
function sanitizeIdentifier(base: string, fallback: string): string {
  let cleaned = base.replace(/[^A-Za-z0-9_]/g, "");
  if (cleaned.length === 0) cleaned = fallback;
  if (/^[0-9]/.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned;
}

/** Collects the names of every widget currently on the page (across all containers). */
function collectWidgetNames(page: pages.Page): Set<string> {
  const names = new Set<string>();
  for (const list of collectWidgetLists(page)) {
    for (const widget of list) {
      const name = (widget as unknown as { name?: string }).name;
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * Produces a page-unique widget name from a desired base, de-duplicating by
 * appending `_2`, `_3`, ... `excludeWidget` (the widget being (re)named) is left
 * out of the collision set so re-running is idempotent.
 */
function makeUniqueWidgetName(page: pages.Page, base: string, excludeWidget?: pages.Widget): string {
  const existing = collectWidgetNames(page);
  const current = excludeWidget ? (excludeWidget as unknown as { name?: string }).name : undefined;
  if (current) existing.delete(current);
  let candidate = base;
  let i = 2;
  while (existing.has(candidate)) candidate = `${base}_${i++}`;
  return candidate;
}

// ---------------------------------------------------------------------------
// User-visible text (captions/labels/content)
// ---------------------------------------------------------------------------
// User-visible text in Mendix is never a raw string: it is a texts.Text holding
// one Translation per configured language. Some widgets expose that Text directly
// (Label.caption), others wrap it in a ClientTemplate (Button.caption ->
// ClientTemplate.template, DynamicText.content -> ClientTemplate.template). These
// helpers create the missing structure on demand, then delegate to the shared
// setText() so every configured language is populated.

/** Ensures a ClientTemplate has its (required) `template` Text and fills it. */
async function setClientTemplateText(model: IModel, template: pages.ClientTemplate, value: string): Promise<void> {
  let text: texts.Text | null = template.template;
  if (!text) text = texts.Text.createInClientTemplateUnderTemplate(template);
  await setText(model, text, value);
}

/** Sets a Label's caption (a texts.Text), creating the Text if absent. */
async function setLabelCaption(model: IModel, label: pages.Label, value: string): Promise<void> {
  let text: texts.Text | null = label.caption;
  if (!text) text = texts.Text.createInLabelUnderCaption(label);
  await setText(model, text, value);
}

/** Sets a Button/ActionButton caption (a ClientTemplate), creating the ClientTemplate/Text if absent. */
async function setButtonCaption(model: IModel, button: pages.Button, value: string): Promise<void> {
  let template: pages.ClientTemplate | null = button.caption;
  if (!template) template = pages.ClientTemplate.createInButtonUnderCaption(button);
  await setClientTemplateText(model, template, value);
}

/** Sets a DynamicText's content (a ClientTemplate), creating the ClientTemplate/Text if absent. */
async function setDynamicTextContent(model: IModel, dynamicText: pages.DynamicText, value: string): Promise<void> {
  let template: pages.ClientTemplate | null = dynamicText.content;
  if (!template) template = pages.ClientTemplate.createInDynamicTextUnderContent(dynamicText);
  await setClientTemplateText(model, template, value);
}

/** True for widget types that own a user-visible caption/content slot we can fill. */
function widgetSupportsCaption(widget: pages.Widget): boolean {
  return widget instanceof pages.Label || widget instanceof pages.Button || widget instanceof pages.DynamicText;
}

/**
 * Applies the required text + name + per-type mandatory sub-elements so a freshly
 * created widget is valid and visible in Studio Pro:
 *  - assigns a unique, valid name (from `requestedName` or a type-based default);
 *  - fills the caption/content Text for text-bearing widgets (defaulting to the name);
 *  - gives an ActionButton a default "Do nothing" action when it has none, so it is
 *    not flagged for a missing action.
 * Attribute-bound input widgets (TextBox/TextArea/CheckBox/DropDown) additionally
 * require an attributeRef, but that can only be wired inside a data context
 * (a DataView/ListView bound to an entity); it is intentionally left to
 * page_set_widget_property since page_add_widget cannot guarantee such a context.
 */
async function finalizeWidget(
  model: IModel,
  page: pages.Page,
  widget: pages.Widget,
  type: WidgetType,
  requestedName: string | undefined,
  caption: string | undefined
): Promise<void> {
  const base = sanitizeIdentifier(requestedName ?? `${type}_${widget.id.slice(0, 8)}`, `${type}_${widget.id.slice(0, 8)}`);
  const name = makeUniqueWidgetName(page, base, widget);
  (widget as unknown as { name: string }).name = name;

  if (widget instanceof pages.Label) {
    await setLabelCaption(model, widget, caption ?? name);
  } else if (widget instanceof pages.DynamicText) {
    await setDynamicTextContent(model, widget, caption ?? name);
  } else if (widget instanceof pages.ActionButton) {
    // An ActionButton is invalid without an action; default to "Do nothing".
    let action: pages.ClientAction | null = widget.action;
    if (!action) action = pages.NoClientAction.createInActionButtonUnderAction(widget);
    await setButtonCaption(model, widget, caption ?? name);
  } else if (widget instanceof pages.Button) {
    await setButtonCaption(model, widget, caption ?? name);
  }
  // Other widget types have no caption slot; a supplied `caption` is ignored for them.
}

export function registerPageTools(server: McpServer) {
  server.registerTool(
    "page_add_widget",
    {
      description:
        "Add a widget to a page, either at the page root (default) or nested inside an existing " +
        "DivContainer/GroupBox identified by container_id",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_type: z.enum(WIDGET_TYPES),
        container_id: z.string().optional().describe("id of a DivContainer/GroupBox to add the widget into; omit for the page root"),
        pos: z.number().optional().describe("Optional 0-based index to insert the widget at within its container"),
        name: z.string().optional().describe("Optional widget name; auto-generated (and made page-unique) if omitted"),
        caption: z
          .string()
          .optional()
          .describe("Optional caption/content text for text-bearing widgets (Label, Button/ActionButton, DynamicText)"),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_type, container_id, pos, name, caption }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);

      let target: pages.LayoutCallArgument | NestableContainer;
      if (!container_id) {
        target = getOrCreateFirstArgument(page);
      } else {
        const arg = page.layoutCall.arguments.find((a) => a.id === container_id);
        if (arg) {
          target = arg;
        } else {
          const { widget } = findWidgetById(page, container_id);
          if (!isNestableContainer(widget)) {
            throw new Error(
              `Widget "${container_id}" is a ${widget.structureTypeName}, which cannot contain other widgets`
            );
          }
          target = widget;
        }
      }

      const widget = createWidget(widget_type, target);
      await finalizeWidget(model, page, widget, widget_type, name, caption);

      if (pos !== undefined) {
        const list = target.widgets;
        const idx = list.indexOf(widget);
        if (idx !== -1 && pos >= 0 && pos < list.length) {
          list.splice(idx, 1);
          list.splice(pos, 0, widget);
        }
      }

      await commitWC(wc, model, `Add ${widget_type} widget to page "${page_name}"`);
      return ok(`Added ${widget_type} widget (id: ${widget.id}) to page "${page_name}"`);
    })
  );

  server.registerTool(
    "page_remove_widget",
    {
      description: "Remove a widget from a page by id",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget } = findWidgetById(page, widget_id);
      widget.delete();
      await commitWC(wc, model, `Remove widget "${widget_id}" from page "${page_name}"`);
      return ok(`Removed widget "${widget_id}" from page "${page_name}"`);
    })
  );

  server.registerTool(
    "page_set_widget_property",
    {
      description: "Set a single property on a widget found by id (dynamic key-value set, like ped_update_document)",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
        property: z.string(),
        value: z.unknown(),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id, property, value }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget } = findWidgetById(page, widget_id);
      (widget as unknown as Record<string, unknown>)[property] = value;
      await commitWC(wc, model, `Set ${property} on widget "${widget_id}" in page "${page_name}"`);
      return ok(`Set "${property}" on widget "${widget_id}"`);
    })
  );

  server.registerTool(
    "page_move_widget",
    {
      description:
        "Move an existing widget to a different container on the same page. Implemented by removing the " +
        "widget from its current IList and pushing it onto the target IList (Mendix Model SDK IList values " +
        "are real Array instances that sync back to the model), rather than a dedicated reparent API.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
        new_container_id: z.string().optional().describe("Target DivContainer/GroupBox id; omit for the page root"),
        pos: z.number().optional(),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id, new_container_id, pos }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget, list: oldList } = findWidgetById(page, widget_id);
      const newList = resolveContainerList(page, new_container_id);

      oldList.remove(widget);
      if (pos !== undefined && pos >= 0 && pos < newList.length) {
        newList.splice(pos, 0, widget);
      } else {
        newList.push(widget);
      }

      await commitWC(wc, model, `Move widget "${widget_id}" in page "${page_name}"`);
      return ok(`Moved widget "${widget_id}" to container "${new_container_id ?? "(page root)"}"`);
    })
  );

  server.registerTool(
    "page_set_data_source",
    {
      description:
        "Set the (database) data source of a DataView, ListView or DataGrid widget to the given entity. " +
        "Only source_type=\"database\" is currently supported.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.MyEntity"'),
        source_type: z.enum(["database"]).optional().default("database"),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id, entity_path }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget } = findWidgetById(page, widget_id);
      await setDatabaseDataSource(model, widget, entity_path);
      await commitWC(wc, model, `Set data source of widget "${widget_id}" in page "${page_name}"`);
      return ok(`Set data source of widget "${widget_id}" to entity "${entity_path}"`);
    })
  );

  server.registerTool(
    "page_set_conditional_visibility",
    {
      description: "Set a conditional visibility expression (microflow expression string) on a widget",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
        expression: z.string(),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id, expression }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget } = findWidgetById(page, widget_id);
      if (!(widget instanceof pages.ConditionallyVisibleWidget)) {
        throw new Error(`Widget "${widget_id}" (${widget.structureTypeName}) does not support conditional visibility`);
      }
      const settings = pages.ConditionalVisibilitySettings.createInConditionallyVisibleWidgetUnderConditionalVisibilitySettings(
        widget
      );
      settings.expression = expression;
      await commitWC(wc, model, `Set conditional visibility on widget "${widget_id}" in page "${page_name}"`);
      return ok(`Set conditional visibility on widget "${widget_id}"`);
    })
  );

  server.registerTool(
    "page_set_layout",
    {
      description: "Change the layout a page uses",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        layout_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, page_name, layout_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const layout = model.allLayouts().find((l) => l.name === layout_name);
      if (!layout) throw new Error(`Layout "${layout_name}" not found`);
      page.layoutCall.layout = layout;
      await commitWC(wc, model, `Set layout of page "${page_name}" to "${layout_name}"`);
      return ok(`Page "${page_name}" now uses layout "${layout_name}"`);
    })
  );

  server.registerTool(
    "page_add_listview",
    {
      description: "Convenience tool: add a ListView widget to a page and wire its data source to an entity",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.MyEntity"'),
        container_id: z.string().optional(),
        name: z.string().optional().describe("Optional widget name; auto-generated (and made page-unique) if omitted"),
      },
    },
    safe(async ({ app_id, module_name, page_name, entity_path, container_id, name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const target = container_id
        ? (() => {
            const arg = page.layoutCall.arguments.find((a) => a.id === container_id);
            if (arg) return arg;
            const { widget } = findWidgetById(page, container_id);
            if (!isNestableContainer(widget)) {
              throw new Error(`Widget "${container_id}" cannot contain other widgets`);
            }
            return widget;
          })()
        : getOrCreateFirstArgument(page);

      const listView = createWidget("ListView", target) as pages.ListView;
      listView.name = makeUniqueWidgetName(page, sanitizeIdentifier(name ?? `ListView_${listView.id.slice(0, 8)}`, `ListView_${listView.id.slice(0, 8)}`), listView);
      await setDatabaseDataSource(model, listView, entity_path);

      await commitWC(wc, model, `Add ListView for "${entity_path}" to page "${page_name}"`);
      return ok(`Added ListView (id: ${listView.id}) bound to "${entity_path}" on page "${page_name}"`);
    })
  );

  server.registerTool(
    "page_add_datagrid",
    {
      description: "Convenience tool: add a DataGrid widget to a page, wire its data source, and add one column per attribute",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.MyEntity"'),
        columns: z.array(z.string()).describe("Attribute names on the entity to show as grid columns"),
        container_id: z.string().optional(),
        name: z.string().optional().describe("Optional widget name; auto-generated (and made page-unique) if omitted"),
      },
    },
    safe(async ({ app_id, module_name, page_name, entity_path, columns, container_id, name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const target = container_id
        ? (() => {
            const arg = page.layoutCall.arguments.find((a) => a.id === container_id);
            if (arg) return arg;
            const { widget } = findWidgetById(page, container_id);
            if (!isNestableContainer(widget)) {
              throw new Error(`Widget "${container_id}" cannot contain other widgets`);
            }
            return widget;
          })()
        : getOrCreateFirstArgument(page);

      const dataGrid = createWidget("DataGrid", target) as pages.DataGrid;
      dataGrid.name = makeUniqueWidgetName(page, sanitizeIdentifier(name ?? `DataGrid_${dataGrid.id.slice(0, 8)}`, `DataGrid_${dataGrid.id.slice(0, 8)}`), dataGrid);

      const entity = await resolveEntity(model, entity_path);
      const entityWidget = asEntityWidget(dataGrid);
      const source = pages.GridDatabaseSource.createInEntityWidgetUnderDataSource(entityWidget);
      const ref = domainmodels.DirectEntityRef.createInEntityPathSourceUnderEntityRef(source);
      ref.entity = entity;

      const addedColumns: string[] = [];
      const usedColumnNames = new Set<string>();
      for (const columnName of columns) {
        const attribute = entity.attributes.find((a) => a.name === columnName);
        if (!attribute) {
          throw new Error(`Attribute "${columnName}" not found on entity "${entity_path}"`);
        }
        const column = pages.GridColumn.createIn(dataGrid);
        // Column names must be unique within the grid.
        let colName = sanitizeIdentifier(columnName, "Column");
        while (usedColumnNames.has(colName)) colName = `${colName}_2`;
        usedColumnNames.add(colName);
        column.name = colName;
        const attrRef = domainmodels.AttributeRef.createInGridColumnUnderAttributeRef(column);
        attrRef.attribute = attribute;
        // GridColumn.caption is a required texts.Text; fill it so the header renders
        // (an empty caption is a consistency error / blank column header).
        let captionText: texts.Text | null = column.caption;
        if (!captionText) captionText = texts.Text.createInGridColumnUnderCaption(column);
        await setText(model, captionText, columnName);
        addedColumns.push(columnName);
      }

      await commitWC(wc, model, `Add DataGrid for "${entity_path}" to page "${page_name}"`);
      return ok(
        `Added DataGrid (id: ${dataGrid.id}) bound to "${entity_path}" with columns [${addedColumns.join(", ")}] on page "${page_name}"`
      );
    })
  );

  server.registerTool(
    "page_set_class",
    {
      description: "Set the CSS class of a widget (via its Appearance sub-element)",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
        css_class: z.string(),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id, css_class }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget } = findWidgetById(page, widget_id);
      let appearance = widget.appearance;
      if (!appearance) {
        appearance = pages.Appearance.createInWidgetUnderAppearance(widget);
      }
      appearance.class = css_class;
      await commitWC(wc, model, `Set class on widget "${widget_id}" in page "${page_name}"`);
      return ok(`Set class "${css_class}" on widget "${widget_id}"`);
    })
  );

  server.registerTool(
    "page_duplicate",
    {
      description:
        "Duplicate a page. LIMITATION: the Mendix Model SDK has no generic deep-copy API for a widget tree, " +
        "so this produces a shallow duplicate - a new page using the same layout, with an empty content area. " +
        "Re-add widgets with page_add_widget after duplicating for a full copy.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        new_page_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, page_name, new_page_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      const page = await loadPage(model, module_name, page_name);

      if (module.documents.some((d) => d.name === new_page_name)) {
        throw new Error(`Document "${new_page_name}" already exists in module "${module_name}"`);
      }

      const newPage = pages.Page.createIn(module);
      newPage.name = new_page_name;
      const layoutCall = pages.LayoutCall.createInPageUnderLayoutCall(newPage);
      layoutCall.layout = page.layoutCall.layout;

      await commitWC(wc, model, `Duplicate page "${page_name}" as "${new_page_name}"`);
      return ok(
        `Created "${new_page_name}" (id: ${newPage.id}) as a shallow duplicate of "${page_name}" ` +
          `(same layout, empty content - widget tree was not copied)`
      );
    })
  );

  server.registerTool(
    "page_set_navigation_target",
    {
      description: "Set an ActionButton widget's action to navigate to another page",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
        target_page: z.string().describe('Qualified page name, e.g. "MyModule.MyPage"'),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id, target_page }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget } = findWidgetById(page, widget_id);
      if (!(widget instanceof pages.ActionButton)) {
        throw new Error(`Widget "${widget_id}" is a ${widget.structureTypeName}, expected ActionButton`);
      }

      const { moduleName: targetModule, name: targetName } = splitQualifiedName(target_page);
      const targetDoc = findDocument(model, targetModule, targetName);

      const action = pages.PageClientAction.createInActionButtonUnderAction(widget);
      const settings = pages.PageSettings.createInPageClientActionUnderPageSettings(action);
      settings.page = targetDoc as unknown as pages.IPage;

      await commitWC(wc, model, `Set navigation target of widget "${widget_id}" in page "${page_name}"`);
      return ok(`Widget "${widget_id}" now navigates to "${target_page}"`);
    })
  );

  server.registerTool(
    "page_set_button_caption",
    {
      description:
        "Set the caption text of a Button/ActionButton widget. Direct assignment via page_set_widget_property " +
        "does not work for caption because the Model SDK requires a proper ClientTemplate/Text structure to be " +
        "created, not a plain string. The caption is written for every configured project language.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        widget_id: z.string(),
        text: z.string(),
        language_code: z
          .string()
          .optional()
          .describe("Deprecated/ignored: the caption is now set for all configured project languages via setText"),
      },
    },
    safe(async ({ app_id, module_name, page_name, widget_id, text }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const page = await loadPage(model, module_name, page_name);
      const { widget } = findWidgetById(page, widget_id);
      if (!(widget instanceof pages.Button)) {
        throw new Error(`Widget "${widget_id}" is a ${widget.structureTypeName}, expected a Button/ActionButton`);
      }

      // Reuse the shared caption helper: it creates the ClientTemplate/Text as needed
      // and delegates to setText() to populate every configured project language.
      await setButtonCaption(model, widget, text);

      await commitWC(wc, model, `Set caption of widget "${widget_id}" in page "${page_name}"`);
      return ok(`Set caption of widget "${widget_id}" to "${text}"`);
    })
  );
}
