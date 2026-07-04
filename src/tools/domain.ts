import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { domainmodels, enumerations, texts, type IModel } from "mendixmodelsdk";
import { commitWC, findDocument, findModule, getModel, getWorkingCopy, json, ok, safe, setText, splitQualifiedName } from "../mendix-client.js";

const ATTR_TYPES = [
  "String",
  "Integer",
  "Long",
  "Decimal",
  "Boolean",
  "DateTime",
  "Enum",
  "AutoNumber",
  "Binary",
  "HashString",
] as const;
type AttrType = (typeof ATTR_TYPES)[number];

// Maps our friendly attr_type names to the structureTypeName the SDK reports for each attribute type,
// used to translate an existing (loaded) AttributeType back into one of our friendly names (see entity_copy).
const ATTR_TYPE_STRUCTURE_NAMES: Record<AttrType, string> = {
  String: "DomainModels$StringAttributeType",
  Integer: "DomainModels$IntegerAttributeType",
  Long: "DomainModels$LongAttributeType",
  Decimal: "DomainModels$DecimalAttributeType",
  Boolean: "DomainModels$BooleanAttributeType",
  DateTime: "DomainModels$DateTimeAttributeType",
  Enum: "DomainModels$EnumerationAttributeType",
  AutoNumber: "DomainModels$AutoNumberAttributeType",
  Binary: "DomainModels$BinaryAttributeType",
  HashString: "DomainModels$HashedStringAttributeType",
};

const DELETE_BEHAVIORS: Record<string, domainmodels.DeletingBehavior> = {
  DeleteMeAndReferences: domainmodels.DeletingBehavior.DeleteMeAndReferences,
  DeleteMeButKeepReferences: domainmodels.DeletingBehavior.DeleteMeButKeepReferences,
  DeleteMeIfNoReferences: domainmodels.DeletingBehavior.DeleteMeIfNoReferences,
};

/** Resolves a friendly structureTypeName back to one of our AttrType names, if recognized. */
function friendlyAttrTypeName(structureTypeName: string): string {
  const match = (Object.entries(ATTR_TYPE_STRUCTURE_NAMES) as [AttrType, string][]).find(
    ([, v]) => v === structureTypeName
  );
  if (match) return match[0];
  // Fall back to a readable label for attribute types outside our supported set (e.g. Currency, Float).
  return structureTypeName.replace(/^DomainModels\$/, "").replace(/AttributeType$/, "");
}

/** Every module always has an auto-created DomainModel unit; this loads it fully. */
async function getDomainModel(model: IModel, moduleName: string): Promise<domainmodels.DomainModel> {
  const mod = findModule(model, moduleName);
  return mod.domainModel.load();
}

/** Finds and fully loads an entity by simple name within a module's domain model. */
async function findEntity(model: IModel, moduleName: string, entityName: string): Promise<domainmodels.Entity> {
  const domainModel = await getDomainModel(model, moduleName);
  const entity = domainModel.entities.find((e) => e.name === entityName);
  if (!entity) throw new Error(`Entity "${entityName}" not found in module "${moduleName}"`);
  return entity.load();
}

/** Finds and fully loads an entity from a "Module.Entity" qualified name. */
async function findEntityByQualifiedName(model: IModel, qualifiedName: string): Promise<domainmodels.Entity> {
  const { moduleName, name } = splitQualifiedName(qualifiedName);
  return findEntity(model, moduleName, name);
}

/**
 * Creates and assigns the correct domainmodels.XxxAttributeType instance for `attribute`.
 * For attrType "Enum", `enumQualifiedName` (e.g. "MyModule.MyEnum") is required.
 */
async function createAttributeType(
  model: IModel,
  attribute: domainmodels.Attribute,
  attrType: AttrType,
  enumQualifiedName?: string
): Promise<domainmodels.AttributeType> {
  switch (attrType) {
    case "String":
      return domainmodels.StringAttributeType.createInAttributeUnderType(attribute);
    case "Integer":
      return domainmodels.IntegerAttributeType.createInAttributeUnderType(attribute);
    case "Long":
      return domainmodels.LongAttributeType.createInAttributeUnderType(attribute);
    case "Decimal":
      return domainmodels.DecimalAttributeType.createInAttributeUnderType(attribute);
    case "Boolean":
      return domainmodels.BooleanAttributeType.createInAttributeUnderType(attribute);
    case "DateTime":
      return domainmodels.DateTimeAttributeType.createInAttributeUnderType(attribute);
    case "AutoNumber":
      return domainmodels.AutoNumberAttributeType.createInAttributeUnderType(attribute);
    case "Binary":
      return domainmodels.BinaryAttributeType.createInAttributeUnderType(attribute);
    case "HashString":
      return domainmodels.HashedStringAttributeType.createInAttributeUnderType(attribute);
    case "Enum": {
      if (!enumQualifiedName) {
        throw new Error('attr_type "Enum" requires "enum_qualified_name" (e.g. "MyModule.MyEnum")');
      }
      const { moduleName, name } = splitQualifiedName(enumQualifiedName);
      const doc = findDocument(model, moduleName, name);
      const enumeration = (await doc.load()) as unknown as enumerations.IEnumeration;
      const enumType = domainmodels.EnumerationAttributeType.createInAttributeUnderType(attribute);
      enumType.enumeration = enumeration;
      return enumType;
    }
  }
}

/** Best-effort clone of an attribute's type onto a newly created attribute (used by entity_copy). */
async function cloneAttributeType(
  model: IModel,
  newAttribute: domainmodels.Attribute,
  sourceType: domainmodels.AttributeType
): Promise<void> {
  const friendly = friendlyAttrTypeName(sourceType.structureTypeName);
  const attrType = (ATTR_TYPES as readonly string[]).includes(friendly) ? (friendly as AttrType) : "String";

  if (attrType === "Enum") {
    const enumQualifiedName = (sourceType as domainmodels.EnumerationAttributeType).enumerationQualifiedName;
    await createAttributeType(model, newAttribute, attrType, enumQualifiedName);
    return;
  }

  const newType = await createAttributeType(model, newAttribute, attrType);
  if (attrType === "String") {
    (newType as domainmodels.StringAttributeType).length = (sourceType as domainmodels.StringAttributeType).length;
  }
}

/**
 * Adds a "not empty" validation rule for `attribute`.
 * A ValidationRule requires both a `ruleInfo` (here a RequiredRuleInfo) and an
 * `errorMessage` (a texts.Text). The error message is user-visible text, so it is
 * populated for every configured project language via the shared setText helper to
 * avoid Studio Pro consistency errors on multi-language apps.
 */
async function addRequiredRule(
  model: IModel,
  entity: domainmodels.Entity,
  attribute: domainmodels.Attribute,
  message?: string
): Promise<void> {
  const rule = domainmodels.ValidationRule.createIn(entity);
  rule.attribute = attribute;
  domainmodels.RequiredRuleInfo.createIn(rule);
  const errorMessage = texts.Text.createInValidationRuleUnderErrorMessage(rule);
  await setText(model, errorMessage, message ?? `'${attribute.name}' is required.`);
}

/** Describes an entity's persistence: NoGeneralization exposes `persistable` directly; Generalization inherits it. */
async function describeGeneralization(
  entity: domainmodels.Entity
): Promise<{ persistent: boolean | null; extends: string | null }> {
  const gen = await entity.generalization.load();
  if (gen instanceof domainmodels.NoGeneralization) {
    return { persistent: gen.persistable, extends: null };
  }
  if (gen instanceof domainmodels.Generalization) {
    return { persistent: null, extends: gen.generalizationQualifiedName };
  }
  return { persistent: null, extends: null };
}

export function registerDomainTools(server: McpServer) {
  server.registerTool(
    "entity_create",
    {
      description:
        "Create a new entity in a module's domain model. Note: this SDK version has no standalone " +
        '"persistent" flag on Entity itself - persistence is expressed via the entity\'s generalization: ' +
        "a NoGeneralization with persistable=true/false (the default, when no parent entity is given), " +
        "or a Generalization pointing at a parent entity (which then determines persistence).",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
        persistent: z.boolean().optional().default(true),
        generalization: z
          .string()
          .optional()
          .describe(
            'Qualified name of a parent entity to extend, e.g. "MyModule.BaseEntity" or "System.Owner". ' +
              'When given, "persistent" is ignored since persistence is inherited from the parent.'
          ),
      },
    },
    safe(async ({ app_id, module_name, entity_name, persistent, generalization }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const domainModel = await getDomainModel(model, module_name);
      if (domainModel.entities.some((e) => e.name === entity_name)) {
        throw new Error(`Entity "${entity_name}" already exists in module "${module_name}"`);
      }

      const entity = domainmodels.Entity.createIn(domainModel);
      entity.name = entity_name;

      if (generalization) {
        const parent = await findEntityByQualifiedName(model, generalization);
        const gen = domainmodels.Generalization.createIn(entity);
        gen.generalization = parent;
      } else {
        const noGen = domainmodels.NoGeneralization.createIn(entity);
        noGen.persistable = persistent;
      }

      await commitWC(wc, model, `Create entity "${entity_name}" in module "${module_name}"`);
      return ok(`Created entity "${entity_name}" in module "${module_name}" (id: ${entity.id})`);
    })
  );

  server.registerTool(
    "entity_add_attribute",
    {
      description: "Add an attribute to an entity, with an optional default value and required (not-empty) rule",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
        attr_name: z.string(),
        attr_type: z.enum(ATTR_TYPES),
        default: z.string().optional().describe("Default value, stored as a string regardless of attr_type"),
        required: z.boolean().optional().default(false),
        required_message: z
          .string()
          .optional()
          .describe('Custom "not empty" validation error message; only used when required=true'),
        length: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Maximum length for String attributes (defaults to 200); ignored for other types'),
        enum_qualified_name: z
          .string()
          .optional()
          .describe('Required when attr_type is "Enum", e.g. "MyModule.MyEnum"'),
      },
    },
    safe(async ({ app_id, module_name, entity_name, attr_name, attr_type, default: defaultValue, required, required_message, length, enum_qualified_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const entity = await findEntity(model, module_name, entity_name);
      if (entity.attributes.some((a) => a.name === attr_name)) {
        throw new Error(`Attribute "${attr_name}" already exists on entity "${entity_name}"`);
      }

      const attribute = domainmodels.Attribute.createIn(entity);
      attribute.name = attr_name;
      const createdType = await createAttributeType(model, attribute, attr_type, enum_qualified_name);
      if (length !== undefined && createdType instanceof domainmodels.StringAttributeType) {
        createdType.length = length;
      }

      // Attribute.value is a required property; StoredValue is what Studio Pro creates
      // for every attribute (an empty defaultValue means "no default value").
      const storedValue = domainmodels.StoredValue.createIn(attribute);
      storedValue.defaultValue = defaultValue ?? "";

      if (required) await addRequiredRule(model, entity, attribute, required_message);

      await commitWC(wc, model, `Add attribute "${attr_name}" to entity "${entity_name}" in ${module_name}`);
      return ok(`Added attribute "${attr_name}" (${attr_type}) to "${module_name}.${entity_name}" (id: ${attribute.id})`);
    })
  );

  server.registerTool(
    "entity_update_attribute",
    {
      description: "Apply a set of property updates (key-value pairs) to an existing attribute",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
        attr_name: z.string(),
        updates: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ app_id, module_name, entity_name, attr_name, updates }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const entity = await findEntity(model, module_name, entity_name);
      const attribute = entity.attributes.find((a) => a.name === attr_name);
      if (!attribute) throw new Error(`Attribute "${attr_name}" not found on entity "${entity_name}"`);
      const loaded = await attribute.load();
      for (const [key, value] of Object.entries(updates)) {
        (loaded as unknown as Record<string, unknown>)[key] = value;
      }
      await commitWC(wc, model, `Update attribute "${attr_name}" on entity "${entity_name}" in ${module_name}`);
      return ok(`Updated attribute "${attr_name}" on "${module_name}.${entity_name}" with ${Object.keys(updates).length} propert${Object.keys(updates).length === 1 ? "y" : "ies"}`);
    })
  );

  server.registerTool(
    "entity_delete_attribute",
    {
      description: "Delete an attribute from an entity",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
        attr_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, entity_name, attr_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const entity = await findEntity(model, module_name, entity_name);
      const attribute = entity.attributes.find((a) => a.name === attr_name);
      if (!attribute) throw new Error(`Attribute "${attr_name}" not found on entity "${entity_name}"`);
      attribute.delete();
      await commitWC(wc, model, `Delete attribute "${attr_name}" from entity "${entity_name}" in ${module_name}`);
      return ok(`Deleted attribute "${attr_name}" from "${module_name}.${entity_name}"`);
    })
  );

  server.registerTool(
    "entity_list_attributes",
    {
      description: "List the attributes of an entity with their names and types",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, entity_name }) => {
      const model = await getModel(app_id);
      const entity = await findEntity(model, module_name, entity_name);
      const attributes = await Promise.all(
        entity.attributes.map(async (a) => {
          const loaded = await a.load();
          const type = await loaded.type.load();
          const info: Record<string, unknown> = {
            name: loaded.name,
            type: friendlyAttrTypeName(type.structureTypeName),
          };
          if (type instanceof domainmodels.EnumerationAttributeType) {
            info.enumeration = type.enumerationQualifiedName;
          }
          if (type instanceof domainmodels.StringAttributeType) {
            info.length = type.length;
          }
          return info;
        })
      );
      return json(attributes);
    })
  );

  server.registerTool(
    "entity_set_access_rules",
    {
      description:
        "Create or update an access rule for a module role on an entity. read/write are combined into a single " +
        "member access level (None/ReadOnly/ReadWrite) since that's how this SDK models entity access; " +
        "per-attribute overrides are not supported by this tool.",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
        role_name: z.string().describe("Name of a module role defined in this module's security document"),
        create: z.boolean().optional().default(false),
        read: z.boolean().optional().default(false),
        write: z.boolean().optional().default(false),
        delete: z.boolean().optional().default(false),
        xpath: z.string().optional().describe("Optional XPath constraint restricting which objects are readable"),
      },
    },
    safe(async ({ app_id, module_name, entity_name, role_name, create, read, write, delete: canDelete, xpath }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const entity = await findEntity(model, module_name, entity_name);
      const moduleSecurity = await findModule(model, module_name).moduleSecurity.load();
      const moduleRole = moduleSecurity.moduleRoles.find((r) => r.name === role_name);
      if (!moduleRole) throw new Error(`Module role "${role_name}" not found in module "${module_name}"`);

      let rule: domainmodels.AccessRule | undefined;
      for (const candidate of entity.accessRules) {
        const loadedCandidate = await candidate.load();
        if (loadedCandidate.moduleRoles.some((r) => r.name === role_name)) {
          rule = loadedCandidate;
          break;
        }
      }
      if (!rule) {
        rule = domainmodels.AccessRule.createInEntityUnderAccessRules(entity);
        rule.moduleRoles.push(moduleRole);
      }

      rule.allowCreate = create;
      rule.allowDelete = canDelete;
      rule.defaultMemberAccessRights = write
        ? domainmodels.MemberAccessRights.ReadWrite
        : read
          ? domainmodels.MemberAccessRights.ReadOnly
          : domainmodels.MemberAccessRights.None;
      if (xpath !== undefined) rule.xPathConstraint = xpath;

      await commitWC(wc, model, `Set access rule for role "${role_name}" on entity "${entity_name}" in ${module_name}`);
      return ok(
        `Access rule for role "${role_name}" on "${module_name}.${entity_name}" set ` +
          `(create=${create}, read=${read}, write=${write}, delete=${canDelete})`
      );
    })
  );

  server.registerTool(
    "entity_copy",
    {
      description:
        "Deep-copy an entity within the same module on a best-effort basis: attribute names, types " +
        "(including enum references and string lengths) and default values are cloned. Access rules, " +
        "validation rules and generalization hierarchy are NOT cloned (the copy is created as a plain " +
        "persistent entity, or non-persistent if the source is non-persistent).",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        source_entity: z.string(),
        new_entity_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, source_entity, new_entity_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const domainModel = await getDomainModel(model, module_name);
      const source = domainModel.entities.find((e) => e.name === source_entity);
      if (!source) throw new Error(`Entity "${source_entity}" not found in module "${module_name}"`);
      if (domainModel.entities.some((e) => e.name === new_entity_name)) {
        throw new Error(`Entity "${new_entity_name}" already exists in module "${module_name}"`);
      }
      const loadedSource = await source.load();

      const copy = domainmodels.Entity.createIn(domainModel);
      copy.name = new_entity_name;

      const sourceGen = await loadedSource.generalization.load();
      const noGen = domainmodels.NoGeneralization.createIn(copy);
      noGen.persistable = sourceGen instanceof domainmodels.NoGeneralization ? sourceGen.persistable : true;

      for (const attr of loadedSource.attributes) {
        const loadedAttr = await attr.load();
        const newAttr = domainmodels.Attribute.createIn(copy);
        newAttr.name = loadedAttr.name;

        const loadedType = await loadedAttr.type.load();
        await cloneAttributeType(model, newAttr, loadedType);

        const loadedValue = await loadedAttr.value.load();
        const storedValue = domainmodels.StoredValue.createIn(newAttr);
        storedValue.defaultValue = loadedValue instanceof domainmodels.StoredValue ? loadedValue.defaultValue : "";
      }

      await commitWC(wc, model, `Copy entity "${source_entity}" to "${new_entity_name}" in module "${module_name}"`);
      return ok(
        `Copied "${module_name}.${source_entity}" to "${new_entity_name}" (id: ${copy.id}). ` +
          "Attributes and default values were copied; access rules, validation rules and the generalization " +
          "hierarchy were not."
      );
    })
  );

  server.registerTool(
    "entity_delete",
    {
      description: "Delete an entity from a module's domain model",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        entity_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name, entity_name }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const entity = await findEntity(model, module_name, entity_name);
      entity.delete();
      await commitWC(wc, model, `Delete entity "${entity_name}" from module "${module_name}"`);
      return ok(`Deleted entity "${entity_name}" from module "${module_name}"`);
    })
  );

  server.registerTool(
    "association_create",
    {
      description: "Create an association between two entities (parent/child may be in different modules)",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string().describe("Module the association document itself will live in"),
        parent_entity: z.string().describe('Qualified name, e.g. "MyModule.Customer"'),
        child_entity: z.string().describe('Qualified name, e.g. "MyModule.Order"'),
        assoc_name: z.string(),
        type: z.enum(["Reference", "ReferenceSet"]),
        owner: z.enum(["Default", "Both"]).optional().default("Default"),
        on_delete: z
          .enum(["DeleteMeAndReferences", "DeleteMeButKeepReferences", "DeleteMeIfNoReferences"])
          .optional()
          .default("DeleteMeButKeepReferences")
          .describe("Default delete behavior for both sides; override a single side with on_delete_parent/on_delete_child"),
        on_delete_parent: z
          .enum(["DeleteMeAndReferences", "DeleteMeButKeepReferences", "DeleteMeIfNoReferences"])
          .optional()
          .describe("Overrides on_delete for the parent side only"),
        on_delete_child: z
          .enum(["DeleteMeAndReferences", "DeleteMeButKeepReferences", "DeleteMeIfNoReferences"])
          .optional()
          .describe("Overrides on_delete for the child side only"),
        parent_error_message: z
          .string()
          .optional()
          .describe('Error message shown when the parent side is "DeleteMeIfNoReferences" and references still exist'),
        child_error_message: z
          .string()
          .optional()
          .describe('Error message shown when the child side is "DeleteMeIfNoReferences" and references still exist'),
      },
    },
    safe(async ({ app_id, module_name, parent_entity, child_entity, assoc_name, type, owner, on_delete, on_delete_parent, on_delete_child, parent_error_message, child_error_message }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const domainModel = await getDomainModel(model, module_name);
      const parent = await findEntityByQualifiedName(model, parent_entity);
      const child = await findEntityByQualifiedName(model, child_entity);

      const association = domainmodels.Association.createIn(domainModel);
      association.name = assoc_name;
      // parent, child, type and owner are all required properties on an Association.
      association.parent = parent;
      association.child = child;
      association.type = type === "Reference" ? domainmodels.AssociationType.Reference : domainmodels.AssociationType.ReferenceSet;
      association.owner = owner === "Both" ? domainmodels.AssociationOwner.Both : domainmodels.AssociationOwner.Default;

      // An Association requires a delete behavior with a DeletingBehavior on both sides.
      const deleteBehavior = domainmodels.AssociationDeleteBehavior.createIn(association);
      const parentBehavior = DELETE_BEHAVIORS[on_delete_parent ?? on_delete];
      const childBehavior = DELETE_BEHAVIORS[on_delete_child ?? on_delete];
      deleteBehavior.parentDeleteBehavior = parentBehavior;
      deleteBehavior.childDeleteBehavior = childBehavior;

      // The "delete only if not referenced" behavior surfaces a user-visible error message
      // (a texts.Text) when references still exist; populate it for all languages via setText.
      if (parentBehavior === domainmodels.DeletingBehavior.DeleteMeIfNoReferences) {
        const msg = texts.Text.createInAssociationDeleteBehaviorUnderParentErrorMessage(deleteBehavior);
        await setText(model, msg, parent_error_message ?? `Cannot delete "${parent_entity}" while it is still associated via "${assoc_name}".`);
      }
      if (childBehavior === domainmodels.DeletingBehavior.DeleteMeIfNoReferences) {
        const msg = texts.Text.createInAssociationDeleteBehaviorUnderChildErrorMessage(deleteBehavior);
        await setText(model, msg, child_error_message ?? `Cannot delete "${child_entity}" while it is still associated via "${assoc_name}".`);
      }

      await commitWC(wc, model, `Create association "${assoc_name}" in module "${module_name}"`);
      return ok(
        `Created ${type} association "${assoc_name}" from "${parent_entity}" to "${child_entity}" ` +
          `in module "${module_name}" (id: ${association.id})`
      );
    })
  );

  server.registerTool(
    "association_set_properties",
    {
      description: "Apply a set of property updates (key-value pairs) to an existing association",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
        assoc_name: z.string(),
        updates: z.record(z.string(), z.unknown()),
      },
    },
    safe(async ({ app_id, module_name, assoc_name, updates }) => {
      const wc = await getWorkingCopy(app_id);
      const model = await wc.openModel();
      const domainModel = await getDomainModel(model, module_name);
      const association = domainModel.associations.find((a) => a.name === assoc_name);
      if (!association) throw new Error(`Association "${assoc_name}" not found in module "${module_name}"`);
      const loaded = await association.load();
      for (const [key, value] of Object.entries(updates)) {
        (loaded as unknown as Record<string, unknown>)[key] = value;
      }
      await commitWC(wc, model, `Update association "${assoc_name}" in module "${module_name}"`);
      return ok(`Updated association "${assoc_name}" in "${module_name}" with ${Object.keys(updates).length} propert${Object.keys(updates).length === 1 ? "y" : "ies"}`);
    })
  );

  server.registerTool(
    "domain_model_export",
    {
      description: "Export a curated summary of a module's domain model: entities (with attributes) and associations",
      inputSchema: {
        app_id: z.string(),
        module_name: z.string(),
      },
    },
    safe(async ({ app_id, module_name }) => {
      const model = await getModel(app_id);
      const domainModel = await getDomainModel(model, module_name);

      const entities = await Promise.all(
        domainModel.entities.map(async (e) => {
          const loaded = await e.load();
          const generalization = await describeGeneralization(loaded);
          const attributes = await Promise.all(
            loaded.attributes.map(async (a) => {
              const loadedAttr = await a.load();
              const type = await loadedAttr.type.load();
              return { name: loadedAttr.name, type: friendlyAttrTypeName(type.structureTypeName) };
            })
          );
          return { name: loaded.name, ...generalization, attributes };
        })
      );

      const associations = await Promise.all(
        domainModel.associations.map(async (a) => {
          const loaded = await a.load();
          return {
            name: loaded.name,
            parent: loaded.parent.name,
            child: loaded.child.name,
            type: loaded.type.name,
            owner: loaded.owner.name,
          };
        })
      );

      return json({ module: module_name, entities, associations });
    })
  );
}
