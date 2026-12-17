import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { campaignHref } from "../lib/campaign-route";
import {
  api,
  formatMoney,
  type AffiliateNetwork,
  type Brand,
  type Deal,
  type Offer,
  type Program,
  type TrafficSource,
} from "../lib/api";
import {
  calendarDay,
  campaignNeedsOfferForDeal,
  campaignsForBrand,
  centsToAmount,
  dealPeriod,
  eventLabel,
  findBrandByName,
  formatDealPayout,
  hasOpenDeal,
  openDeal,
  openHybridDeal,
  parseDealAmount,
  parseRevsharePercent,
  summarizeNames,
  type DealKind,
} from "../lib/offer-deals";
import { BrandClickIdParamHelp } from "./ClickIdUrlHint";
import { Icon } from "./Icon";
import { LinkCampaignsPicker } from "./LinkCampaignsPicker";
import { ErrorBox, Field, SelectField, confirmDelete } from "./ui";

const EVENTS = [
  { value: "ftd", label: "FTD" },
  { value: "registration", label: "Registration" },
  { value: "revshare", label: "Revenue Share (RS %)" },
  { value: "ftd_revshare", label: "FTD + RS %" },
] as const;

const CURRENCIES = [
  { value: "USD", label: "USD" },
  { value: "EUR", label: "EUR" },
];

type DealCurrency = "USD" | "EUR";

type DealValues = {
  brandName: string;
  clickIdParam: string;
  kind: DealKind;
  amount: string;
  revsharePercent: string;
  currency: DealCurrency;
  effectiveFrom: string;
  note: string;
};

type OfferDraft = {
  name: string;
  url: string;
  networkId: string;
  brandId: string;
  payout: string;
};

const EMPTY_OFFER: OfferDraft = { name: "", url: "", networkId: "", brandId: "", payout: "0.00" };

function message(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function amountCents(value: string): number {
  return Math.max(0, Math.round(Number(value) * 100) || 0);
}

/**
 * Offers page: one row per brand and its current deal.
 * New terms, offer URLs and history stay in one panel instead of stacked forms.
 */
export function OffersPanel({ canWrite = true }: { canWrite?: boolean }) {
  const [loadError, setLoadError] = useState("");
  const [formError, setFormError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [brands, setBrands] = useState<Brand[]>([]);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [networks, setNetworks] = useState<AffiliateNetwork[]>([]);
  const [programs, setPrograms] = useState<Program[]>([]);
  const [sources, setSources] = useState<TrafficSource[]>([]);
  const [timezone, setTimezone] = useState("UTC");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [dealFormKey, setDealFormKey] = useState(0);
  const [openBrandId, setOpenBrandId] = useState<string | null>(null);
  const [promptOffer, setPromptOffer] = useState(false);
  const [notice, setNotice] = useState("");
  const [unlinkedOpen, setUnlinkedOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  async function reload() {
    const [brandRes, offerRes, networkRes, programRes, sourceRes] = await Promise.all([
      api.brands(),
      api.offers(),
      api.networks(),
      api.programs(),
      api.trafficSources(),
    ]);
    setBrands(brandRes.brands);
    setTimezone(brandRes.timezone || "UTC");
    setOffers(offerRes.offers);
    setNetworks(networkRes.networks);
    setPrograms(programRes.programs);
    setSources(sourceRes.traffic_sources);
    setOpenBrandId((current) =>
      current && brandRes.brands.some((brand) => brand.id === current) ? current : null,
    );
  }

  useEffect(() => {
    let cancelled = false;
    reload()
      .catch((err) => {
        if (!cancelled) setLoadError(message(err, "Failed to load deals"));
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const openBrand = brands.find((brand) => brand.id === openBrandId) ?? null;

  useEffect(() => {
    const element = dialogRef.current;
    if (!element) return;
    if (openBrand && !element.open) element.showModal();
    if (!openBrand && element.open) element.close();
  }, [openBrand]);

  function closeBrand() {
    setOpenBrandId(null);
    setPromptOffer(false);
  }

  function selectBrand(id: string) {
    setCreating(false);
    setNotice("");
    if (id !== openBrandId) setPromptOffer(false);
    setOpenBrandId(id);
  }

  function toggleCreate() {
    setFormError("");
    setNotice("");
    if (creating) {
      setCreating(false);
      return;
    }
    closeBrand();
    setDealFormKey((key) => key + 1);
    setCreating(true);
  }

  async function saveNewDeal(values: DealValues) {
    const payload = dealPayload(values);
    if ("error" in payload) {
      setFormError(payload.error);
      return;
    }
    const name = values.brandName.trim();
    if (!name) {
      setFormError("Brand name required");
      return;
    }
    setBusy(true);
    setFormError("");
    try {
      const existing = findBrandByName(brands, name);
      let brandId = existing?.id ?? "";
      let created = false;
      if (!brandId) {
        const { brand } = await api.createBrand(name, values.clickIdParam.trim() || null);
        brandId = brand.id;
        created = true;
      }
      try {
        await api.changeBrandDeal(brandId, {
          ...payload,
          effective_from: values.effectiveFrom,
          note: values.note.trim() || undefined,
        });
      } catch (err) {
        await reload().catch(() => undefined);
        const detail = message(err, "Could not save the deal");
        setFormError(created ? `${detail} The brand was created. Open it to set the deal.` : detail);
        if (created) setOpenBrandId(brandId);
        return;
      }
      await reload();
      setCreating(false);
      setDealFormKey((key) => key + 1);
      setOpenBrandId(null);
      setPromptOffer(false);
      setNotice(`Saved ${name}.`);
    } catch (err) {
      setFormError(message(err, "Could not save the deal"));
    } finally {
      setBusy(false);
    }
  }

  const term = query.trim().toLowerCase();
  const visible = useMemo(() => {
    return brands.filter((brand) => {
      if (!term) return true;
      const linked = offers.filter((offer) => offer.brand_id === brand.id);
      const campaigns = campaignsForBrand(brand.id, programs, offers);
      return [brand.name, ...linked.map((offer) => offer.name), ...campaigns.map((program) => program.name)].some(
        (value) => value.toLowerCase().includes(term),
      );
    });
  }, [brands, offers, programs, term]);

  const unlinked = offers.filter((offer) => !offer.brand_id);
  const unlinkedVisible = unlinked.filter(
    (offer) => !term || offer.name.toLowerCase().includes(term) || offer.url.toLowerCase().includes(term),
  );
  const showUnlinked = unlinkedOpen || (term !== "" && unlinkedVisible.length > 0 && visible.length === 0);
  const showCreate = canWrite && loaded && !loadError && (creating || brands.length === 0);

  return (
    <section className="card campaign-index">
      <div className="campaign-index-toolbar">
        <div className="campaign-index-filters">
          <p>
            {loaded
              ? brands.length === 0
                ? "No deals yet"
                : `Showing ${visible.length} of ${brands.length}`
              : "Loading deals…"}
          </p>
        </div>
        <div className="campaign-index-filters">
          <input
            type="search"
            aria-label="Search deals"
            placeholder="Search brands"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {canWrite && brands.length > 0 && (
            <button className={creating ? "btn btn-secondary" : "btn btn-primary"} type="button" onClick={toggleCreate}>
              {creating ? "Cancel" : "New deal"}
            </button>
          )}
        </div>
      </div>
      {loadError ? <p className="campaign-refresh-error" role="alert">{loadError}</p> : null}
      {notice ? <p className="offer-save-notice" role="status">{notice}</p> : null}
      {showCreate && (
        <DealForm
          key={dealFormKey}
          askBrand
          intro
          timezone={timezone}
          brands={brands}
          submitLabel="Save deal"
          busy={busy}
          error={formError}
          onSubmit={saveNewDeal}
        />
      )}
      <div className="table-wrap">
        <table className="table campaign-index-table offer-index-table">
          <thead>
            <tr>
              <th>Brand</th>
              <th title="Current FTD, registration, and revenue-share terms. Currencies are never added together.">Deal</th>
              <th title="Offer URLs that use this deal">Offers</th>
              <th title="Active campaigns that send traffic to this brand. CPA fills a missing or zero payout; RS % applies to the postback amount.">
                Campaigns
              </th>
            </tr>
          </thead>
          <tbody>
            {!loaded && (
              <tr>
                <td colSpan={4}>Loading deals…</td>
              </tr>
            )}
            {loaded && visible.length === 0 && (
              <tr>
                <td colSpan={4}>
                  {brands.length === 0 ? "No deals yet." : "No brands match this search."}
                </td>
              </tr>
            )}
            {visible.map((brand) => {
              const linked = offers.filter((offer) => offer.brand_id === brand.id);
              const campaigns = campaignsForBrand(brand.id, programs, offers);
              const active = campaigns.filter((program) => program.status === "active");
              const paused = campaigns.length - active.length;
              return (
                <tr
                  key={brand.id}
                  className={openBrandId === brand.id ? "is-selected" : undefined}
                  onClick={() => selectBrand(brand.id)}
                >
                  <td>
                    <button className="offer-brand-btn" type="button" onClick={() => selectBrand(brand.id)}>
                      {brand.name}
                    </button>
                  </td>
                  <td>
                    <DealSummary deals={brand.deals} warn={active.length > 0} />
                  </td>
                  <td title={linked.map((offer) => offer.name).join(", ")}>
                    {linked.length === 0 ? (
                      <span className="text-[var(--velo-muted)]">—</span>
                    ) : (
                      <>
                        {linked.length === 1 ? linked[0].name : `${linked.length} offers`}
                        {linked.length > 1 && <small>{summarizeNames(linked.map((offer) => offer.name))}</small>}
                      </>
                    )}
                  </td>
                  <td title={active.map((program) => program.name).join(", ")}>
                    {active.length === 0 ? (
                      <span className="text-[var(--velo-muted)]">{paused > 0 ? `${paused} paused` : "—"}</span>
                    ) : (
                      <>
                        {active.length} active
                        <small>
                          {hasOpenDeal(brand.deals) ? "Uses this deal" : <span className="revenue-hint">Revenue stays 0</span>}
                          {" · "}
                          {active.slice(0, 2).map((program, index) => (
                            <span key={program.id}>
                              {index > 0 ? ", " : ""}
                              <Link to={campaignHref(program.id)} onClick={(event) => event.stopPropagation()}>
                                {program.name}
                              </Link>
                            </span>
                          ))}
                          {active.length > 2 ? ` +${active.length - 2}` : ""}
                        </small>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {loaded && (unlinked.length > 0 || canWrite) && (
        <div className="offer-unlinked">
          <button className="offer-unlinked-toggle" type="button" onClick={() => setUnlinkedOpen((open) => !open)} aria-expanded={showUnlinked}>
            {unlinked.length === 0
              ? "Offers not on a brand"
              : `${unlinked.length} offer${unlinked.length === 1 ? "" : "s"} not on a brand`}
          </button>
          {showUnlinked && (
            <UnlinkedOffers
              offers={term ? unlinkedVisible : unlinked}
              brands={brands}
              networks={networks}
              canWrite={canWrite}
              onChanged={reload}
            />
          )}
        </div>
      )}
      <dialog
        ref={dialogRef}
        className="offer-drawer"
        aria-labelledby={openBrand ? "offer-brand-title" : undefined}
        onClose={closeBrand}
        onClick={(event) => {
          if (event.target === event.currentTarget) closeBrand();
        }}
      >
        {openBrand && (
          <BrandDialog
            brand={openBrand}
            offers={offers.filter((offer) => offer.brand_id === openBrand.id)}
            allOffers={offers}
            brands={brands}
            networks={networks}
            programs={programs}
            sources={sources}
            timezone={timezone}
            canWrite={canWrite}
            promptAddOffer={promptOffer}
            onChanged={reload}
            onClose={closeBrand}
          />
        )}
      </dialog>
    </section>
  );
}

function DealSummary({ deals, warn }: { deals: Deal[]; warn: boolean }) {
  const ftd = openDeal(deals, "ftd");
  const registration = openDeal(deals, "registration");
  const revshare = openDeal(deals, "revshare");
  if (!ftd && !registration && !revshare) {
    return warn ? <span className="revenue-hint">No deal</span> : <span className="text-[var(--velo-muted)]">No deal</span>;
  }
  return (
    <span className="offer-deal-lines">
      {ftd && <DealLine deal={ftd} />}
      {registration && <DealLine deal={registration} />}
      {revshare && <DealLine deal={revshare} />}
    </span>
  );
}

function DealLine({ deal }: { deal: Deal }) {
  return (
    <span>
      {eventLabel(deal.event_type, deal.revshare_bps)} {formatDealPayout(deal, formatMoney)}
      <small>from {deal.effective_from}</small>
    </span>
  );
}

function dealPayload(values: DealValues):
  | { error: string }
  | { event_type: "ftd" | "registration" | "revshare"; amount_cents: number; currency: DealCurrency; revshare_bps?: number | null } {
  const needsAmount = values.kind === "ftd" || values.kind === "registration" || values.kind === "ftd_revshare";
  const needsShare = values.kind === "revshare" || values.kind === "ftd_revshare";
  const cents = needsAmount ? parseDealAmount(values.amount) : 0;
  if (needsAmount && cents == null) return { error: "Amount must be zero or more" };
  const bps = needsShare ? parseRevsharePercent(values.revsharePercent) : null;
  if (needsShare && bps == null) return { error: "RS % must be between 0 and 100" };
  if (values.kind === "revshare") {
    return { event_type: "revshare", amount_cents: 0, currency: values.currency, revshare_bps: bps };
  }
  if (values.kind === "ftd_revshare") {
    return { event_type: "ftd", amount_cents: cents!, currency: values.currency, revshare_bps: bps };
  }
  if (values.kind === "ftd") {
    return { event_type: "ftd", amount_cents: cents!, currency: values.currency, revshare_bps: null };
  }
  return { event_type: "registration", amount_cents: cents!, currency: values.currency, revshare_bps: null };
}

function DealForm({
  askBrand,
  intro,
  timezone,
  brands,
  submitLabel,
  busy,
  error,
  onSubmit,
}: {
  askBrand: boolean;
  intro: boolean;
  timezone: string;
  brands: Brand[];
  submitLabel: string;
  busy: boolean;
  error: string;
  onSubmit: (values: DealValues) => void;
}) {
  const [brandName, setBrandName] = useState("");
  const [clickIdParam, setClickIdParam] = useState("");
  const [kind, setKind] = useState<DealKind>("ftd");
  const [amount, setAmount] = useState("");
  const [revsharePercent, setRevsharePercent] = useState("");
  const [currency, setCurrency] = useState<DealCurrency>("USD");
  const [effectiveFrom, setEffectiveFrom] = useState(() => calendarDay(timezone));
  const [note, setNote] = useState("");
  const needsAmount = kind === "ftd" || kind === "registration" || kind === "ftd_revshare";
  const needsShare = kind === "revshare" || kind === "ftd_revshare";

  function onFormSubmit(event: FormEvent) {
    event.preventDefault();
    onSubmit({ brandName, clickIdParam, kind, amount, revsharePercent, currency, effectiveFrom, note });
  }

  return (
    <form className={askBrand ? "campaign-create space-y-3" : "offer-form"} onSubmit={onFormSubmit}>
      <ErrorBox message={error} />
      {askBrand && (
        <>
          <Field
            label="Brand"
            placeholder="e.g. PokerStars"
            list="deal-brand-names"
            value={brandName}
            onChange={(event) => setBrandName(event.target.value)}
            maxLength={120}
            autoComplete="off"
            required
            autoFocus={brands.length > 0}
          />
          <datalist id="deal-brand-names">
            {brands.map((brand) => (
              <option key={brand.id} value={brand.name} />
            ))}
          </datalist>
          <Field
            label="Click-ID parameter (optional)"
            className="input mono"
            placeholder="e.g. payload"
            value={clickIdParam}
            onChange={(event) => setClickIdParam(event.target.value)}
            maxLength={64}
            autoCapitalize="none"
            spellCheck={false}
          />
          <BrandClickIdParamHelp value={clickIdParam} />
        </>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField label="Event" value={kind} onChange={(value) => setKind(value as DealKind)} options={[...EVENTS]} />
        <SelectField label="Currency" value={currency} onChange={(value) => setCurrency(value as DealCurrency)} options={CURRENCIES} />
        {needsAmount && (
          <Field
            label={kind === "ftd_revshare" ? "FTD amount" : "Amount"}
            type="number"
            min="0"
            step="0.01"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            required
          />
        )}
        {needsShare && (
          <Field
            label="RS %"
            type="number"
            min="0"
            max="100"
            step="0.01"
            placeholder="e.g. 25"
            value={revsharePercent}
            onChange={(event) => setRevsharePercent(event.target.value)}
            required
          />
        )}
        <Field label="Start date" type="date" value={effectiveFrom} onChange={(event) => setEffectiveFrom(event.target.value)} required />
      </div>
      <Field label="Note" value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} />
      {intro && (
        <p className="text-sm text-[var(--velo-muted)]">
          Every offer of this brand shares the deal. For CPA (FTD or registration), campaigns use it when the
          postback payout is missing or zero. For RS %, Capve applies the share to the postback amount. FTD + RS %
          adds the fixed FTD on an FTD event. Dates are days in {timezone}. A later change keeps the old terms for
          earlier days.
        </p>
      )}
      <button className="btn btn-primary" disabled={busy} type="submit">
        {busy ? "Saving…" : submitLabel}
      </button>
    </form>
  );
}

function BrandDialog({
  brand,
  offers,
  allOffers,
  brands,
  networks,
  programs,
  sources,
  timezone,
  canWrite,
  promptAddOffer,
  onChanged,
  onClose,
}: {
  brand: Brand;
  offers: Offer[];
  allOffers: Offer[];
  brands: Brand[];
  networks: AffiliateNetwork[];
  programs: Program[];
  sources: TrafficSource[];
  timezone: string;
  canWrite: boolean;
  promptAddOffer: boolean;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(brand.name);
  const [clickIdParam, setClickIdParam] = useState(brand.click_id_param ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [offerMode, setOfferMode] = useState<"new" | string | null>(promptAddOffer ? "new" : null);
  const [dealKey, setDealKey] = useState(0);
  const [showChange, setShowChange] = useState(() => !hasOpenDeal(brand.deals));
  const [linkingCampaigns, setLinkingCampaigns] = useState(false);
  const promptRef = useRef(promptAddOffer);
  promptRef.current = promptAddOffer;
  const campaigns = campaignsForBrand(brand.id, programs, allOffers);
  const active = campaigns.filter((program) => program.status === "active");
  const paused = campaigns.filter((program) => program.status !== "active");
  const needsOfferForDeal = campaigns.some((program) => campaignNeedsOfferForDeal(program, offers));

  useEffect(() => {
    setName(brand.name);
    setClickIdParam(brand.click_id_param ?? "");
    setError("");
    setOfferMode(promptRef.current ? "new" : null);
    setDealKey((key) => key + 1);
    setShowChange(!hasOpenDeal(brand.deals));
    setLinkingCampaigns(false);
  }, [brand.id, brand.name, brand.click_id_param]);

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(message(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  function rename() {
    const next = name.trim();
    if (!next || next === brand.name) return;
    return run(async () => {
      await api.updateBrand(brand.id, { name: next });
      await onChanged();
    }, "Could not rename the brand");
  }

  function saveClickIdParam() {
    const next = clickIdParam.trim() || null;
    if (next === (brand.click_id_param ?? null)) return;
    return run(async () => {
      await api.updateBrand(brand.id, { click_id_param: next });
      await onChanged();
    }, "Could not save the click-ID parameter");
  }

  function saveDeal(values: DealValues) {
    const payload = dealPayload(values);
    if ("error" in payload) {
      setError(payload.error);
      return;
    }
    return run(async () => {
      await api.changeBrandDeal(brand.id, {
        ...payload,
        effective_from: values.effectiveFrom,
        note: values.note.trim() || undefined,
      });
      setDealKey((key) => key + 1);
      setShowChange(false);
      await onChanged();
    }, "Could not change the deal");
  }

  function saveOffer(draft: OfferDraft, offerId: string | null) {
    const offerName = draft.name.trim();
    const url = draft.url.trim();
    if (!offerName || !url) {
      setError("Name and URL required");
      return;
    }
    return run(async () => {
      const body = {
        name: offerName,
        url,
        network_id: draft.networkId || null,
        brand_id: draft.brandId || null,
        payout_cents: amountCents(draft.payout),
      };
      if (offerId) await api.updateOffer(offerId, body);
      else await api.createOffer(body);
      setOfferMode(null);
      await onChanged();
    }, "Could not save the offer");
  }

  function unlink(offer: Offer) {
    return run(async () => {
      await api.updateOffer(offer.id, { brand_id: null });
      if (offerMode === offer.id) setOfferMode(null);
      await onChanged();
    }, "Could not unlink the offer");
  }

  function removeOffer(offer: Offer) {
    if (!confirmDelete(`offer "${offer.name}"`, "Campaigns that used this URL stop matching it. The brand deal stays.")) return;
    return run(async () => {
      await api.deleteOffer(offer.id);
      if (offerMode === offer.id) setOfferMode(null);
      await onChanged();
    }, "Could not delete the offer");
  }

  function removeBrand() {
    if (offers.length > 0) {
      setError("Move the offers off this brand before deleting it.");
      return;
    }
    if (!confirmDelete(`brand "${brand.name}"`, "Its deal history is deleted.")) return;
    return run(async () => {
      await api.deleteBrand(brand.id);
      await onChanged();
      onClose();
    }, "Could not delete the brand");
  }

  function linkCampaigns(programIds: string[], offerId: string | null) {
    return run(async () => {
      for (const programId of programIds) {
        const patch: Parameters<typeof api.updateProgram>[1] = {
          brand_id: brand.id,
          brand_locked: 1,
        };
        if (offerId) {
          patch.offer_id = offerId;
          patch.offer_locked = 1;
        }
        await api.updateProgram(programId, patch);
      }
      setLinkingCampaigns(false);
      await onChanged();
    }, "Could not link campaigns");
  }

  function unlinkCampaign(program: Program) {
    return run(async () => {
      await api.updateProgram(program.id, { brand_id: null, brand_locked: 1 });
      await onChanged();
    }, "Could not unlink the campaign");
  }

  return (
    <>
      <div className="offer-drawer-head">
        <div>
          <h2 id="offer-brand-title">{brand.name}</h2>
          <p>One deal for every offer of this brand. Days are calendar days in {timezone}.</p>
        </div>
        <button className="btn btn-ghost" type="button" aria-label="Close" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="offer-drawer-scroll">
        {error ? (
          <div className="offer-drawer-error">
            <ErrorBox message={error} />
          </div>
        ) : null}
        {canWrite && (
          <>
            <div className="offer-rename">
              <Field label="Brand name" value={name} onChange={(event) => setName(event.target.value)} maxLength={120} required />
              {name.trim() !== brand.name && (
                <button className="btn btn-secondary" type="button" disabled={busy || !name.trim()} onClick={() => void rename()}>
                  Rename
                </button>
              )}
            </div>
            <div className="offer-brand-click-id">
              <div className="offer-rename">
                <Field
                  label="Click-ID parameter"
                  className="input mono"
                  placeholder="e.g. payload"
                  value={clickIdParam}
                  onChange={(event) => setClickIdParam(event.target.value)}
                  maxLength={64}
                  autoCapitalize="none"
                  spellCheck={false}
                />
                {(clickIdParam.trim() || null) !== (brand.click_id_param ?? null) && (
                  <button
                    className="btn btn-secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => void saveClickIdParam()}
                  >
                    Save
                  </button>
                )}
              </div>
              <BrandClickIdParamHelp value={clickIdParam} />
            </div>
          </>
        )}
        {!canWrite && brand.click_id_param ? (
          <p className="text-sm text-[var(--velo-muted)]">
            Click-ID parameter: <span className="mono">{brand.click_id_param}</span>
          </p>
        ) : null}
        <section className="offer-section">
          <h3>Current deal</h3>
          <p className="hint">
            {hasOpenDeal(brand.deals)
              ? "Saved. These terms are in effect for every offer of this brand."
              : "No terms saved yet."}
          </p>
          <dl className="offer-terms">
            <div>
              <dt>{openHybridDeal(brand.deals) ? "FTD + RS %" : "FTD"}</dt>
              <dd><Term deal={openDeal(brand.deals, "ftd")} /></dd>
            </div>
            <div>
              <dt>Registration</dt>
              <dd><Term deal={openDeal(brand.deals, "registration")} /></dd>
            </div>
            <div>
              <dt>Revenue Share (RS %)</dt>
              <dd><Term deal={openDeal(brand.deals, "revshare")} /></dd>
            </div>
          </dl>
        </section>
        {canWrite && (
          <section className="offer-section">
            <div className="offer-section-head">
              <h3>Change deal</h3>
              <button
                className="btn btn-secondary text-sm"
                type="button"
                aria-expanded={showChange}
                onClick={() => setShowChange((open) => !open)}
              >
                {showChange ? "Cancel" : "Change deal"}
              </button>
            </div>
            {showChange ? (
              <>
                <p className="hint">
                  Optional. The current version closes the day before the new start date. Older conversions keep
                  those terms.
                </p>
                <DealForm
                  key={dealKey}
                  askBrand={false}
                  intro={false}
                  timezone={timezone}
                  brands={brands}
                  submitLabel="Save new terms"
                  busy={busy}
                  error=""
                  onSubmit={saveDeal}
                />
              </>
            ) : (
              <p className="hint">Optional. Current terms stay until you save new ones.</p>
            )}
          </section>
        )}
        <section className="offer-section">
          <div className="offer-section-head">
            <h3>Offers</h3>
            {canWrite && offerMode !== "new" && (
              <button className="btn btn-secondary text-sm" type="button" onClick={() => setOfferMode("new")}>
                Add offer
              </button>
            )}
          </div>
          <p className="hint">Campaigns that send traffic to these URLs use this deal.</p>
          {offers.length === 0 && offerMode !== "new" && (
            <p className="hint">No offer URL yet. Add one so a campaign can count this deal.</p>
          )}
          {offerMode === "new" && (
            <OfferForm
              initial={{ ...EMPTY_OFFER, brandId: brand.id }}
              brands={brands}
              networks={networks}
              lockBrand
              brandName={brand.name}
              submitLabel="Add offer"
              busy={busy}
              onCancel={() => setOfferMode(null)}
              onSubmit={(draft) => saveOffer(draft, null)}
            />
          )}
          <ul className="offer-links">
            {offers.map((offer) => (
              <li key={offer.id}>
                <div>
                  <strong>{offer.name}</strong>
                  <p className="mono break-all">{offer.url}</p>
                  <p className="hint">
                    {networks.find((network) => network.id === offer.network_id)?.name ?? "No network"}
                    {" · "}
                    {formatMoney(offer.payout_cents)} payout cap
                  </p>
                </div>
                {canWrite && (
                  <div className="offer-link-actions">
                    <button type="button" onClick={() => setOfferMode(offer.id)}>Edit</button>
                    <button type="button" onClick={() => void unlink(offer)}>Unlink</button>
                    <button type="button" onClick={() => void removeOffer(offer)}>Delete</button>
                  </div>
                )}
                {offerMode === offer.id && (
                  <OfferForm
                    initial={{
                      name: offer.name,
                      url: offer.url,
                      networkId: offer.network_id ?? "",
                      brandId: offer.brand_id ?? "",
                      payout: centsToAmount(offer.payout_cents),
                    }}
                    brands={brands}
                    networks={networks}
                    lockBrand={false}
                    brandName={brand.name}
                    submitLabel="Save offer"
                    busy={busy}
                    onCancel={() => setOfferMode(null)}
                    onSubmit={(draft) => saveOffer(draft, offer.id)}
                  />
                )}
              </li>
            ))}
          </ul>
        </section>
        <section className="offer-section">
          <div className="offer-section-head">
            <h3>Campaigns</h3>
            {canWrite && !linkingCampaigns && (
              <button
                className="btn btn-secondary text-sm"
                type="button"
                onClick={() => setLinkingCampaigns(true)}
              >
                Link campaigns
              </button>
            )}
          </div>
          {linkingCampaigns ? (
            <LinkCampaignsPicker
              brandId={brand.id}
              brandName={brand.name}
              brands={brands}
              programs={programs}
              offers={allOffers}
              brandOffers={offers}
              sources={sources}
              busy={busy}
              onCancel={() => setLinkingCampaigns(false)}
              onLink={linkCampaigns}
            />
          ) : campaigns.length === 0 ? (
            <p className="hint">
              No campaign uses this brand yet. Use Link campaigns, or pick one of its offers on the campaign /
              match the destination URL.
            </p>
          ) : (
            <>
              {needsOfferForDeal && (
                <p className="hint">Pick an offer to apply this brand&apos;s deal to revenue.</p>
              )}
              {active.length > 0 && !hasOpenDeal(brand.deals) && (
                <p className="hint">These campaigns are active. Revenue stays zero until this brand has an FTD, registration, or RS % deal.</p>
              )}
              <CampaignGroup
                label="Active"
                programs={active}
                canWrite={canWrite}
                busy={busy}
                onUnlink={unlinkCampaign}
              />
              <CampaignGroup
                label="Paused"
                programs={paused}
                canWrite={canWrite}
                busy={busy}
                onUnlink={unlinkCampaign}
              />
            </>
          )}
        </section>
        <section className="offer-section">
          <details className="offer-history">
            <summary>Deal history ({brand.deals.length})</summary>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Period</th>
                    <th>Event</th>
                    <th>Amount</th>
                    <th>Note</th>
                    <th>Who</th>
                    <th>When</th>
                  </tr>
                </thead>
                <tbody>
                  {brand.deals.length === 0 && (
                    <tr>
                      <td colSpan={6} className="text-[var(--velo-muted)]">No deal yet.</td>
                    </tr>
                  )}
                  {brand.deals.map((deal) => (
                    <tr key={deal.id}>
                      <td className="whitespace-nowrap">{dealPeriod(deal)}</td>
                      <td>{eventLabel(deal.event_type, deal.revshare_bps)}</td>
                      <td className="whitespace-nowrap">{formatDealPayout(deal, formatMoney)}</td>
                      <td>{deal.note || "—"}</td>
                      <td>{deal.created_by_label}</td>
                      <td className="whitespace-nowrap">{new Date(deal.created_at).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>
        {canWrite && (
          <div>
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => void removeBrand()}>
              Delete brand
            </button>
            {offers.length > 0 && <p className="hint">Unlink the offers first. Deleting the brand removes its deal history.</p>}
          </div>
        )}
      </div>
    </>
  );
}

function Term({ deal }: { deal: Deal | null }) {
  if (!deal) return <span className="text-[var(--velo-muted)]">No deal</span>;
  return (
    <>
      {formatDealPayout(deal, formatMoney)}
      <span className="hint"> from {deal.effective_from}</span>
    </>
  );
}

function CampaignGroup({
  label,
  programs,
  canWrite,
  busy,
  onUnlink,
}: {
  label: string;
  programs: Program[];
  canWrite: boolean;
  busy: boolean;
  onUnlink: (program: Program) => void;
}) {
  if (programs.length === 0) return null;
  return (
    <div className="offer-campaign-group">
      <p className="hint">{label}</p>
      <ul>
        {programs.map((program) => (
          <li key={program.id}>
            <Link to={campaignHref(program.id)}>{program.name}</Link>
            <span className={`list-status is-${program.status}`}>{program.status}</span>
            {canWrite && (
              <button
                type="button"
                className="offer-campaign-unlink"
                disabled={busy}
                onClick={() => onUnlink(program)}
              >
                Unlink
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function OfferForm({
  initial,
  brands,
  networks,
  lockBrand,
  brandName,
  submitLabel,
  busy,
  onCancel,
  onSubmit,
}: {
  initial: OfferDraft;
  brands: Brand[];
  networks: AffiliateNetwork[];
  lockBrand: boolean;
  brandName: string;
  submitLabel: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (draft: OfferDraft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const set = (patch: Partial<OfferDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const brandOptions = [
    { value: "", label: "No brand" },
    ...brands.map((brand) => ({ value: brand.id, label: brand.name })),
  ];
  const networkOptions = [
    { value: "", label: "None" },
    ...networks.map((network) => ({ value: network.id, label: network.name })),
  ];

  function onFormSubmit(event: FormEvent) {
    event.preventDefault();
    onSubmit(lockBrand ? { ...draft, brandId: initial.brandId } : draft);
  }

  return (
    <form className="offer-form" onSubmit={onFormSubmit}>
      <Field label="Offer name" value={draft.name} onChange={(event) => set({ name: event.target.value })} required />
      <Field
        label="URL"
        type="url"
        placeholder="https://network.example/abc123?subid1={click_id}"
        value={draft.url}
        onChange={(event) => set({ url: event.target.value })}
        required
      />
      <p className="hint">
        Put <span className="mono">{"{click_id}"}</span> or <span className="mono">{"{clickid}"}</span> in the network
        sub ID. A source macro such as <span className="mono">[clickid]</span> is filled with the same click id.{" "}
        <a className="underline" href="/docs/networks" target="_blank" rel="noreferrer">Example</a>
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField label="Affiliate network" value={draft.networkId} onChange={(value) => set({ networkId: value })} options={networkOptions} />
        {lockBrand ? (
          <p className="hint offer-form-brand">Uses {brandName}&apos;s deal.</p>
        ) : (
          <SelectField label="Brand" value={draft.brandId} onChange={(value) => set({ brandId: value })} options={brandOptions} />
        )}
        <Field
          label="Payout cap (USD)"
          type="number"
          min="0"
          step="0.01"
          value={draft.payout}
          onChange={(event) => set({ payout: event.target.value })}
        />
      </div>
      <p className="hint">Keyless postbacks are capped to this amount. Revenue still uses the brand deal when the payout is missing or zero.</p>
      <div className="flex items-center gap-3">
        <button className="btn btn-primary text-sm" disabled={busy} type="submit">
          {busy ? "Saving…" : submitLabel}
        </button>
        <button className="btn btn-ghost text-sm" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function UnlinkedOffers({
  offers,
  brands,
  networks,
  canWrite,
  onChanged,
}: {
  offers: Offer[];
  brands: Brand[];
  networks: AffiliateNetwork[];
  canWrite: boolean;
  onChanged: () => Promise<void>;
}) {
  const [mode, setMode] = useState<"new" | string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(message(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  function save(draft: OfferDraft, offerId: string | null) {
    const name = draft.name.trim();
    const url = draft.url.trim();
    if (!name || !url) {
      setError("Name and URL required");
      return;
    }
    return run(async () => {
      const body = {
        name,
        url,
        network_id: draft.networkId || null,
        brand_id: draft.brandId || null,
        payout_cents: amountCents(draft.payout),
      };
      if (offerId) await api.updateOffer(offerId, body);
      else await api.createOffer(body);
      setMode(null);
      await onChanged();
    }, "Could not save the offer");
  }

  function remove(offer: Offer) {
    if (!confirmDelete(`offer "${offer.name}"`)) return;
    return run(async () => {
      await api.deleteOffer(offer.id);
      if (mode === offer.id) setMode(null);
      await onChanged();
    }, "Could not delete the offer");
  }

  return (
    <div className="offer-unlinked-body">
      <p className="hint">These URLs are not priced by a brand deal. Link one to a brand and its campaigns can count that deal.</p>
      <ErrorBox message={error} />
      {canWrite && mode !== "new" && (
        <button className="btn btn-secondary text-sm" type="button" onClick={() => setMode("new")}>
          Add offer
        </button>
      )}
      {mode === "new" && (
        <OfferForm
          initial={EMPTY_OFFER}
          brands={brands}
          networks={networks}
          lockBrand={false}
          brandName=""
          submitLabel="Add offer"
          busy={busy}
          onCancel={() => setMode(null)}
          onSubmit={(draft) => save(draft, null)}
        />
      )}
      {offers.length === 0 && <p className="hint">None.</p>}
      <ul className="offer-links">
        {offers.map((offer) => (
          <li key={offer.id}>
            <div>
              <strong>{offer.name}</strong>
              <p className="mono break-all">{offer.url}</p>
            </div>
            {canWrite && (
              <div className="offer-link-actions">
                <button type="button" onClick={() => setMode(offer.id)}>Edit</button>
                <button type="button" onClick={() => void remove(offer)}>Delete</button>
              </div>
            )}
            {mode === offer.id && (
              <OfferForm
                initial={{
                  name: offer.name,
                  url: offer.url,
                  networkId: offer.network_id ?? "",
                  brandId: offer.brand_id ?? "",
                  payout: centsToAmount(offer.payout_cents),
                }}
                brands={brands}
                networks={networks}
                lockBrand={false}
                brandName=""
                submitLabel="Save offer"
                busy={busy}
                onCancel={() => setMode(null)}
                onSubmit={(draft) => save(draft, offer.id)}
              />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
