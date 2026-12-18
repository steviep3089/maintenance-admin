import { normalizePlantTypeName } from "./plantImportWorkbook.js";

export function reconcileKey(kind, value) {
  if (kind === "plant_types") return normalizePlantTypeName(value).replace(/\s+/g, "");
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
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
