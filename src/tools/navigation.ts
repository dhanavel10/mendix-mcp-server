import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { navigation, menus, pages, texts, security, type IModel } from "mendixmodelsdk";
import {
  commitWC,
  findDocument,
  getModel,
  getWorkingCopy,
  json,
  ok,
  safe,
  splitQualifiedName,
} from "../mendix-client.js";

// ---------------------------------------------------------------------------
// Containment hierarchy (verified against node_modules/mendixmodelsdk/src/gen/navigation.d.ts
// and .../menus.d.ts - this differs from a naive "navigation.MenuItem" assumption):
//
//   IModel
//     .allNavigationDocuments(): navigation.INavigationDocument[]   (usually exactly one)
//       .load() -> navigation.NavigationDocument
//         .profiles: IList<navigation.NavigationProfileBase>        (one per device/profile kind)
//           - navigation.NavigationProfile        (classic web profiles, e.g. kind = Responsive)
//               .kind: navigation.ProfileKind ("Responsive", "Tablet", "Phone", ...)
//               .menuItemCollection: menus.MenuItemCollection       (extends menus.MenuItemContainer)
//               .homePage: navigation.HomePage (.page / .microflow)
//           - navigation.NativeNavigationProfile  (native profiles - NO menu; uses bottomBarItems
//                                                   and .nativeHomePage instead)
//           - navigation.EmbeddedNavigationProfile (11.12.0+ - NO menu; uses .home instead)
//
//   menus.MenuItemContainer (abstract; both MenuItemCollection and MenuItem extend it)
//     .items: IList<menus.MenuItem>
//       menus.MenuItem (itself a MenuItemContainer, so items can nest)
//         .caption: texts.Text        (translatable - actual string lives on texts.Translation)
//         .icon: pages.Icon | null    (concrete subtype in this SDK version: pages.GlyphIcon, has .code: number)
//         .action: pages.ClientAction (concrete subtype pages.PageClientAction has
//                                       .pageSettings.page / .pageSettings.pageQualifiedName)
//
// So "navigation.MenuItem" does not exist - MenuItem/MenuItemCollection live in the `menus`
// namespace, and only the classic `navigation.NavigationProfile` (not Native/Embedded) exposes
// a menu via `menuItemCollection`.
// ---------------------------------------------------------------------------

/** Reads the display string of a translatable texts.Text, preferring an English translation. */
function textValue(text: texts.Text | null): string | null {
  if (!text) return null;
  const translations = text.translations;
  if (translations.length === 0) return null;
  const en = translations.find((t) => t.languageCode.toLowerCase().startsWith("en"));
  return (en ?? translations[0]).text;
}

/** Sets a translatable texts.Text caption from a plain string (single "en_US" translation). */
function setCaption(item: menus.MenuItem, caption: string) {
  const text = texts.Text.createInMenuItemUnderCaption(item);
  const translation = texts.Translation.createIn(text);
  translation.languageCode = "en_US";
  translation.text = caption;
  return text;
}

function describeIcon(icon: pages.Icon | null): unknown {
  if (!icon) return null;
  if (icon instanceof pages.GlyphIcon) return { type: "Glyph", code: icon.code };
  return { type: icon.structureTypeName };
}

function describeAction(action: pages.ClientAction | null): unknown {
  if (!action) return null;
  if (action instanceof pages.PageClientAction) {
    return { type: "ShowPage", targetPage: action.pageSettings?.pageQualifiedName ?? null };
  }
  return { type: action.structureTypeName };
}

function describeMenuItem(item: menus.MenuItem): unknown {
  return {
    id: item.id,
    caption: textValue(item.caption),
    icon: describeIcon(item.icon),
    action: describeAction(item.action),
    children: item.items.map(describeMenuItem),
  };
}

function findMenuItemByCaption(container: menus.MenuItemContainer, caption: string): menus.MenuItem | undefined {
  for (const item of container.items) {
    if (textValue(item.caption) === caption) return item;
    const found = findMenuItemByCaption(item, caption);
    if (found) return found;
  }
  return undefined;
}

function findMenuItemById(container: menus.MenuItemContainer, id: string): menus.MenuItem | undefined {
  for (const item of container.items) {
    if (item.id === id) return item;
    const found = findMenuItemById(item, id);
    if (found) return found;
  }
  return undefined;
}

/** Finds the deepest MenuItemContainer whose direct `.items` set exactly equals `ids`. */
function findContainerWithExactItems(
  container: menus.MenuItemContainer,
  ids: Set<string>
): menus.MenuItemContainer | undefined {
  const itemIds = container.items.map((i) => i.id);
  if (itemIds.length > 0 && itemIds.length === ids.size && itemIds.every((id) => ids.has(id))) {
    return container;
  }
  for (const item of container.items) {
    const found = findContainerWithExactItems(item, ids);
    if (found) return found;
  }
  return undefined;
}

/** Loads every navigation document in the app and returns the flattened list of all profiles. */
async function loadAllProfiles(model: IModel): Promise<navigation.NavigationProfileBase[]> {
  const navDocs = model.allNavigationDocuments();
  if (navDocs.length === 0) throw new Error("No navigation document found in this app");
  const loaded = await Promise.all(navDocs.map((d) => d.load()));
  return loaded.flatMap((d) => d.profiles);
}

/** Resolves a navigation profile by name/kind, or returns the first one when `query` is omitted. */
function resolveProfile(
  profiles: navigation.NavigationProfileBase[],
  query?: string
): navigation.NavigationProfileBase {
  if (profiles.length === 0) throw new Error("Navigation document has no profiles");
  if (!query) return profiles[0];
  const q = query.toLowerCase();
  const found = profiles.find((p) => {
    const kindName = p instanceof navigation.NavigationProfile ? p.kind.name.toLowerCase() : "";
    return p.name.toLowerCase() === q || kindName === q || p.structureTypeName.toLowerCase().includes(q);
  });
  if (!found) {
    const available = profiles.map((p) => p.name || p.structureTypeName).join(", ");
    throw new Error(`Navigation profile "${query}" not found. Available profiles: ${available}`);
  }
  return found;
}

/** Ensures a profile is a classic web NavigationProfile (the only kind that has a menu / homePage of this shape). */
function asClassicProfile(profile: navigation.NavigationProfileBase): navigation.NavigationProfile {
  if (!(profile instanceof navigation.NavigationProfile)) {
    throw new Error(
      `Navigation profile "${profile.name}" is a ${profile.structureTypeName}, which has no menu/home page ` +
        `of this kind (only classic web navigation.NavigationProfile profiles do; native profiles use ` +
        `bottomBarItems/nativeHomePage instead)`
    );
  }
  return profile;
}

/** Resolves a document to a pages.IPage, throwing if it is not actually a Page. */
function asPage(doc: { structureTypeName: string }): pages.IPage {
  if (doc.structureTypeName !== pages.Page.structureTypeName) {
    throw new Error(`Expected a Page but found a ${doc.structureTypeName}`);
  }
  return doc as unknown as pages.IPage;
}

/** Finds a module role by name within a given module's security document. */
async function findModuleRole(model: IModel, moduleName: string, roleName: string): Promise<security.ModuleRole> {
  const moduleSecurity = model.allModuleSecurities().find((s) => s.containerAsModule.name === moduleName);
  if (!moduleSecurity) throw new Error(`No module security found for module "${moduleName}"`);
  const loaded = await moduleSecurity.load();
  const role = loaded.moduleRoles.find((r) => r.name === roleName);
  if (!role) throw new Error(`Module role "${roleName}" not found in module "${moduleName}"`);
  return role;
}

export function registerNavigationTools(server: McpServer) {
  server.registerTool(
    "navigation_get_menu",
    {
      description:
        "Read the menu structure (captions, target pages, icons, children) of a navigation profile. " +
        "Only classic web profiles (e.g. Responsive) have a menu.",
      inputSchema: {
        app_id: z.string(),
        profile: z
          .string()
          .optional()
          .describe('Profile name/kind to read, e.g. "Responsive". Defaults to the first profile found.'),
      },
    },
    safe(async ({ app_id, profile }) => {
      const model = await getModel(app_id);
      const profiles = await loadAllProfiles(model);
      const resolved = asClassicProfile(resolveProfile(profiles, profile));
      return json({
        profile: resolved.name,
        kind: resolved.kind.name,
        items: resolved.menuItemCollection.items.map(describeMenuItem),
      });
    })
  );

  server.registerTool(
    "navigation_add_menu_item",
    {
      description:
        "Add a new menu item to a navigation profile's menu, targeting a page. " +
        "Optionally nest it under an existing item (matched by caption) and/or restrict the target " +
        "page to a set of module roles.",
      inputSchema: {
        app_id: z.string(),
        caption: z.string(),
        target_page: z.string().describe('Qualified page name, e.g. "MyModule.MyPage"'),
        icon: z.number().optional().describe("Glyph icon code point to show next to the menu item"),
        required_roles: z
          .array(z.string())
          .optional()
          .describe(
            "Module role names (from the target page's module) to grant access to the target page. " +
              "Menu item visibility in Mendix is governed by the target page's allowedRoles, so these " +
              "are added there."
          ),
        parent: z.string().optional().describe("Caption of an existing menu item to nest the new item under"),
        profile: z.string().optional().describe('Profile to modify, e.g. "Responsive". Defaults to the first profile found.'),
      },
    },
    safe(async ({ app_id, caption, target_page, icon, required_roles, parent, profile }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();

      const profiles = await loadAllProfiles(model);
      const resolved = asClassicProfile(resolveProfile(profiles, profile));

      const { moduleName, name } = splitQualifiedName(target_page);
      const pageDoc = findDocument(model, moduleName, name);
      const page = asPage(pageDoc);

      let container: menus.MenuItemContainer = resolved.menuItemCollection;
      if (parent) {
        const parentItem = findMenuItemByCaption(resolved.menuItemCollection, parent);
        if (!parentItem) throw new Error(`Parent menu item with caption "${parent}" not found`);
        container = parentItem;
      }

      const item = menus.MenuItem.createIn(container);
      setCaption(item, caption);

      const action = pages.PageClientAction.createInMenuItemUnderAction(item);
      const pageSettings = pages.PageSettings.createInPageClientActionUnderPageSettings(action);
      pageSettings.page = page;

      if (icon !== undefined) {
        const glyphIcon = pages.GlyphIcon.createInMenuItemUnderIcon(item);
        glyphIcon.code = icon;
      }

      if (required_roles && required_roles.length > 0) {
        const loadedPage = (await pageDoc.load()) as unknown as pages.Page;
        for (const roleName of required_roles) {
          const role = await findModuleRole(model, moduleName, roleName);
          if (!loadedPage.allowedRoles.find((r) => r.name === role.name)) {
            loadedPage.allowedRoles.push(role);
          }
        }
      }

      await commitWC(wc, model, `Add menu item "${caption}" targeting "${target_page}"`);
      return ok(`Added menu item "${caption}" (id: ${item.id}) targeting page "${target_page}"`);
    })
  );

  server.registerTool(
    "navigation_remove_menu_item",
    {
      description: "Remove a menu item (and its children) from a navigation profile's menu by id",
      inputSchema: {
        app_id: z.string(),
        item_id: z.string(),
      },
    },
    safe(async ({ app_id, item_id }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();

      const profiles = await loadAllProfiles(model);
      const classicProfiles = profiles.filter(
        (p): p is navigation.NavigationProfile => p instanceof navigation.NavigationProfile
      );

      let target: menus.MenuItem | undefined;
      for (const p of classicProfiles) {
        target = findMenuItemById(p.menuItemCollection, item_id);
        if (target) break;
      }
      if (!target) throw new Error(`Menu item with id "${item_id}" not found`);

      const caption = textValue(target.caption) ?? item_id;
      target.delete();

      await commitWC(wc, model, `Remove menu item "${caption}"`);
      return ok(`Removed menu item "${caption}" (id: ${item_id})`);
    })
  );

  server.registerTool(
    "navigation_reorder_items",
    {
      description:
        "Reorder a set of sibling menu items to match the given id order. All ids must belong to the same " +
        "menu level (same parent item or menu root).",
      inputSchema: {
        app_id: z.string(),
        item_ids_ordered: z.array(z.string()).min(1),
      },
    },
    safe(async ({ app_id, item_ids_ordered }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();

      const profiles = await loadAllProfiles(model);
      const classicProfiles = profiles.filter(
        (p): p is navigation.NavigationProfile => p instanceof navigation.NavigationProfile
      );

      const idSet = new Set(item_ids_ordered);
      let container: menus.MenuItemContainer | undefined;
      for (const p of classicProfiles) {
        container = findContainerWithExactItems(p.menuItemCollection, idSet);
        if (container) break;
      }
      if (!container) {
        throw new Error(
          "Could not find a single menu level whose items exactly match the given item_ids_ordered set"
        );
      }

      const reordered = item_ids_ordered.map((id) => {
        const found = container!.items.find((i) => i.id === id);
        if (!found) throw new Error(`Menu item "${id}" not found in the resolved menu level`);
        return found;
      });
      container.items.replace(reordered);

      await commitWC(wc, model, `Reorder ${reordered.length} menu items`);
      return ok(`Reordered ${reordered.length} menu items`);
    })
  );

  server.registerTool(
    "navigation_set_home_page",
    {
      description:
        "Set the home/start page of a navigation profile. Only classic web profiles (e.g. Responsive) are supported.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        page_name: z.string(),
        profile: z.string().optional().describe('Profile to modify, e.g. "Responsive". Defaults to the first profile found.'),
      },
    },
    safe(async ({ app_id, module_name, page_name, profile }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();

      const pageDoc = findDocument(model, module_name, page_name);
      const page = asPage(pageDoc);

      const profiles = await loadAllProfiles(model);
      const resolved = asClassicProfile(resolveProfile(profiles, profile));

      resolved.homePage.page = page;

      await commitWC(wc, model, `Set home page of profile "${resolved.name}" to "${module_name}.${page_name}"`);
      return ok(`Set home page of navigation profile "${resolved.name}" to "${module_name}.${page_name}"`);
    })
  );
}
