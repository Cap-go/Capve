import { FormEvent, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { formatMoney } from "../lib/api";
import { eventLabel, formatRevshareBps } from "../lib/offer-deals";
import { credentialRemovePrompt } from "../lib/api-connections-ui";
import {
  sourcesApi,
  type ApiBrandConnection,
  type ApiConnectionsSummary,
  type ApiSourceConnection,
} from "../lib/sources-api";
import { ErrorBox, Field, confirmDelete } from "./ui";

function syncLine(label: string, lastAt: number | null, lastError: string | null): string {
  if (!lastAt) return `${label}: never synced`;
  const when = new Date(lastAt).toLocaleString();
  return lastError ? `${label}: ${when} — ${lastError}` : `${label}: ${when} — ok`;
}

function dealSummary(deal: ApiBrandConnection["deals_in_effect"][number]): string {
  const label = eventLabel(deal.event_type, deal.revshare_bps);
  if (deal.event_type === "revshare" && deal.revshare_bps != null) {
    return `${label}: ${formatRevshareBps(deal.revshare_bps)}`;
  }
  if (deal.revshare_bps != null) {
    return `${label}: ${formatMoney(deal.amount_cents, deal.currency)} + ${formatRevshareBps(deal.revshare_bps)}`;
  }
  return `${label}: ${formatMoney(deal.amount_cents, deal.currency)}`;
}

function SourceCard({
  source,
  canWrite,
  onSaved,
}: {
  source: ApiSourceConnection;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const [apiKey, setApiKey] = useState("");
  const [statusKey, setStatusKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const hasApiKey = source.credentials.some((c) => c.id === "api_key" && c.status === "saved");
  const hasStatusKey = source.credentials.some((c) => c.id === "status_api_key" && c.status === "saved");
  const showStatusField = source.api_provider === "adcash";

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canWrite || !source.api_provider) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const patch: {
        api_provider?: string | null;
        api_key?: string | null;
        status_api_key?: string | null;
      } = {};
      if (apiKey.trim()) patch.api_key = apiKey.trim();
      if (showStatusField && statusKey.trim()) patch.status_api_key = statusKey.trim();
      if (!patch.api_key && !patch.status_api_key) {
        setError("Enter a token to save, or use Remove on a saved credential.");
        return;
      }
      await sourcesApi.updateSettings(source.id, patch);
      setApiKey("");
      setStatusKey("");
      setNotice("Saved.");
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function clearCredential(field: "api_key" | "status_api_key") {
    if (!canWrite) return;
    const { what, detail } = credentialRemovePrompt(field, source.name, source.api_provider);
    if (!confirmDelete(what, detail)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await sourcesApi.updateSettings(source.id, { [field]: null });
      setNotice(field === "status_api_key" ? "Client API token removed." : "API token removed.");
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">{source.name}</h2>
          <p className="mt-1 text-sm text-[var(--velo-muted)]">
            {source.provider_name
              ? `${source.provider_name} advertising platform`
              : "No advertising platform API configured"}
          </p>
        </div>
        <Link className="text-sm underline" to={source.traffic_source_href}>
          Spending API / Campaign IDs
        </Link>
      </div>

      {!source.has_api_integration ? (
        <p className="text-sm text-[var(--velo-muted)]">
          This traffic source has no spend or status API. Choose an advertising platform under Spending API
          to import costs.
        </p>
      ) : (
        <>
          <ul className="space-y-2">
            {source.credentials.map((credential) => (
              <li key={credential.id} className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <div>
                  <span className="font-medium">{credential.label}</span>
                  <span className="text-[var(--velo-muted)]"> — {credential.powers}</span>
                </div>
                <span
                  className={
                    credential.status === "saved"
                      ? "font-medium text-emerald-700"
                      : credential.required
                        ? "font-medium text-red-700"
                        : "text-[var(--velo-muted)]"
                  }
                >
                  {credential.status === "saved" ? "Saved" : "Missing"}
                </span>
              </li>
            ))}
          </ul>

          <div className="space-y-1 text-sm text-[var(--velo-muted)]" role="status">
            <p className={source.spend_sync.last_error ? "text-red-700" : undefined}>
              {syncLine("Spend sync", source.spend_sync.last_at, source.spend_sync.last_error)}
            </p>
            <p className={source.status_sync.last_error ? "text-red-700" : undefined}>
              {syncLine("Status sync", source.status_sync.last_at, source.status_sync.last_error)}
            </p>
            <p>
              Linked campaign IDs: {source.linked_campaign_ids}
            </p>
          </div>

          {canWrite && (
            <form className="space-y-3" noValidate onSubmit={save}>
              <Field
                label={hasApiKey ? `${source.credentials.find((c) => c.id === "api_key")?.label ?? "API token"} (leave empty to keep)` : (source.credentials.find((c) => c.id === "api_key")?.label ?? "API token")}
                type="password"
                autoComplete="off"
                value={apiKey}
                disabled={busy}
                onChange={(e) => setApiKey(e.target.value)}
              />
              {showStatusField && (
                <Field
                  label={hasStatusKey ? "Client API token (leave empty to keep)" : "Client API token (daily status)"}
                  type="password"
                  autoComplete="off"
                  value={statusKey}
                  disabled={busy}
                  onChange={(e) => setStatusKey(e.target.value)}
                />
              )}
              <ErrorBox message={error} />
              {notice && <p className="text-sm" role="status">{notice}</p>}
              <div className="flex flex-wrap gap-3">
                <button className="btn btn-secondary" disabled={busy} type="submit">
                  Save tokens
                </button>
                {hasApiKey && (
                  <button
                    className="btn btn-secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => clearCredential("api_key")}
                  >
                    Remove API token
                  </button>
                )}
                {showStatusField && hasStatusKey && (
                  <button
                    className="btn btn-secondary"
                    type="button"
                    disabled={busy}
                    onClick={() => clearCredential("status_api_key")}
                  >
                    Remove Client API token
                  </button>
                )}
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}

function BrandCard({ brand }: { brand: ApiBrandConnection }) {
  return (
    <div className="card p-5 space-y-3">
      <div>
        <h2 className="font-semibold">{brand.name}</h2>
        <p className="mt-1 text-sm text-[var(--velo-muted)]">
          Conversion postback setup for this brand&apos;s offers
        </p>
      </div>
      <dl className="space-y-2 text-sm">
        <div>
          <dt className="font-medium text-[var(--velo-muted)]">Postback URL</dt>
          <dd className="mt-1 break-all mono text-xs">{brand.postback_url}</dd>
        </div>
        {brand.click_id_param && (
          <div>
            <dt className="font-medium text-[var(--velo-muted)]">Click ID parameter</dt>
            <dd className="mt-1">{brand.click_id_param}</dd>
          </div>
        )}
        <div>
          <dt className="font-medium text-[var(--velo-muted)]">Incoming postbacks</dt>
          <dd className="mt-1">
            {brand.last_postback_at
              ? brand.received_recently
                ? `Received recently (${new Date(brand.last_postback_at).toLocaleString()})`
                : `Last received ${new Date(brand.last_postback_at).toLocaleString()}`
              : "None received recently"}
          </dd>
        </div>
        <div>
          <dt className="font-medium text-[var(--velo-muted)]">Deal in effect</dt>
          <dd className="mt-1">
            {brand.deals_in_effect.length === 0
              ? "No open deal"
              : brand.deals_in_effect.map((deal) => dealSummary(deal)).join(" · ")}
          </dd>
        </div>
      </dl>
      <Link className="text-sm underline" to="/app/offers">
        Open offers &amp; deals
      </Link>
    </div>
  );
}

/** Account-wide advertising platform credentials and brand postback health. */
export function ApiConnectionsPanel({
  canWrite = true,
  onMissingRequired,
}: {
  canWrite?: boolean;
  /** Refresh the nav badge after this page loads or a credential changes. */
  onMissingRequired?: (missing: boolean) => void;
}) {
  const [data, setData] = useState<ApiConnectionsSummary | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  async function reload() {
    setLoading(true);
    setError("");
    try {
      const summary = await sourcesApi.apiConnections();
      setData(summary);
      onMissingRequired?.(summary.missing_required);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    reload().catch(() => {});
    // Intentionally once on mount; parent refreshes the badge via onMissingRequired after saves.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only load
  }, []);

  if (loading && !data) {
    return <p className="text-sm text-[var(--velo-muted)]">Loading API connections…</p>;
  }

  return (
    <div className="space-y-6">
      <ErrorBox message={error} />
      {data?.warnings.length ? (
        <div className="rounded-md border border-red-300 bg-white px-4 py-3 text-sm text-red-700" role="status">
          <p className="font-medium">Missing required credentials</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {data.warnings.map((warning) => (
              <li key={`${warning.source_id}:${warning.message}`}>{warning.message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Advertising platforms</h2>
          <p className="mt-1 text-sm text-[var(--velo-muted)]">
            Tokens for each traffic source&apos;s advertising platform. Saved values stay hidden.
          </p>
        </div>
        {data && data.sources.length === 0 ? (
          <p className="text-sm text-[var(--velo-muted)]">
            No traffic sources yet. Create one under{" "}
            <Link className="underline" to="/app/traffic-sources">
              Traffic sources
            </Link>
            .
          </p>
        ) : (
          data?.sources.map((source) => (
            <SourceCard key={source.id} source={source} canWrite={canWrite} onSaved={reload} />
          ))
        )}
      </section>

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Brands &amp; postbacks</h2>
          <p className="mt-1 text-sm text-[var(--velo-muted)]">
            Incoming conversion postback URL and the deal currently in effect per brand.
          </p>
        </div>
        {data && data.brands.length === 0 ? (
          <p className="text-sm text-[var(--velo-muted)]">
            No brands yet. Add deals under{" "}
            <Link className="underline" to="/app/offers">
              Offers
            </Link>
            .
          </p>
        ) : (
          data?.brands.map((brand) => <BrandCard key={brand.id} brand={brand} />)
        )}
      </section>
    </div>
  );
}
