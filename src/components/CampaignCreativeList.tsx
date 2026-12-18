import { FormEvent, useEffect, useState } from "react";
import { api, type CampaignCreative } from "../lib/api";
import { ClickIdUrlHint } from "./ClickIdUrlHint";
import { CopyButton, ErrorBox, Field } from "./ui";

const STATUS_LABEL = { active: "On", off: "Off", archived: "Archived" } as const;

function historyAction(action: string): string {
  if (action === "created") return "Created";
  if (action === "name") return "Name";
  if (action === "url") return "URL";
  return "On/off";
}

export function CampaignCreativeList({
  programId,
  canWrite,
  brandClickIdParam,
}: {
  programId: string;
  canWrite: boolean;
  /** Campaign brand's click-id query key, when set. */
  brandClickIdParam?: string | null;
}) {
  const [rows, setRows] = useState<CampaignCreative[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [destination, setDestination] = useState("");

  async function reload() {
    const next = await api.campaignCreatives(programId);
    setRows(next.creatives);
  }

  useEffect(() => {
    setRows(null);
    setError("");
    reload().catch((err) => setError(err instanceof Error ? err.message : "Could not load creatives"));
  }, [programId]);

  function onCreate(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    api
      .createCampaignCreative(programId, { name: name.trim(), destination_url: destination.trim() })
      .then(() => reload())
      .then(() => {
        setName("");
        setDestination("");
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Could not add the creative"))
      .finally(() => setBusy(false));
  }

  return (
    <div className="card min-w-0 p-5">
      <h2 className="font-semibold">Creatives</h2>
      <p className="mt-1 text-sm text-[var(--velo-muted)]">
        Each creative is a landing URL with its own tracking link. Paste that link into Adcash or
        PropellerAds. <span className="mono">{"{clickid}"}</span> in the URL is filled the same way as
        the campaign destination. Turning one off keeps the clicks and sends later traffic to the
        campaign destination.
      </p>
      <ErrorBox message={error} />
      {canWrite && (
        <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={onCreate}>
          <Field
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Brand X - landing A"
            maxLength={120}
            required
          />
          <div className="sm:col-span-2 min-w-0">
            <Field
              label="Destination URL"
              value={destination}
              onChange={(e) => setDestination(e.target.value)}
              placeholder="https://brand.example/landing?cid={clickid}"
              autoCapitalize="none"
              spellCheck={false}
              required
            />
            <ClickIdUrlHint url={destination} brandClickIdParam={brandClickIdParam} />
          </div>
          <div className="sm:col-span-2">
            <button className="btn btn-primary" disabled={busy} type="submit">
              {busy ? "Adding…" : "Add creative"}
            </button>
          </div>
        </form>
      )}
      <div className="mt-4 space-y-3">
        {rows === null && !error && <p className="text-sm text-[var(--velo-muted)]">Loading creatives…</p>}
        {rows?.length === 0 && (
          <p className="text-sm text-[var(--velo-muted)]">No creatives yet. Add the landing URL the brand sent.</p>
        )}
        {rows?.map((row) => (
          <CreativeRow
            key={row.id}
            programId={programId}
            creative={row}
            canWrite={canWrite}
            brandClickIdParam={brandClickIdParam}
            onChange={reload}
            onError={setError}
          />
        ))}
      </div>
    </div>
  );
}

function CreativeRow({
  programId,
  creative,
  canWrite,
  brandClickIdParam,
  onChange,
  onError,
}: {
  programId: string;
  creative: CampaignCreative;
  canWrite: boolean;
  brandClickIdParam?: string | null;
  onChange: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [name, setName] = useState(creative.name);
  const [destination, setDestination] = useState(creative.destination_url);
  const [busy, setBusy] = useState(false);
  const dirty = name.trim() !== creative.name || destination.trim() !== creative.destination_url;
  const pill = creative.status === "active" ? "is-active" : creative.status === "off" ? "is-paused" : "is-archived";

  useEffect(() => {
    setName(creative.name);
    setDestination(creative.destination_url);
  }, [creative.name, creative.destination_url]);

  function run(action: () => Promise<unknown>) {
    setBusy(true);
    onError("");
    action()
      .then(() => onChange())
      .catch((err) => onError(err instanceof Error ? err.message : "Could not update the creative"))
      .finally(() => setBusy(false));
  }

  function onSave(event: FormEvent) {
    event.preventDefault();
    run(() =>
      api.updateCampaignCreative(programId, creative.id, {
        name: name.trim(),
        destination_url: destination.trim(),
      }),
    );
  }

  function onToggle() {
    const status = creative.status === "active" ? "off" : "active";
    const patch: { status: CampaignCreative["status"]; name?: string; destination_url?: string } = { status };
    if (name.trim() !== creative.name) patch.name = name.trim();
    if (destination.trim() !== creative.destination_url) patch.destination_url = destination.trim();
    run(() => api.updateCampaignCreative(programId, creative.id, patch));
  }

  function onRemove() {
    const ok = window.confirm(
      "Archive this creative? It stays in the list with its history. Later clicks on this link follow the campaign paths and destination, and still record this id.",
    );
    if (!ok) return;
    run(() => api.deleteCampaignCreative(programId, creative.id));
  }

  return (
    <article className="min-w-0 rounded-md border border-[var(--velo-border)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{creative.name}</h3>
        <span className={`status-pill ${pill}`}>{STATUS_LABEL[creative.status]}</span>
      </div>
      <p className="mono mt-1 text-xs text-[var(--velo-muted)]">cr={creative.id}</p>
      {canWrite ? (
        <form className="mt-3 grid gap-3" onSubmit={onSave}>
          <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} required />
          <div>
            <Field
              label="Destination URL"
              value={destination}
              onChange={(e) => setDestination(e.target.value)}
              autoCapitalize="none"
              spellCheck={false}
              required
            />
            <ClickIdUrlHint url={destination} brandClickIdParam={brandClickIdParam} />
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-primary" disabled={busy || !dirty} type="submit">
              Save
            </button>
            <button className="btn btn-secondary" disabled={busy} onClick={onToggle} type="button">
              {creative.status === "active" ? "Turn off" : "Turn on"}
            </button>
            {creative.status !== "archived" && (
              <button className="btn btn-secondary" disabled={busy} onClick={onRemove} type="button">
                Archive
              </button>
            )}
          </div>
        </form>
      ) : (
        <p className="mono mt-3 break-all text-sm">{creative.destination_url}</p>
      )}
      {creative.tracking_url && (
        <div className="mt-3 flex items-start gap-2">
          <p className="mono min-w-0 flex-1 break-all text-xs">{creative.tracking_url}</p>
          <CopyButton text={creative.tracking_url} label={`${creative.name} tracking link`} />
        </div>
      )}
      <details className="creative-history mt-3">
        <summary>History ({creative.history?.length ?? 0})</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>When</th>
                <th>Change</th>
                <th>Name</th>
                <th>URL</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {(creative.history ?? []).map((entry) => (
                <tr key={entry.id}>
                  <td className="whitespace-nowrap">{new Date(entry.created_at).toLocaleString()}</td>
                  <td>{historyAction(entry.action)}</td>
                  <td>{entry.name}</td>
                  <td className="mono max-w-xs break-all text-xs">{entry.destination_url}</td>
                  <td>{entry.status === "active" ? "On" : entry.status === "off" ? "Off" : "Archived"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </article>
  );
}
