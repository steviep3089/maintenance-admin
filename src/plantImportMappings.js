import { normalizePlantTypeName } from "./plantImportWorkbook.js";

export async function contractingProfile(client, profiles) {
  const find = (items) => {
    if (!Array.isArray(items)) throw new Error("Invalid import profiles response");
    const matches = items.filter((item) => String(item.name || "").trim().toLowerCase() === "contracting");
    if (matches.length > 1 || (matches.length === 1 && (typeof matches[0].id !== "string" || !matches[0].id))) {
      throw new Error("Invalid Contracting import profile");
    }
    return matches[0]?.id;
  };
  const existing = find(profiles);
  if (existing) return existing;
  const { data, error } = await client.rpc("create_plant_import_mapping_profile", { p_name: "Contracting" });
  if (error?.code === "23505") {
    const refreshed = await client.from("plant_import_mapping_profiles").select("id,name").order("name");
    if (refreshed.error) throw refreshed.error;
    const concurrent = find(refreshed.data);
    if (concurrent) return concurrent;
  }
  if (error) throw error;
  if (typeof data !== "string" || !data) throw new Error("Invalid import profile response");
  return data;
}

export function reconcileKey(kind, value) {
  if (kind === "plant_types") return normalizePlantTypeName(value).replace(/\s+/g, "");
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function mappingsForConfirmation(plan, savedMappings) {
  return Object.entries(plan).flatMap(([kind, entries]) => entries.flatMap((entry) => {
    if (!entry.reviewed || entry.automaticMatch || entry.uploadOnly ||
      !["suggested", "existing"].includes(entry.action)) return [];
    const saved = savedMappings.find((item) => item.kind === kind && item.source_key === reconcileKey(kind, entry.source));
    if (saved && saved.target_name === entry.targetName) return [];
    return [{
      kind, source: entry.source, target: entry.targetName,
      ...(saved ? { expected_target: saved.target_name, expected_updated_at: saved.updated_at } : {}),
    }];
  }));
}

export function findSavedMapping(kind, source, options, mappings) {
  const saved = mappings.filter((item) => item.kind === kind && item.source_key === reconcileKey(kind, source));
  if (!saved.length) return { status: "none" };
  if (saved.length !== 1) return { status: "invalid" };
  const targetKey = reconcileKey(kind, saved[0].target_name);
  const targets = options.filter((item) => reconcileKey(kind, item.name) === targetKey);
  if (targets.length !== 1 || targets[0].is_active === false) return { status: "invalid" };
  if (kind === "plant_types" && options.filter((item) =>
    item.name.toLowerCase().replace(/[_/\s]+/g, "") === targets[0].name.toLowerCase().replace(/[_/\s]+/g, "")).length !== 1) {
    return { status: "invalid" };
  }
  return { status: "valid", target: targets[0].name };
}
