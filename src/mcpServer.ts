/**
 * mcpServer.ts — MCP tool registration over the Island Router core.
 *
 * Thin adapter: schemas + error shaping only. All router logic lives in
 * `src/core/`. `src/server.ts` is the stdio entrypoint that calls this factory.
 *
 * Meta-tools: island_list_devices | island_actions | island_query | island_configure
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { DeviceConfig } from "./islandSsh.js";
import { getDeviceOrThrow, InventoryError } from "./devices.js";
import {
  ActionCatalogError,
  assertWritesAllowed,
  auditWriteAttempt,
  CONFIGURE_ACTIONS,
  describeAction,
  dispatchConfigure,
  dispatchQuery,
  formatActionError,
  formatDescribe,
  isReadOnlyMode,
  listActions,
  markDenied,
  pickActionParams,
  QUERY_ACTIONS,
  ReadOnlyModeError,
  RouterBusyError,
  RouterReadError,
  type ConfigureParams,
  type QueryParams,
} from "./core/index.js";

export interface IslandMcpServerOptions {
  version: string;
  /** Current inventory. Called on every tool call, so a reloading loader applies edits live. */
  getDevices: () => DeviceConfig[];
}

export type McpToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
};

const CONFIRMATION_PHRASE = "apply_change";

class ConfirmationPhraseError extends Error {
  constructor() {
    super(`confirmation_phrase must be exactly '${CONFIRMATION_PHRASE}'`);
    this.name = "ConfirmationPhraseError";
  }
}

function text(obj: unknown): McpToolResult {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] };
}

/** Tool-level error: the payload stays structured JSON, flagged with `isError: true`. */
function errorText(obj: unknown): McpToolResult {
  return { ...text(obj), isError: true };
}

export function asErrorPayload(action: string, err: unknown): McpToolResult {
  if (err instanceof ActionCatalogError) return errorText(err.payload);
  if (err instanceof ConfirmationPhraseError) {
    return errorText({
      error: err.message,
      help: `Retry island_configure with confirmation_phrase='${CONFIRMATION_PHRASE}'`,
    });
  }
  if (err instanceof ReadOnlyModeError) {
    return errorText({
      error: err.message,
      read_only: true,
      help: "Writes are disabled on this server. Reads via island_query still work.",
    });
  }
  if (err instanceof RouterBusyError) {
    return errorText({
      error: err.message,
      router_busy: true,
      help: "Another Island Router program is using this router. Retry when it finishes.",
    });
  }
  if (err instanceof RouterReadError) {
    return errorText({
      error: err.message,
      router_refused: true,
      read_only_login: err.readOnlyLogin,
      help: err.readOnlyLogin && !err.unknownCommand
        ? "This device reads with its read-only login. Remove readOnlyLogin from devices.json to read as admin."
        : "Check the command and retry.",
    });
  }
  if (err instanceof InventoryError) {
    return errorText({
      error: err.message,
      help: "Fix devices.json; the server picks up the change without a restart.",
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return errorText(formatActionError(action, message));
}

const ParamsRecord = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe(
    "Action-specific fields. Call island_actions with action=<name> for the schema and example.",
  );

/** The connected MCP client as it names itself (`name/version`), for the audit log. */
function mcpClientName(server: McpServer): string | null {
  const info = server.server.getClientVersion();
  if (!info?.name) return null;
  return info.version ? `${info.name}/${info.version}` : info.name;
}

export function createIslandMcpServer(options: IslandMcpServerOptions): McpServer {
  const { getDevices } = options;

  const server = new McpServer({
    name: "island-router-mcp",
    version: options.version,
  });

  server.tool(
    "island_list_devices",
    "List all configured Island Router devices. No SSH needed.",
    {},
    () => {
      try {
        return text(
          getDevices().map(({ id, host, port, description }) => ({
            id,
            host,
            port,
            description: description ?? null,
          })),
        );
      } catch (err) {
        return asErrorPayload("", err);
      }
    },
  );

  const QueryActions = z.enum(QUERY_ACTIONS);
  const ConfigureActions = z.enum(CONFIGURE_ACTIONS);
  const ActionKind = z.enum(["query", "configure"]);

  server.tool(
    "island_actions",
    "Discover Island Router actions. Omit action for a compact catalog (optional query/kind filters). Pass action=<name> for full param schema and example. No SSH.",
    {
      query: z
        .string()
        .optional()
        .describe("Substring filter on action name or summary"),
      kind: ActionKind.optional().describe("Limit catalog to query or configure actions"),
      action: z
        .string()
        .optional()
        .describe("If set, return the full schema and example for this action"),
    },
    ({ query, kind, action }) => {
      try {
        if (action) {
          return text(formatDescribe(describeAction(action)));
        }
        return text(listActions({ query, kind }));
      } catch (err) {
        return asErrorPayload(action ?? "", err);
      }
    },
  );

  server.tool(
    "island_query",
    "Read-only Island Router query. Pass device_id, action, and params. Call island_actions to list actions and schemas.",
    {
      device_id: z.string().describe("Device ID from inventory"),
      action: QueryActions.describe("Query action to perform"),
      params: ParamsRecord,
    },
    async ({ device_id, action, params }) => {
      try {
        const spec = describeAction(action);
        const picked = pickActionParams(spec, params);
        const dev = getDeviceOrThrow(getDevices(), device_id);
        const result = await dispatchQuery(dev, picked as unknown as QueryParams);

        if (action === "config" && result && typeof result === "object" && "config" in result) {
          return {
            content: [{ type: "text" as const, text: String((result as { config: string }).config) }],
          };
        }
        return text(result);
      } catch (err) {
        return asErrorPayload(action, err);
      }
    },
  );

  const configureDescription = isReadOnlyMode()
    ? "DISABLED: this server runs in read-only mode (ISLAND_READ_ONLY), so every call is refused. Use island_query for reads."
    : "WRITE Island Router config (persists with write memory except update/clear_update). Requires confirmation_phrase='apply_change'. Pass device_id, action, params. Call island_actions with kind='configure' for schemas. Result: applied/configured/removed/deleted/updated/cleared is true (done), false (a removal the router still lists, or no update to install) or null (not confirmed). If 'warning' is present, read it and check the router before retrying; 'verified' tells whether reading the change back shows it.";

  server.tool(
    "island_configure",
    configureDescription,
    {
      device_id: z.string().describe("Device ID from inventory"),
      action: ConfigureActions.describe("Configuration action"),
      confirmation_phrase: z
        .literal(CONFIRMATION_PHRASE)
        .describe("Must be exactly 'apply_change' to proceed"),
      params: ParamsRecord,
    },
    async ({ device_id, action, confirmation_phrase, params }) => {
      try {
        const result = await auditWriteAttempt(
          { surface: "mcp", deviceId: device_id, action, params, client: mcpClientName(server) },
          async () => {
            assertWritesAllowed(action);
            if (confirmation_phrase !== CONFIRMATION_PHRASE) {
              throw markDenied(new ConfirmationPhraseError());
            }
            const spec = describeAction(action);
            const picked = pickActionParams(spec, params);
            const dev = getDeviceOrThrow(getDevices(), device_id);
            return dispatchConfigure(dev, picked as unknown as ConfigureParams, { surface: "mcp" });
          },
        );
        return text(result);
      } catch (err) {
        return asErrorPayload(action, err);
      }
    },
  );

  return server;
}
