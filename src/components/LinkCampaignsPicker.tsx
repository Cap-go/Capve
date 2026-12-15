import { useMemo, useState } from "react";
import type { Brand, Offer, Program, TrafficSource } from "../lib/api";
import { brandIdForCampaign } from "../lib/offer-deals";

/**
 * Searchable multi-select for linking campaigns to a brand (and optionally an offer).
 * Campaigns already on another brand are marked but still selectable (relink).
 */
export function LinkCampaignsPicker({
  brandId,
  brandName,
  brands,
  programs,
  offers,
  brandOffers,
  sources,
  busy,
  onCancel,
  onLink,
}: {
  brandId: string;
  brandName: string;
  brands: Brand[];
  programs: Program[];
  offers: Offer[];
  brandOffers: Offer[];
  sources: TrafficSource[];
  busy: boolean;
  onCancel: () => void;
  onLink: (programIds: string[], offerId: string | null) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [offerId, setOfferId] = useState(() => (brandOffers.length === 1 ? brandOffers[0]!.id : ""));
  const [error, setError] = useState("");

  const sourceName = useMemo(
    () => new Map(sources.map((source) => [source.id, source.name])),
    [sources],
  );
  const brandNames = useMemo(() => new Map(brands.map((brand) => [brand.id, brand.name])), [brands]);

  const alreadyLinked = useMemo(
    () => new Set(programs.filter((program) => program.brand_id === brandId).map((program) => program.id)),
    [programs, brandId],
  );

  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    return programs
      .filter((program) => program.status !== "archived")
      .filter((program) => !alreadyLinked.has(program.id))
      .filter((program) => {
        if (!term) return true;
        const source = program.traffic_source_id ? sourceName.get(program.traffic_source_id) ?? "" : "";
        return `${program.name} ${source} ${program.campaign_key ?? ""}`.toLowerCase().includes(term);
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }, [programs, alreadyLinked, query, sourceName]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function submit() {
    if (selected.size === 0) {
      setError("Pick at least one campaign");
      return;
    }
    if (brandOffers.length > 1 && !offerId) {
      setError("Pick which offer these campaigns should use for the deal");
      return;
    }
    setError("");
    const chosenOffer =
      brandOffers.length === 0 ? null : brandOffers.length === 1 ? brandOffers[0]!.id : offerId || null;
    await onLink([...selected], chosenOffer);
  }

  return (
    <div className="link-campaigns-picker">
      <p className="hint">
        Link campaigns to {brandName} for the list. Deal revenue still needs an offer of this brand. A manual link
        is never overwritten by auto-link.
      </p>
      {brandOffers.length === 1 && (
        <p className="hint">
          Using offer “{brandOffers[0]!.name}” so this brand’s deal can price conversions.
        </p>
      )}
      {brandOffers.length > 1 && (
        <label className="block space-y-2">
          <span className="text-sm font-medium text-[var(--velo-muted)]">Offer for deal revenue</span>
          <select
            className="input"
            value={offerId}
            onChange={(event) => setOfferId(event.target.value)}
            aria-label="Offer for deal revenue"
            required
          >
            <option value="">Select an offer…</option>
            {brandOffers.map((offer) => (
              <option key={offer.id} value={offer.id}>
                {offer.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {brandOffers.length === 0 && (
        <p className="hint">
          This brand has no offer yet. Campaigns will show the brand on the list only; add an offer later and link
          again (or set the offer on the campaign) before deal revenue applies.
        </p>
      )}
      <input
        className="input"
        type="search"
        aria-label="Search campaigns"
        placeholder="Search campaigns"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        autoFocus
      />
      <div className="link-campaigns-list" role="group" aria-label="Campaigns">
        {rows.length === 0 ? (
          <p className="hint">No campaigns to link.</p>
        ) : (
          rows.map((program) => {
            const otherBrandId = brandIdForCampaign(program, offers);
            const otherBrand =
              otherBrandId && otherBrandId !== brandId
                ? brandNames.get(otherBrandId) ?? program.brand_name ?? "another brand"
                : null;
            const source =
              (program.traffic_source_id && sourceName.get(program.traffic_source_id)) || "No source";
            return (
              <label key={program.id} className="link-campaigns-row">
                <input
                  type="checkbox"
                  checked={selected.has(program.id)}
                  onChange={() => toggle(program.id)}
                />
                <span>
                  <strong>{program.name}</strong>
                  <small>
                    {source}
                    {otherBrand ? ` · linked to ${otherBrand}` : ""}
                  </small>
                </span>
              </label>
            );
          })
        )}
      </div>
      {error ? (
        <p className="brand-picker-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="brand-picker-new-actions">
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" disabled={busy || selected.size === 0} onClick={() => void submit()}>
          {busy ? "Linking…" : selected.size === 0 ? "Link campaigns" : `Link ${selected.size}`}
        </button>
      </div>
    </div>
  );
}
