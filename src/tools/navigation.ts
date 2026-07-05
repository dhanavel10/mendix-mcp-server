import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ok, safe } from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Navigation.
//
// Studio Pro's local ped_* API does NOT expose the app navigation profile as a
// ped document type, so the menu / home page cannot be read or edited through it.
// These tools preserve the original names but report that navigation must be
// edited in Studio Pro (App Navigation). If a future Studio Pro version exposes a
// navigation document type, wire it up the same way as the other ped facades.
// ---------------------------------------------------------------------------

const NAV_UNAVAILABLE =
  "Navigation is not exposed by Studio Pro's local model API, so it cannot be edited from here. " +
  "Open Studio Pro > App > Navigation to change menus and home pages. (Page access is settable via security_set_page_access.)";

export function registerNavigationTools(server: McpServer) {
  const stub = (name: string, description: string, inputSchema: Record<string, z.ZodTypeAny>) =>
    server.registerTool(name, { description, inputSchema }, safe(async () => ok(NAV_UNAVAILABLE)));

  stub("navigation_get_menu", "Read a navigation profile's menu. (Not available via the local API — see message.)", {
    profile: z.string().optional(),
  });
  stub("navigation_add_menu_item", "Add a menu item. (Not available via the local API — see message.)", {
    caption: z.string(),
    target_page: z.string(),
  });
  stub("navigation_set_home_page", "Set a profile's home page. (Not available via the local API — see message.)", {
    module_name: z.string(),
    page_name: z.string(),
  });
  stub("navigation_remove_menu_item", "Remove a menu item. (Not available via the local API — see message.)", {
    item_id: z.string(),
  });
  stub("navigation_reorder_items", "Reorder menu items. (Not available via the local API — see message.)", {
    item_ids_ordered: z.array(z.string()),
  });
}
