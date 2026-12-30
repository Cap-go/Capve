import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, type CampaignCreative, type Program } from "../lib/api";
import { Field } from "./ui";

type Props = {
  open: boolean;
  source: Program;
  busy: boolean;
  onClose: () => void;
  onConfirm: (data: {
    name: string;
    destination_url: string | null;
    creative_names: Array<{ id: string; name: string }>;
  }) => void;
};

export function CloneCampaignDialog({ open, source, busy, onClose, onConfirm }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(source.name);
  const [destination, setDestination] = useState(source.destination_url ?? "");
  const [creatives, setCreatives] = useState<CampaignCreative[] | null>(null);
  const [creativeNames, setCreativeNames] = useState<Record<string, string>>({});
  const [loadError, setLoadError] = useState("");

  const trimmedName = name.trim();
  const sameAsSource =
    Boolean(trimmedName) && trimmedName.toLowerCase() === source.name.trim().toLowerCase();
  const canClone = Boolean(trimmedName) && !sameAsSource && !busy;

  useEffect(() => {
    const element = dialogRef.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setName(source.name.replace(/\s*\(copy\)\s*$/i, "").trim() || source.name);
    setDestination(source.destination_url ?? "");
    setCreatives(null);
    setCreativeNames({});
    setLoadError("");
    let cancelled = false;
    api
      .campaignCreatives(source.id)
      .then(({ creatives: rows }) => {
        if (cancelled) return;
        setCreatives(rows);
        setCreativeNames(Object.fromEntries(rows.map((row) => [row.id, row.name])));
      })
      .catch((err) => {
        if (cancelled) return;
        setCreatives([]);
        setLoadError(err instanceof Error ? err.message : "Could not load creatives");
      });
    return () => {
      cancelled = true;
    };
  }, [open, source.id, source.name, source.destination_url]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!canClone) return;
    onConfirm({
      name: trimmedName,
      destination_url: destination.trim() || null,
      creative_names: (creatives ?? []).map((creative) => ({
        id: creative.id,
        name: creativeNames[creative.id]?.trim() || creative.name,
      })),
    });
  }

  return (
    <dialog
      ref={dialogRef}
      className="offer-drawer clone-campaign-dialog"
      aria-labelledby="clone-campaign-title"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form className="clone-campaign-form" onSubmit={submit}>
        <div className="offer-drawer-head">
          <div>
            <h2 id="clone-campaign-title">Clone campaign</h2>
            <p>
              New tracking key is built from the name below. Review the copied destination and
              creatives before you paste the link into an advertising platform.
            </p>
          </div>
          <button className="btn btn-ghost" type="button" onClick={onClose} aria-label="Close">
            Close
          </button>
        </div>
        <div className="offer-drawer-scroll">
          <Field
            label="New campaign name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
          {sameAsSource ? (
            <p className="hint">Choose a different name so the tracking key is not identical.</p>
          ) : null}
          <Field
            label="Default destination URL"
            type="url"
            placeholder="https://"
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
          />
          <p className="hint">
            Copied from the source. Wrong-brand traffic hits this URL when a click has no creative.
          </p>
          <div className="clone-creatives">
            <h3>Creatives to copy</h3>
            {loadError ? <p className="hint">{loadError}</p> : null}
            {creatives === null ? (
              <p className="hint">Loading creatives…</p>
            ) : creatives.length === 0 ? (
              <p className="hint">This campaign has no creatives to copy.</p>
            ) : (
              <ul>
                {creatives.map((creative, index) => (
                  <li key={creative.id}>
                    <Field
                      label={
                        creative.status === "archived"
                          ? `Creative ${index + 1} (archived)`
                          : `Creative ${index + 1}`
                      }
                      value={creativeNames[creative.id] ?? creative.name}
                      onChange={(e) =>
                        setCreativeNames((prev) => ({
                          ...prev,
                          [creative.id]: e.target.value,
                        }))
                      }
                    />
                    <p className="mono clone-creative-url">{creative.destination_url}</p>
                  </li>
                ))}
              </ul>
            )}
            <p className="hint">
              Names are copied as-is. Rename them here when the copy is for a different geo or OS.
            </p>
          </div>
        </div>
        <div className="clone-campaign-actions">
          <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" type="submit" disabled={!canClone}>
            {busy ? "Cloning…" : "Clone"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
