import { MendixPlatformClient, setPlatformConfig } from "mendixplatformsdk";
import { texts, settings, type IModel, type projects } from "mendixmodelsdk";

// mendixplatformsdk reads its PAT from MENDIX_TOKEN internally; bridge our
// documented MENDIX_PAT env var into that mechanism explicitly.
if (process.env.MENDIX_PAT) {
  setPlatformConfig({ mendixToken: process.env.MENDIX_PAT });
}

export const mendix = new MendixPlatformClient();

/** Opens a temporary online working copy for `appId` based on `branchName` (default "main"). */
export async function getWorkingCopy(appId: string, branchName = "main") {
  const app = mendix.getApp(appId);
  return app.createTemporaryWorkingCopy(branchName);
}

/** Opens the model of a fresh working copy of `appId`. Convenience for read-only tools. */
export async function getModel(appId: string, branchName = "main"): Promise<IModel> {
  const wc = await getWorkingCopy(appId, branchName);
  return wc.openModel();
}

/** Flushes pending changes and commits the working copy back to `branchName`. */
export async function commitWC(
  wc: Awaited<ReturnType<typeof getWorkingCopy>>,
  model: IModel,
  message: string,
  branchName = "main"
) {
  await model.flushChanges();
  await wc.commitToRepository(branchName, { commitMessage: message });
}

/** Finds a module by name, throwing a descriptive error if it does not exist. */
export function findModule(model: IModel, moduleName: string): projects.IModule {
  const mod = model.allModules().find((m) => m.name === moduleName);
  if (!mod) throw new Error(`Module "${moduleName}" not found`);
  return mod;
}

/** Recursively searches a module (or folder) and all of its subfolders for a document by name. */
function findDocumentInFolder(folder: projects.IFolderBase, documentName: string): projects.IDocument | undefined {
  const direct = folder.documents.find((d) => d.name === documentName);
  if (direct) return direct;
  for (const subfolder of folder.folders) {
    const found = findDocumentInFolder(subfolder, documentName);
    if (found) return found;
  }
  return undefined;
}

/** Finds a document by name anywhere inside a module (including subfolders), throwing a descriptive error if it does not exist. */
export function findDocument(model: IModel, moduleName: string, documentName: string): projects.IDocument {
  const mod = findModule(model, moduleName);
  const doc = findDocumentInFolder(mod, documentName);
  if (!doc) throw new Error(`Document "${documentName}" not found in module "${moduleName}"`);
  return doc;
}

/** Recursively resolves a "Module.Entity" or "Module.Document" style path to its module + local name. */
export function splitQualifiedName(path: string): { moduleName: string; name: string } {
  const idx = path.indexOf(".");
  if (idx === -1) throw new Error(`Expected a qualified name like "MyModule.MyEntity", got "${path}"`);
  return { moduleName: path.slice(0, idx), name: path.slice(idx + 1) };
}

/**
 * Returns every language code configured in the app (e.g. ["en_US"]).
 * Mendix flags a consistency error when a Text is missing a translation for a
 * configured language, so writers should populate all of them. Falls back to
 * ["en_US"] when settings can't be read. Result is cached per model instance
 * so repeated setText() calls in one working copy don't re-load settings.
 */
const languageCache = new WeakMap<IModel, string[]>();

export async function getProjectLanguageCodes(model: IModel): Promise<string[]> {
  const cached = languageCache.get(model);
  if (cached) return cached;

  const codes: string[] = [];
  for (const projectSettingsRef of model.allProjectSettings()) {
    const projectSettings = await projectSettingsRef.load();
    for (const part of projectSettings.settingsParts) {
      if (part instanceof settings.LanguageSettings) {
        for (const lang of part.languages) {
          if (lang.code && !codes.includes(lang.code)) codes.push(lang.code);
        }
      }
    }
  }
  const result = codes.length ? codes : ["en_US"];
  languageCache.set(model, result);
  return result;
}

/**
 * Sets the value of an existing `texts.Text` element (a caption/label/title/message
 * slot) for every configured project language, replacing any existing translations.
 * User-visible text in Mendix is never a plain string — it is a Text holding one
 * Translation per language — so this is the correct way to write any such field.
 */
export async function setText(model: IModel, text: texts.Text, value: string): Promise<void> {
  const codes = await getProjectLanguageCodes(model);
  text.translations.clear();
  for (const code of codes) {
    const translation = texts.Translation.createIn(text);
    translation.languageCode = code;
    translation.text = value;
  }
}

/**
 * Reads the string value out of a `texts.Text`, preferring the given language
 * (default "en_US") and falling back to the first available translation.
 * Returns "" when the text has no translations.
 */
export function readText(text: texts.Text | null | undefined, preferLanguage = "en_US"): string {
  if (!text) return "";
  const preferred = text.translations.find((t) => t.languageCode === preferLanguage);
  return (preferred ?? text.translations[0])?.text ?? "";
}

export function ok(msg: string) {
  return { content: [{ type: "text" as const, text: msg }] };
}

export function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

export function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true as const };
}

/** Wraps a tool handler so thrown errors become MCP error results instead of crashing the server. */
export function safe<Args extends unknown[]>(
  fn: (...args: Args) => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>
) {
  return async (...args: Args) => {
    try {
      return await fn(...args);
    } catch (err) {
      return errorResult(err);
    }
  };
}
