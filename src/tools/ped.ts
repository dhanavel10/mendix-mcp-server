import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pages, microflows, enumerations, projects, type IModel } from "mendixmodelsdk";
import { commitWC, findDocument, findModule, getModel, getWorkingCopy, json, ok, safe } from "../mendix-client.js";

const CREATABLE_TYPES = ["Page", "Microflow", "Nanoflow", "Enumeration", "Snippet"] as const;
type CreatableType = (typeof CREATABLE_TYPES)[number];

/** Creates a new, empty document of `documentType` directly inside `module` (which implements IFolderBase). */
function createDocumentInModule(model: IModel, module: projects.IModule, documentType: CreatableType, name: string) {
  switch (documentType) {
    case "Page": {
      const page = pages.Page.createIn(module);
      page.name = name;
      const layoutCall = pages.LayoutCall.createInPageUnderLayoutCall(page);
      const layout = model.allLayouts()[0];
      if (layout) layoutCall.layout = layout;
      return page;
    }
    case "Microflow": {
      const mf = microflows.Microflow.createIn(module);
      mf.name = name;
      return mf;
    }
    case "Nanoflow": {
      const nf = microflows.Nanoflow.createIn(module);
      nf.name = name;
      return nf;
    }
    case "Enumeration": {
      const en = enumerations.Enumeration.createIn(module);
      en.name = name;
      return en;
    }
    case "Snippet": {
      const sn = pages.Snippet.createIn(module);
      sn.name = name;
      return sn;
    }
  }
}

// Curated summary of the most commonly used SDK classes per document type.
// The Mendix Model SDK does not expose runtime schema introspection, so this
// reflects the .d.ts shipped with mendixmodelsdk rather than a live query.
const SCHEMA_INFO: Record<string, { sdkClass: string; container: string; commonProperties: string[] }> = {
  Page: {
    sdkClass: "pages.Page",
    container: "projects.IFolderBase (a Module)",
    commonProperties: ["name", "layoutCall", "allowedRoles", "title", "parameters"],
  },
  Microflow: {
    sdkClass: "microflows.Microflow",
    container: "projects.IFolderBase (a Module)",
    commonProperties: ["name", "objectCollection", "microflowParameters", "allowedRoles"],
  },
  Nanoflow: {
    sdkClass: "microflows.Nanoflow",
    container: "projects.IFolderBase (a Module)",
    commonProperties: ["name", "objectCollection", "nanoflowParameters"],
  },
  Enumeration: {
    sdkClass: "enumerations.Enumeration",
    container: "projects.IFolderBase (a Module)",
    commonProperties: ["name", "values"],
  },
  Snippet: {
    sdkClass: "pages.Snippet",
    container: "projects.IFolderBase (a Module)",
    commonProperties: ["name", "widgets", "entity"],
  },
  Entity: {
    sdkClass: "domainmodels.Entity",
    container: "domainmodels.IDomainModel (module.domainModel)",
    commonProperties: ["name", "attributes", "location", "generalization"],
  },
  DomainModel: {
    sdkClass: "domainmodels.DomainModel",
    container: "one per module, at module.domainModel",
    commonProperties: ["entities", "associations"],
  },
};

export function registerPedTools(server: McpServer) {
  server.registerTool(
    "ped_read_document",
    {
      description: "Read a document's full JSON representation from a Mendix app model",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        document_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, document_name }) => {
      const model = await getModel(app_id);
      const doc = findDocument(model, module_name, document_name);
      const loaded = await doc.load();
      return json(loaded.toJSON());
    })
  );

  server.registerTool(
    "ped_get_schema",
    {
      description: "Get a summary of the SDK class and common properties for a given document type",
      inputSchema: {
        document_type: z.enum(["Page", "Microflow", "Nanoflow", "Enumeration", "Snippet", "Entity", "DomainModel"]),
      },
    },
    safe(async ({ document_type }) => {
      const info = SCHEMA_INFO[document_type];
      if (!info) throw new Error(`No schema info for document type "${document_type}"`);
      return json(info);
    })
  );

  server.registerTool(
    "ped_create_document",
    {
      description: "Create a new document (Page, Microflow, Nanoflow, Enumeration or Snippet) in a module",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        document_name: z.string(),
        document_type: z.enum(CREATABLE_TYPES),
      },
    },
    safe(async ({ app_id, module_name, document_name, document_type }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const module = findModule(model, module_name);
      const doc = createDocumentInModule(model, module, document_type, document_name);
      await commitWC(wc, model, `Create ${document_type} "${document_name}" in ${module_name}`);
      return ok(`Created ${document_type} "${document_name}" in module "${module_name}" (id: ${doc.id})`);
    })
  );

  server.registerTool(
    "ped_create_module",
    {
      description: "Create a new module in a Mendix app",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      if (model.allModules().some((m) => m.name === module_name)) {
        throw new Error(`Module "${module_name}" already exists`);
      }
      const module = projects.Module.createIn(model.root);
      module.name = module_name;
      await commitWC(wc, model, `Create module "${module_name}"`);
      return ok(`Created module "${module_name}" (id: ${module.id})`);
    })
  );

  server.registerTool(
    "ped_update_document",
    {
      description: "Apply a set of property updates (key-value pairs) to an existing document",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        document_name: z.string(),
        updates: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ app_id, module_name, document_name, updates }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const doc = findDocument(model, module_name, document_name);
      const loaded = await doc.load();
      // Documents vary widely by type, so updates are applied dynamically by property name.
      for (const [key, value] of Object.entries(updates)) {
        (loaded as unknown as Record<string, unknown>)[key] = value;
      }
      await commitWC(wc, model, `Update document "${document_name}" in ${module_name}`);
      return ok(`Updated "${document_name}" with ${Object.keys(updates).length} propert${Object.keys(updates).length === 1 ? "y" : "ies"}`);
    })
  );

  server.registerTool(
    "ped_check_errors",
    {
      description:
        "Attempt to load every document in the app and report ones that fail to load. " +
        "Note: the Model SDK does not expose Studio Pro's full consistency checker, so this is a best-effort structural check.",
      inputSchema: {
        app_id: z.string(),
      },
    },
    safe(async ({ app_id }) => {
      const model = await getModel(app_id);
      const failures: { document: string; module: string; error: string }[] = [];
      for (const doc of model.allDocuments()) {
        try {
          await doc.load();
        } catch (err) {
          failures.push({
            document: doc.name,
            module: doc.containerAsModule?.name ?? "?",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return json({ checkedDocuments: model.allDocuments().length, failures });
    })
  );

  server.registerTool(
    "ped_find_document",
    {
      description: "Search for documents by name substring, module, and/or structure type",
      inputSchema: {
        app_id: z.string(),
        query: z.string().optional(),
        module_name: z.string().optional(),
        document_type: z.string().optional().describe('Structure type substring, e.g. "Pages$Page"'),
      },
    },
    safe(async ({ app_id, query, module_name, document_type }) => {
      const model = await getModel(app_id);
      const results = model
        .allDocuments()
        .filter((d) => !module_name || d.containerAsModule?.name === module_name)
        .filter((d) => !query || d.name.toLowerCase().includes(query.toLowerCase()))
        .filter((d) => !document_type || d.structureTypeName.includes(document_type))
        .map((d) => ({
          name: d.name,
          module: d.containerAsModule?.name,
          type: d.structureTypeName,
          id: d.id,
        }));
      return json(results);
    })
  );

  server.registerTool(
    "ped_list_folder",
    {
      description: "List all documents directly inside a module (optionally within a subfolder path)",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        folder_path: z.string().optional().describe("Slash-separated subfolder path, e.g. \"Pages/Admin\""),
      },
    },
    safe(async ({ app_id, module_name, folder_path }) => {
      const model = await getModel(app_id);
      const module = findModule(model, module_name);

      let container: projects.IFolderBase = module;
      if (folder_path) {
        for (const segment of folder_path.split("/").filter(Boolean)) {
          const next = container.folders.find((f) => f.name === segment);
          if (!next) throw new Error(`Folder "${segment}" not found under "${module_name}/${folder_path}"`);
          container = next;
        }
      }

      return json({
        folders: container.folders.map((f) => f.name),
        documents: container.documents.map((d) => ({ name: d.name, type: d.structureTypeName, id: d.id })),
      });
    })
  );
}
