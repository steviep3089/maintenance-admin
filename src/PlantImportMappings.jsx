import React, { useState } from "react";
import { supabase } from "./supabaseClient";
import { plantImportErrorMessage } from "./plantImportErrors";
import { findSavedMapping, reconcileKey } from "./plantImportMappings";

const labels = { regions: "Division", suppliers: "Supplier", plant_types: "Plant type" };

export default function PlantImportMappings({ profile, mappings, options, onChanged, disabled, standalone = false }) {
  const [kind, setKind] = useState("regions");
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [expectedMapping, setExpectedMapping] = useState(null);
  const [candidates, setCandidates] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  function currentMapping(category, incoming) {
    return mappings.find((item) => item.kind === category && item.source_key === reconcileKey(category, incoming)) ?? null;
  }
  async function save(category, incoming, destination, expected, formSave = false) {
    setBusy(true);
    setMessage("");
    try {
      const { error } = await supabase.rpc("manage_plant_import_mapping_checked", {
        p_profile: profile, p_kind: category, p_source: incoming, p_target: destination,
        p_expected_target: expected?.target_name ?? null, p_expected_updated_at: expected?.updated_at ?? null,
      });
      if (error) throw error;
      try {
        await onChanged();
        if (formSave) {
          setSource("");
          setTarget("");
          setExpectedMapping(null);
        }
        setMessage(destination === null ? "Mapping removed." : "1 mapping saved.");
      } catch {
        setMessage(`The mapping was ${destination === null ? "removed" : "saved"}, but the list could not be refreshed. Reload the page before making further changes.`);
      }
    } catch (error) {
      setMessage(error?.message === "Saved mapping changed; review it before saving"
        ? "This mapping changed since it was loaded. Reload the page and review it before saving."
        : plantImportErrorMessage(error, "save the mapping"));
    } finally { setBusy(false); }
  }
  async function loadHistory() {
    setBusy(true);
    setMessage("");
    try {
      const { data, error } = await supabase.from("plant_import_history")
        .select("reconciliation").order("occurred_at", { ascending: false }).limit(100);
      if (error) throw error;
      const found = [];
      for (const history of data) for (const category of Object.keys(labels)) {
        for (const entry of history.reconciliation?.[category] || []) {
          if (entry.action !== "link" || !entry.source || !entry.target_name ||
            reconcileKey(category, entry.source) === reconcileKey(category, entry.target_name)) continue;
          if (!found.some((item) => item.kind === category && item.source === entry.source && item.target === entry.target_name)) {
            found.push({ kind: category, source: entry.source, target: entry.target_name });
          }
        }
      }
      setCandidates(found);
    } catch (error) {
      setMessage(plantImportErrorMessage(error, "load previous decisions"));
    } finally { setBusy(false); }
  }
  const Container = standalone ? "section" : "details";
  return <Container className={`plant-issue-group${standalone ? " pm-mapping-management" : ""}`}>{standalone ? <h3>Manage import mappings</h3> : <summary>Manage import mappings ({mappings.length})</summary>}
    <p>Saved mappings apply to future imports. Existing exact catalogue names always take precedence.</p>
    <div className="plant-import-inline-fields">
      <label>Category<select value={kind} disabled={disabled || busy} onChange={(event) => { setKind(event.target.value); setTarget(""); setExpectedMapping(currentMapping(event.target.value, source)); }}>
        {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>Incoming name<input value={source} maxLength={200} disabled={disabled || busy} onChange={(event) => { setSource(event.target.value); setExpectedMapping(currentMapping(kind, event.target.value)); }} /></label>
      <label>Existing name<select value={target} disabled={disabled || busy} onChange={(event) => setTarget(event.target.value)}>
        <option value="">Select a name</option>{options[kind].filter((item) => item.is_active !== false).map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
      </select></label>
    </div>
    <button type="button" className="plant-btn plant-btn-primary" disabled={disabled || busy || !source.trim() || !target}
      onClick={() => save(kind, source, target, expectedMapping, true)}>Save mapping</button>
    <label>Search saved mappings <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search incoming or existing names" /></label>
    {Object.entries({ regions: "Regional mappings", suppliers: "Supplier mappings", plant_types: "Plant type mappings" }).map(([category, heading]) => {
      const entries = mappings.filter((item) => item.kind === category && `${item.source_name} ${item.target_name}`.toLowerCase().includes(search.trim().toLowerCase()));
      return <section key={category}><h4>{heading}</h4>
      {entries.length === 0 ? <p>No saved mappings match.</p> : <div className="plant-import-table-wrap"><table className="plant-import-table">
      <thead><tr><th>Incoming name</th><th>Existing name</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>{entries.map((item) => <tr key={`${item.kind}:${item.source_key}`}>
        <td data-label="Incoming name">{item.source_name}</td><td data-label="Existing name">{item.target_name}</td>
        <td data-label="Status">{findSavedMapping(item.kind, item.source_name, options[item.kind], mappings).status === "valid" ? "Available" : "Requires review"}</td>
        <td data-label="Actions"><button type="button" className="plant-btn plant-btn-link" disabled={disabled || busy}
          onClick={() => { setKind(item.kind); setSource(item.source_name); setTarget(item.target_name); setExpectedMapping(item); }}>Amend</button>{" "}
          <button type="button" className="plant-btn plant-btn-link" disabled={disabled || busy}
            onClick={() => save(item.kind, item.source_name, null, item)}>Remove</button></td>
      </tr>)}</tbody>
    </table></div>}</section>;
    })}
    <details open={standalone ? true : undefined}><summary>Previous import decisions awaiting approval</summary>
      <p>Previous decisions are not saved mappings until an administrator approves them.</p>
      <button type="button" className="plant-btn plant-btn-secondary" disabled={disabled || busy} onClick={loadHistory}>Load previous decisions</button>
      {candidates && <ul>{candidates.filter((item) => `${item.source} ${item.target}`.toLowerCase().includes(search.trim().toLowerCase())).map((item) => {
        const key = reconcileKey(item.kind, item.source);
        const existing = mappings.find((mapping) => mapping.kind === item.kind && mapping.source_key === key);
        const target = findSavedMapping(item.kind, item.source, options[item.kind], [{
          kind: item.kind, source_key: key, target_name: item.target,
        }]);
        const alreadySaved = existing && reconcileKey(item.kind, existing.target_name) === reconcileKey(item.kind, item.target);
        return <li key={`${item.kind}:${item.source}:${item.target}`}>
          {labels[item.kind]}: {item.source} → {item.target}{" "}
          {existing && !alreadySaved && <span>Currently saved: {existing.target_name}. </span>}
          {target.status !== "valid" && <span>Target requires review. </span>}
          {alreadySaved ? <span>Already saved. </span> : <button type="button" className="plant-btn plant-btn-link"
            disabled={disabled || busy || target.status !== "valid"}
            onClick={() => save(item.kind, item.source, target.target, existing ?? null)}>Approve and save</button>}{" "}
          <button type="button" className="plant-btn plant-btn-link" disabled={disabled || busy}
            onClick={() => { setKind(item.kind); setSource(item.source); setTarget(target.target || ""); setExpectedMapping(existing ?? null); }}>Edit</button>
        </li>;
      })}</ul>}
    </details>
    {message && <p role="status">{message}</p>}
  </Container>;
}
