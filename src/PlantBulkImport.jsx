import React, { useRef, useState } from "react";
import { supabase } from "./supabaseClient";
import { downloadBlob, makeErrorReport, makePlantTemplate, makeReconciliationReport, makeReconciliationWorkbook, readPlantWorkbook, summarizeReconciliation } from "./plantImportWorkbook";

const buttonStyle = { padding: "9px 14px", borderRadius: 6, border: "1px solid #cbd5e1", cursor: "pointer" };
const pendingKey = "plant-import-pending-confirmation";
const fields = [["description", "Plant description"], ["serial_number", "Serial number"], ["machine_reg", "Machine registration"]];
const excluded = (row) => row.duplicate || row.errors.length > 0 || (row.existing && !row.existing_asset?.is_active);
const normalized = (value) => String(value || "").trim().toLowerCase();

function oneEditApart(left, right) {
  if (!left || !right || left === right || left.length > 64 || right.length > 64 || Math.abs(left.length - right.length) > 1) return false;
  let a = 0, b = 0, differences = 0;
  while (a < left.length && b < right.length) {
    if (left[a] === right[b]) { a++; b++; continue; }
    if (++differences > 1) return false;
    if (left.length >= right.length) a++;
    if (right.length >= left.length) b++;
  }
  return differences + Number(a < left.length || b < right.length) <= 1;
}

function initialDecision(row) {
  return {
    enabled: !excluded(row) && !row.existing && row.potential_matches.length === 0,
    add_divisions: false,
    fields: Object.fromEntries(fields.map(([name]) => [name, { action: "retain", value: "" }])),
  };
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
    <button type="button" style={buttonStyle} onClick={() => downloadBlob(makeReconciliationReport(history.report),
      `plant-reconciliation-${history.reference}.csv`, "text/csv;charset=utf-8")}>Download CSV</button>{" "}
    <button type="button" style={buttonStyle} onClick={downloadExcel}>Download Excel</button>
    {errorMessage && <p role="status">{errorMessage}</p>}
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
        .select("reference, occurred_at, actor_id, report").order("occurred_at", { ascending: false })
        .order("reference", { ascending: false }).range(nextOffset, nextOffset + 19));
      if (error) throw error;
      if (!Array.isArray(data) || data.some((entry) => !Array.isArray(entry.report))) throw new Error("Invalid import history response.");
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

export default function PlantBulkImport({ onImported, withAuthRetry }) {
  const [file, setFile] = useState(null);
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
      if (typeof request.reference !== "string" || typeof request.actor !== "string" || !Array.isArray(request.rows)) throw new Error("Invalid saved confirmation");
      return request;
    } catch (error) {
      return { error: `Cannot recover the pending confirmation: ${error.message}. Check import history before clearing browser session data.` };
    }
  });
  const confirming = useRef(false);

  function reset() {
    setFile(null);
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

  async function preparePreview(parsed) {
    const { data, error } = await supabase.rpc("preview_plant_import", { p_rows: parsed });
    if (error) throw error;
    if (!Array.isArray(data) || data.length !== parsed.length || data.some((row) =>
      !Array.isArray(row.errors) || !Array.isArray(row.warnings) || !Array.isArray(row.division_names) || !Array.isArray(row.potential_matches)
    )) throw new Error("Invalid server preview response.");
    setRows(parsed);
    setPreview(data);
    setDecisions(Object.fromEntries(data.map((row) => [row.row_number, initialDecision(row)])));
  }

  async function previewImport() {
    setBusy(true);
    setMessage("");
    setRows([]);
    setPreview(null);
    setReport(null);
    try {
      if (!file) throw new Error("Choose a completed template first.");
      const parsed = (await readPlantWorkbook(file)).map((row) => ({ ...row, original_asset_code: row.asset_code }));
      await preparePreview(parsed);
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
    confirming.current = true;
    const sourceByNumber = new Map(rows.map((row) => [row.row_number, row]));
    const request = pending || {
      reference: crypto.randomUUID(),
      rows: preview.map((row) => {
        const decision = decisions[row.row_number];
        const included = !excluded(row) && decision?.enabled;
        return {
          ...sourceByNumber.get(row.row_number),
          action: included ? (row.existing ? "update" : "create") : "exclude",
          ...(row.existing && row.existing_asset?.is_active
            ? { expected: row.existing_asset, fields: decision.fields, add_divisions: decision.add_divisions } : {}),
        };
      }),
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
      const { data, error } = await supabase.rpc("confirm_plant_import", { p_reference: request.reference, p_rows: request.rows });
      if (error) throw error;
      if (!Array.isArray(data) || data.length !== request.rows.length) throw new Error("The server returned an unexpected reconciliation response.");
      setReport({ reference: request.reference, occurred_at: data[0].recorded_at, actor_id: data[0].actor_id, report: data });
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
  const locked = busy || !!pending;
  return (
    <section aria-labelledby="plant-import-heading" style={{ border: "1px solid #e5e7eb", borderRadius: 8, padding: 16, marginBottom: 20, backgroundColor: "#fff" }}>
      <h3 id="plant-import-heading" style={{ marginTop: 0 }}>Bulk Import Plant</h3>
      <p>Review new machinery and compare existing records before confirming. Existing Asset IDs and divisions are never removed by reconciliation.</p>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
        <button type="button" style={buttonStyle} onClick={downloadTemplate} disabled={locked}>Download Excel Template</button>
        <label>Upload Completed Template{" "}
          <input key={inputKey} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={locked}
            onChange={(event) => { setFile(event.target.files?.[0] || null); setPreview(null); setRows([]); setDecisions({}); setMessage(""); setReport(null); }} />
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
      {preview && (
        <div>
          <h4>Import Preview and Reconciliation</h4>
          <p>Total: {preview.length} | New: {preview.filter((row) => !row.existing && !excluded(row)).length} | Existing: {preview.filter((row) => row.existing).length} | Duplicate: {preview.filter((row) => row.duplicate).length} | Errors: {preview.filter((row) => row.errors.length).length} | Selected: {selected.length}</p>
          <p>Counts may overlap. Existing records default to excluded and every field defaults to retain. Blank accepted or edited optional values clear those fields. Descriptions left blank use the Asset ID.</p>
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
                              <option value="retain">Retain existing</option><option value="accept">Accept uploaded</option><option value="edit">Edit value</option><option value="disregard">Disregard uploaded</option>
                            </select>
                            {field.action === "edit" && <input aria-label={`Edited ${label} for row ${row.row_number}`} value={field.value} disabled={!decision.enabled || locked} maxLength={name === "description" ? 500 : 200} onChange={(event) => setField(row.row_number, name, { value: event.target.value })} />}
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
                  {" | "}Machine registration: {row.machine_reg || "(blank)"}{" | "}Proposed divisions: {row.division_names.join(", ") || "(none)"}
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
      <PlantImportHistory withAuthRetry={withAuthRetry} />
    </section>
  );
}
