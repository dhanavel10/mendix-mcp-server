import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callStudioProTool, ok, pedCreate, pedFind, pedUpdate, safe } from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Pages facade over Studio Pro's local ped_* API.
//
// Page create uses the simplified schema { name, layout? }. Page widget trees are
// deep; this facade exposes create + read + a generic element/property editor
// (page_update) that forwards set/add/remove operations to ped_update_document.
// For building rich widget layouts, use ped_get_schema + ped_update_document with
// the "page-gen-common" skill (read_skill), which is how Studio Pro assembles pages.
// ---------------------------------------------------------------------------

const PAGE_TYPE = "Pages$Page";

export function registerPageTools(server: McpServer) {
  server.registerTool(
    "page_create",
    {
      description:
        "Create a new (blank) Page document. A layout (qualified name, e.g. \"Atlas_Core.Atlas_Default\") is " +
        "required for a valid page; defaults to \"Atlas_Core.Atlas_Default\" if omitted. Pass a layout that exists " +
        "in your app if that default is not present.",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
        layout: z.string().optional().describe('Layout qualified name; defaults to "Atlas_Core.Atlas_Default"'),
        folder_path: z.string().optional(),
      },
    },
    safe(async ({ module_name, page_name, layout, folder_path }) => {
      const found = await pedFind(module_name, PAGE_TYPE);
      if (found.foundDocuments?.some((d) => d.qualifiedName === `${module_name}.${page_name}`)) {
        throw new Error(`Page "${page_name}" already exists in module "${module_name}"`);
      }
      const layoutName = layout ?? "Atlas_Core.Atlas_Default";
      await pedCreate([
        {
          documentType: PAGE_TYPE,
          moduleName: module_name,
          documentName: page_name,
          documentContent: { name: page_name, layout: layoutName },
          ...(folder_path ? { folderPath: folder_path } : {}),
        },
      ]);
      // ped_create_document silently no-ops a page without a valid layout; confirm it landed.
      const after = await pedFind(module_name, PAGE_TYPE);
      if (!after.foundDocuments?.some((d) => d.qualifiedName === `${module_name}.${page_name}`)) {
        throw new Error(
          `Page creation did not persist — layout "${layoutName}" may not exist in this app. ` +
            "Pass a valid layout qualified name."
        );
      }
      return ok(`Created page "${module_name}.${page_name}" (layout ${layoutName}).`);
    })
  );

  server.registerTool(
    "page_read",
    {
      description:
        "Read a page's JSON at optional JSON-pointer paths (thin passthrough). Use to inspect the widget tree " +
        'before editing. Example paths: ["/"], ["/layoutCall/arguments/0"].',
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        paths: z.array(z.string()).optional(),
      },
    },
    safe(async ({ module_name, page_name, paths }) =>
      callStudioProTool("ped_read_document", {
        documentType: PAGE_TYPE,
        documentName: `${module_name}.${page_name}`,
        paths: paths ?? ["/"],
      })
    )
  );

  server.registerTool(
    "page_update",
    {
      description:
        "Apply set/add/remove operations to a page (generic widget-tree editor forwarded to ped_update_document). " +
        "Get element schemas with ped_get_schema first; include $Type when adding elements, never $ID.",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        operations: z
          .array(
            z.object({
              path: z.string(),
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
    safe(async ({ module_name, page_name, operations }) =>
      pedUpdate(PAGE_TYPE, `${module_name}.${page_name}`, operations)
    )
  );

  // --- Widget-tree tools ------------------------------------------------------
  // Page widget trees are deep and page-specific. These operate via JSON-pointer
  // paths obtained from page_read (e.g. a container's ".../widgets" array, or a
  // widget node). This mirrors how Studio Pro's ped page editing works.

  const setOp = (path: string, value: unknown): { path: string; operation: { type: "set"; value: unknown } } => ({
    path,
    operation: { type: "set", value },
  });

  async function update(module_name: string, page_name: string, ops: {
    path: string;
    operation: { type: "set"; value: unknown } | { type: "add"; value: unknown; index?: number } | { type: "remove"; index: number };
  }[]) {
    return pedUpdate(PAGE_TYPE, `${module_name}.${page_name}`, ops);
  }

  server.registerTool(
    "page_add_widget",
    {
      description:
        "Add a widget to a container's widgets array on a page. container_path is a JSON pointer to the array " +
        '(from page_read), e.g. "/layoutCall/arguments/0/widgets". widget_type is a Pages$ type name (without ' +
        'prefix), e.g. "DivContainer", "Label", "ActionButton". Extra properties are merged into the element.',
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        container_path: z.string(),
        widget_type: z.string(),
        name: z.string().optional(),
        properties: z.record(z.string(), z.unknown()).optional(),
      },
    },
    safe(async ({ module_name, page_name, container_path, widget_type, name, properties }) => {
      const widget = { $Type: `Pages$${widget_type}`, ...(name ? { name } : {}), ...(properties ?? {}) };
      await update(module_name, page_name, [{ path: container_path, operation: { type: "add", value: widget } }]);
      return ok(`Added ${widget_type} to "${module_name}.${page_name}" at ${container_path}.`);
    })
  );

  server.registerTool(
    "page_add_listview",
    {
      description: "Add a ListView bound to an entity into a container's widgets array (container_path from page_read).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        container_path: z.string(),
        entity_path: z.string().describe('Qualified entity name, e.g. "MyModule.Customer"'),
        name: z.string().optional(),
      },
    },
    safe(async ({ module_name, page_name, container_path, entity_path, name }) => {
      const widget = {
        $Type: "Pages$ListView",
        name: name ?? "listView",
        widgets: [],
        dataSource: { $Type: "Pages$DatabaseSource", entity: entity_path },
      };
      await update(module_name, page_name, [{ path: container_path, operation: { type: "add", value: widget } }]);
      return ok(`Added ListView over "${entity_path}" to "${module_name}.${page_name}".`);
    })
  );

  server.registerTool(
    "page_add_datagrid",
    {
      description: "Add a DataGrid bound to an entity into a container's widgets array (container_path from page_read).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        container_path: z.string(),
        entity_path: z.string(),
        name: z.string().optional(),
      },
    },
    safe(async ({ module_name, page_name, container_path, entity_path, name }) => {
      const widget = {
        $Type: "Pages$GridWidget",
        name: name ?? "dataGrid",
        dataSource: { $Type: "Pages$DatabaseSource", entity: entity_path },
      };
      await update(module_name, page_name, [{ path: container_path, operation: { type: "add", value: widget } }]);
      return ok(`Added DataGrid over "${entity_path}" to "${module_name}.${page_name}".`);
    })
  );

  server.registerTool(
    "page_remove_widget",
    {
      description: "Remove a widget from a container array. array_path is the JSON pointer to the widgets array; index is the element to remove.",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        array_path: z.string(),
        index: z.number().int().min(0),
      },
    },
    safe(async ({ module_name, page_name, array_path, index }) => {
      await update(module_name, page_name, [{ path: array_path, operation: { type: "remove", index } }]);
      return ok(`Removed widget ${index} at ${array_path} from "${module_name}.${page_name}".`);
    })
  );

  server.registerTool(
    "page_move_widget",
    {
      description:
        "Move a widget within its container array by removing it at from_index and re-adding it at to_index. " +
        "Pass the widget element (from page_read) as `widget` so it can be re-inserted.",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        array_path: z.string(),
        from_index: z.number().int().min(0),
        to_index: z.number().int().min(0),
        widget: z.unknown().describe("The widget element JSON to re-insert (from page_read)"),
      },
    },
    safe(async ({ module_name, page_name, array_path, from_index, to_index, widget }) => {
      await update(module_name, page_name, [{ path: array_path, operation: { type: "remove", index: from_index } }]);
      await update(module_name, page_name, [{ path: array_path, operation: { type: "add", value: widget, index: to_index } }]);
      return ok(`Moved widget ${from_index} -> ${to_index} at ${array_path}.`);
    })
  );

  server.registerTool(
    "page_set_widget_property",
    {
      description: "Set a scalar property on a widget. widget_path is the JSON pointer to the widget (from page_read).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        widget_path: z.string(),
        property: z.string(),
        value: z.unknown(),
      },
    },
    safe(async ({ module_name, page_name, widget_path, property, value }) => {
      await update(module_name, page_name, [setOp(`${widget_path}/${property}`, value)]);
      return ok(`Set ${property} on widget at ${widget_path}.`);
    })
  );

  server.registerTool(
    "page_set_class",
    {
      description: "Set the CSS class of a widget (widget_path from page_read).",
      inputSchema: { module_name: z.string(), page_name: z.string(), widget_path: z.string(), class: z.string() },
    },
    safe(async ({ module_name, page_name, widget_path, class: cls }) => {
      await update(module_name, page_name, [setOp(`${widget_path}/class`, cls)]);
      return ok(`Set class "${cls}" on widget at ${widget_path}.`);
    })
  );

  server.registerTool(
    "page_set_button_caption",
    {
      description: "Set a button's caption text (widget_path from page_read; caption is set on the widget's caption).",
      inputSchema: { module_name: z.string(), page_name: z.string(), widget_path: z.string(), caption: z.string() },
    },
    safe(async ({ module_name, page_name, widget_path, caption }) => {
      await update(module_name, page_name, [setOp(`${widget_path}/caption`, { text: caption, arguments: [] })]);
      return ok(`Set caption "${caption}" on button at ${widget_path}.`);
    })
  );

  server.registerTool(
    "page_set_navigation_target",
    {
      description: "Set a button/widget's on-click page navigation target (widget_path from page_read).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        widget_path: z.string(),
        target_page: z.string().describe('Qualified page name, e.g. "MyModule.Detail"'),
      },
    },
    safe(async ({ module_name, page_name, widget_path, target_page }) => {
      await update(module_name, page_name, [
        setOp(`${widget_path}/action`, { $Type: "Pages$PageClientAction", pageSettings: { $Type: "Pages$PageSettings", page: target_page } }),
      ]);
      return ok(`Set navigation target "${target_page}" on widget at ${widget_path}.`);
    })
  );

  server.registerTool(
    "page_set_conditional_visibility",
    {
      description: "Set a widget's conditional visibility (widget_path from page_read; pass the visibility element or an attribute/expression).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        widget_path: z.string(),
        visibility: z.unknown().describe("The visibility element JSON (see ped_get_schema for the widget's visibility property)"),
      },
    },
    safe(async ({ module_name, page_name, widget_path, visibility }) => {
      await update(module_name, page_name, [setOp(`${widget_path}/visibility`, visibility)]);
      return ok(`Set conditional visibility on widget at ${widget_path}.`);
    })
  );

  server.registerTool(
    "page_set_data_source",
    {
      description: "Set a data widget's data source (widget_path from page_read; pass the dataSource element).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        widget_path: z.string(),
        data_source: z.unknown().describe("The dataSource element JSON (e.g. {\"$Type\":\"Pages$DatabaseSource\",\"entity\":\"Mod.Ent\"})"),
      },
    },
    safe(async ({ module_name, page_name, widget_path, data_source }) => {
      await update(module_name, page_name, [setOp(`${widget_path}/dataSource`, data_source)]);
      return ok(`Set data source on widget at ${widget_path}.`);
    })
  );

  server.registerTool(
    "page_set_layout",
    {
      description: "Set the page's layout (qualified layout name).",
      inputSchema: { module_name: z.string(), page_name: z.string(), layout: z.string() },
    },
    safe(async ({ module_name, page_name, layout }) => {
      await update(module_name, page_name, [setOp("/layoutCall/layout", layout)]);
      return ok(`Set layout "${layout}" on page "${module_name}.${page_name}".`);
    })
  );

  server.registerTool(
    "snippet_add_to_page",
    {
      description:
        "Add a SnippetCall widget referencing an existing snippet into a container's widgets array " +
        "(container_path from page_read).",
      inputSchema: {
        module_name: z.string(),
        page_name: z.string(),
        container_path: z.string(),
        snippet_name: z.string().describe('Qualified snippet name, e.g. "MyModule.MySnippet"'),
        name: z.string().optional(),
      },
    },
    safe(async ({ module_name, page_name, container_path, snippet_name, name }) => {
      const widget = {
        $Type: "Pages$SnippetCallWidget",
        name: name ?? "snippetCall",
        snippetCall: { $Type: "Pages$SnippetCall", snippet: snippet_name },
      };
      await update(module_name, page_name, [{ path: container_path, operation: { type: "add", value: widget } }]);
      return ok(`Added snippet "${snippet_name}" to "${module_name}.${page_name}".`);
    })
  );

  server.registerTool(
    "page_duplicate",
    {
      description:
        "Duplicate a page. NOTE: page widget trees are large/complex; reliable duplication is done in Studio Pro " +
        "(right-click > Duplicate). This tool reports that guidance rather than risk an incomplete copy.",
      inputSchema: { module_name: z.string(), page_name: z.string(), new_page_name: z.string() },
    },
    safe(async ({ page_name }) =>
      ok(
        `Duplicating a full page is best done in Studio Pro (right-click "${page_name}" > Duplicate). ` +
          "For a programmatic copy, read the page JSON with page_read and recreate it with ped_create_document."
      )
    )
  );

  server.registerTool(
    "page_list",
    {
      description: "List all pages in a module.",
      inputSchema: {
        module_name: z.string(),
      },
    },
    safe(async ({ module_name }) => {
      const found = await pedFind(module_name, PAGE_TYPE);
      return {
        content: [
          { type: "text" as const, text: JSON.stringify((found.foundDocuments ?? []).map((d) => d.qualifiedName), null, 2) },
        ],
      };
    })
  );
}
