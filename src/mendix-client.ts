import "dotenv/config";

/**
 * Local Studio Pro client.
 *
 * This server no longer talks to Mendix's cloud Model Server. Instead it acts as
 * an MCP *client* to the MCP endpoint that Studio Pro exposes locally (the same
 * "mendix-studio-pro" server that powers Maia). Every model read/write is delegated
 * to that local engine, which edits the project currently open in Studio Pro directly
 * on disk (the .mpr). No cloud working copy, no commit to the Team Server.
 *
 * Requirements:
 *   - Studio Pro must be running with the target app open.
 *   - The local MCP endpoint must be reachable (default http://localhost:7782/mcp,
 *     override with STUDIO_PRO_MCP_URL).
 *
 * Because Studio Pro edits the open project, tools here do NOT take an `app_id` /
 * branch: there is exactly one open project and it is the target.
 */

export const STUDIO_PRO_MCP_URL = process.env.STUDIO_PRO_MCP_URL ?? "http://localhost:7782/mcp";

/** MCP text-content result shape shared by every tool handler. */
export interface ToolResult {
  // The MCP SDK's CallToolResult type carries an index signature; mirror it so our
  // named result type stays assignable to what registerTool's handler must return.
  [x: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

let nextRequestId = 1;

/** Parses a streamable-HTTP MCP response body, which may be raw JSON or an SSE (text/event-stream) frame. */
function parseJsonRpc(raw: string): { result?: unknown; error?: { message: string; code?: number } } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty response from Studio Pro MCP endpoint");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  // SSE framing: one or more "data: {...}" lines (possibly across multiple events); take the last.
  const dataChunks = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter(Boolean);
  if (dataChunks.length === 0) {
    throw new Error(`Unexpected Studio Pro MCP response: ${trimmed.slice(0, 300)}`);
  }
  return JSON.parse(dataChunks[dataChunks.length - 1]);
}

/** Performs a single JSON-RPC call against the local Studio Pro MCP endpoint. */
async function rpc(method: string, params: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(STUDIO_PRO_MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextRequestId++, method, params }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cannot reach Studio Pro's local MCP endpoint at ${STUDIO_PRO_MCP_URL} (${message}). ` +
        "Make sure Studio Pro is running with your app open."
    );
  }
  if (!res.ok) {
    throw new Error(`Studio Pro MCP endpoint returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const payload = parseJsonRpc(await res.text());
  if (payload.error) {
    throw new Error(`Studio Pro MCP error: ${payload.error.message}`);
  }
  return payload.result;
}

/**
 * Calls a tool on the local Studio Pro MCP server and returns its raw MCP result
 * (content array + optional isError). Use this to proxy a tool straight through.
 */
export async function callStudioProTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const result = (await rpc("tools/call", { name, arguments: args })) as ToolResult;
  if (!result || !Array.isArray(result.content)) {
    throw new Error(`Studio Pro tool "${name}" returned an unexpected result shape`);
  }
  return result;
}

/** Concatenates the text parts of a tool result into a single string. */
export function resultText(result: ToolResult): string {
  return result.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

/**
 * Calls a Studio Pro tool and parses its (JSON) text output into a value.
 * Studio Pro's ped and oql tools return their payload as a JSON string in a text block.
 */
export async function callStudioProToolJson<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await callStudioProTool(name, args);
  if (result.isError) throw new Error(resultText(result));
  const text = resultText(result).trim();
  if (!text) return undefined as unknown as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    // Some tools return plain prose (e.g. "No errors found."); hand it back as-is.
    return text as unknown as T;
  }
}

/** Reads a resource (e.g. the Maia system prompt) from the local Studio Pro MCP server. */
export async function readStudioProResource(uri: string): Promise<string> {
  const result = (await rpc("resources/read", { uri })) as {
    contents?: { text?: string }[];
  };
  return (result.contents ?? []).map((c) => c.text ?? "").join("\n");
}

// ---------------------------------------------------------------------------
// PED (Progressive Element Discovery) helpers — thin wrappers over Studio Pro's
// generic document API, used by the higher-level domain facades.
// ---------------------------------------------------------------------------

export interface PedUpdateOperation {
  path: string;
  operation:
    | { type: "set"; value: unknown }
    | { type: "add"; value: unknown; index?: number }
    | { type: "remove"; index: number };
}

/** Reads a document (or nested element paths) from the open project. */
export async function pedRead<T = unknown>(
  documentType: string,
  documentName: string,
  paths?: string[]
): Promise<T> {
  return callStudioProToolJson<T>("ped_read_document", {
    documentType,
    documentName,
    ...(paths ? { paths } : {}),
  });
}

/** Fetches creation/update schemas for the given element types. */
export async function pedGetSchema(elementTypes: string[]): Promise<unknown> {
  return callStudioProToolJson("ped_get_schema", { elementTypes });
}

/** Finds documents of a type within a module (used to guard against duplicates). */
export async function pedFind(
  moduleName: string,
  documentType: string
): Promise<{ foundDocuments: { qualifiedName: string; folderPath: string }[] }> {
  return callStudioProToolJson("ped_find_document", { moduleName, documentType });
}

// Studio Pro's ped_create_document / ped_update_document report failures as error
// TEXT in the content (e.g. "Applying operations failed", "ERROR:", "Validation
// errors") WITHOUT reliably setting isError. Detect those so a failed create/update
// surfaces as a thrown error instead of a false success.
const PED_FAILURE_RE = /(operations failed|^ERROR:|\nERROR:|Validation errors|Could not find (parent|')|Unknown document type|already exists|processing model operations)/i;

/** Throws if a tool result signals failure (via isError or the engine's error text); otherwise returns it. */
function assertOk(result: ToolResult): ToolResult {
  const text = resultText(result);
  if (result.isError || PED_FAILURE_RE.test(text)) {
    throw new Error(text.replace(/\s*<system-reminder>[\s\S]*$/, "").trim());
  }
  return result;
}

/** Creates one or more documents in the open project. Throws on engine error. */
export async function pedCreate(
  documents: {
    documentType: string;
    moduleName: string;
    documentName: string;
    documentContent: unknown;
    folderPath?: string;
  }[]
): Promise<ToolResult> {
  return assertOk(await callStudioProTool("ped_create_document", { documents }));
}

/** Applies a set of set/add/remove operations to an existing document atomically. Throws on engine error. */
export async function pedUpdate(
  documentType: string,
  documentName: string,
  operations: PedUpdateOperation[]
): Promise<ToolResult> {
  return assertOk(await callStudioProTool("ped_update_document", { documentType, documentName, operations }));
}

/** Runs Studio Pro's real consistency checker over the given documents. */
export async function pedCheckErrors(
  documents: { documentType: string; documentName: string }[]
): Promise<string> {
  return callStudioProToolJson<string>("ped_check_errors", { documents });
}

// ---------------------------------------------------------------------------
// Shared utilities (unchanged public surface used by every tool file).
// ---------------------------------------------------------------------------

/** Resolves a "Module.Name" qualified name into its parts. */
export function splitQualifiedName(path: string): { moduleName: string; name: string } {
  const idx = path.indexOf(".");
  if (idx === -1) throw new Error(`Expected a qualified name like "MyModule.MyEntity", got "${path}"`);
  return { moduleName: path.slice(0, idx), name: path.slice(idx + 1) };
}

export function ok(msg: string): ToolResult {
  return { content: [{ type: "text" as const, text: msg }] };
}

export function json(data: unknown): ToolResult {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

export function errorResult(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true as const };
}

/** Wraps a tool handler so thrown errors become MCP error results instead of crashing the server. */
export function safe<Args extends unknown[]>(fn: (...args: Args) => Promise<ToolResult>) {
  return async (...args: Args): Promise<ToolResult> => {
    try {
      return await fn(...args);
    } catch (err) {
      return errorResult(err);
    }
  };
}
