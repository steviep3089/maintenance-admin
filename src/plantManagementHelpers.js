const DIVISION_BADGE_STYLES = {
  sitebatch: {
    backgroundColor: "#e0f2fe",
    color: "#0c4a6e",
    border: "1px solid #7dd3fc",
  },
  south: {
    backgroundColor: "#ecfdf5",
    color: "#065f46",
    border: "1px solid #6ee7b7",
  },
  midlands: {
    backgroundColor: "#fef3c7",
    color: "#92400e",
    border: "1px solid #fcd34d",
  },
  north: {
    backgroundColor: "#ede9fe",
    color: "#5b21b6",
    border: "1px solid #c4b5fd",
  },
};

const DIVISION_BADGE_FALLBACK_PALETTE = [
  { backgroundColor: "#ffe4e6", color: "#9f1239", border: "1px solid #fda4af" },
  { backgroundColor: "#fef9c3", color: "#854d0e", border: "1px solid #fde047" },
  { backgroundColor: "#dcfce7", color: "#166534", border: "1px solid #86efac" },
  { backgroundColor: "#e0e7ff", color: "#3730a3", border: "1px solid #a5b4fc" },
  { backgroundColor: "#fae8ff", color: "#86198f", border: "1px solid #e879f9" },
  { backgroundColor: "#fef2f2", color: "#991b1b", border: "1px solid #fca5a5" },
];

export function getDivisionBadgeStyle(divisionName) {
  const normalized = (divisionName || "").trim().toLowerCase();
  if (DIVISION_BADGE_STYLES[normalized]) {
    return DIVISION_BADGE_STYLES[normalized];
  }

  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  const idx = hash % DIVISION_BADGE_FALLBACK_PALETTE.length;
  return DIVISION_BADGE_FALLBACK_PALETTE[idx];
}

export function plantClassification(supplier) {
  const value = String(supplier || "").trim();
  return !value ? "unclassified" : value.toLowerCase() === "internal" ? "internal" : "external";
}

export function distinctPlantIdentifiers(asset) {
  const seen = new Set();
  return [["Machine registration", asset.machine_reg], ["Serial number", asset.serial_number], ["Combined identifier", asset.machine_identifier]]
    .flatMap(([label, value]) => {
      const key = String(value || "").trim().toLowerCase();
      if (!key || seen.has(key)) return [];
      seen.add(key);
      return [{ label, value }];
    });
}

export function filterPlantAssets(assets, { search, region, supplier, plantType, ownership }) {
  const query = search.trim().toLowerCase();
  return assets.filter((asset) =>
    (!region || asset.division_ids?.includes(region)) && (!supplier || asset.supplier === supplier) &&
    (!plantType || asset.plant_type === plantType) && (!ownership || plantClassification(asset.supplier) === ownership) &&
    [asset.asset_code, asset.display_name, asset.serial_number, asset.machine_reg, asset.machine_identifier, asset.supplier]
      .some((value) => String(value || "").toLowerCase().includes(query)));
}

export async function loadPlantPages(withAuthRetry, query) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await withAuthRetry(() => query().range(offset, offset + 499));
    if (error) throw error;
    if (!Array.isArray(data)) throw new Error("Invalid plant data response.");
    rows.push(...data);
    if (data.length < 500) return rows;
  }
}
