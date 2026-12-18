import React, { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "./supabaseClient";
import { columnSamples, convertedNumericIdentifiers, downloadBlob, makeErrorReport, makePlantTemplate, makeReconciliationReport, makeReconciliationWorkbook, mappedValueGroups, readPlantRegister, mapPlantRegister, summarizeReconciliation } from "./plantImportWorkbook";
import { confirmationSummary, exclusionReasons, hasInvalidEdit, isExcluded as excluded, isUnchangedExisting, machineryIssues, machineryStatus } from "./plantImportReview";
import { confirmationErrorMessage, PlantImportValidationError, plantImportErrorMessage } from "./plantImportErrors";
import { assetIdSuggestions, hasDistinctIdentifiers, primaryIdentifier, uniqueExistingIdentifierMatch } from "./plantIdentifiers";
import { canAutomaticallyConsolidate, duplicateGroups, resolveDuplicateGroup } from "./plantDuplicateGroups";
import PlantDuplicateResolution from "./PlantDuplicateResolution";
import { contractingProfile, findSavedMapping, mappingsForConfirmation, reconcileKey } from "./plantImportMappings";
import PlantImportMappings from "./PlantImportMappings.jsx";
import "./PlantBulkImport.css";

const buttonStyle = { padding: "9px 14px", borderRadius: 6, border: "1px solid #cbd5e1", cursor: "pointer" };
const pendingKey = "plant-import-pending-confirmation";
const fields = [["description", "Plant description"], ["machine_identifier", "Machine Reg / Serial Number"], ["serial_number", "Serial number"], ["machine_reg", "Machine registration"], ["supplier", "Supplier"], ["plant_type", "Plant type"]];
const normalized = (value) => String(value || "").trim().toLowerCase();
const uncertainAssetIds = (rows) => rows.filter((row) => row.input_errors?.some((error) =>
  error.field === "asset_code" && /may have lost precision or formatting/.test(error.message)));

function StatusBadge({ status }) {
  const tone = ["Matched", "Accepted", "Ready"].includes(status) ? "green"
    : ["Suggested", "New"].includes(status) ? "blue"
      : ["Skipped", "Excluded"].includes(status) ? "grey"
        : status === "Error" ? "red" : "amber";
  return <span className={`plant-import-badge plant-import-badge-${tone}`}>{status}</span>;
}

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

function targetMatchCount(kind, target, options) {
  const normalizedTarget = String(target || "").trim().replace(/\s+/g, " ").toLowerCase();
  const serverKey = (name) => kind === "plant_types" ? name.toLowerCase().replace(/[_/\s]+/g, "")
    : kind === "regions" ? reconcileKey(kind, name) : name.toLowerCase();
  return options.filter((item) => serverKey(item.name) === serverKey(normalizedTarget)).length;
}

function sharedRegionComponents(left, right) {
  const leftParts = reconcileKey("regions", left).split(/[^a-z0-9]+/).filter((part) => part.length >= 4);
  const rightParts = new Set(reconcileKey("regions", right).split(/[^a-z0-9]+/).filter((part) => part.length >= 4));
  return leftParts.filter((part) => rightParts.has(part));
}

function createEntityPlan(register, mapping, entityLists, savedMappings) {
  return Object.fromEntries(Object.entries({
    regions: ["divisions", entityLists.divisions],
    suppliers: ["supplier", entityLists.suppliers],
    plant_types: ["plant_type", entityLists.plantTypes],
  }).map(([kind, [field, options]]) => [kind, mappedValueGroups(register, mapping, field).map(({ name, count }) => {
    const key = reconcileKey(kind, name);
    const exact = options.filter((item) => reconcileKey(kind, item.name) === key);
    const similar = options.filter((item) => item.is_active !== false && reconcileKey(kind, item.name) !== key &&
      oneEditApart(key, reconcileKey(kind, item.name)));
    const shared = kind === "regions" ? options.filter((item) => item.is_active !== false && sharedRegionComponents(name, item.name).length > 0) : [];
    const saved = findSavedMapping(kind, name, options, savedMappings);
    const exactAutomatic = exact.length === 1 && exact[0].is_active !== false && targetMatchCount(kind, exact[0].name, options) === 1;
    const savedAutomatic = exact.length === 0 && saved.status === "valid";
    const automatic = exactAutomatic || savedAutomatic;
    const suggested = exact.length === 1 && exact[0].is_active !== false ? exact[0] : exact.length > 0 ? null
      : similar.length === 1 ? similar[0] : shared.length === 1 ? shared[0] : null;
    return {
      source: name,
      affectedRows: count,
      action: savedAutomatic ? "existing" : suggested ? "suggested" : "",
      targetName: savedAutomatic ? saved.target : suggested?.name || "",
      automaticMatch: automatic,
      savedMatch: savedAutomatic,
      uploadOnly: false,
      reviewed: automatic,
      proposedName: name,
      suggestedName: suggested?.name || "",
      suggestionReason: exact.length === 0 && saved.status === "invalid" ? "A saved mapping is missing or ambiguous; choose a current name."
        : savedAutomatic ? "Previously approved mapping."
        : exact.length === 1 && !automatic ? "Existing names cannot be matched unambiguously; resolve duplicates or defer this value."
        : exact.length === 1 ? "Exact name after case and whitespace normalization."
        : exact.length > 1 ? "Multiple existing names match after normalization; resolve duplicates or defer this value."
          : similar.length === 1 ? "Possible one-character spelling variation; verify before linking."
          : kind === "regions" && shared.length === 1 ? "Shares a region name component; verify whether these are actually the same area. This is only a suggestion."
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
        suggestion_reason: entry.savedMatch ? "Automatically linked: saved mapping." : entry.automaticMatch ? "Automatically linked: unique exact match." : entry.suggestionReason,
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

const entityLabels = { regions: "Region", suppliers: "Supplier", plant_types: "Plant type" };
const entityOptions = (kind, options) => kind === "regions" ? options.divisions : kind === "suppliers" ? options.suppliers : options.plantTypes;

function decisionError(kind, entry, options) {
  const list = entityOptions(kind, options);
  if (!entry.action) return "Choose an action.";
  if (entry.action === "suggested" && !entry.targetName) return "Choose the suggested match.";
  if (entry.action === "existing" && !list.some((item) => item.name === entry.targetName && item.is_active !== false)) return "Select an active existing name.";
  if (["suggested", "existing"].includes(entry.action) &&
    (list.filter((item) => reconcileKey(kind, item.name) === reconcileKey(kind, entry.targetName)).length !== 1 ||
      targetMatchCount(kind, entry.targetName, list) !== 1)) {
    return "This match is ambiguous. Resolve the duplicate names or skip this item.";
  }
  if (entry.action === "create") {
    const proposed = entry.proposedName.trim().replace(/\s+/g, " ");
    if (!proposed || proposed.length > 200 || (kind === "regions" && proposed.includes(","))) return "Enter a valid new name.";
    const key = reconcileKey(kind, proposed);
    if (list.some((item) => reconcileKey(kind, item.name) === key)) return "This name already exists. Link to it or choose another name.";
    if (list.some((item) => oneEditApart(reconcileKey(kind, item.name), key)) && !entry.similarMatchesReviewed) {
      return "Review the similar names before creating this entry.";
    }
  }
  return "";
}

function decisionStatus(entry) {
  if (!entry.reviewed) return entry.action === "suggested" ? "Suggested" : "Requires review";
  if (["defer", "disregard"].includes(entry.action)) return "Skipped";
  return entry.action === "create" ? "New" : "Matched";
}

function EntityReconciliation({ plan, options, onChange, onApply, onBack, disabled, totalRows, reviewChecks }) {
  const [view, setView] = useState("card");
  const [currentKey, setCurrentKey] = useState("");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState("all");
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(0);
  const [optionSearch, setOptionSearch] = useState("");
  const [error, setError] = useState("");
  const entries = Object.entries(plan).flatMap(([kind, items]) =>
    items.map((entry, index) => ({ kind, index, entry, key: `${kind}:${index}` })));
  const remaining = entries.filter(({ entry }) => !entry.reviewed);
  const automatic = entries.filter(({ entry }) => entry.automaticMatch);
  const queries = entries.filter(({ entry }) => !entry.automaticMatch);
  const current = entries.find((item) => item.key === currentKey) || remaining[0];
  const currentIndex = current ? queries.findIndex((item) => item.key === current.key) : -1;
  const reviewedCount = queries.filter(({ entry }) => entry.reviewed).length;
  const filtered = entries.filter(({ kind, entry }) =>
    (category === "all" || category === kind) &&
    (status === "all" || decisionStatus(entry) === status) &&
    `${entry.source} ${entry.suggestedName}`.toLowerCase().includes(search.trim().toLowerCase()));
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const visiblePage = Math.min(page, pageCount - 1);
  function choose(item) {
    setCurrentKey(item.key);
    setOptionSearch("");
    setError("");
    setView("card");
  }
  function advance(item, update) {
    onChange(item.kind, item.index, { ...update, reviewed: true });
    const next = entries.find((candidate) => candidate.key !== item.key && !candidate.entry.reviewed);
    setCurrentKey(next?.key || "");
    setOptionSearch("");
    setError("");
  }
  function acceptCurrent() {
    const problem = decisionError(current.kind, current.entry, options);
    if (problem) { setError(problem); return; }
    advance(current, {});
  }
  function apply() {
    const invalid = entries.find(({ kind, entry }) => !entry.reviewed || decisionError(kind, entry, options));
    if (invalid) {
      choose(invalid);
      setError(!invalid.entry.reviewed ? "Accept or skip this decision before continuing." : decisionError(invalid.kind, invalid.entry, options));
      return;
    }
    onApply();
  }
  const progress = queries.length ? Math.round(reviewedCount * 100 / queries.length) : 100;
  return <section className="plant-import-review" aria-label="Review decisions">
    <div className="plant-import-section-heading"><div><p className="plant-import-eyebrow">STEP 2 OF 4</p>
      <h4>Review queries</h4><p>Check names that need a decision before reviewing machinery.</p></div>
      <button type="button" className="plant-btn plant-btn-secondary" onClick={() => setView(view === "table" ? "card" : "table")}>
        {view === "table" ? "Back to decisions" : "View all"}</button></div>
    <div className="plant-import-stats plant-import-stats-three">
      <div><span>Machinery records</span><strong>{totalRows}</strong></div>
      <div><span>Automatically matched</span><strong>{automatic.length}</strong></div>
      <div><span>Queries remaining</span><strong>{remaining.length}</strong></div>
    </div>
    <div className="plant-import-help"><strong>Machinery checks in the next step</strong>
      <p>Identifier issues: {reviewChecks.numeric} · Missing Asset IDs: {reviewChecks.missing} · Other checks: {reviewChecks.other}</p>
      <p>One record can appear in more than one group. Existing machinery is checked in the next step.</p>
    </div>
    <div className="plant-import-banner">
      <div><strong>{remaining.length} queries remaining</strong><span> {reviewedCount} of {queries.length} queries reviewed</span></div>
    </div>
    <div className="plant-import-progress" role="progressbar" aria-label="Decision progress" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${progress}%` }} />
    </div>
    {view === "table" ? <>
      <div className="plant-import-filters">
        <label>Search<input type="search" placeholder="Search decisions" value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} /></label>
        <label>Category<select value={category} onChange={(event) => { setCategory(event.target.value); setPage(0); }}>
          <option value="all">All categories</option>{Object.entries(entityLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>Status<select value={status} onChange={(event) => { setStatus(event.target.value); setPage(0); }}>
          <option value="all">All statuses</option>{["Suggested", "Requires review", "Matched", "New", "Skipped"].map((item) => <option key={item}>{item}</option>)}
        </select></label>
      </div>
      <div className="plant-import-table-wrap"><table className="plant-import-table"><thead><tr><th>Category</th><th>Incoming name</th><th>Machines</th><th>Status</th><th /></tr></thead>
        <tbody>{filtered.slice(visiblePage * pageSize, (visiblePage + 1) * pageSize).map((item) => <tr key={item.key}>
          <td>{entityLabels[item.kind]}</td><td>{item.entry.source}</td><td>{item.entry.affectedRows}</td>
          <td><StatusBadge status={decisionStatus(item.entry)} />{item.entry.automaticMatch && " Automatic"}</td>
          <td><button type="button" className="plant-btn plant-btn-link" onClick={() => choose(item)}>Review</button></td>
        </tr>)}</tbody></table>
        {filtered.length === 0 && <p className="plant-import-empty">No decisions match these filters.</p>}
      </div>
      <div className="plant-import-pagination"><label>Rows per page <select value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setPage(0); }}>
        {[10, 25, 50].map((size) => <option key={size} value={size}>{size}</option>)}</select></label>
        <span>Page {visiblePage + 1} of {pageCount}</span>
        <button type="button" className="plant-btn plant-btn-secondary" disabled={visiblePage === 0} onClick={() => setPage(visiblePage - 1)}>Previous</button>
        <button type="button" className="plant-btn plant-btn-secondary" disabled={visiblePage + 1 >= pageCount} onClick={() => setPage(visiblePage + 1)}>Next</button>
      </div>
    </> : current ? <div className="plant-decision-card">
      <div className="plant-decision-top"><span className="plant-import-eyebrow">{entityLabels[current.kind]}</span>
        <StatusBadge status={decisionStatus(current.entry)} /></div>
      <h5>{current.entry.source}</h5><p>{current.entry.affectedRows} {current.entry.affectedRows === 1 ? "machine" : "machines"} affected</p>
      {current.entry.suggestedName && <div className="plant-import-suggestion">Suggested match <strong>{current.entry.suggestedName}</strong></div>}
      <fieldset className="plant-decision-actions" disabled={disabled}><legend>Choose an action</legend>
        {[
          ...(current.entry.suggestedName ? [["suggested", `Link to ${current.entry.suggestedName}`]] : []),
          ["create", `Create ${current.entry.source}`],
          ["existing", `Select another ${current.kind === "regions" ? "division" : entityLabels[current.kind].toLowerCase()}`],
          ["disregard", current.kind === "regions" ? "Disregard affected records" : "Leave this field blank"],
        ].map(([value, label]) => <label key={value} className={current.entry.action === value ? "plant-action selected" : "plant-action"}>
          <input type="radio" name={`decision-${current.key}`} checked={current.entry.action === value}
            onChange={() => { onChange(current.kind, current.index, {
              action: value, reviewed: false, similarMatchesReviewed: false,
              targetName: value === "suggested" ? current.entry.suggestedName : value === "existing" ? "" : current.entry.targetName,
            }); setError(""); }} />{label}
        </label>)}
      </fieldset>
      {current.entry.action === "existing" && <div className="plant-import-inline-fields">
        <label>Search existing names<input type="search" value={optionSearch} onChange={(event) => setOptionSearch(event.target.value)} /></label>
        <label>Existing {entityLabels[current.kind].toLowerCase()}<select value={current.entry.targetName}
          onChange={(event) => onChange(current.kind, current.index, { targetName: event.target.value, reviewed: false })}>
          <option value="">Select a name</option>{entityOptions(current.kind, options)
            .filter((item) => item.is_active !== false && (item.name === current.entry.targetName || item.name.toLowerCase().includes(optionSearch.toLowerCase().trim())))
            .map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
        </select></label>
      </div>}
      {["suggested", "existing"].includes(current.entry.action) && !current.entry.automaticMatch && <label className="plant-import-check">
        <input type="checkbox" checked={current.entry.uploadOnly === true} disabled={disabled}
          onChange={(event) => onChange(current.kind, current.index, { uploadOnly: event.target.checked })} />
        Apply to this upload only
      </label>}
      {current.entry.action === "create" && <div className="plant-import-create">
        <label>Edit name<input type="text" maxLength={200} value={current.entry.proposedName}
          onChange={(event) => onChange(current.kind, current.index, { proposedName: event.target.value, similarMatchesReviewed: false, reviewed: false })} /></label>
        {(() => {
          const key = reconcileKey(current.kind, current.entry.proposedName);
          const similar = entityOptions(current.kind, options).filter((item) => oneEditApart(reconcileKey(current.kind, item.name), key));
          return similar.length > 0 && <div className="plant-import-warning">
            <strong>Similar names:</strong> {similar.map((item) => item.name).join(", ")}
            <label><input type="checkbox" checked={current.entry.similarMatchesReviewed === true}
              onChange={(event) => onChange(current.kind, current.index, { similarMatchesReviewed: event.target.checked, reviewed: false })} />
              I checked these names and want to create a separate entry.</label>
          </div>;
        })()}
        {current.kind === "regions" && <p className="plant-import-warning">New divisions do not automatically receive user access or notification administrators. Assign them separately if needed.</p>}
      </div>}
      <details className="plant-import-help"><summary>About suggestions and new names</summary>
        <p>Suggestions need your approval and do not establish that regions are the same. New names are checked again and created only when you confirm the import.</p></details>
      {error && <p className="plant-import-error" role="alert">{error}</p>}
      <div className="plant-import-card-footer"><span>{current.entry.automaticMatch ? "Automatic match" : current.entry.reviewed ? "Reviewed query" : `Query ${reviewedCount + 1} of ${queries.length}`}</span><div>
        <button type="button" className="plant-btn plant-btn-secondary" disabled={currentIndex <= 0} onClick={() => choose(queries[currentIndex - 1])}>Previous</button>
        <button type="button" className="plant-btn plant-btn-secondary" disabled={disabled} onClick={() => advance(current, { action: "defer" })}>Skip</button>
        <button type="button" className="plant-btn plant-btn-primary" disabled={disabled} onClick={acceptCurrent}>Accept &amp; next</button>
      </div></div>
    </div> : <p className="plant-import-empty">No queries remain. Review automatic matches in View all if needed.</p>}
    <div className="plant-import-footer"><button type="button" className="plant-btn plant-btn-secondary" onClick={onBack} disabled={disabled}>Back to upload</button>
      <button type="button" className="plant-btn plant-btn-primary" onClick={apply} disabled={disabled || remaining.length > 0}>Review machinery</button></div>
  </section>;
}

function initialDecision(row) {
  return {
    enabled: !excluded(row) && !row.existing && row.potential_matches.length === 0,
    add_divisions: false,
    fields: Object.fromEntries(fields.map(([name]) => [name, { action: "retain", value: "" }])),
  };
}

function safePreviewRows(parsed, reconciliation, divisions) {
  const newNames = Object.fromEntries(Object.entries(reconciliation).map(([kind, entries]) => [
    kind, new Set(entries.filter((entry) => entry.action === "create").map((entry) =>
      reconcileKey(kind, entry.new_name || ""))),
  ]));
  if (!divisions.length && parsed.some((row) => row.divisions)) {
    throw new Error("No existing divisions are available to prepare the preview.");
  }
  return parsed.map((row) => {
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
}

function ReviewInputErrors({ source, disabled, onReview }) {
  const primary = primaryIdentifier(source).field;
  const editable = [["asset_code", "Asset ID"], ["description", "Plant description"], [primary, "Machine Reg / Serial Number"],
    ["supplier", "Supplier"], ["plant_type", "Plant type"], ["divisions", "Divisions"]];
  const additional = [["machine_identifier", "Combined identifier"], ["serial_number", "Serial number"], ["machine_reg", "Machine registration"]]
    .filter(([field]) => field !== primary);
  const [values, setValues] = useState(() => Object.fromEntries([...editable, ...additional].map(([field]) => [field, source[field] || ""])));
  const input = ([field, label]) => <label key={field} style={{ display: "block", marginBottom: 8 }}>
    {label}{" "}
    <input type="text" value={values[field]} disabled={disabled}
      onChange={(event) => setValues((previous) => ({ ...previous, [field]: event.target.value }))} />
  </label>;
  return <details>
    <summary>Correct or confirm this row</summary>
    <p>Check values against the original register. Excel may already have lost digits or formatting.</p>
    {editable.map(input)}
    <details><summary>Additional identifiers</summary>{additional.map(input)}</details>
    <button type="button" style={buttonStyle} disabled={disabled} onClick={() => onReview(values)}>Confirm corrected values and refresh preview</button>
  </details>;
}

function MissingAssetId({ row, source, disabled, onSave, onExclude }) {
  const suggestions = assetIdSuggestions(source);
  const [choice, setChoice] = useState(() => suggestions[0]?.field || "manual");
  const [value, setValue] = useState("");
  const selected = suggestions.find((item) => item.field === choice);
  return <div className="plant-import-missing">
    <strong>Excel row {row.row_number}</strong>
    <p>Choose an existing identifier, enter an Asset ID, or exclude this record.</p>
    <p>{row.description || "(No description)"} · {row.supplier || "No supplier"} · {row.plant_type || "No plant type"} · {row.division_names.join(", ") || "No division"} · {source.machine_identifier || source.machine_reg || source.serial_number || "No machine identifier"}</p>
    <label>Asset ID source <select value={choice} disabled={disabled} onChange={(event) => setChoice(event.target.value)}>
      {suggestions.map((item) => <option key={item.field} value={item.field}>{item.label}: {item.value}</option>)}
      <option value="manual">Enter an Asset ID manually</option>
    </select></label>{" "}
    {choice === "manual" && <label>Asset ID <input value={value} disabled={disabled} onChange={(event) => setValue(event.target.value)} /></label>}{" "}
    <button type="button" className="plant-btn plant-btn-secondary" disabled={disabled || !(selected?.value || value.trim())}
      onClick={() => onSave(selected?.value || value)}>Check and use Asset ID</button>{" "}
    <button type="button" className="plant-btn plant-btn-secondary" disabled={disabled} onClick={onExclude}>Exclude this record</button>
  </div>;
}

const ukDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Date unavailable" : new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London",
  }).format(date);
};

function actorName(actorId, currentUser) {
  const name = currentUser?.user_metadata?.full_name || currentUser?.user_metadata?.name;
  return actorId && actorId === currentUser?.id && typeof name === "string" && name.trim() ? name.trim() : actorId ? "Administrator" : "System";
}

export function PlantAuditHistory({ assetId, withAuthRetry, divisions = [], currentUser }) {
  const [history, setHistory] = useState(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const load = useCallback(async (offset = 0) => {
    setBusy(true);
    setErrorMessage("");
    try {
      const { data, error } = await withAuthRetry(() => supabase.from("plant_change_audit")
        .select("occurred_at, actor_id, source_table, operation, context, before_data, after_data")
        .eq("asset_id", assetId).order("occurred_at", { ascending: false }).range(offset, offset + 49));
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error("Invalid audit history response.");
      setHistory((previous) => offset ? [...previous, ...data] : data);
    } catch (error) {
      setErrorMessage(plantImportErrorMessage(error, "load the change history"));
    } finally { setBusy(false); }
  }, [assetId, withAuthRetry]);

  useEffect(() => { load(); }, [load]);
  const names = new Map(divisions.map((division) => [division.id, division.name]));
  const fields = { asset_code: "Asset ID", display_name: "Plant description", machine_identifier: "Machine Reg / Serial Number",
    serial_number: "Serial number", machine_reg: "Machine registration", supplier: "Supplier", plant_type: "Plant type",
    division_id: "Primary region", is_active: "Status" };
  const value = (field, input) => field === "division_id" ? names.get(input) || (input ? "Region unavailable" : "Not set")
    : field === "is_active" && input != null ? (input ? "Active" : "Inactive") : input == null || input === "" ? "Not set" : String(input);
  return <div>
    {errorMessage && <p role="status">{errorMessage}</p>}
    {!history && !errorMessage && <p>Loading change history…</p>}
    {history && <div>
      <p className="pm-muted">Newest changes first. Changes before auditing was enabled are not included.</p>
      {history.length === 0 ? <p>No recorded changes.</p> : history.map((event, index) =>
        <article className="pm-history-event" key={`${event.occurred_at}-${index}`}>
          <h4>{event.source_table === "plant_asset_divisions" ? "Regional assignment changed"
            : event.operation === "INSERT" ? "Machinery added" : event.operation === "DELETE" ? "Machinery deleted" : "Machinery updated"}</h4>
          <p>{ukDate(event.occurred_at)} · {actorName(event.actor_id, currentUser)}</p>
          {event.source_table === "plant_asset_divisions" ? <p>{event.operation === "DELETE" ? "Removed" : "Added"}: {names.get((event.after_data || event.before_data)?.division_id) || "Region unavailable"}</p>
            : <ul>{Object.entries(fields).filter(([field]) => event.before_data?.[field] !== event.after_data?.[field])
              .map(([field, label]) => <li key={field}><strong>{label}:</strong> {value(field, event.before_data?.[field])} → {value(field, event.after_data?.[field])}</li>)}</ul>}
        </article>
      )}
      {history.length > 0 && history.length % 50 === 0 && <button type="button" className="pm-button" disabled={busy} onClick={() => load(history.length)}>Load more</button>}
    </div>}
  </div>;
}

function ImportReport({ history, currentUser }) {
  const [errorMessage, setErrorMessage] = useState("");
  const summary = summarizeReconciliation(history.report);
  async function downloadExcel() {
    setErrorMessage("");
    try {
      downloadBlob(await makeReconciliationWorkbook(history), `plant-reconciliation-${history.reference}.xlsx`,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    } catch (error) { setErrorMessage(plantImportErrorMessage(error, "create the Excel report")); }
  }
  function downloadCsv() {
    setErrorMessage("");
    try {
      downloadBlob(makeReconciliationReport(history.report, null, null, history.reconciliation),
        `plant-reconciliation-${history.reference}.csv`, "text/csv;charset=utf-8");
    } catch (error) { setErrorMessage(plantImportErrorMessage(error, "create the CSV report")); }
  }
  return <div>
    <p>{ukDate(history.occurred_at)} — {actorName(history.actor_id, currentUser)}</p>
    <p>Reviewed: {summary.reviewed} | Created: {summary.created} | Updated: {summary.updated} | Additional divisions: {summary.divisions} |
      Matching rows skipped / consolidated: {summary.duplicates} | Other consolidated: {summary.consolidated} | Excluded: {summary.excluded} | Disregarded fields: {summary.disregarded} | Retained fields: {summary.retained}</p>
    <button type="button" style={buttonStyle} onClick={downloadCsv}>Download CSV</button>{" "}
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
              {item.suggestion_reason === "Automatically linked: unique exact match." ? " (automatically matched)" : ""}
              {item.similar_matches?.length ? `; names reviewed: ${item.similar_matches.join(", ")}` : ""}
            </li>)}</ul>}
        </section>)}
    </details>}
    <details><summary>View reconciliation report</summary>
      <div style={{ overflowX: "auto" }}><table>
        <thead><tr>{["Excel row", "Uploaded Asset ID", "Matched Asset ID", "Outcome", "Reasons"]
          .map((heading) => <th key={heading}>{heading}</th>)}</tr></thead>
        <tbody>{history.report.map((row) => <tr key={row.row_number}>
          <td>{row.row_number}</td><td>{row.uploaded_asset_code || "—"}</td><td>{row.asset_code || "—"}</td>
          <td>{({ exact_duplicate: "Consolidated", consolidated: "Consolidated", reconciled: "Updated", created: "Created", unchanged: "Unchanged", excluded: "Excluded" })[row.outcome] || "Reviewed"}</td>
          <td>{(row.reasons || []).join("; ") || "—"}</td>
        </tr>)}</tbody>
      </table></div>
    </details>
  </div>;
}

function PlantImportHistory({ withAuthRetry, currentUser }) {
  const [items, setItems] = useState(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(null);
  const load = useCallback(async () => {
    setBusy(true);
    setErrorMessage("");
    try {
      const entries = [];
      let nextOffset = 0;
      while (true) {
        const { data, error } = await withAuthRetry(() => supabase.from("plant_import_history")
          .select("reference, occurred_at, actor_id, report, reconciliation").order("occurred_at", { ascending: false })
          .order("reference", { ascending: false }).range(nextOffset, nextOffset + 49));
        if (error) throw error;
        if (!Array.isArray(data) || data.some((entry) => !Array.isArray(entry.report) ||
          (entry.reconciliation != null && typeof entry.reconciliation !== "object"))) throw new Error("Invalid import history response.");
        entries.push(...data);
        if (data.length < 50) break;
        nextOffset += data.length;
      }
      setItems([...new Map(entries.map((entry) => [entry.reference, entry])).values()]);
      setOffset(0);
    } catch (error) { setErrorMessage(plantImportErrorMessage(error, "load import history")); }
    finally { setBusy(false); }
  }, [withAuthRetry]);
  useEffect(() => { load(); }, [load]);
  const visible = (items || []).filter((entry) => `${ukDate(entry.occurred_at)} ${actorName(entry.actor_id, currentUser)} ${JSON.stringify(summarizeReconciliation(entry.report))}`
    .toLowerCase().includes(search.trim().toLowerCase()));
  async function download(entry, format) {
    setErrorMessage("");
    try {
      if (format === "excel") downloadBlob(await makeReconciliationWorkbook(entry), `plant-reconciliation-${entry.reference}.xlsx`,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      else downloadBlob(makeReconciliationReport(entry.report, null, null, entry.reconciliation), `plant-reconciliation-${entry.reference}.csv`, "text/csv;charset=utf-8");
    } catch (error) { setErrorMessage(plantImportErrorMessage(error, "download the report")); }
  }
  return <section aria-label="Plant import history">
    <h3>Import history</h3>
    <p>Review and download previous import reports.</p>
    <label>Search history <input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setOffset(0); }} placeholder="Search date or summary" /></label>
    {errorMessage && <p role="status">{errorMessage}</p>}
    {items && <div>
      {visible.length === 0 && <p>No matching import history.</p>}
      <div className="plant-import-table-wrap"><table className="plant-import-table"><thead><tr>{["Date and time", "Administrator", "Reviewed", "Created", "Updated", "Unchanged", "Consolidated", "Excluded", "Report"].map((heading) => <th key={heading}>{heading}</th>)}</tr></thead>
        <tbody>{visible.slice(offset, offset + 20).map((entry) => {
          const counts = summarizeReconciliation(entry.report);
          const unchanged = entry.report.filter((row) => row.outcome === "unchanged").length;
          return <tr key={entry.reference}><td data-label="Date and time">{ukDate(entry.occurred_at)}</td><td data-label="Administrator">{actorName(entry.actor_id, currentUser)}</td>
            <td data-label="Reviewed">{counts.reviewed}</td><td data-label="Created">{counts.created}</td>
            <td data-label="Updated">{counts.updated}</td><td data-label="Unchanged">{unchanged}</td><td data-label="Consolidated">{counts.duplicates + counts.consolidated}</td><td data-label="Excluded">{counts.excluded}</td>
            <td data-label="Report"><button type="button" className="plant-btn plant-btn-link" onClick={() => setSelected(selected?.reference === entry.reference ? null : entry)}>View report</button>
              <button type="button" className="plant-btn plant-btn-link" onClick={() => download(entry, "excel")}>Excel</button>
              <button type="button" className="plant-btn plant-btn-link" onClick={() => download(entry, "csv")}>CSV</button></td></tr>;
        })}</tbody></table></div>
      {selected && <div className="pm-history-event"><h4>Selected import report</h4><ImportReport history={selected} currentUser={currentUser} /></div>}
      <div className="pm-pagination"><button type="button" className="pm-button pm-small" disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - 20))}>Previous</button>
        <span>Page {Math.floor(offset / 20) + 1} of {Math.max(1, Math.ceil(visible.length / 20))}</span><button type="button" className="pm-button pm-small" disabled={busy || offset + 20 >= visible.length} onClick={() => setOffset(offset + 20)}>Next</button></div>
    </div>}
    {!items && !errorMessage && <p>Loading import history…</p>}
  </section>;
}

function ColumnMappingEditor({ file, register, mapping, sheetReviewed, disabled, hasPreviousReview, onApply, onBack }) {
  const [selectedRegister, setSelectedRegister] = useState(register);
  const [selectedMapping, setSelectedMapping] = useState(mapping);
  const [sheetChecked, setSheetChecked] = useState(sheetReviewed);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function changeSheet(name) {
    setLoading(true);
    setError("");
    try {
      const loaded = await readPlantRegister(file, name);
      setSelectedRegister(loaded);
      setSelectedMapping(loaded.mapping);
      setSheetChecked(true);
    } catch (problem) {
      setError(plantImportErrorMessage(problem, "read the worksheet"));
    } finally { setLoading(false); }
  }

  function apply() {
    setError("");
    try {
      if (!sheetChecked) throw new PlantImportValidationError("Select the worksheet to import.");
      if (!selectedMapping.asset_code || !selectedMapping.divisions) {
        throw new PlantImportValidationError("Map Asset ID and divisions / region before continuing.");
      }
      const changed = register.sheet.name !== selectedRegister.sheet.name ||
        Object.keys(selectedMapping).some((field) => selectedMapping[field] !== mapping[field]);
      if (hasPreviousReview && changed && !window.confirm("Changing columns or worksheet will reset your review decisions. Continue?")) return;
      onApply(selectedRegister, selectedMapping, sheetChecked);
    } catch (problem) {
      setError(plantImportErrorMessage(problem, "prepare the reconciliation"));
    }
  }

  return <section className="plant-import-mapping" aria-label="Column and region mapping">
    <h4>Match your columns</h4>
    <p>Check that each field is matched to the right spreadsheet column.</p>
    {selectedRegister.sheetNames.length > 1 && <label>Worksheet{" "}
      <select value={sheetChecked ? selectedRegister.sheet.name : ""} disabled={disabled || loading} onChange={(event) => changeSheet(event.target.value)}>
        {!sheetChecked && <option value="">Select worksheet</option>}
        {selectedRegister.sheetNames.map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
    </label>}
    <p className="plant-import-note">Gang, unnamed, Order Type and Business columns are ignored.</p>
    <div className="plant-import-mapping-head"><span>Plant field</span><span>Spreadsheet column</span><span>Examples</span></div>
    {[
      ["asset_code", "Asset ID"], ["supplier", "Supplier"], ["plant_type", "Plant type"],
      ["description", "Plant description"], ["machine_identifier", "Machine Reg / Serial Number"], ["machine_reg", "Machine registration"],
      ["serial_number", "Serial number"], ["divisions", "Divisions / region"],
    ].map(([field, label]) => <div key={field} className="plant-import-mapping-row">
      <label htmlFor={`plant-map-${field}`}>{label}{["asset_code", "divisions"].includes(field) && <span className="plant-required"> Required</span>}</label>
      <select id={`plant-map-${field}`} value={selectedMapping[field] || ""} disabled={disabled || loading} onChange={(event) => {
        setSelectedMapping((previous) => ({ ...previous, [field]: event.target.value }));
      }}>
        <option value="">Not mapped</option>
        {selectedRegister.columns.filter((column) => !column.ignored &&
          (column.name.toLowerCase() !== "machine" || ["machine_identifier", "machine_reg", "serial_number"].includes(field))).map((column) =>
          <option key={column.index} value={String(column.index)}>{column.name} (column {column.index})</option>)}
      </select>
      <span className="plant-import-samples">{selectedMapping[field] ? columnSamples(selectedRegister, selectedMapping[field]).join(" · ") || "(blank)" : "—"}</span>
    </div>)}
    {error && <p className="plant-import-error" role="alert">{error}</p>}
    <div className="plant-import-footer">{onBack && <button type="button" className="plant-btn plant-btn-secondary" onClick={onBack} disabled={disabled || loading}>Back to upload</button>}
      <button type="button" className="plant-btn plant-btn-primary" disabled={disabled || loading} onClick={apply}>Apply column mapping</button></div>
  </section>;
}

export default function PlantBulkImport({ onImported, withAuthRetry, divisions, suppliers, plantTypes, assets = [], mode = "import", currentUser,
  mappingRevision = 0, onMappingsChanged }) {
  const [savedMappings, setSavedMappings] = useState([]);
  const [profile, setProfile] = useState("");
  const [mappingError, setMappingError] = useState("");
  const [mappingLoading, setMappingLoading] = useState(true);
  const loadMappings = useCallback(async () => {
    setMappingLoading(true);
    try {
      const profilesResult = await supabase.from("plant_import_mapping_profiles").select("id,name").order("name");
      if (profilesResult.error) throw profilesResult.error;
      const profileId = await contractingProfile(supabase, profilesResult.data);
      const mappingsResult = await supabase.from("plant_import_mappings")
        .select("profile_id,kind,source_key,source_name,target_name,updated_at").eq("profile_id", profileId);
      if (mappingsResult.error) throw mappingsResult.error;
      if (!Array.isArray(mappingsResult.data)) throw new Error("Invalid saved mappings response");
      setSavedMappings(mappingsResult.data);
      setProfile(profileId);
      setMappingError("");
    } catch (error) {
      setMappingError(plantImportErrorMessage(error, "load saved import mappings"));
      throw error;
    } finally { setMappingLoading(false); }
  }, []);
  useEffect(() => { if (mode !== "history") loadMappings().catch(() => {}); }, [loadMappings, mode]);
  const [file, setFile] = useState(null);
  const [register, setRegister] = useState(null);
  const loadedMappingRevision = useRef(mappingRevision);
  useEffect(() => {
    if (mode === "import" && !register && loadedMappingRevision.current !== mappingRevision) {
      loadedMappingRevision.current = mappingRevision;
      loadMappings().catch(() => {});
    }
  }, [mode, register, mappingRevision, loadMappings]);
  const [mapping, setMapping] = useState({});
  const [sheetReviewed, setSheetReviewed] = useState(false);
  const [stage, setStage] = useState(1);
  const [reviewSummary, setReviewSummary] = useState({ rows: [] });
  const [storedReviewedConflicts, setReviewedConflicts] = useState({});
  const [duplicateDecisions, setDuplicateDecisions] = useState({});
  const [automaticChecks, setAutomaticChecks] = useState([]);
  const [machineSearch, setMachineSearch] = useState("");
  const [machineStatus, setMachineStatus] = useState("all");
  const [machineView, setMachineView] = useState("attention");
  const [machinePage, setMachinePage] = useState(0);
  const [machinePageSize, setMachinePageSize] = useState(10);
  const [expandedRow, setExpandedRow] = useState(null);
  const [entityPlan, setEntityPlan] = useState({ regions: [], suppliers: [], plant_types: [] });
  const [auditReconciliation, setAuditReconciliation] = useState({ regions: [], suppliers: [], plant_types: [] });
  const [rows, setRows] = useState([]);
  const [rawPreview, setPreview] = useState(null);
  const [storedDecisions, setDecisions] = useState({});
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
    } catch {
      return { error: "We couldn't recover the pending import. Check import history and contact your system administrator before clearing browser session data." };
    }
  });
  const confirming = useRef(false);
  const scrollToRow = useRef(null);
  const sourceCells = (source) => new Map(source.map(({ row_number }) => [row_number, Object.fromEntries(
    ["asset_code", "description", "machine_identifier", "machine_reg", "serial_number", "supplier", "plant_type", "divisions"].map((field) => [
      field, mapping[field] && register ? String(register.sheet.getRow(row_number).getCell(Number(mapping[field])).value ?? "") : "",
    ]),
  )]));
  const rawRows = sourceCells(rows);
  const groups = duplicateGroups(rows, rawPreview || [], assets, rawRows);
  const groupResolutions = Object.fromEntries(groups.flatMap((group) => {
    const saved = duplicateDecisions[group.key];
    if (saved?.action === "defer") return [];
    if (saved) return [[group.key, saved]];
    if (canAutomaticallyConsolidate(group, automaticChecks)) return [[group.key, {
      ...resolveDuplicateGroup(group, "keep", [group.spreadsheet[0].row.row_number]), automatic: true,
    }]];
    return [];
  }));
  const groupByRow = new Map(groups.flatMap((group) => group.spreadsheet.map(({ row }) => [row.row_number, group])));
  const preview = rawPreview?.map((row) => {
    const group = groupByRow.get(row.row_number);
    const resolution = group && groupResolutions[group.key];
    const selected = resolution?.selected.includes(row.row_number);
    return resolution ? {
      ...row,
      duplicate: false,
      ...(selected && resolution.selected.length === 1 ? resolution.fields : {}),
      ...(selected && resolution.selected.length === 1 && "divisions" in resolution.fields
        ? { division_names: resolution.fields.divisions.split(",").map((name) => name.trim()).filter(Boolean) } : {}),
    } : row;
  });
  const decisions = { ...storedDecisions };
  const reviewedConflicts = { ...storedReviewedConflicts };
  for (const group of groups) {
    const resolution = groupResolutions[group.key];
    if (!resolution) continue;
    for (const { row } of group.spreadsheet) {
      const current = storedDecisions[row.row_number];
      const checked = preview?.find((item) => item.row_number === row.row_number);
      if (!current || !checked) continue;
      const selected = resolution.selected.includes(row.row_number);
      const choices = { ...current.fields };
      if (selected && checked.existing_asset?.is_active && !resolution.automatic) {
        for (const [field] of fields) {
          if (field in resolution.fields && resolution.fields[field]?.trim()) {
            choices[field] = { action: "edit", value: resolution.fields[field] };
          }
        }
      }
      decisions[row.row_number] = {
        ...current,
        enabled: selected && (!resolution.automatic || !checked.existing || current.enabled),
        excluded: !selected,
        consolidated: !selected && (resolution.automatic || resolution.action === "combine"),
        fields: choices,
        add_divisions: selected && resolution.action === "combine" && checked.existing ? true : current.add_divisions,
      };
      if (selected) reviewedConflicts[row.row_number] = true;
    }
  }

  useEffect(() => {
    if (stage !== 4 || scrollToRow.current === null) return;
    const element = document.getElementById(`plant-review-row-${scrollToRow.current}`);
    if (element) {
      element.scrollIntoView({ block: "center" });
      element.querySelector("summary")?.focus();
      scrollToRow.current = null;
    }
  }, [stage, expandedRow, machinePage, machinePageSize, machineSearch, machineStatus, machineView]);

  function reset() {
    setFile(null);
    setRegister(null);
    setMapping({});
    setSheetReviewed(false);
    setStage(1);
    setReviewSummary({ rows: [] });
    setReviewedConflicts({});
    setDuplicateDecisions({});
    setAutomaticChecks([]);
    setMachineSearch("");
    setMachineStatus("all");
    setMachineView("attention");
    setMachinePage(0);
    setExpandedRow(null);
    scrollToRow.current = null;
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
      if (!data?.length) throw new PlantImportValidationError("No divisions are available. Contact your system administrator before downloading the template.");
      downloadBlob(await makePlantTemplate(data), "plant-import-template.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "create the template"));
    } finally { setBusy(false); }
  }

  async function preparePreview(parsed, reconciliation = auditReconciliation, requireNewAssetIdRow = null) {
    const safeRows = safePreviewRows(parsed, reconciliation, divisions);
    const { data, error } = await supabase.rpc("preview_plant_import", { p_rows: safeRows });
    if (error) throw error;
    if (!Array.isArray(data) || data.length !== parsed.length || data.some((row) =>
      !Array.isArray(row.errors) || !Array.isArray(row.warnings) || !Array.isArray(row.division_names) || !Array.isArray(row.potential_matches)
    )) throw new Error("Invalid server preview response.");
    if (requireNewAssetIdRow !== null) {
      const checked = data.find((row) => row.row_number === requireNewAssetIdRow);
      if (!checked) throw new Error("Asset ID was not included in the server preview.");
      if (checked.existing || checked.duplicate) {
        throw new PlantImportValidationError("That Asset ID is already in use or appears elsewhere in this workbook. Choose another Asset ID or exclude this record.");
      }
    }
    const displayData = data.map((row) => {
      const source = parsed.find((item) => item.row_number === row.row_number);
      return {
        ...row,
        division_names: source.divisions.split(",").map((name) => name.trim()).filter(Boolean),
        supplier: source.supplier,
        plant_type: source.plant_type,
      };
    });
    const candidates = duplicateGroups(parsed, displayData, assets, sourceCells(parsed))
      .filter((group) => group.identical && !group.existing.length)
      .map((group) => group.spreadsheet[0].row);
    let checks = [];
    if (candidates.length) {
      const { data: result, error: checkError } = await supabase.rpc("preview_plant_import", {
        p_rows: safePreviewRows(candidates, reconciliation, divisions),
      });
      if (checkError) throw checkError;
      if (!Array.isArray(result) || result.length !== candidates.length || result.some((item) =>
        !Array.isArray(item.errors) || !Array.isArray(item.warnings) || !Array.isArray(item.potential_matches))) {
        throw new Error("Invalid automatic consolidation preview response.");
      }
      checks = result;
    }
    setAutomaticChecks(checks);
    setDecisions(Object.fromEntries(displayData.map((row) => {
      const previousRow = rawPreview?.find((item) => item.row_number === row.row_number);
      const previousSource = rows.find((item) => item.row_number === row.row_number);
      const nextSource = parsed.find((item) => item.row_number === row.row_number);
      const unchanged = previousRow && JSON.stringify(previousRow) === JSON.stringify(row)
        && JSON.stringify(previousSource) === JSON.stringify(nextSource);
      return [row.row_number, unchanged && decisions[row.row_number] ? decisions[row.row_number] : initialDecision(row)];
    })));
    setReviewedConflicts(Object.fromEntries(displayData.filter((row) => {
      const previousRow = rawPreview?.find((item) => item.row_number === row.row_number);
      const previousSource = rows.find((item) => item.row_number === row.row_number);
      const nextSource = parsed.find((item) => item.row_number === row.row_number);
      return reviewedConflicts[row.row_number] && JSON.stringify(previousRow) === JSON.stringify(row) &&
        JSON.stringify(previousSource) === JSON.stringify(nextSource);
    }).map((row) => [row.row_number, true])));
    setDuplicateDecisions((previous) => {
      const next = { ...previous };
      for (const group of groups) {
        const changed = group.spreadsheet.some(({ row }) => {
          const number = row.row_number;
          return JSON.stringify(rows.find((item) => item.row_number === number)) !==
              JSON.stringify(parsed.find((item) => item.row_number === number)) ||
            JSON.stringify(rawPreview?.find((item) => item.row_number === number)) !==
              JSON.stringify(displayData.find((item) => item.row_number === number));
        });
        if (changed) next[group.key] = { action: "defer" };
      }
      return next;
    });
    setRows(parsed);
    setPreview(displayData);
  }

  async function previewImport() {
    setBusy(true);
    setMessage("");
    try {
      if (!file) throw new PlantImportValidationError("Choose a completed workbook first.");
      if (register) {
        setStage(reviewSummary.rows.length ? 3 : 2);
        return;
      }
      const loaded = await readPlantRegister(file);
      setReport(null);
      setRegister(loaded);
      setMapping(loaded.mapping);
      setSheetReviewed(loaded.sheetNames.length === 1);
      if (loaded.sheetNames.length === 1 && loaded.mapping.asset_code && loaded.mapping.divisions &&
        !loaded.ambiguousFields.length) {
        openReconciliation(loaded, loaded.mapping, true, true);
      } else {
        setStage(2);
      }
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "read the workbook"));
    } finally { setBusy(false); }
  }

  function openReconciliation(selectedRegister, selectedMapping, selectedSheetReviewed, fresh = false) {
    setMessage("");
    const sourceRegions = Object.fromEntries(mappedValueGroups(selectedRegister, selectedMapping, "divisions").map((item) => [item.name, item.name]));
    const parsed = mapPlantRegister(selectedRegister, selectedMapping, sourceRegions);
    const changed = fresh || !register || !reviewSummary.rows.length || register.sheet.name !== selectedRegister.sheet.name ||
      Object.keys(selectedMapping).some((field) => selectedMapping[field] !== mapping[field]);
    setRegister(selectedRegister);
    setMapping(selectedMapping);
    setSheetReviewed(selectedSheetReviewed);
    setReviewSummary({ rows: parsed });
    if (changed) {
      setEntityPlan(createEntityPlan(selectedRegister, selectedMapping, { divisions, suppliers, plantTypes }, savedMappings));
      setAuditReconciliation({ regions: [], suppliers: [], plant_types: [] });
      setRows([]);
      setPreview(null);
      setDecisions({});
      setReviewedConflicts({});
      setDuplicateDecisions({});
    }
    setStage(3);
  }

  async function previewMapped() {
    setBusy(true);
    setMessage("");
    try {
      const auditPlan = reconciliationPlanForAudit(entityPlan, { divisions, suppliers, plantTypes });
      if (rows.length && JSON.stringify(auditPlan) === JSON.stringify(auditReconciliation)) {
        await preparePreview(rows, auditPlan);
        setStage(4);
        return;
      }
      const regionDecisions = Object.fromEntries(entityPlan.regions.map((entry) => [
        entry.source,
        ["suggested", "existing"].includes(entry.action) ? entry.targetName
          : entry.action === "create" ? entry.proposedName.trim().replace(/\s+/g, " ") : null,
      ]));
      const supplierDecisions = new Map(entityPlan.suppliers.map((entry) =>
        [reconcileKey("suppliers", entry.source), entry]));
      const typeDecisions = new Map(entityPlan.plant_types.map((entry) =>
        [reconcileKey("plant_types", entry.source), entry]));
      let parsed = mapPlantRegister(register, mapping, regionDecisions).map((row) => {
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
      const candidates = parsed.flatMap((row) => {
        if (row.asset_code || row.input_errors?.length) return [];
        const asset = uniqueExistingIdentifierMatch(row, assets);
        return asset ? [{ row: { ...row, asset_code: asset.asset_code }, id: asset.id }] : [];
      });
      if (candidates.length) {
        const { data: checked, error } = await supabase.rpc("preview_plant_import", {
          p_rows: safePreviewRows(candidates.map((candidate) => candidate.row), auditPlan, divisions),
        });
        if (error) throw error;
        if (!Array.isArray(checked) || checked.length !== candidates.length || checked.some((row) =>
          !Array.isArray(row.errors) || !Array.isArray(row.warnings) || !Array.isArray(row.potential_matches))) {
          throw new Error("Invalid existing identifier preview response.");
        }
        const accepted = new Map(candidates.flatMap((candidate) => {
          const item = checked.find((result) => result.row_number === candidate.row.row_number);
          if (!item || !item.existing || item.existing_asset?.id !== candidate.id ||
            item.duplicate || item.errors.length || item.warnings.some((warning) =>
              /^Potential duplicate (serial number|registration|machine identifier)/i.test(warning))) return [];
          return [[candidate.row.row_number, candidate.row.asset_code]];
        }));
        parsed = parsed.map((row) => accepted.has(row.row_number) ? { ...row, asset_code: accepted.get(row.row_number) } : row);
      }
      await preparePreview(parsed, auditPlan);
      setAuditReconciliation(auditPlan);
      setStage(4);
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "prepare the preview"));
    } finally { setBusy(false); }
  }

  async function compareCandidate(rowNumber, assetCode) {
    setBusy(true);
    setMessage("");
    try {
      await preparePreview(rows.map((row) => row.row_number === rowNumber ? { ...row, asset_code: assetCode } : row));
      setMessage("Candidate selected for comparison. Changed rows have been reset; review them again.");
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "compare the selected machinery"));
    } finally { setBusy(false); }
  }

  async function reviewInput(rowNumber, values) {
    setBusy(true);
    setMessage("");
    try {
      const current = rows.find((row) => row.row_number === rowNumber);
      await preparePreview(rows.map((row) => {
        if (row.row_number !== rowNumber) return row;
        const updated = { ...row, ...values };
        delete updated.input_errors;
        return updated;
      }), auditReconciliation, !current?.asset_code && values.asset_code.trim() ? rowNumber : null);
      setMessage("Values confirmed. Changed rows have been reset; review them again.");
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "refresh the preview"));
    } finally { setBusy(false); }
  }

  async function setAssetId(rowNumber, value) {
    const assetCode = value.trim();
    if (!assetCode || /^n\s*\/\s*a$/i.test(assetCode)) {
      setMessage("Enter an Asset ID; N/A cannot be used as an identifier.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      await preparePreview(rows.map((row) => row.row_number === rowNumber ? {
        ...row, asset_code: assetCode,
        input_errors: (row.input_errors || []).filter((error) => error.field !== "asset_code"),
      } : row), auditReconciliation, rowNumber);
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "check the Asset ID"));
    } finally { setBusy(false); }
  }

  async function applyDuplicateDecision(group, resolution) {
      const selectedRows = group.spreadsheet.filter(({ row }) => resolution.selected.includes(row.row_number))
        .map(({ row }) => ({ ...row, ...(resolution.selected.length === 1 ? resolution.fields : {}) }));
      if (selectedRows.some((row) => !row.divisions.trim())) {
        throw new PlantImportValidationError("Enter at least one division for each selected record.");
      }
      if (selectedRows.length) {
        const groupNumbers = new Set(group.spreadsheet.map(({ row }) => row.row_number));
        const existingIds = new Set(group.existing.map(({ asset }) => asset.id));
        const otherRows = rows.filter((row) => !groupNumbers.has(row.row_number)).map((row) => {
          const otherGroup = groupByRow.get(row.row_number);
          const otherDecision = otherGroup && groupResolutions[otherGroup.key];
          return otherDecision?.selected.length === 1 && otherDecision.selected.includes(row.row_number)
            ? { ...row, ...otherDecision.fields } : row;
        });
        const changedGroups = duplicateGroups([...selectedRows, ...otherRows], [], assets);
        if (changedGroups.some((candidate) =>
          candidate.spreadsheet.some(({ row }) => resolution.selected.includes(row.row_number)) &&
          (candidate.spreadsheet.some(({ row }) => !groupNumbers.has(row.row_number)) ||
            candidate.existing.some(({ asset }) => !existingIds.has(asset.id))))) {
          throw new PlantImportValidationError("These changes match another record. Correct the identifier and review the affected records.");
        }
        const { data, error } = await supabase.rpc("preview_plant_import", {
          p_rows: safePreviewRows(selectedRows, auditReconciliation, divisions),
        });
        if (error) throw error;
        if (!Array.isArray(data) || data.length !== selectedRows.length || data.some((row) => !Array.isArray(row.errors))) {
          throw new Error("Invalid duplicate resolution preview response.");
        }
        if (data.some((row) => row.duplicate || row.errors.length)) {
          throw new PlantImportValidationError("Correct the selected records' Asset IDs, divisions and other values before accepting this decision.");
        }
        if (data.some((row) => row.warnings?.some((warning) =>
          /^Potential duplicate (serial number|registration|machine identifier)/i.test(warning) &&
          !rawPreview.find((previous) => previous.row_number === row.row_number)?.warnings.includes(warning)))) {
          throw new PlantImportValidationError("This identifier may match other machinery. Correct it or refresh the preview to review the match.");
        }
        if (data.some((row) => row.potential_matches?.some((match) => !existingIds.has(match.id) &&
          !rawPreview.find((previous) => previous.row_number === row.row_number)?.potential_matches.some((old) => old.id === match.id)))) {
          throw new PlantImportValidationError("A possible machinery match has changed. Refresh the preview and review this group again.");
        }
        if (data.some((row) => JSON.stringify(row.existing_asset) !==
          JSON.stringify(rawPreview.find((previous) => previous.row_number === row.row_number)?.existing_asset))) {
          throw new PlantImportValidationError("Existing machinery has changed. Refresh the machinery preview and review this group again.");
        }
      }
      setDuplicateDecisions((previous) => ({ ...previous, [group.key]: resolution }));
  }

  function changeEntityDecision(kind, index, update) {
    setEntityPlan((previous) => ({
      ...previous,
      [kind]: previous[kind].map((entry, entryIndex) => {
        if (entryIndex !== index) return entry;
        const changed = ["action", "targetName", "proposedName", "similarMatchesReviewed"]
          .some((key) => key in update && update[key] !== entry[key]);
        return { ...entry, ...update, ...(changed ? { automaticMatch: false, savedMatch: false } : {}) };
      }),
    }));
  }

  function setDecision(rowNumber, update) {
    const group = groupByRow.get(rowNumber);
    if (group) setDuplicateDecisions((previous) => ({ ...previous, [group.key]: { action: "defer" } }));
    setDecisions((previous) => ({
      ...previous, [rowNumber]: { ...previous[rowNumber], ...update },
    }));
  }

  function setField(rowNumber, name, update) {
    const group = groupByRow.get(rowNumber);
    if (group) setDuplicateDecisions((previous) => ({ ...previous, [group.key]: { action: "defer" } }));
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
    if (!pending) {
      if (groups.some((group) => !groupResolutions[group.key])) {
        setMessage("Resolve or exclude every duplicate group before importing.");
        setStage(4);
        return;
      }
      const unresolved = selected.find((row) => issueNumbers.has(row.row_number));
      if (unresolved) {
        setMessage("Resolve the outstanding issue or exclude this record before importing.");
        reviewRow(unresolved.row_number);
        return;
      }
    }
    if (!pending && preview.some((row) => hasInvalidEdit(row, decisions[row.row_number]))) {
      setMessage("A populated field cannot be replaced with a blank value. Retain it or enter a replacement.");
      return;
    }
    confirming.current = true;
    setBusy(true);
    setMessage("");
    let request = pending;
    let submitted = !!pending;
    try {
      const requestRows = pending ? [] : preview.map((row) => {
        const decision = decisions[row.row_number];
        const included = !excluded(row) && decision?.enabled && !decision?.excluded;
        const group = groupByRow.get(row.row_number);
        const resolution = group && groupResolutions[group.key];
        const requestRow = {
          ...sourceByNumber.get(row.row_number),
          ...(included && resolution?.selected.length === 1 ? resolution.fields : {}),
          action: included ? (row.existing ? "update" : "create") : "exclude",
          ...(decision?.excluded && !decision?.consolidated ? { exclusion_reason: "Excluded by administrator" } : {}),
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
      if (!pending) {
        const selectedRows = requestRows.filter((row) => row.action !== "exclude");
        if (selectedRows.length) {
          const { data: checked, error: previewError } = await supabase.rpc("preview_plant_import", {
            p_rows: safePreviewRows(selectedRows, auditReconciliation, divisions),
          });
          if (previewError) throw previewError;
          if (!Array.isArray(checked) || checked.length !== selectedRows.length || checked.some((row) =>
            !Array.isArray(row.errors) || !Array.isArray(row.warnings) || !Array.isArray(row.potential_matches))) {
            throw new Error("Invalid final import preview response.");
          }
          const changed = checked.some((row, index) => {
            const source = selectedRows[index];
            const previous = rawPreview.find((item) => item.row_number === row.row_number);
            const group = groupByRow.get(row.row_number);
            const knownIds = new Set([...(previous?.potential_matches || []).map((item) => item.id),
              ...(group?.existing || []).map(({ asset }) => asset.id)]);
            return row.duplicate || row.errors.length ||
              (source.action === "create" && row.existing) ||
              (source.action === "update" && JSON.stringify(source.expected) !== JSON.stringify(row.existing_asset)) ||
              row.potential_matches.some((item) => !knownIds.has(item.id)) ||
              row.warnings.some((warning) => /^Potential duplicate (serial number|registration|machine identifier)/i.test(warning) &&
                !previous?.warnings.includes(warning));
          });
          if (changed) {
            throw new PlantImportValidationError("Machinery or possible matches have changed. Return to review, refresh the preview and resolve any new issues.");
          }
        }
      }
      const confirmedReconciliation = pending?.reconciliation || markAppliedCreations(auditReconciliation, requestRows);
      const duplicateAudit = groups.flatMap((group) => {
        const resolution = groupResolutions[group.key];
        if (!resolution) return [];
        return group.spreadsheet.map(({ row }) => ({
          row_number: row.row_number,
          source: { ...row, original_cells: rawRows.get(row.row_number) },
          group_rows: resolution.sourceRows,
          selected_rows: resolution.selected,
          existing: group.existing.map(({ asset, row: existingRow }) => ({ id: asset.id, ...existingRow })),
          action: resolution.action,
          fields: resolution.fields,
          automatic: !!resolution.automatic,
        }));
      });
      request = pending || {
        reference: crypto.randomUUID(),
        reconciliation: confirmedReconciliation,
        rows: requestRows,
        duplicateAudit,
        mappingProfile: profile,
        rememberedMappings: mappingsForConfirmation(entityPlan, savedMappings),
      };
      const { data: identity, error: identityError } = await supabase.auth.getUser();
      if (identityError) throw identityError;
      if (!identity?.user?.id) throw new PlantImportValidationError("Your administrator session is unavailable. Sign in again and check import history before retrying.");
      if (request.actor && request.actor !== identity.user.id) throw new PlantImportValidationError("Sign in as the administrator who started this import. Check import history before abandoning the retry.");
      request.actor = identity.user.id;
      sessionStorage.setItem(pendingKey, JSON.stringify(request));
      setPending(request);
      request.reconciliation = request.reconciliation || { regions: [], suppliers: [], plant_types: [] };
      submitted = true;
      const hasDuplicateAudit = Array.isArray(request.duplicateAudit);
      const hasRememberedMappings = hasDuplicateAudit && Array.isArray(request.rememberedMappings);
      const { data, error } = await supabase.rpc(
        hasRememberedMappings ? "confirm_plant_import_with_mappings"
          : hasDuplicateAudit ? "confirm_plant_import_with_duplicates" : "confirm_plant_import_reconciled",
        {
          p_reference: request.reference, p_rows: request.rows, p_reconciliation: request.reconciliation,
          ...(hasDuplicateAudit ? { p_duplicate_audit: request.duplicateAudit } : {}),
          ...(hasRememberedMappings ? { p_mappings: request.rememberedMappings } : {}),
          ...(hasRememberedMappings ? { p_profile: request.mappingProfile } : {}),
        },
      );
      if (error) throw error;
      if (!Array.isArray(data) || data.length !== request.rows.length) throw new Error("The server returned an unexpected reconciliation response.");
      setReport({
        reference: request.reference, occurred_at: data[0].recorded_at, actor_id: data[0].actor_id,
        report: data, reconciliation: request.reconciliation,
      });
      let cleanupFailed = false;
      try { sessionStorage.removeItem(pendingKey); }
      catch { cleanupFailed = true; }
      if (!cleanupFailed) { setPending(null); reset(); }
      let resultMessage = cleanupFailed
        ? `Import completed, but the saved retry could not be cleared. Check import history and contact your system administrator. Import reference: ${request.reference}.`
        : `Reviewed ${data.length} row(s). The report is saved in import history.`;
      if (Array.isArray(request.rememberedMappings)) {
        const count = request.rememberedMappings.length;
        resultMessage += ` ${count} ${count === 1 ? "mapping" : "mappings"} saved.`;
      }
      try { await onImported(); }
      catch { resultMessage += " The plant list could not be refreshed. Reload the page; if the problem continues, contact your system administrator."; }
      try { await loadMappings(); }
      catch { resultMessage += " Saved mappings could not be refreshed. Reload the page before another import."; }
      setMessage(resultMessage);
    } catch (error) {
      setMessage(confirmationErrorMessage(error, request?.reference, submitted));
    } finally { confirming.current = false; setBusy(false); }
  }

  const selected = preview?.filter((row) => !excluded(row) && decisions[row.row_number]?.enabled && !decisions[row.row_number]?.excluded) || [];
  const mappingsToSave = mappingsForConfirmation(entityPlan, savedMappings);
  const sourceByNumber = new Map(rows.map((row) => [row.row_number, row]));
  const groupedNumericIds = uncertainAssetIds(rows);
  const convertedIdentifiers = register ? convertedNumericIdentifiers(register, mapping, rows) : [];
  const reviewRows = reviewSummary.rows.map((row) => rows.find((item) => item.row_number === row.row_number) || row);
  const numericReviewRows = uncertainAssetIds(reviewRows);
  const numericReviewNumbers = new Set(numericReviewRows.map((row) => row.row_number));
  const reviewChecks = {
    numeric: numericReviewRows.length,
    missing: reviewRows.filter((row) => !row.asset_code).length,
    other: reviewRows.filter((row) => row.input_errors?.some((error) =>
      !(numericReviewNumbers.has(row.row_number) && error.field === "asset_code" && /may have lost precision or formatting/.test(error.message)))).length,
  };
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
  const uniqueProposed = proposed.filter((item, index) => proposed.findIndex((other) =>
    other.kind === item.kind && reconcileKey(item.kind, other.name) === reconcileKey(item.kind, item.name)) === index);
  const summary = confirmationSummary(preview || [], decisions, { suppliers, plantTypes });
  const issues = machineryIssues(preview || [], rows, groupedNumericIds, decisions, reviewedConflicts);
  const issueNumbers = new Set(Object.values(issues).flat().map((row) => row.row_number));
  const readyCreated = selected.filter((row) => !row.existing && !issueNumbers.has(row.row_number)).length;
  const readyUpdated = selected.filter((row) => row.existing && !issueNumbers.has(row.row_number) &&
    confirmationSummary([row], decisions, { suppliers, plantTypes }).updated > 0).length;
  const unresolvedGroups = groups.filter((group) => !groupResolutions[group.key]);
  const unresolvedGroupRows = new Set(unresolvedGroups.flatMap((group) => group.spreadsheet.map(({ row }) => row.row_number)));
  const issueDecisionCount = unresolvedGroups.length + new Set(
    [...issues.numeric, ...issues.missing, ...issues.other]
      .filter((row) => !unresolvedGroupRows.has(row.row_number)).map((row) => row.row_number),
  ).size;
  const excludedCount = (preview || []).filter((row) =>
    !decisions[row.row_number]?.consolidated && (decisions[row.row_number]?.excluded ||
    (!issueNumbers.has(row.row_number) && (excluded(row) || (!decisions[row.row_number]?.enabled && !isUnchangedExisting(row)))))).length;
  const filteredMachinery = (preview || []).filter((row) => {
    const source = sourceByNumber.get(row.row_number);
    const query = machineSearch.trim().toLowerCase();
    const decision = decisions[row.row_number];
    const chosen = !excluded(row) && decision?.enabled && !decision?.excluded;
    const matchesView = machineView === "all" || (machineView === "attention" && issueNumbers.has(row.row_number)) ||
      (machineView === "ready" && chosen && !issueNumbers.has(row.row_number)) ||
      (machineView === "new" && chosen && !row.existing && !issueNumbers.has(row.row_number)) ||
      (machineView === "updated" && chosen && row.existing && !issueNumbers.has(row.row_number) &&
        confirmationSummary([row], decisions, { suppliers, plantTypes }).updated > 0) ||
      (machineView === "excluded" && !chosen && (decision?.excluded || (!issueNumbers.has(row.row_number) && !isUnchangedExisting(row))));
    return matchesView && (machineStatus === "all" || machineryStatus(row, decision, reviewedConflicts[row.row_number]) === machineStatus) &&
      [row.row_number, row.asset_code, source?.original_asset_code, row.description, row.machine_identifier, row.machine_reg, row.serial_number, row.supplier, row.plant_type]
        .some((value) => String(value || "").toLowerCase().includes(query));
  });
  const machineryPageCount = Math.max(1, Math.ceil(filteredMachinery.length / machinePageSize));
  const currentMachinePage = Math.min(machinePage, machineryPageCount - 1);
  function reviewRow(rowNumber) {
    const index = preview.findIndex((row) => row.row_number === rowNumber);
    if (index < 0) return;
    setMachineSearch("");
    setMachineStatus("all");
    setMachineView("all");
    setMachinePage(Math.floor(index / machinePageSize));
    setExpandedRow(rowNumber);
    scrollToRow.current = rowNumber;
    setStage(4);
  }
  function downloadErrors() {
    setMessage("");
    try {
      downloadBlob(makeErrorReport(preview.filter(excluded)), "plant-import-errors.csv", "text/csv;charset=utf-8");
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "create the error report"));
    }
  }
  const locked = busy || !!pending;
  const displayStage = stage <= 1 ? 1 : stage <= 3 ? 2 : stage - 1;
  if (mode === "history") return <PlantImportHistory withAuthRetry={withAuthRetry} currentUser={currentUser} />;
  if (mode === "mappings") return <div className="plant-import">
    {profile && <PlantImportMappings standalone profile={profile} mappings={savedMappings} options={{ regions: divisions, suppliers, plant_types: plantTypes }}
      onChanged={async () => { await loadMappings(); onMappingsChanged?.(); }} disabled={mappingLoading || !!mappingError} />}
    {mappingLoading && <p>Loading saved mappings…</p>}
    {mappingError && <p role="alert">{mappingError} <button type="button" className="plant-btn plant-btn-link"
      disabled={mappingLoading} onClick={() => loadMappings().catch(() => {})}>Retry</button></p>}
  </div>;
  return (
    <section aria-labelledby="plant-import-heading" className="plant-import">
      <div className="plant-import-header"><div><p className="plant-import-eyebrow">PLANT MANAGEMENT</p>
        <h3 id="plant-import-heading">Bulk import plant</h3>
        <p>Bring machinery into your plant register in four simple steps.</p></div>
        <button type="button" className="plant-btn plant-btn-secondary" onClick={downloadTemplate} disabled={locked}>Download Excel template</button>
      </div>
      <nav className="plant-import-steps" aria-label="Import progress">
        {["Upload", "Review queries", "Review machinery", "Confirm import"].map((label, index) =>
          <div key={label} className={`plant-import-step ${displayStage === index + 1 ? "active" : displayStage > index + 1 ? "complete" : ""}`}
            aria-current={displayStage === index + 1 ? "step" : undefined}>
            <span>{index + 1}</span><strong>{label}</strong>
          </div>)}
      </nav>
      {mappingError && <p role="alert">{mappingError} <button type="button" className="plant-btn plant-btn-link"
        disabled={mappingLoading} onClick={() => loadMappings().catch(() => {})}>Retry</button></p>}
      {stage === 1 && <div className="plant-import-upload">
        <div><p className="plant-import-eyebrow">STEP 1 OF 4</p><h4>Upload your spreadsheet</h4>
          <p>Choose an Excel template or an existing machinery register.</p></div>
        <label className="plant-import-file">Choose an Excel file{" "}
          <input key={inputKey} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={locked}
          onChange={(event) => {
            setFile(event.target.files?.[0] || null); setRegister(null); setPreview(null); setRows([]); setDecisions({});
            setDuplicateDecisions({});
            setReviewSummary({ rows: [] }); setSheetReviewed(false);
            setEntityPlan({ regions: [], suppliers: [], plant_types: [] });
            setAuditReconciliation({ regions: [], suppliers: [], plant_types: [] });
            setMessage(""); setReport(null);
          }} />
        </label>
        <div className="plant-import-footer"><span>.xlsx only · Up to 500 records</span>
          <button type="button" className="plant-btn plant-btn-primary" onClick={previewImport} disabled={locked || !file || !profile || mappingLoading || !!mappingError}>Proceed to upload</button></div>
      </div>}
      {stage !== 1 && <div className="plant-import-filebar"><span>{file?.name}</span>
        <button type="button" className="plant-btn plant-btn-link" onClick={() => {
          if (pending && !window.confirm("The previous confirmation may have completed. Check import history before abandoning its retry. Continue?")) return;
          try { sessionStorage.removeItem(pendingKey); reset(); setPending(null); setMessage(""); }
          catch { setMessage("The saved retry could not be cleared. Check import history and contact your system administrator."); }
        }} disabled={busy}>{pending ? "Abandon retry (check history first)" : "Cancel import"}</button></div>}
      {pending && !preview && <p role="status">{pending.error || `An interrupted confirmation is ready to retry with reference ${pending.reference}.`}</p>}
      {pending && !preview && !pending.error && <button type="button" style={buttonStyle} disabled={busy} onClick={confirmImport}>Retry same confirmation</button>}
      {message && <p role="status">{message}</p>}
      {report && <ImportReport history={report} currentUser={currentUser} />}
      {register && stage === 2 && <><p className="plant-import-eyebrow">STEP 2 OF 4</p>
        <p>Some columns need your review before continuing.</p>
        <ColumnMappingEditor file={file} register={register} mapping={mapping} sheetReviewed={sheetReviewed}
          disabled={locked} onApply={openReconciliation} onBack={() => setStage(1)} /></>}
      {register && stage === 3 && <>
        <details className="plant-import-help"><summary>Review or change column mapping</summary>
          <ColumnMappingEditor file={file} register={register} mapping={mapping} sheetReviewed={sheetReviewed}
            disabled={locked} hasPreviousReview onApply={openReconciliation} />
        </details>
        <EntityReconciliation key={`${register.sheet.name}:${JSON.stringify(mapping)}`} plan={entityPlan} options={{ divisions, suppliers, plantTypes }}
          onChange={changeEntityDecision} onApply={previewMapped} onBack={() => setStage(1)}
          disabled={locked} totalRows={reviewSummary.rows.length} reviewChecks={reviewChecks} />
      </>}
      {preview && (stage === 4 || stage === 5) && (
        <div>
          {stage === 4 && <><p className="plant-import-eyebrow">STEP 3 OF 4</p><h4>Review machinery</h4>
          <div className="plant-import-summary-grid">
            {[["Total machinery", preview.length, "all"], ["Ready to import", selected.filter((row) => !issueNumbers.has(row.row_number)).length, "ready"],
              ["New machinery", readyCreated, "new"], ["Existing machinery updated", readyUpdated, "updated"],
              ["Decisions required", issueDecisionCount, "attention"], ["Excluded machinery", excludedCount, "excluded"]].map(([label, count, filter]) =>
              <button type="button" className="plant-import-stat-button" key={filter} onClick={() => { setMachineView(filter); setMachineStatus("all"); setMachinePage(0); }}>
                <span>{label}</span><strong>{count}</strong></button>)}
          </div>
          <p className="plant-import-count-note">{issueNumbers.size} {issueNumbers.size === 1 ? "record is" : "records are"} affected. A record can need more than one decision.</p>
          <details className="plant-import-help"><summary>How machinery review works</summary>
            <p>Existing records are excluded by default. Choose which fields to update; existing values cannot be replaced with blanks. Existing Asset IDs and division assignments are retained.</p></details></>}
          {stage === 5 && <><p className="plant-import-eyebrow">STEP 4 OF 4</p><h4>Confirm import</h4>
          <section aria-label="Final reconciliation summary" className="plant-import-confirm">
            <h5 style={{ marginTop: 0 }}>Final confirmation summary</h5>
            {preview.length > 0 && summary.unchanged === preview.length && selected.length === 0 &&
              <p>All {preview.length} machinery {preview.length === 1 ? "record is" : "records are"} up to date.{" "}
                {mappingsToSave.length} {mappingsToSave.length === 1 ? "mapping" : "mappings"} will be saved.</p>}
            <div className="plant-import-summary-grid">
              {[["New machinery", summary.created], ["Existing machinery updated", summary.updated],
                ["New regions", uniqueProposed.filter((item) => item.kind === "regions").length],
                ["New suppliers", uniqueProposed.filter((item) => item.kind === "suppliers").length],
                ["New plant types", uniqueProposed.filter((item) => item.kind === "plant_types").length],
                ["Additional division assignments", summary.divisions], ["Unchanged records", summary.unchanged],
                ["Consolidated records", summary.consolidated], ["Excluded records", summary.excluded]].map(([label, count]) =>
                <div key={label}><span>{label}</span><strong>{count}</strong></div>)}
            </div>
            {issueDecisionCount > 0 && <p>{issueDecisionCount} {issueDecisionCount === 1 ? "decision is" : "decisions are"} outstanding across {issueNumbers.size} {issueNumbers.size === 1 ? "record" : "records"}.{" "}
              <button type="button" className="plant-btn plant-btn-link" onClick={() => { setMachineView("attention"); setMachinePage(0); setStage(4); }}>Review outstanding issues</button></p>}
            {uniqueProposed.length > 0 && <details><summary>View new regions, suppliers and plant types</summary>
              <ul>{uniqueProposed.map((item) => <li key={`${item.kind}-${item.name}`}>{entityLabels[item.kind]}: {item.name}</li>)}</ul></details>}
            {summary.excluded > 0 && <details><summary>View excluded records and reasons</summary>
              <ul>{preview.filter((row) => !decisions[row.row_number]?.consolidated && (decisions[row.row_number]?.excluded || excluded(row) ||
                (!decisions[row.row_number]?.enabled && !isUnchangedExisting(row)))).map((row) =>
                <li key={row.row_number}>Excel row {row.row_number}: {sourceByNumber.get(row.row_number)?.original_asset_code || "(missing Asset ID)"} — {exclusionReasons(row, decisions[row.row_number]).join("; ")}{" "}
                  <StatusBadge status="Excluded" />{" "}
                  <button type="button" className="plant-btn plant-btn-link" disabled={locked} onClick={() => reviewRow(row.row_number)}>Review record</button></li>)}</ul>
            </details>}
            <p>Selected changes and any new names will be saved together and recorded in import history. No user access assignments or notification settings will be changed.</p>
            <p>Counts are based on this preview. The system checks again before saving.</p>
            {uniqueProposed.some((item) => item.kind === "regions") && <p>New divisions do not automatically receive notification administrators; assign them separately if alerts are required.</p>}
          </section>
          <div className="plant-import-footer"><button type="button" className="plant-btn plant-btn-secondary" disabled={busy} onClick={() => setStage(4)}>Back to machinery</button>
            <button type="button" className="plant-btn plant-btn-primary" disabled={busy || (!pending && (unresolvedGroups.length > 0 || selected.some((row) => issueNumbers.has(row.row_number))))} onClick={confirmImport}>{pending ? "Retry same confirmation" : selected.length ? `Confirm review (${selected.length} selected)` : mappingsToSave.length ? "Save mappings" : "Complete review"}</button></div></>}
          {stage === 4 && <><h5 className="plant-import-issues-heading">Outstanding actions</h5>
          <PlantDuplicateResolution groups={groups} resolutions={groupResolutions} disabled={locked} rawRows={rawRows} suppliers={suppliers} plantTypes={plantTypes}
            onApply={applyDuplicateDecision}
            onUndo={(group) => setDuplicateDecisions((previous) => ({ ...previous, [group.key]: { action: "defer" } }))} />
          <details className="plant-issue-group">
            <summary>Automatically converted numeric identifiers ({convertedIdentifiers.length}) <StatusBadge status="Accepted" /></summary>
            <p>These values were converted to text as shown. Excel may already have removed leading zeros or formatting; check the original if needed.</p>
            <ul>{convertedIdentifiers.map((item) => <li key={`${item.row_number}-${item.field}`}>Excel row {item.row_number}: {item.field === "asset_code" ? "Asset ID" : "Machine identifier"} <code>{item.value}</code></li>)}</ul>
          </details>
          <details className="plant-issue-group" open={issues.missing.length > 0}>
            <summary>Missing Asset IDs ({issues.missing.length}) <StatusBadge status={issues.missing.length ? "Error" : "Ready"} /></summary>
            {issues.missing.map((row) => <MissingAssetId key={row.row_number} row={row} source={sourceByNumber.get(row.row_number)} disabled={locked}
              onSave={(value) => setAssetId(row.row_number, value)}
              onExclude={() => setDecision(row.row_number, { enabled: false, excluded: true })} />)}
            {!issues.missing.length && <p>None outstanding.</p>}
          </details>
          {[["numeric", "Identifiers needing correction"], ["other", "Other validation issues"]].map(([kind, label]) =>
            <details className="plant-issue-group" key={kind}>
              <summary>{label} ({issues[kind].length}) <StatusBadge status={issues[kind].length ? (kind === "duplicates" ? "Requires review" : "Error") : "Ready"} /></summary>
              {issues[kind].length ? <ul>{issues[kind].map((row) => <li key={row.row_number}>
                Excel row {row.row_number}: {sourceByNumber.get(row.row_number)?.original_asset_code || "(missing Asset ID)"} — {[...row.errors, ...row.warnings].join("; ") || "Check the possible match."}{" "}
                <button type="button" className="plant-btn plant-btn-link" onClick={() => reviewRow(row.row_number)}>Review record</button>
              </li>)}</ul> : <p>None outstanding.</p>}
            </details>)}
          <h5 className="plant-import-issues-heading">Machinery records</h5>
          <div className="plant-import-filters">
            <label>Search machinery<input type="search" placeholder="Search records" value={machineSearch} onChange={(event) => { setMachineSearch(event.target.value); setMachinePage(0); }} /></label>
            <label>Machinery status<select value={machineStatus} onChange={(event) => { setMachineStatus(event.target.value); setMachinePage(0); }}>
              <option value="all">All statuses</option>{["Ready", "Requires review", "Error", "Skipped"].map((status) => <option key={status}>{status}</option>)}
            </select></label>
            <label>View<select value={machineView} onChange={(event) => { setMachineView(event.target.value); setMachinePage(0); }}>
              <option value="attention">Decisions required</option><option value="all">All machinery</option>
              <option value="ready">Ready to import</option><option value="new">New machinery</option>
              <option value="updated">Existing machinery</option><option value="excluded">Excluded machinery</option>
            </select></label>
          </div>
          {filteredMachinery.slice(currentMachinePage * machinePageSize, (currentMachinePage + 1) * machinePageSize).map((row) => {
            const decision = decisions[row.row_number];
            const existing = row.existing_asset;
            const source = rows.find((item) => item.row_number === row.row_number);
            const matches = row.potential_matches;
            const newDivisions = existing ? row.division_names.filter((name) => !existing.division_names.includes(name)) : [];
            const primary = primaryIdentifier(row).value ? primaryIdentifier(row).field : primaryIdentifier(existing || {}).field;
            const identifierFields = ["machine_identifier", "serial_number", "machine_reg"];
            const mainFields = fields.filter(([name]) => !identifierFields.includes(name) || name === primary);
            const additionalFields = fields.filter(([name]) => identifierFields.includes(name) && name !== primary);
            function fieldRow([name, label]) {
              const field = decision.fields[name];
              const oldValue = existing[name] ?? "";
              const uploaded = row[name] ?? "";
              const spelling = name === "description" && oneEditApart(normalized(oldValue), normalized(uploaded));
              const shownLabel = name === primary ? `Machine Reg / Serial Number${name === "machine_reg" ? " (registration)" : name === "serial_number" ? " (serial number)" : ""}` : label;
              return <tr key={name}>
                <th scope="row" style={{ textAlign: "left", padding: 6 }}>{shownLabel}</th>
                <td style={{ padding: 6 }}>{oldValue || "(blank)"}</td><td style={{ padding: 6 }}>{uploaded || "(blank)"}{oldValue !== uploaded ? spelling ? " — possible spelling difference" : " — different" : ""}</td>
                <td style={{ padding: 6 }}>
                  <select aria-label={`${shownLabel} decision for row ${row.row_number}`} value={field.action} disabled={!decision.enabled || locked} onChange={(event) => setField(row.row_number, name, { action: event.target.value })}>
                    <option value="retain">Retain existing</option><option value="accept" disabled={!!oldValue && !uploaded}>Accept uploaded</option><option value="edit">Edit value</option><option value="disregard">Disregard uploaded</option>
                  </select>
                  {field.action === "edit" && <input aria-label={`Edited ${shownLabel} for row ${row.row_number}`} list={name === "supplier" ? "plant-suppliers" : name === "plant_type" ? "plant-types" : undefined} value={field.value} disabled={!decision.enabled || locked} maxLength={name === "description" ? 500 : 200} onChange={(event) => setField(row.row_number, name, { value: event.target.value })} />}
                </td>
              </tr>;
            }
            return (
              <details key={row.row_number} id={`plant-review-row-${row.row_number}`} className="plant-machinery-row" open={expandedRow === row.row_number}
                onToggle={(event) => {
                  if (event.currentTarget.open) setExpandedRow(row.row_number);
                  else setExpandedRow((current) => current === row.row_number ? null : current);
                }}>
                <summary><strong>Excel row {row.row_number}: {row.asset_code || "(missing Asset ID)"}</strong>
                  <StatusBadge status={machineryStatus(row, decision, reviewedConflicts[row.row_number])} /></summary>
                <dl className="plant-machinery-details">
                  {[["Asset ID", row.asset_code], ["Plant description", row.description],
                    ["Machine Reg / Serial Number", primaryIdentifier(row).value], ["Supplier", row.supplier], ["Plant type", row.plant_type],
                    ["Division(s)", row.division_names.join(", ")],
                    ["Proposed action", decision.excluded ? "Excluded" : row.existing ? (decision.enabled ? "Update existing" : "Unchanged") : decision.enabled ? "Create new" : "Not selected"],
                    ["Reason for review", [...row.errors, ...row.warnings, ...(row.duplicate ? ["Duplicate Asset ID in workbook"] : [])].join("; ")]]
                    .map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>)}
                </dl>
                {hasDistinctIdentifiers(row) && <details><summary>Additional identifiers</summary>
                  {row.machine_reg && <p>Machine registration: {row.machine_reg}</p>}
                  {row.serial_number && <p>Serial number: {row.serial_number}</p>}
                  {row.machine_identifier && <p>Combined identifier: {row.machine_identifier}</p>}
                </details>}
                {hasInvalidEdit(row, decision) && <p className="plant-import-error">A populated field cannot be replaced with a blank value. Retain it or enter a replacement.</p>}
                {excluded(row) && source && <ReviewInputErrors key={row.row_number} source={source} disabled={locked} onReview={(values) => reviewInput(row.row_number, values)} />}
                {decision.excluded && <button type="button" className="plant-btn plant-btn-secondary" disabled={locked}
                  onClick={() => setDecision(row.row_number, { excluded: false })}>Undo exclusion</button>}
                {matches.length > 0 && <div>
                  <p>Possible matching machinery or spelling mistake. Check carefully before creating a new record or selecting one to compare. Changed rows will need reviewing again.</p>
                  {matches.map((asset) => <button key={asset.id} type="button" disabled={locked} style={{ ...buttonStyle, marginRight: 8, marginBottom: 6 }} onClick={() => compareCandidate(row.row_number, asset.asset_code)}>Compare with {asset.asset_code} — {asset.display_name}</button>)}
                </div>}
                {!groupByRow.has(row.row_number) && row.warnings.some((warning) => /^Potential duplicate (serial number|registration|machine identifier)/i.test(warning)) &&
                  <label><input type="checkbox" checked={!!reviewedConflicts[row.row_number]} disabled={locked}
                    onChange={(event) => setReviewedConflicts((previous) => ({ ...previous, [row.row_number]: event.target.checked }))} />
                    I reviewed the potential duplicate identifier.</label>}
                {!excluded(row) && <label><input type="checkbox" checked={decision.enabled} disabled={locked} onChange={(event) => setDecision(row.row_number, { enabled: event.target.checked, excluded: !event.target.checked })} /> {row.existing ? "Include this existing record in reconciliation" : "Create this new machinery"}</label>}
                {existing?.is_active && (
                  <div style={{ overflowX: "auto", marginTop: 10 }}>
                    <p>Existing Asset ID: <strong>{existing.asset_code}</strong>. It remains unchanged to protect historical relationships.</p>
                    <PlantAuditHistory assetId={existing.id} withAuthRetry={withAuthRetry} />
                    <table style={{ borderCollapse: "collapse", width: "100%" }}>
                      <thead><tr>{["Field", "Existing", "Uploaded", "Decision"].map((label) => <th key={label} style={{ textAlign: "left", padding: 6 }}>{label}</th>)}</tr></thead>
                      <tbody>{mainFields.map(fieldRow)}</tbody>
                    </table>
                    <details><summary>Additional identifiers</summary>
                      <table style={{ borderCollapse: "collapse", width: "100%" }}>
                        <thead><tr>{["Field", "Existing", "Uploaded", "Decision"].map((label) => <th key={label} style={{ textAlign: "left", padding: 6 }}>{label}</th>)}</tr></thead>
                        <tbody>{additionalFields.map(fieldRow)}</tbody>
                      </table>
                    </details>
                    <p>Existing divisions: {existing.division_names.join(", ") || "(none)"}<br />Uploaded divisions: {row.division_names.join(", ") || "(none)"}<br />Additional divisions: {newDivisions.join(", ") || "(none)"}</p>
                    <label><input type="checkbox" checked={decision.add_divisions} disabled={!decision.enabled || !newDivisions.length || locked} onChange={(event) => setDecision(row.row_number, { add_divisions: event.target.checked })} /> Add the additional divisions; retain all existing assignments</label>
                  </div>
                )}
              </details>
            );
          })}
          {filteredMachinery.length === 0 && <p className="plant-import-empty">No machinery matches these filters.</p>}
          <div className="plant-import-pagination"><label>Rows per page <select value={machinePageSize} onChange={(event) => { setMachinePageSize(Number(event.target.value)); setMachinePage(0); }}>
            {[10, 25, 50].map((size) => <option key={size} value={size}>{size}</option>)}</select></label>
            <span>Page {currentMachinePage + 1} of {machineryPageCount} · {filteredMachinery.length} records</span>
            <button type="button" className="plant-btn plant-btn-secondary" disabled={currentMachinePage === 0} onClick={() => setMachinePage(currentMachinePage - 1)}>Previous</button>
            <button type="button" className="plant-btn plant-btn-secondary" disabled={currentMachinePage + 1 >= machineryPageCount} onClick={() => setMachinePage(currentMachinePage + 1)}>Next</button>
          </div>
          <div className="plant-import-footer"><div><button type="button" className="plant-btn plant-btn-secondary" disabled={locked} onClick={() => setStage(3)}>Back to decisions</button>{" "}
            <button type="button" className="plant-btn plant-btn-secondary" disabled={busy || !preview.some(excluded)} onClick={downloadErrors}>Download errors</button></div>
            <button type="button" className="plant-btn plant-btn-primary" disabled={busy} onClick={() => {
              const invalid = preview.find((row) => hasInvalidEdit(row, decisions[row.row_number]));
              if (unresolvedGroups.length) {
                setMessage("Resolve or exclude every duplicate group before continuing.");
              } else if (issues.missing.length) {
                setMessage("Choose or enter an Asset ID, or exclude each missing record before continuing.");
              } else if (invalid) {
                setMessage("A populated field cannot be replaced with a blank value. Retain it or enter a replacement.");
                reviewRow(invalid.row_number);
              } else { setMessage(""); setStage(5); }
            }}>Continue to confirmation</button>
          </div></>}
        </div>
      )}
    </section>
  );
}
