import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { enumerations, constants, datatypes, texts, pages, type IModel } from "mendixmodelsdk";
import { commitWC, findDocument, findModule, getModel, getWorkingCopy, json, ok, safe } from "../mendix-client.js";

// The Model SDK has no notion of "the current language" on this client, so translatable
// texts are written using the standard Mendix base locale. Almost every Mendix app ships
// with en_US as its base language, so this is a safe default for a first pass.
const DEFAULT_LANGUAGE_CODE = "en_US";

/** Sets (or replaces) the single translation of a translatable texts.Text with a plain string. */
function setTranslatedText(text: texts.Text, value: string) {
  for (const translation of [...text.translations]) {
    translation.delete();
  }
  const translation = texts.Translation.createIn(text);
  translation.languageCode = DEFAULT_LANGUAGE_CODE;
  translation.text = value;
}

/** Reads the best-effort plain-string value of a translatable texts.Text. */
function readTranslatedText(text: texts.Text | null | undefined): string | undefined {
  if (!text) return undefined;
  const translations = [...text.translations];
  const preferred = translations.find((t) => t.languageCode === DEFAULT_LANGUAGE_CODE) ?? translations[0];
  return preferred?.text;
}

const CONSTANT_TYPES = ["String", "Integer", "Boolean", "Decimal", "DateTime"] as const;
type ConstantType = (typeof CONSTANT_TYPES)[number];

function createDataType(model: IModel, type: ConstantType): datatypes.DataType {
  switch (type) {
    case "String":
      return datatypes.StringType.create(model);
    case "Integer":
      return datatypes.IntegerType.create(model);
    case "Boolean":
      return datatypes.BooleanType.create(model);
    case "Decimal":
      return datatypes.DecimalType.create(model);
    case "DateTime":
      return datatypes.DateTimeType.create(model);
  }
}

const SNIPPET_WIDGET_TYPES = ["Label", "DynamicText"] as const;
type SnippetWidgetType = (typeof SNIPPET_WIDGET_TYPES)[number];

/** Creates a supported widget type inside a snippet's widget list, optionally captioned. */
function createSnippetWidget(snippet: pages.Snippet, widgetType: SnippetWidgetType, name: string, caption?: string) {
  switch (widgetType) {
    case "Label": {
      const label = pages.Label.createInSnippetUnderWidgets(snippet);
      label.name = name;
      if (caption !== undefined) {
        const text = texts.Text.createInLabelUnderCaption(label);
        setTranslatedText(text, caption);
      }
      return label;
    }
    case "DynamicText": {
      const dynamicText = pages.DynamicText.createInSnippetUnderWidgets(snippet);
      dynamicText.name = name;
      if (caption !== undefined) {
        const template = pages.ClientTemplate.createInDynamicTextUnderContent(dynamicText);
        const text = texts.Text.createInClientTemplateUnderTemplate(template);
        setTranslatedText(text, caption);
      }
      return dynamicText;
    }
  }
}

// Container (Widget) types that both (a) expose a plain 'widgets' list our recursive
// search can walk into, and (b) have a dedicated SnippetCallWidget.createInXxxUnderWidgets
// factory. This is a curated common subset, not the full set of ~20 container types the
// SDK supports (e.g. TabPage/LayoutGridColumn/TableCell/ScrollContainerRegion are reachable
// via non-'widgets' properties on their parents and are out of scope for this first pass).
type SupportedContainer = pages.DivContainer | pages.GroupBox | pages.DataView | pages.VerticalFlow;

function widgetChildren(widget: pages.Widget): readonly pages.Widget[] {
  const withWidgets = widget as unknown as { widgets?: readonly pages.Widget[] };
  return withWidgets.widgets ?? [];
}

/** Recursively searches a widget tree (walking every '.widgets' list) for an element by id. */
function findWidgetById(widgets: readonly pages.Widget[], id: string): pages.Widget | undefined {
  for (const widget of widgets) {
    if (widget.id === id) return widget;
    const found = findWidgetById(widgetChildren(widget), id);
    if (found) return found;
  }
  return undefined;
}

function createSnippetCallWidgetIn(container: pages.Widget): pages.SnippetCallWidget {
  switch (container.structureTypeName) {
    case "Pages$DivContainer":
      return pages.SnippetCallWidget.createInDivContainerUnderWidgets(container as SupportedContainer as pages.DivContainer);
    case "Pages$GroupBox":
      return pages.SnippetCallWidget.createInGroupBoxUnderWidgets(container as SupportedContainer as pages.GroupBox);
    case "Pages$DataView":
      return pages.SnippetCallWidget.createInDataViewUnderWidgets(container as SupportedContainer as pages.DataView);
    case "Pages$VerticalFlow":
      return pages.SnippetCallWidget.createInVerticalFlowUnderWidgets(container as SupportedContainer as pages.VerticalFlow);
    default:
      throw new Error(
        `Container with structure type "${container.structureTypeName}" is not a supported snippet-call container. ` +
          `Supported containers: DivContainer, GroupBox, DataView, VerticalFlow, or the page's root layout region.`
      );
  }
}

export function registerEnumTools(server: McpServer) {
  server.registerTool(
    "enum_add_value",
    {
      description: "Add a new value to an existing Enumeration document",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        enum_name: z.string(),
        value_name: z.string(),
        caption: z.string().optional().describe("Display caption; defaults to value_name if omitted"),
      },
    },
    safe(async ({ app_id, module_name, enum_name, value_name, caption }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const doc = findDocument(model, module_name, enum_name);
      const enumeration = await doc.load();
      if (enumeration.structureTypeName !== "Enumerations$Enumeration") {
        throw new Error(`Document "${enum_name}" in module "${module_name}" is not an Enumeration`);
      }
      const loaded = enumeration as unknown as enumerations.Enumeration;
      if (loaded.values.some((v) => v.name === value_name)) {
        throw new Error(`Value "${value_name}" already exists in enumeration "${enum_name}"`);
      }
      const value = enumerations.EnumerationValue.createIn(loaded);
      value.name = value_name;
      setTranslatedText(value.caption, caption ?? value_name);
      await commitWC(wc, model, `Add value "${value_name}" to enumeration "${enum_name}"`);
      return ok(`Added value "${value_name}" to enumeration "${module_name}.${enum_name}" (id: ${value.id})`);
    })
  );

  server.registerTool(
    "enum_update_value",
    {
      description:
        "Apply property updates to an existing enumeration value. A string 'caption' update is written as a " +
        "translated text; all other keys are applied directly onto the EnumerationValue.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        enum_name: z.string(),
        value_name: z.string(),
        updates: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ app_id, module_name, enum_name, value_name, updates }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const doc = findDocument(model, module_name, enum_name);
      const enumeration = (await doc.load()) as unknown as enumerations.Enumeration;
      const value = enumeration.values.find((v) => v.name === value_name);
      if (!value) throw new Error(`Value "${value_name}" not found in enumeration "${enum_name}"`);

      for (const [key, propValue] of Object.entries(updates)) {
        if (key === "caption" && typeof propValue === "string") {
          setTranslatedText(value.caption, propValue);
        } else {
          (value as unknown as Record<string, unknown>)[key] = propValue;
        }
      }
      await commitWC(wc, model, `Update value "${value_name}" in enumeration "${enum_name}"`);
      return ok(`Updated value "${value_name}" with ${Object.keys(updates).length} propert${Object.keys(updates).length === 1 ? "y" : "ies"}`);
    })
  );

  server.registerTool(
    "enum_list_values",
    {
      description: "List all values (name + caption) of an Enumeration document",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        enum_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, enum_name }) => {
      const model = await getModel(app_id);
      const doc = findDocument(model, module_name, enum_name);
      const enumeration = (await doc.load()) as unknown as enumerations.Enumeration;
      const values = enumeration.values.map((v) => ({
        name: v.name,
        caption: readTranslatedText(v.caption),
        id: v.id,
      }));
      return json(values);
    })
  );

  server.registerTool(
    "constant_create",
    {
      description: "Create a new Constant document in a module",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        const_name: z.string(),
        value_type: z.enum(CONSTANT_TYPES),
        default_value: z.string(),
      },
    },
    safe(async ({ app_id, module_name, const_name, value_type, default_value }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      const constant = constants.Constant.createIn(module);
      constant.name = const_name;
      constant.type = createDataType(model, value_type);
      constant.defaultValue = default_value;
      await commitWC(wc, model, `Create constant "${const_name}" in ${module_name}`);
      return ok(`Created constant "${const_name}" (${value_type}) in module "${module_name}" (id: ${constant.id})`);
    })
  );

  server.registerTool(
    "constant_set_value",
    {
      description: "Set the default value of an existing Constant document",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        const_name: z.string(),
        value: z.string(),
      },
    },
    safe(async ({ app_id, module_name, const_name, value }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const doc = findDocument(model, module_name, const_name);
      const constant = (await doc.load()) as unknown as constants.Constant;
      constant.defaultValue = value;
      await commitWC(wc, model, `Set default value of constant "${const_name}"`);
      return ok(`Set default value of "${module_name}.${const_name}" to "${value}"`);
    })
  );

  server.registerTool(
    "snippet_create",
    {
      description:
        "Create a new Snippet document in a module, optionally pre-populated with a flat list of widgets. " +
        "Only 'Label' and 'DynamicText' widget types support an initial caption in this first pass.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        snippet_name: z.string(),
        widgets: z
          .array(
            z.object({
              widget_type: z.enum(SNIPPET_WIDGET_TYPES),
              name: z.string().optional(),
              caption: z.string().optional(),
            })
          )
          .optional()
          .describe("Optional initial widgets. Supported widget_type values: Label, DynamicText"),
      },
    },
    safe(async ({ app_id, module_name, snippet_name, widgets }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      const snippet = pages.Snippet.createIn(module);
      snippet.name = snippet_name;

      const created: { widget_type: string; name: string }[] = [];
      for (const [index, w] of (widgets ?? []).entries()) {
        const widgetName = w.name ?? `${w.widget_type}${index + 1}`;
        createSnippetWidget(snippet, w.widget_type, widgetName, w.caption);
        created.push({ widget_type: w.widget_type, name: widgetName });
      }

      await commitWC(wc, model, `Create snippet "${snippet_name}" in ${module_name}`);
      return json({
        message: `Created snippet "${snippet_name}" in module "${module_name}"`,
        id: snippet.id,
        widgets: created,
      });
    })
  );

  server.registerTool(
    "snippet_add_to_page",
    {
      description:
        "Add a SnippetCallWidget referencing an existing snippet into a container on a page. " +
        "The container_id must identify a widget already on the page whose type supports nested widgets " +
        "(DivContainer, GroupBox, DataView, VerticalFlow) or one of the page's root layout regions.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        snippet_name: z.string(),
        container_id: z.string().describe("id of the target container widget, or of a root layout region"),
      },
    },
    safe(async ({ app_id, module_name, page_name, snippet_name, container_id }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();

      const pageDoc = findDocument(model, module_name, page_name);
      const page = (await pageDoc.load()) as unknown as pages.Page;
      if (page.structureTypeName !== "Pages$Page") {
        throw new Error(`Document "${page_name}" in module "${module_name}" is not a Page`);
      }

      const snippetDoc = findDocument(model, module_name, snippet_name);
      const snippet = (await snippetDoc.load()) as unknown as pages.Snippet;
      if (snippet.structureTypeName !== "Pages$Snippet") {
        throw new Error(`Document "${snippet_name}" in module "${module_name}" is not a Snippet`);
      }

      // Root search: the widgets directly under each layout-call argument (the page's
      // top-level content regions), plus everything reachable below them.
      const rootArgument = page.layoutCall.arguments.find((arg) => arg.id === container_id);
      let snippetCallWidget: pages.SnippetCallWidget;
      if (rootArgument) {
        snippetCallWidget = pages.SnippetCallWidget.createInLayoutCallArgumentUnderWidgets(rootArgument);
      } else {
        const rootWidgets: pages.Widget[] = [];
        for (const arg of page.layoutCall.arguments) {
          rootWidgets.push(...arg.widgets);
        }
        const container = findWidgetById(rootWidgets, container_id);
        if (!container) throw new Error(`No container widget with id "${container_id}" found on page "${page_name}"`);
        snippetCallWidget = createSnippetCallWidgetIn(container);
      }

      const snippetCall = pages.SnippetCall.createIn(snippetCallWidget);
      snippetCall.snippet = snippet;

      await commitWC(wc, model, `Add snippet "${snippet_name}" to page "${page_name}"`);
      return ok(
        `Added snippet "${module_name}.${snippet_name}" to page "${module_name}.${page_name}" inside container "${container_id}" (widget id: ${snippetCallWidget.id})`
      );
    })
  );
}
