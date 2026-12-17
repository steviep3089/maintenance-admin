import React, { useRef, useState } from "react";
import { supabase } from "./supabaseClient";
import { columnSamples, downloadBlob, groupedNumericAssetIds, makeErrorReport, makePlantTemplate, makeReconciliationReport, makeReconciliationWorkbook, mappedValueGroups, normalizePlantTypeName, readPlantRegister, mapPlantRegister, summarizeReconciliation } from "./plantImportWorkbook";

const buttonStyle = { padding: "9px 14px", borderRadius: 6, border: "1px solid #cbd5e1", cursor: "pointer" };
const pendingKey = "plant-import-pending-confirmation";
const fields = [["description", "Plant description"], ["serial_number", "Serial number"], ["machine_reg", "Machine registration"], ["supplier", "Supplier"], ["plant_type", "Plant type"]];
const excluded = (row) => row.duplicate || row.errors.length > 0 || (row.existing && !row.existing_asset?.is_active);
const normalized = (value) => String(value || "").trim().toLowerCase();

function oneEditApart(left, right) {
  if (!left || !right || left === right || left.length > 200 || right.length > 200 || Math.abs(left.length - right.length) > 1) return false;
  let a = 0, b = 0, differences = 0;
  while (a < left.length && b < right.length) {
    if (left[a] === right[b]) { a++; b++; continue; }
    if (++differences > 1) return false;
    if (left.length >= right.length) a++;
    if (right.length >= left.length) b++;
  }
  return differences + Number(a < left.length || b < right.length) <= 1;
}

function reconcileKey(kind, value) {
  if (kind === "plant_types") return normalizePlantTypeName(value);
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function sharedRegionComponents(left, right) {
  const leftParts = reconcileKey("regions", left).split(/[^a-z0-9]+/).filter((part) => part.length >= 4);
  const rightParts = new Set(reconcileKey("regions", right).split(/[^a-z0-9]+/).filter((part) => part.length >= 4));
  return leftParts.filter((part) => rightParts.has(part));
}

function createEntityPlan(register, mapping, entityLists) {
  return Object.fromEntries(Object.entries({
    regions: ["divisions", entityLists.divisions],
    suppliers: ["supplier", entityLists.suppliers],
    plant_types: ["plant_type", entityLists.plantTypes],
  }).map(([kind, [field, options]]) => [kind, mappedValueGroups(register, mapping, field).map(({ name, count }) => {
    const key = reconcileKey(kind, name);
    const exact = options.filter((item) => reconcileKey(kind, item.name) === key);
    const similar = options.filter((item) => reconcileKey(kind, item.name) !== key &&
      oneEditApart(key, reconcileKey(kind, item.name)));
    const shared = kind === "regions" ? options.filter((item) => sharedRegionComponents(name, item.name).length > 0) : [];
    const suggested = exact.length === 1 ? exact[0]
      : similar.length === 1 ? similar[0] : shared.length === 1 ? shared[0] : null;
    return {
      source: name,
      affectedRows: count,
      action: exact.length === 1 ? "suggested" : "",
      targetName: exact.length === 1 ? exact[0].name : "",
      proposedName: name,
      suggestedName: suggested?.name || "",
      suggestionReason: exact.length === 1 ? "Exact name after case and whitespace normalization."
        : similar.length === 1 ? "Possible one-character spelling variation; verify before linking."
          : kind === "regions" && shared.length === 1 ? "Shares a region name component; verify whether these are actually the same area. This is only a suggestion."
          : exact.length > 1 ? "Multiple existing names match after normalization; resolve duplicates or defer this value."
            : similar.length > 1 ? "Several possible spelling matches; choose explicitly or create after review."
              : kind === "regions" && shared.length > 1 ? "Several existing divisions share a name component; choose explicitly or create after review."
                : "No exact or close spelling match was found.",
    };
  })]));
}

function reconciliationPlanForAudit(plan, entityLists) {
  return Object.fromEntries(Object.entries(plan).map(([kind, entries]) => [
    kind,
    entries.map((entry) => {
      const action = entry.action === "suggested" || entry.action === "existing" ? "link" : entry.action;
      const options = kind === "regions" ? entityLists.divisions
        : kind === "suppliers" ? entityLists.suppliers : entityLists.plantTypes;
      const proposedName = entry.proposedName.trim().replace(/\s+/g, " ");
      const similarMatches = action === "create"
        ? options.filter((item) => reconcileKey(kind, item.name) !== reconcileKey(kind, proposedName) &&
          oneEditApart(reconcileKey(kind, item.name), reconcileKey(kind, proposedName)))
          .map((item) => item.name).sort((a, b) => a.localeCompare(b))
        : [];
      return {
        source: entry.source,
        affected_rows: entry.affectedRows,
        action,
        target_name: action === "link" ? entry.targetName : null,
        new_name: action === "create" ? proposedName : null,
        suggested_name: entry.suggestedName || null,
        suggestion_reason: entry.suggestionReason,
        similar_matches: similarMatches,
        similar_matches_reviewed: action === "create" && (similarMatches.length === 0 || entry.similarMatchesReviewed === true),
      };
    }),
  ]));
}

function markAppliedCreations(reconciliation, requestRows) {
  const normalize = (kind, value) => reconcileKey(kind, value);
  return Object.fromEntries(Object.entries(reconciliation).map(([kind, entries]) => [
    kind,
    entries.map((entry) => {
      if (entry.action !== "create") return { ...entry, applied: false };
      const target = normalize(kind, entry.new_name);
      const applied = requestRows.some((row) => {
        if (!["create", "update"].includes(row.action)) return false;
        if (kind === "regions") {
          if (row.action === "update" && !row.add_divisions) return false;
          return row.divisions.split(",").some((name) => normalize(kind, name) === target);
        }
        const field = kind === "suppliers" ? "supplier" : "plant_type";
        if (row.action === "create") return normalize(kind, row[field]) === target;
        const fieldDecision = row.fields?.[field];
        if (!fieldDecision || !["accept", "edit"].includes(fieldDecision.action)) return false;
        return normalize(kind, fieldDecision.action === "edit" ? fieldDecision.value : row[field]) === target;
      });
      return { ...entry, applied };
    }),
  ]));
}

function EntityDecisionRow({ kind, entry, options, onChange }) {
  const [search, setSearch] = useState("");
  const kindLabel = kind === "regions" ? "region" : kind === "suppliers" ? "supplier" : "plant type";
  const normalizedProposed = reconcileKey(kind, entry.proposedName);
  const similar = options.filter((item) => reconcileKey(kind, item.name) !== normalizedProposed &&
    oneEditApart(reconcileKey(kind, item.name), normalizedProposed));
  const exactMatches = options.filter((item) => reconcileKey(kind, item.name) === normalizedProposed);
  const exact = exactMatches.length > 0;
  const actionOptions = [
    ...(entry.suggestedName ? [["suggested", `Link to suggested: ${entry.suggestedName}`]] : []),
    ["existing", "Select another existing name"],
    ["create", `Create new ${kindLabel}`],
    ["disregard", kind === "regions" ? "Disregard / defer affected records" : "Disregard this field (leave blank)"],
    ["defer", "Defer affected records"],
  ];
  return <article style={{ borderTop: "1px solid #e2e8f0", padding: "12px 0" }}>
    <strong>{entry.source}</strong> — {entry.affectedRows} affected machinery record(s)
    <p style={{ margin: "5px 0 8px" }}>
      Suggested match: {entry.suggestedName || "None"} — {entry.suggestionReason}
    </p>
    <label>Decision{" "}
      <select aria-label={`${kindLabel} decision for ${entry.source}`} value={entry.action}
        onChange={(event) => onChange({
          action: event.target.value,
          targetName: event.target.value === "suggested" ? entry.suggestedName : event.target.value === "existing" ? "" : entry.targetName,
          similarMatchesReviewed: false,
        })}>
        <option value="">Choose an action</option>
        {actionOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    {entry.action === "existing" && <div style={{ marginTop: 8 }}>
      <label>Search existing {kindLabel}s{" "}
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
      </label>{" "}
      <select aria-label={`Existing ${kindLabel} for ${entry.source}`} value={entry.targetName}
        onChange={(event) => onChange({ targetName: event.target.value })}>
        <option value="">Select an existing {kindLabel}</option>
        {options.filter((item) => item.name.toLowerCase().includes(search.trim().toLowerCase()))
          .map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
      </select>
    </div>}
    {entry.action === "create" && <div style={{ marginTop: 8 }}>
      <label>Proposed {kindLabel} name{" "}
        <input type="text" maxLength={200} value={entry.proposedName}
          onChange={(event) => onChange({ proposedName: event.target.value, similarMatchesReviewed: false })} />
      </label>
      {exactMatches.length > 1 && <p role="alert">Multiple existing names match after normalization. Resolve the duplicate entries outside this import, or disregard/defer the incoming value.</p>}
      {exact && exactMatches.length === 1 && <p role="alert">This name already matches an existing entry. Link to it or choose a distinct name.</p>}
      {similar.length > 0 && <div>
        <p>Possible spelling or naming conflicts to review: {similar.map((item) => item.name).join(", ")}.</p>
        <label><input type="checkbox" checked={entry.similarMatchesReviewed === true}
          onChange={(event) => onChange({ similarMatchesReviewed: event.target.checked })} />
          I reviewed these names and still intend to create this separate {kindLabel}.</label>
      </div>}
      {kind === "regions" && <p>Creating a new division does not grant user access or assign notification administrators. Arrange notification assignments separately if this division needs alerts.</p>}
      {kind === "regions" && /[,]/.test(entry.proposedName) && <p role="alert">Region names cannot contain commas because commas separate multiple divisions in the template.</p>}
    </div>}
  </article>;
}

function EntityReconciliationDialog({ open, plan, options, onChange, onApply, onCancel, disabled }) {
  const [error, setError] = useState("");
  if (!open) return null;
  const labels = { regions: "Regions / divisions", suppliers: "Suppliers", plant_types: "Plant types" };
  function apply() {
    for (const [kind, entries] of Object.entries(plan)) {
      const list = kind === "regions" ? options.divisions : kind === "suppliers" ? options.suppliers : options.plantTypes;
      for (const entry of entries) {
        if (!entry.action) { setError(`Choose an action for ${kind.slice(0, -1)} "${entry.source}".`); return; }
        const exactMatches = list.filter((item) => reconcileKey(kind, item.name) === reconcileKey(kind, entry.proposedName));
        if (exactMatches.length > 1 && !["disregard", "defer"].includes(entry.action)) {
          const label = kind === "regions" ? "region" : kind === "suppliers" ? "supplier" : "plant type";
          setError(`Multiple existing ${label} names match "${entry.source}". Resolve the duplicate entries or disregard/defer this value.`);
          return;
        }
        if (entry.action === "suggested" && !entry.targetName) { setError(`Select the suggested match for "${entry.source}".`); return; }
        if (entry.action === "existing" && !list.some((item) => item.name === entry.targetName)) {
        setError(`Select an existing name for "${entry.source}".`); return;
        }
        if (entry.action === "create") {
          const proposed = entry.proposedName.trim().replace(/\s+/g, " ");
          if (!proposed || proposed.length > 200 || (kind === "regions" && proposed.includes(","))) {
          setError(`Enter a valid proposed name for "${entry.source}".`); return;
          }
          if (list.some((item) => reconcileKey(kind, item.name) === reconcileKey(kind, proposed))) {
          setError(`"${proposed}" already matches an existing name. Link to it or enter a distinct name.`); return;
          }
          const similar = list.filter((item) => reconcileKey(kind, item.name) !== reconcileKey(kind, proposed) &&
            oneEditApart(reconcileKey(kind, item.name), reconcileKey(kind, proposed)));
          if (similar.length && !entry.similarMatchesReviewed) {
          setError(`Review the possible spelling conflicts for "${proposed}" before creating it.`); return;
          }
        }
      }
    }
    setError("");
    onApply();
  }
  return <div role="dialog" aria-modal="true" aria-labelledby="entity-reconciliation-heading"
    style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(15, 23, 42, .65)", display: "grid", placeItems: "center", padding: 18 }}>
    <section style={{ width: "min(900px, 100%)", maxHeight: "90vh", overflowY: "auto", background: "#fff", borderRadius: 10, padding: 20 }}>
      <h3 id="entity-reconciliation-heading">Region, supplier and plant type reconciliation</h3>
      <p>Exact names are recognized after case and surrounding-whitespace normalization, but every decision must be accepted here. Other suggestions may use spelling or shared name components only; they never link automatically, and geographic equivalence is not inferred. Proposed entries are not created until final confirmation.</p>
      {Object.entries(plan).map(([kind, entries]) => <section key={kind} aria-label={labels[kind]}>
        <h4>{labels[kind]}</h4>
        {entries.length === 0 ? <p>No incoming values.</p> : entries.map((entry, index) => <EntityDecisionRow key={`${entry.source}-${index}`}
          kind={kind} entry={entry} options={kind === "regions" ? options.divisions : kind === "suppliers" ? options.suppliers : options.plantTypes}
          onChange={(update) => onChange(kind, index, update)} />)}
      </section>)}
      {error && <p role="alert">{error}</p>}
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 14 }}>
        <button type="button" style={buttonStyle} disabled={disabled} onClick={onCancel}>Cancel</button>
        <button type="button" style={{ ...buttonStyle, background: "#1d4ed8", color: "white" }} disabled={disabled} onClick={apply}>
          Accept decisions and prepare preview
        </button>
      </div>
    </section>
  </div>;
}

function initialDecision(row) {
  return {
    enabled: !excluded(row) && !row.existing && row.potential_matches.length === 0,
    add_divisions: false,
    fields: Object.fromEntries(fields.map(([name]) => [name, { action: "retain", value: "" }])),
  };
}

function ReviewInputErrors({ source, disabled, onReview }) {
  const editable = [["asset_code", "Asset ID"], ["description", "Plant description"], ["serial_number", "Serial number"],
    ["machine_reg", "Machine registration"], ["supplier", "Supplier"], ["plant_type", "Plant type"], ["divisions", "Divisions"]];
  const [values, setValues] = useState(() => Object.fromEntries(editable.map(([field]) => [field, source[field] || ""])));
  return <details>
    <summary>Correct or confirm this row</summary>
    <p>Check values against the original register. Excel may already have lost digits or formatting.</p>
    {editable.map(([field, label]) => <label key={field} style={{ display: "block", marginBottom: 8 }}>
      {label}{" "}
      <input type="text" value={values[field]} disabled={disabled}
        onChange={(event) => setValues((previous) => ({ ...previous, [field]: event.target.value }))} />
    </label>)}
    <button type="button" style={buttonStyle} disabled={disabled} onClick={() => onReview(values)}>Confirm corrected values and refresh preview</button>
  </details>;
}

export function PlantAuditHistory({ assetId, withAuthRetry }) {
  const [history, setHistory] = useState(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  async function load() {
    setBusy(true);
    setErrorMessage("");
    try {
      const { data, error } = await withAuthRetry(() => supabase.from("plant_change_audit")
        .select("occurred_at, actor_id, source_table, operation, context, before_data, after_data")
        .eq("asset_id", assetId).order("occurred_at", { ascending: false }).limit(50));
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error("Invalid audit history response.");
      setHistory(data);
    } catch (error) {
      setErrorMessage(`Error loading audit history: ${error.message}`);
    } finally { setBusy(false); }
  }

  return <div>
    <button type="button" style={buttonStyle} disabled={busy} onClick={load}>View change history</button>
    {errorMessage && <p role="status">{errorMessage}</p>}
    {history && <div>
      <p>Showing up to 50 most recent recorded changes, newest first. Historical changes before audit was enabled are not included.</p>
      {history.length === 0 ? <p>No recorded changes.</p> : history.map((event, index) =>
        <details key={`${event.occurred_at}-${index}`}>
          <summary>{event.occurred_at} — {event.source_table} {event.operation} — actor {event.actor_id || "system"}</summary>
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify({ context: event.context, before: event.before_data, after: event.after_data }, null, 2)}</pre>
        </details>
      )}
    </div>}
  </div>;
}

function ImportReport({ history }) {
  const [errorMessage, setErrorMessage] = useState("");
  const summary = summarizeReconciliation(history.report);
  async function downloadExcel() {
    setErrorMessage("");
    try {
      downloadBlob(await makeReconciliationWorkbook(history), `plant-reconciliation-${history.reference}.xlsx`,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    } catch (error) { setErrorMessage(`Error creating Excel report: ${error.message}`); }
  }
  return <div>
    <p>{history.occurred_at} — administrator {history.actor_id} — reference {history.reference}</p>
    <p>Reviewed: {summary.reviewed} | Created: {summary.created} | Updated: {summary.updated} | Additional divisions: {summary.divisions} |
      Exact duplicates skipped: {summary.duplicates} | Excluded: {summary.excluded} | Disregarded fields: {summary.disregarded} | Retained fields: {summary.retained}</p>
    <button type="button" style={buttonStyle} onClick={() =>     downloadBlob(makeReconciliationReport(history.report, null, null, history.reconciliation),
      `plant-reconciliation-${history.reference}.csv`, "text/csv;charset=utf-8")}>Download CSV</button>{" "}
    <button type="button" style={buttonStyle} onClick={downloadExcel}>Download Excel</button>
    {errorMessage && <p role="status">{errorMessage}</p>}
    {history.reconciliation && <details>
      <summary>Region, supplier and plant type decisions</summary>
      {Object.entries({ regions: "Regions / divisions", suppliers: "Suppliers", plant_types: "Plant types" }).map(([kind, label]) =>
        <section key={kind}>
          <h5>{label}</h5>
          {(history.reconciliation[kind] || []).length === 0 ? <p>No decisions recorded.</p>
            : <ul>{history.reconciliation[kind].map((item, index) => <li key={`${item.source}-${index}`}>
              {item.source} ({item.affected_rows} rows): {item.action}
              {item.action === "link" ? ` to ${item.target_name}` : item.action === "create" ? ` as ${item.new_name}${item.applied ? " (created)" : " (not created; no selected row used it)"}` : ""}
              {item.similar_matches?.length ? `; names reviewed: ${item.similar_matches.join(", ")}` : ""}
            </li>)}</ul>}
        </section>)}
    </details>}
    <details><summary>View reconciliation report</summary>
      <div style={{ overflowX: "auto" }}><table>
        <thead><tr>{["Excel row", "Uploaded ID", "Matched ID", "Outcome", "Uploaded", "Previous", "Replacement", "Decisions", "Reasons"]
          .map((heading) => <th key={heading}>{heading}</th>)}</tr></thead>
        <tbody>{history.report.map((row) => <tr key={row.row_number}>
          <td>{row.row_number}</td><td>{row.uploaded_asset_code}</td><td>{row.asset_code}</td><td>{row.outcome}</td>
          <td><pre>{JSON.stringify(row.uploaded, null, 2)}</pre></td>
          <td><pre>{JSON.stringify(row.before, null, 2)}</pre></td>
          <td><pre>{JSON.stringify(row.after, null, 2)}</pre></td>
          <td><pre>{JSON.stringify(row.decisions, null, 2)}</pre></td><td>{(row.reasons || []).join("; ")}</td>
        </tr>)}</tbody>
      </table></div>
    </details>
  </div>;
}

function PlantImportHistory({ withAuthRetry }) {
  const [items, setItems] = useState(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  async function load(nextOffset) {
    setBusy(true);
    setErrorMessage("");
    try {
      const { data, error } = await withAuthRetry(() => supabase.from("plant_import_history")
        .select("reference, occurred_at, actor_id, report, reconciliation").order("occurred_at", { ascending: false })
        .order("reference", { ascending: false }).range(nextOffset, nextOffset + 19));
      if (error) throw error;
      if (!Array.isArray(data) || data.some((entry) => !Array.isArray(entry.report) ||
        (entry.reconciliation != null && typeof entry.reconciliation !== "object"))) throw new Error("Invalid import history response.");
      setItems(data);
      setOffset(nextOffset);
    } catch (error) { setErrorMessage(`Error loading import history: ${error.message}`); }
    finally { setBusy(false); }
  }
  return <section aria-label="Plant import history">
    <h4>Import history</h4>
    <button type="button" style={buttonStyle} disabled={busy} onClick={() => load(0)}>Load import history</button>
    {errorMessage && <p role="status">{errorMessage}</p>}
    {items && <div>
      {items.length === 0 && <p>No import history on this page.</p>}
      {items.map((entry) => <details key={entry.reference}>
        <summary>{entry.occurred_at} — {entry.reference} — administrator {entry.actor_id}</summary>
        <ImportReport history={entry} />
      </details>)}
      <button type="button" style={buttonStyle} disabled={busy || offset === 0} onClick={() => load(Math.max(0, offset - 20))}>Previous</button>{" "}
      <button type="button" style={buttonStyle} disabled={busy || items.length < 20} onClick={() => load(offset + 20)}>Next</button>
    </div>}
  </section>;
}

export default function PlantBulkImport({ onImported, withAuthRetry, divisions, suppliers, plantTypes }) {
  const [file, setFile] = useState(null);
  const [register, setRegister] = useState(null);
  const [mapping, setMapping] = useState({});
  const [sheetReviewed, setSheetReviewed] = useState(false);
  const [machineReviewed, setMachineReviewed] = useState(false);
  const [numericGroupReviewed, setNumericGroupReviewed] = useState(false);
  const [reconciliationOpen, setReconciliationOpen] = useState(false);
  const [entityPlan, setEntityPlan] = useState({ regions: [], suppliers: [], plant_types: [] });
  const [auditReconciliation, setAuditReconciliation] = useState({ regions: [], suppliers: [], plant_types: [] });
  const [rows, setRows] = useState([]);
  const [preview, setPreview] = useState(null);
  const [decisions, setDecisions] = useState({});
  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [inputKey, setInputKey] = useState(0);
  const [pending, setPending] = useState(() => {
    try {
      const saved = sessionStorage.getItem(pendingKey);
      if (!saved) return null;
      const request = JSON.parse(saved);
      if (typeof request.reference !== "string" || typeof request.actor !== "string" || !Array.isArray(request.rows) ||
        (request.reconciliation != null && typeof request.reconciliation !== "object")) throw new Error("Invalid saved confirmation");
      return request;
    } catch (error) {
      return { error: `Cannot recover the pending confirmation: ${error.message}. Check import history before clearing browser session data.` };
    }
  });
  const confirming = useRef(false);

  function reset() {
    setFile(null);
    setRegister(null);
    setMapping({});
    setSheetReviewed(false);
    setMachineReviewed(false);
    setNumericGroupReviewed(false);
    setReconciliationOpen(false);
    setEntityPlan({ regions: [], suppliers: [], plant_types: [] });
    setAuditReconciliation({ regions: [], suppliers: [], plant_types: [] });
    setRows([]);
    setPreview(null);
    setDecisions({});
    setInputKey((key) => key + 1);
  }

  async function downloadTemplate() {
    setBusy(true);
    setMessage("");
    try {
      const { data, error } = await withAuthRetry(() =>
        supabase.from("divisions").select("id, name").order("name", { ascending: true })
      );
      if (error) throw error;
      if (!data?.length) throw new Error("Divisions are unavailable. Try again before downloading.");
      downloadBlob(await makePlantTemplate(data), "plant-import-template.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    } catch (error) {
      setMessage(`Error creating template: ${error.message}`);
    } finally { setBusy(false); }
  }

  async function preparePreview(parsed, reconciliation = auditReconciliation) {
    const newNames = Object.fromEntries(Object.entries(reconciliation).map(([kind, entries]) => [
      kind,
      new Set(entries.filter((entry) => entry.action === "create").map((entry) =>
        reconcileKey(kind, entry.new_name || ""))),
    ]));
    if (!divisions.length && parsed.some((row) => row.divisions)) {
      throw new Error("No existing divisions are available to prepare the preview.");
    }
    const safeRows = parsed.map((row) => {
      const intended = row.divisions.split(",").map((name) => name.trim()).filter(Boolean);
      const safeDivisions = intended.filter((name) => !newNames.regions.has(reconcileKey("regions", name)));
      const previewDivisions = safeDivisions.length ? safeDivisions : divisions.length ? [divisions[0].name] : [];
      return {
        ...row,
        divisions: previewDivisions.join(", "),
        supplier: newNames.suppliers.has(reconcileKey("suppliers", row.supplier)) ? "" : row.supplier,
        plant_type: newNames.plant_types.has(reconcileKey("plant_types", row.plant_type)) ? "" : row.plant_type,
      };
    });
    const { data, error } = await supabase.rpc("preview_plant_import", { p_rows: safeRows });
    if (error) throw error;
    if (!Array.isArray(data) || data.length !== parsed.length || data.some((row) =>
      !Array.isArray(row.errors) || !Array.isArray(row.warnings) || !Array.isArray(row.division_names) || !Array.isArray(row.potential_matches)
    )) throw new Error("Invalid server preview response.");
    const displayData = data.map((row) => {
      const source = parsed.find((item) => item.row_number === row.row_number);
      return {
        ...row,
        division_names: source.divisions.split(",").map((name) => name.trim()).filter(Boolean),
        supplier: source.supplier,
        plant_type: source.plant_type,
      };
    });
    setRows(parsed);
    setPreview(displayData);
    setDecisions(Object.fromEntries(displayData.map((row) => [row.row_number, initialDecision(row)])));
    setNumericGroupReviewed(false);
  }

  async function previewImport() {
    setBusy(true);
    setMessage("");
    setRows([]);
    setPreview(null);
    setReport(null);
    try {
      if (!file) throw new Error("Choose a completed template first.");
      const loaded = await readPlantRegister(file);
      setRegister(loaded);
      setMapping(loaded.mapping);
      setSheetReviewed(loaded.sheetNames.length === 1 || loaded.sheet.name === "Plant Import");
      setMachineReviewed(false);
      setNumericGroupReviewed(false);
      setEntityPlan({ regions: [], suppliers: [], plant_types: [] });
      setAuditReconciliation({ regions: [], suppliers: [], plant_types: [] });
      setReconciliationOpen(false);
    } catch (error) {
      setMessage(`Error preparing preview: ${error.message}`);
    } finally { setBusy(false); }
  }

  async function changeSheet(name) {
    setBusy(true);
    setMessage("");
    try {
      const loaded = await readPlantRegister(file, name);
      setRegister(loaded);
      setMapping(loaded.mapping);
      setMachineReviewed(false);
      setNumericGroupReviewed(false);
      setSheetReviewed(true);
      setEntityPlan({ regions: [], suppliers: [], plant_types: [] });
      setAuditReconciliation({ regions: [], suppliers: [], plant_types: [] });
      setReconciliationOpen(false);
    } catch (error) {
      setMessage(`Error reading worksheet: ${error.message}`);
    } finally { setBusy(false); }
  }

  function openReconciliation() {
    setMessage("");
    try {
      if (!sheetReviewed) throw new Error("Select the worksheet to import.");
      if (!mapping.asset_code || !mapping.divisions) throw new Error("Map Asset ID and divisions / region before continuing.");
      const machine = register.columns.find((column) => column.name.toLowerCase() === "machine");
      if (machine && !machineReviewed) {
        throw new Error("Review the Machine column and confirm its mapping or intentional exclusion.");
      }
      setEntityPlan(createEntityPlan(register, mapping, { divisions, suppliers, plantTypes }));
      setReconciliationOpen(true);
    } catch (error) {
      setMessage(`Error preparing reconciliation: ${error.message}`);
    }
  }

  async function previewMapped() {
    setBusy(true);
    setMessage("");
    try {
      const auditPlan = reconciliationPlanForAudit(entityPlan, { divisions, suppliers, plantTypes });
      const regionDecisions = Object.fromEntries(entityPlan.regions.map((entry) => [
        entry.source,
        ["suggested", "existing"].includes(entry.action) ? entry.targetName
          : entry.action === "create" ? entry.proposedName.trim().replace(/\s+/g, " ") : null,
      ]));
      const supplierDecisions = new Map(entityPlan.suppliers.map((entry) =>
        [reconcileKey("suppliers", entry.source), entry]));
      const typeDecisions = new Map(entityPlan.plant_types.map((entry) =>
        [reconcileKey("plant_types", entry.source), entry]));
      const parsed = mapPlantRegister(register, mapping, regionDecisions).map((row) => {
        const supplierEntry = supplierDecisions.get(reconcileKey("suppliers", row.supplier));
        const typeEntry = typeDecisions.get(reconcileKey("plant_types", row.plant_type));
        const resolve = (entry, current, kind) => {
          if (!entry) return current;
          if (["suggested", "existing"].includes(entry.action)) return entry.targetName;
          if (entry.action === "create") return entry.proposedName.trim().replace(/\s+/g, " ");
          if (entry.action === "defer") {
            row.input_errors = [...(row.input_errors || []), {
              field: kind === "suppliers" ? "supplier" : "plant_type",
              message: `${kind === "suppliers" ? "Supplier" : "Plant type"} decision deferred for this record.`,
            }];
          }
          return "";
        };
        const assetRow = {
          ...row,
          supplier: resolve(supplierEntry, row.supplier, "suppliers"),
          plant_type: resolve(typeEntry, row.plant_type, "plant_types"),
          original_asset_code: row.asset_code,
        };
        return assetRow;
      });
      setAuditReconciliation(auditPlan);
      setReconciliationOpen(false);
      await preparePreview(parsed, auditPlan);
    } catch (error) {
      setMessage(`Error preparing preview: ${error.message}`);
    } finally { setBusy(false); }
  }

  async function compareCandidate(rowNumber, assetCode) {
    setBusy(true);
    setMessage("");
    setPreview(null);
    try {
      await preparePreview(rows.map((row) => row.row_number === rowNumber ? { ...row, asset_code: assetCode } : row));
      setMessage("Candidate selected for comparison. All earlier row selections and field decisions were reset; review them again.");
    } catch (error) {
      setMessage(`Error comparing candidate: ${error.message}. Prepare the preview again.`);
    } finally { setBusy(false); }
  }

  async function reviewInput(rowNumber, values) {
    setBusy(true);
    setMessage("");
    try {
      await preparePreview(rows.map((row) => {
        if (row.row_number !== rowNumber) return row;
        const updated = { ...row, ...values };
        delete updated.input_errors;
        return updated;
      }));
      setMessage("Values confirmed. All earlier row selections and field decisions were reset; review them again.");
    } catch (error) {
      setMessage(`Error refreshing preview: ${error.message}. Prepare the preview again.`);
    } finally { setBusy(false); }
  }

  async function acceptGroupedNumericIdentifiers() {
    if (!window.confirm(`Accept the ${groupedNumericIds.length} displayed numeric Asset IDs as text? Verify every value against the source register; leading zeros or digits already lost by Excel cannot be recovered.`)) return;
    setBusy(true);
    setMessage("");
    try {
      const acceptedRows = new Set(groupedNumericIds.map((item) => item.row_number));
      const updated = rows.map((row) => acceptedRows.has(row.row_number)
        ? { ...row, input_errors: row.input_errors.filter((error) => error.field !== "asset_code") }
        : row);
      await preparePreview(updated);
      setMessage(`Accepted ${groupedNumericIds.length} displayed numeric Asset ID value(s). Other row errors remain; all row decisions were reset for review.`);
    } catch (error) {
      setMessage(`Error accepting numeric identifiers: ${error.message}. Prepare the preview again.`);
    } finally { setBusy(false); }
  }

  function changeEntityDecision(kind, index, update) {
    setEntityPlan((previous) => ({
      ...previous,
      [kind]: previous[kind].map((entry, entryIndex) => entryIndex === index ? { ...entry, ...update } : entry),
    }));
  }

  function setDecision(rowNumber, update) {
    setDecisions((previous) => ({
      ...previous, [rowNumber]: { ...previous[rowNumber], ...update },
    }));
  }

  function setField(rowNumber, name, update) {
    setDecisions((previous) => ({
      ...previous,
      [rowNumber]: {
        ...previous[rowNumber],
        fields: { ...previous[rowNumber].fields, [name]: { ...previous[rowNumber].fields[name], ...update } },
      },
    }));
  }

  async function confirmImport() {
    if (confirming.current) return;
    if (pending?.error) { setMessage(pending.error); return; }
    if (!pending && preview.some((row) => row.existing_asset?.is_active && decisions[row.row_number]?.enabled &&
      fields.some(([name]) => {
        const choice = decisions[row.row_number].fields[name];
        return !!row.existing_asset[name] && choice.action === "edit" && !choice.value.trim();
      }))) {
      setMessage("A populated field cannot be replaced with a blank value. Retain it or enter a replacement.");
      return;
    }
    confirming.current = true;
    const requestRows = preview.map((row) => {
      const decision = decisions[row.row_number];
      const included = !excluded(row) && decision?.enabled;
      const requestRow = {
        ...sourceByNumber.get(row.row_number),
        action: included ? (row.existing ? "update" : "create") : "exclude",
        ...(row.existing && row.existing_asset?.is_active
          ? { expected: row.existing_asset, fields: decision.fields, add_divisions: decision.add_divisions } : {}),
      };
      if (requestRow.action === "update") {
        if (!decision.add_divisions) requestRow.divisions = row.existing_asset.division_names.join(", ");
        for (const field of ["supplier", "plant_type"]) {
          const fieldDecision = decision.fields[field];
          if (fieldDecision.action === "retain" || fieldDecision.action === "disregard") {
            requestRow[field] = row.existing_asset[field] || "";
          } else if (fieldDecision.action === "edit") {
            requestRow[field] = fieldDecision.value.trim();
          }
        }
      }
      return requestRow;
    });
    const confirmedReconciliation = pending?.reconciliation || markAppliedCreations(auditReconciliation, requestRows);
    const request = pending || {
      reference: crypto.randomUUID(),
      reconciliation: confirmedReconciliation,
      rows: requestRows,
    };
    setBusy(true);
    setMessage("");
    try {
      const { data: identity, error: identityError } = await supabase.auth.getUser();
      if (identityError) throw identityError;
      if (!identity?.user?.id) throw new Error("A signed-in administrator is required.");
      if (request.actor && request.actor !== identity.user.id) throw new Error("The pending confirmation belongs to another administrator.");
      request.actor = identity.user.id;
      sessionStorage.setItem(pendingKey, JSON.stringify(request));
      setPending(request);
      request.reconciliation = request.reconciliation || { regions: [], suppliers: [], plant_types: [] };
      const { data, error } = await supabase.rpc("confirm_plant_import_reconciled", {
        p_reference: request.reference, p_rows: request.rows, p_reconciliation: request.reconciliation,
      });
      if (error) throw error;
      if (!Array.isArray(data) || data.length !== request.rows.length) throw new Error("The server returned an unexpected reconciliation response.");
      setReport({
        reference: request.reference, occurred_at: data[0].recorded_at, actor_id: data[0].actor_id,
        report: data, reconciliation: request.reconciliation,
      });
      sessionStorage.removeItem(pendingKey);
      setPending(null);
      reset();
      setMessage(`Reviewed ${data.length} row(s). The report is saved in import history.`);
      try { await onImported(); }
      catch (error) { setMessage(`Reconciliation completed, but refreshing the plant list failed: ${error.message}. Reload the page.`); }
    } catch (error) {
      setMessage(`Reconciliation not confirmed: ${error.message}. Retry the same request or check import history before abandoning it.`);
    } finally { confirming.current = false; setBusy(false); }
  }

  const selected = preview?.filter((row) => !excluded(row) && decisions[row.row_number]?.enabled) || [];
  const sourceByNumber = new Map(rows.map((row) => [row.row_number, row]));
  const groupedNumericIds = register && rows.length ? groupedNumericAssetIds(register, mapping, rows) : [];
  const proposed = auditReconciliation
    ? Object.entries(auditReconciliation).flatMap(([kind, entries]) => entries
      .filter((entry) => entry.action === "create" && selected.some((row) => {
        const source = sourceByNumber.get(row.row_number);
        const target = reconcileKey(kind, entry.new_name);
        if (kind === "regions") {
          return (!row.existing || decisions[row.row_number].add_divisions) &&
            row.division_names.some((name) => reconcileKey(kind, name) === target);
        }
        const field = kind === "suppliers" ? "supplier" : "plant_type";
        if (!row.existing) return reconcileKey(kind, source[field]) === target;
        const choice = decisions[row.row_number].fields[field];
        return ["accept", "edit"].includes(choice.action) &&
          reconcileKey(kind, choice.action === "edit" ? choice.value : source[field]) === target;
      }))
      .map((entry) => ({ kind, name: entry.new_name, count: entry.affected_rows })))
    : [];
  const locked = busy || !!pending;
  return (
    <section aria-labelledby="plant-import-heading" style={{ border: "1px solid #e5e7eb", borderRadius: 8, padding: 16, marginBottom: 20, backgroundColor: "#fff" }}>
      <h3 id="plant-import-heading" style={{ marginTop: 0 }}>Bulk Import Plant</h3>
      <p>Review new machinery and compare existing records before confirming. Existing Asset IDs and divisions are never removed by reconciliation.</p>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
        <button type="button" style={buttonStyle} onClick={downloadTemplate} disabled={locked}>Download Excel Template</button>
        <label>Upload Completed Template{" "}
          <input key={inputKey} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={locked}
          onChange={(event) => {
            setFile(event.target.files?.[0] || null); setRegister(null); setPreview(null); setRows([]); setDecisions({});
            setNumericGroupReviewed(false);
            setEntityPlan({ regions: [], suppliers: [], plant_types: [] });
            setAuditReconciliation({ regions: [], suppliers: [], plant_types: [] });
            setReconciliationOpen(false); setMessage(""); setReport(null);
          }} />
        </label>
        <button type="button" style={buttonStyle} onClick={previewImport} disabled={locked || !file}>Import Preview</button>
        <button type="button" style={buttonStyle} onClick={() => {
          if (pending && !window.confirm("The previous confirmation may have completed. Check import history before abandoning its retry. Continue?")) return;
          try { sessionStorage.removeItem(pendingKey); reset(); setPending(null); setMessage(""); }
          catch (error) { setMessage(`Cannot clear the pending confirmation: ${error.message}`); }
        }} disabled={busy}>{pending ? "Abandon retry (check history first)" : "Cancel"}</button>
      </div>
      {pending && !preview && <p role="status">{pending.error || `An interrupted confirmation is ready to retry with reference ${pending.reference}.`}</p>}
      {pending && !preview && !pending.error && <button type="button" style={buttonStyle} disabled={busy} onClick={confirmImport}>Retry same confirmation</button>}
      {message && <p role="status">{message}</p>}
      {report && <ImportReport history={report} />}
      {(register || preview) && <p>New regions, suppliers and plant types are staged during reconciliation and created only when the final import is confirmed. No user division assignments are changed.</p>}
      {register && !preview && <section aria-label="Column and region mapping">
        <h4>Column mapping — {register.sheet.name}</h4>
        {register.sheetNames.length > 1 && <label>Worksheet{" "}
          <select value={sheetReviewed ? register.sheet.name : ""} disabled={locked} onChange={(event) => changeSheet(event.target.value)}>
            {!sheetReviewed && <option value="">Select worksheet</option>}
            {register.sheetNames.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>}
        <p>Review every mapping. Gang, unnamed, Order Type and Business columns are ignored and cannot be selected.</p>
        {[
          ["asset_code", "Asset ID"], ["supplier", "Supplier"], ["plant_type", "Plant type"],
          ["description", "Plant description"], ["machine_reg", "Machine registration"],
          ["serial_number", "Serial number"], ["divisions", "Divisions / region"],
        ].map(([field, label]) => <label key={field} style={{ display: "block", marginBottom: 8 }}>
          {label}{" "}
          <select value={mapping[field] || ""} disabled={locked} onChange={(event) => {
            setMapping((previous) => ({ ...previous, [field]: event.target.value }));
            setNumericGroupReviewed(false);
            setEntityPlan({ regions: [], suppliers: [], plant_types: [] });
            if (field === "machine_reg" || field === "serial_number") setMachineReviewed(false);
          }}>
            <option value="">Not mapped</option>
            {register.columns.filter((column) => !column.ignored &&
              (column.name.toLowerCase() !== "machine" || field === "machine_reg" || field === "serial_number")).map((column) =>
              <option key={column.index} value={String(column.index)}>{column.name} (column {column.index})</option>)}
          </select>
          {mapping[field] && <span> Examples: {columnSamples(register, mapping[field]).join(" | ") || "(blank)"}</span>}
        </label>)}
        {register.columns.some((column) => column.name.toLowerCase() === "machine") &&
          <label><input type="checkbox" checked={machineReviewed} disabled={locked} onChange={(event) => setMachineReviewed(event.target.checked)} />
            I have checked whether Machine contains registrations or serial numbers, or intentionally left it unmapped.</label>}
        <button type="button" style={buttonStyle} disabled={locked} onClick={openReconciliation}>
          Review regions, suppliers and plant types
        </button>
      </section>}
      {preview && (
        <div>
          <h4>Import Preview and Reconciliation</h4>
          <p>Total: {preview.length} | New: {preview.filter((row) => !row.existing && !excluded(row)).length} | Existing: {preview.filter((row) => row.existing).length} | Duplicate: {preview.filter((row) => row.duplicate).length} | Errors: {preview.filter((row) => row.errors.length).length} | Selected: {selected.length}</p>
          <p>Counts may overlap. Existing records default to excluded and every field defaults to retain. Blank values cannot replace populated fields. Descriptions left blank use the Asset ID.</p>
          <section aria-label="Final reconciliation summary" style={{ background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: 6, padding: 12, marginBottom: 12 }}>
            <h5 style={{ marginTop: 0 }}>Final confirmation summary</h5>
            {proposed.length === 0 ? <p>No new regions, suppliers or plant types are proposed for selected rows.</p>
              : <ul>{proposed.map((item, index) => <li key={`${item.kind}-${item.name}-${index}`}>
                Create {item.kind.replace("_", " ")} "{item.name}" (affects {item.count} source row(s)).
              </li>)}</ul>}
            <p>These entries will be created atomically with the selected import and recorded in its audit history. No user access assignments or notification settings will be changed.</p>
            {proposed.some((item) => item.kind === "regions") && <p>New divisions do not automatically receive notification administrators; assign them separately if alerts are required.</p>}
          </section>
          {groupedNumericIds.length > 0 && <section aria-label="Grouped numeric Asset ID review" style={{ background: "#fff7ed", border: "1px solid #fdba74", borderRadius: 6, padding: 12, marginBottom: 12 }}>
            <h5 style={{ marginTop: 0 }}>Review safely converted numeric Asset IDs ({groupedNumericIds.length})</h5>
            <p>These values can be represented as decimal text within Excel's 15-significant-digit precision limit. Compare every displayed value with the source register: Excel may already have removed leading zeros. Uncertain or over-precision values remain for individual correction.</p>
            <details>
              <summary>Show numeric Asset IDs to review</summary>
              <ul>{groupedNumericIds.map((item) => <li key={item.row_number}>Excel row {item.row_number}: <code>{item.value}</code></li>)}</ul>
            </details>
            <label><input type="checkbox" checked={numericGroupReviewed} disabled={locked}
              onChange={(event) => setNumericGroupReviewed(event.target.checked)} />
              I checked these displayed values against the register and accept them as shown.</label>{" "}
            <button type="button" style={buttonStyle} disabled={locked || !numericGroupReviewed}
              onClick={acceptGroupedNumericIdentifiers}>Accept displayed numeric IDs and refresh preview</button>
          </section>}
          {preview.map((row) => {
            const decision = decisions[row.row_number];
            const existing = row.existing_asset;
            const source = rows.find((item) => item.row_number === row.row_number);
            const matches = row.potential_matches;
            const newDivisions = existing ? row.division_names.filter((name) => !existing.division_names.includes(name)) : [];
            return (
              <article key={row.row_number} style={{ borderTop: "1px solid #cbd5e1", padding: "14px 0" }}>
                <h5 style={{ margin: "0 0 8px" }}>Excel row {row.row_number}: {source?.original_asset_code}{source?.original_asset_code !== row.asset_code ? ` → comparing ${row.asset_code}` : ""}</h5>
                <p>{row.existing ? (existing?.is_active ? "Existing machinery" : "Existing inactive machinery: excluded") : "New machinery"}{row.duplicate ? "; duplicate Asset ID in workbook" : ""}{row.errors.length ? `; ${row.errors.join("; ")}` : ""}{row.warnings.length ? `; ${row.warnings.join("; ")}` : ""}</p>
                {excluded(row) && source && <ReviewInputErrors key={row.row_number} source={source} disabled={locked} onReview={(values) => reviewInput(row.row_number, values)} />}
                {matches.length > 0 && <div>
                  <p>Possible matching machinery or spelling mistake. Check carefully before creating a new record or selecting one to compare. Selecting a candidate refreshes the preview and resets all earlier choices.</p>
                  {matches.map((asset) => <button key={asset.id} type="button" disabled={locked} style={{ ...buttonStyle, marginRight: 8, marginBottom: 6 }} onClick={() => compareCandidate(row.row_number, asset.asset_code)}>Compare with {asset.asset_code} — {asset.display_name}</button>)}
                </div>}
                {!excluded(row) && <label><input type="checkbox" checked={decision.enabled} disabled={locked} onChange={(event) => setDecision(row.row_number, { enabled: event.target.checked })} /> {row.existing ? "Include this existing record in reconciliation" : "Create this new machinery"}</label>}
                {existing?.is_active && (
                  <div style={{ overflowX: "auto", marginTop: 10 }}>
                    <p>Existing Asset ID: <strong>{existing.asset_code}</strong>. It remains unchanged to protect historical relationships.</p>
                    <PlantAuditHistory assetId={existing.id} withAuthRetry={withAuthRetry} />
                    <table style={{ borderCollapse: "collapse", width: "100%" }}>
                      <thead><tr>{["Field", "Existing", "Uploaded", "Decision"].map((label) => <th key={label} style={{ textAlign: "left", padding: 6 }}>{label}</th>)}</tr></thead>
                      <tbody>{fields.map(([name, label]) => {
                        const field = decision.fields[name];
                        const oldValue = existing[name] ?? "";
                        const uploaded = row[name] ?? "";
                        const spelling = name === "description" && oneEditApart(normalized(oldValue), normalized(uploaded));
                        return <tr key={name}>
                          <th scope="row" style={{ textAlign: "left", padding: 6 }}>{label}</th>
                          <td style={{ padding: 6 }}>{oldValue || "(blank)"}</td><td style={{ padding: 6 }}>{uploaded || "(blank)"}{oldValue !== uploaded ? spelling ? " — possible spelling difference" : " — different" : ""}</td>
                          <td style={{ padding: 6 }}>
                            <select aria-label={`${label} decision for row ${row.row_number}`} value={field.action} disabled={!decision.enabled || locked} onChange={(event) => setField(row.row_number, name, { action: event.target.value })}>
                              <option value="retain">Retain existing</option><option value="accept" disabled={!!oldValue && !uploaded}>Accept uploaded</option><option value="edit">Edit value</option><option value="disregard">Disregard uploaded</option>
                            </select>
                            {field.action === "edit" && <input aria-label={`Edited ${label} for row ${row.row_number}`} list={name === "supplier" ? "plant-suppliers" : name === "plant_type" ? "plant-types" : undefined} value={field.value} disabled={!decision.enabled || locked} maxLength={name === "description" ? 500 : 200} onChange={(event) => setField(row.row_number, name, { value: event.target.value })} />}
                          </td>
                        </tr>;
                      })}</tbody>
                    </table>
                    <p>Existing divisions: {existing.division_names.join(", ") || "(none)"}<br />Uploaded divisions: {row.division_names.join(", ") || "(none)"}<br />Additional divisions: {newDivisions.join(", ") || "(none)"}</p>
                    <label><input type="checkbox" checked={decision.add_divisions} disabled={!decision.enabled || !newDivisions.length || locked} onChange={(event) => setDecision(row.row_number, { add_divisions: event.target.checked })} /> Add the additional divisions; retain all existing assignments</label>
                  </div>
                )}
                {!row.existing && <p>
                  Description: {row.description || row.asset_code}{" | "}Serial number: {row.serial_number || "(blank)"}
                  {" | "}Machine registration: {row.machine_reg || "(blank)"}{" | "}Supplier: {row.supplier || "(blank)"}
                  {" | "}Plant type: {row.plant_type || "(blank)"}{" | "}Proposed divisions: {row.division_names.join(", ") || "(none)"}
                </p>}
              </article>
            );
          })}
          <div style={{ display: "flex", gap: 10, marginTop: 12 }}>
            <button type="button" style={buttonStyle} disabled={busy || !preview.some(excluded)} onClick={() => downloadBlob(makeErrorReport(preview.filter(excluded)), "plant-import-errors.csv", "text/csv;charset=utf-8")}>Download Error Report</button>
            <button type="button" style={{ ...buttonStyle, backgroundColor: "#1d4ed8", color: "white" }} disabled={busy} onClick={confirmImport}>{pending ? "Retry same confirmation" : `Confirm review (${selected.length} selected, ${preview.length - selected.length} excluded)`}</button>
          </div>
        </div>
      )}
      <EntityReconciliationDialog open={reconciliationOpen} plan={entityPlan}
        options={{ divisions, suppliers, plantTypes }} onChange={changeEntityDecision}
        onApply={previewMapped} onCancel={() => setReconciliationOpen(false)} disabled={locked} />
      <PlantImportHistory withAuthRetry={withAuthRetry} />
    </section>
  );
}
