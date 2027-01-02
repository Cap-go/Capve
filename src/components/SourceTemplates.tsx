import { PlatformIntegration } from "./PlatformIntegration";
import { FormEvent, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { CodeBlock } from "./CodeBlock";
import { ErrorBox, Field } from "./ui";
import { CURRENCY_CODES, providerSpendCurrency } from "../../shared/currency";
import { api, formatMoney, type TrafficSource } from "../lib/api";
import {
  costApiKeyLabel,
  costApiMissingKey,
  spendingApiCanSave,
  spendingApiCanSync,
  spendingApiSyncBlockReason,
  type CostProviderInfo,
  type SpendingApiForm,
} from "../lib/cost-api-copy";
import {
  sourcesApi,
  TOKEN_SLOTS,
  type CampaignMapping,
  type CostUpdate,
  type MappingSuggestion,
  type NetworkTemplate,
  type SourceLink,
  type SourceSettings,
  type SourceTemplate,
  type SourceToken,
  type TokenSlot,
} from "../lib/sources-api";

function message(err: unknown) {
  return err instanceof Error ? err.message : "Request failed";
}

function postbackLabel(event: string | null) {
  if (!event) return "Postback";
  return `${event} postback`;
}

/** "Create from template" for traffic sources (Adcash, PropellerAds, ...). */
export function SourceTemplatePicker({ onCreated }: { onCreated: () => void }) {
  const [templates, setTemplates] = useState<SourceTemplate[]>([]);
  const [costProviders, setCostProviders] = useState<CostProviderInfo[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState("");

  useEffect(() => {
    sourcesApi
      .templates()
      .then((data) => {
        setTemplates(data.traffic_sources);
        setCostProviders(data.cost_providers);
      })
      .catch((err) => setError(message(err)));
  }, []);

  const template = templates.find((t) => t.id === templateId);
  const costApiName = template?.cost_api
    ? costProviders.find((provider) => provider.id === template.cost_api)?.name ?? template.cost_api
    : null;
  const previewPostbacks = template
    ? template.postbacks?.length
      ? template.postbacks
      : template.postback_url
        ? [{ event: null, url: template.postback_url }]
        : []
    : [];

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!template) return;
    setBusy(true);
    setError("");
    try {
      const { traffic_source, postback, postbacks } = await sourcesApi.createSourceFromTemplate(
        template.id,
        name.trim() || undefined,
      );
      setCreated(
        postbacks.length > 1
          ? `${traffic_source.name} created with ${postbacks.length} postbacks. Replace YOUR_KEY on each event with that event's conversion key.`
          : `${traffic_source.name} created${postback ? " with its postback (replace placeholders like YOUR_KEY)" : ""}.`,
      );
      setName("");
      onCreated();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card p-5">
      <h2 className="font-semibold">Create from template</h2>
      <ErrorBox message={error} />
      <form className="mt-4 space-y-3" onSubmit={onSubmit}>
        <label className="block space-y-2">
          <span className="text-sm font-medium text-[var(--velo-muted)]">Template</span>
          <select className="input" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
            <option value="">Choose a traffic source…</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
                {t.verified ? "" : " (check macros)"}
              </option>
            ))}
          </select>
        </label>
        {template && (
          <div className="space-y-2 text-sm">
            <p className="text-[var(--velo-muted)]">
              {template.cost_type.toUpperCase()}
              {costApiName ? ` · Cost API: ${costApiName}` : ""}
              {" · tokens: "}
              <span className="mono">
                {template.tokens.map((t) => `${t.param}→${t.slot} (${t.name})`).join(", ")}
              </span>
            </p>
            {previewPostbacks.map((postback) => (
              <CodeBlock key={postback.event ?? "all"} label={postbackLabel(postback.event)}>
                {postback.url}
              </CodeBlock>
            ))}
            {template.notes && <p className="text-[var(--velo-muted)]">{template.notes}</p>}
            <p className="text-[var(--velo-muted)]">
              <a className="underline" href="/docs/postback" target="_blank" rel="noreferrer">
                Outgoing postback docs
              </a>
            </p>
            {!template.verified && (
              <p className="text-[var(--velo-muted)]">
                Macro names could not be verified: compare them with the source's tracking settings
                and edit the tokens after creating.
              </p>
            )}
          </div>
        )}
        <Field label="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={busy || !template} type="submit">
          Create from template
        </button>
        {created && <p className="text-sm">{created}</p>}
      </form>
    </div>
  );
}

/** "Create from template" for affiliate networks: shows the incoming postback with their macros. */
export function NetworkTemplatePicker({ onCreated }: { onCreated: () => void }) {
  const [templates, setTemplates] = useState<NetworkTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    sourcesApi
      .templates()
      .then((data) => setTemplates(data.networks))
      .catch((err) => setError(message(err)));
  }, []);

  const template = templates.find((t) => t.id === templateId);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!template) return;
    setBusy(true);
    setError("");
    try {
      await sourcesApi.createNetworkFromTemplate(template.id, name.trim() || undefined);
      setName("");
      onCreated();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card p-5">
      <h2 className="font-semibold">Create from template</h2>
      <ErrorBox message={error} />
      <form className="mt-4 space-y-3" onSubmit={onSubmit}>
        <label className="block space-y-2">
          <span className="text-sm font-medium text-[var(--velo-muted)]">Network platform</span>
          <select className="input" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
            <option value="">Choose a platform…</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
                {t.verified ? "" : " (check macros)"}
              </option>
            ))}
          </select>
        </label>
        {template && (
          <div className="space-y-2 text-sm">
            <p className="text-[var(--velo-muted)]">
              Add <span className="mono">{template.offer_url_suffix}</span> to the offer URL, then
              paste these postbacks in the network (one per event):
            </p>
            <CodeBlock label="Default postback">{template.incoming_postback_urls.default}</CodeBlock>
            <CodeBlock label="Registration postback">{template.incoming_postback_urls.registration}</CodeBlock>
            <CodeBlock label="FTD postback">{template.incoming_postback_urls.ftd}</CodeBlock>
            {template.notes && <p className="text-[var(--velo-muted)]">{template.notes}</p>}
          </div>
        )}
        <Field label="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={busy || !template} type="submit">
          Create from template
        </button>
      </form>
    </div>
  );
}

const EMPTY_TOKEN: SourceToken = { param: "", name: "", slot: "sub1" };

/** Help for the selected cost provider. None is the only special case; provider copy comes from the API. */
function CostApiHelp({ provider }: { provider: CostProviderInfo | undefined }) {
  if (!provider) {
    return (
      <p className="text-sm text-[var(--velo-muted)]">
        With None selected, Capve never calls the source. Visit prices still arrive on the URL.
      </p>
    );
  }
  const docs = provider.docs_url.startsWith("https://") ? provider.docs_url : "";
  return (
    <p className="text-sm text-[var(--velo-muted)]">
      {provider.key_help}
      {docs && (
        <>
          {" "}
          <a className="underline" href={docs} target="_blank" rel="noreferrer">
            API reference
          </a>
        </>
      )}
    </p>
  );
}

function CostApiFields({
  providers,
  apiProvider,
  hasApiKey,
  canWrite,
  apiKey,
  onProvider,
  onKey,
}: {
  providers: CostProviderInfo[];
  apiProvider: string;
  hasApiKey: boolean;
  canWrite: boolean;
  apiKey: string;
  onProvider: (id: string) => void;
  onKey: (value: string) => void;
}) {
  const provider = providers.find((item) => item.id === apiProvider);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-2">
          <span className="text-sm font-medium text-[var(--velo-muted)]">Cost API</span>
          <select className="input" value={apiProvider} disabled={!canWrite} onChange={(e) => onProvider(e.target.value)}>
            <option value="">None</option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </select>
        </label>
        <Field
          label={costApiKeyLabel(provider, hasApiKey)}
          type="password"
          autoComplete="off"
          value={apiKey}
          disabled={!canWrite}
          onChange={(e) => onKey(e.target.value)}
        />
      </div>
      <CostApiHelp provider={provider} />
      {!hasApiKey && <p className="text-sm">{costApiMissingKey(provider)}</p>}
    </>
  );
}

/** Named tokens and cost API of one traffic source. */
export function SourceSettingsPanel({
  sources,
  canWrite,
  sourceId: controlledId,
  onSourceId,
  onUpdated,
}: {
  sources: TrafficSource[];
  canWrite: boolean;
  sourceId?: string;
  onSourceId?: (id: string) => void;
  onUpdated?: () => void;
}) {
  const [internalId, setInternalId] = useState("");
  const sourceId = controlledId ?? internalId;
  const setSourceId = (id: string) => {
    onSourceId?.(id);
    if (controlledId === undefined) setInternalId(id);
  };
  const [currency, setCurrency] = useState("USD");
  const [syncFrom, setSyncFrom] = useState("");
  const [syncTo, setSyncTo] = useState("");
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [settings, setSettings] = useState<SourceSettings | null>(null);
  const [tokens, setTokens] = useState<SourceToken[]>([]);
  const [apiProvider, setApiProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [statusApiKey, setStatusApiKey] = useState("");
  const [linkedCampaigns, setLinkedCampaigns] = useState(0);
  const [linksLoaded, setLinksLoaded] = useState(false);
  const [providers, setProviders] = useState<CostProviderInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [errorScope, setErrorScope] = useState<"tokens" | "api" | "">("");
  const [notice, setNotice] = useState("");
  const [noticeScope, setNoticeScope] = useState<"tokens" | "api" | "">("");

  useEffect(() => {
    sourcesApi.templates().then((data) => setProviders(data.cost_providers)).catch(() => {});
  }, []);

  useEffect(() => {
    const source = sources.find((item) => item.id === sourceId);
    if (source) setCurrency(source.currency || "USD");
  }, [sourceId, sources]);

  useEffect(() => {
    let cancelled = false;
    sourcesApi
      .campaignCounts()
      .then(({ counts: next }) => {
        if (!cancelled) setCounts(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sources]);

  useEffect(() => {
    let cancelled = false;
    setSettings(null);
    setNotice("");
    setApiKey("");
    setStatusApiKey("");
    setLinkedCampaigns(0);
    setLinksLoaded(false);
    if (!sourceId) return;
    sourcesApi
      .settings(sourceId)
      .then(({ settings: s }) => {
        if (cancelled) return;
        setSettings(s);
        setTokens(s.tokens);
        setApiProvider(s.api_provider ?? "");
        setApiKey("");
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorScope("tokens");
        setError(message(err));
      });
    return () => {
      cancelled = true;
    };
  }, [sourceId]);

  async function run(scope: "tokens" | "api", action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    setErrorScope(scope);
    setNoticeScope(scope);
    try {
      await action();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  function updateToken(index: number, patch: Partial<SourceToken>) {
    setTokens((prev) => prev.map((t, i) => (i === index ? { ...t, ...patch } : t)));
  }

  const onSaveTokens = (e: FormEvent) => {
    e.preventDefault();
    return run("tokens", async () => {
      const { settings: s } = await sourcesApi.updateSettings(sourceId, {
        tokens: tokens.filter((t) => t.param.trim()),
      });
      setSettings(s);
      setTokens(s.tokens);
      setNotice("URL parameters saved.");
    });
  };

  const onSaveApi = (e: FormEvent) => {
    e.preventDefault();
    return run("api", async () => {
      const typedStatus = statusApiKey.trim();
      const { settings: s } = await sourcesApi.updateSettings(sourceId, {
        api_provider: apiProvider || null,
        ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        ...(typedStatus ? { status_api_key: typedStatus } : {}),
      });
      const keptStoredToken = !apiKey.trim() && Boolean(settings?.has_api_key);
      setSettings(s);
      setApiProvider(s.api_provider ?? "");
      setApiKey("");
      setStatusApiKey("");
      setNotice(keptStoredToken ? "Spending API saved. The stored token was kept." : "Spending API saved.");
    });
  };

  const onSync = () =>
    run("api", async () => {
      if ((syncFrom && !syncTo) || (!syncFrom && syncTo)) {
        throw new Error("Give both From and To, or leave both empty.");
      }
      let current = settings;
      if (!current) throw new Error("Choose a traffic source.");
      const typed = apiKey.trim();
      const typedStatus = statusApiKey.trim();
      if (apiProvider !== (current.api_provider ?? "") || typed || typedStatus) {
        const saved = await sourcesApi.updateSettings(sourceId, {
          api_provider: apiProvider || null,
          ...(typed ? { api_key: typed } : {}),
          ...(typedStatus ? { status_api_key: typedStatus } : {}),
        });
        current = saved.settings;
        setSettings(current);
        setApiProvider(current.api_provider ?? "");
        setApiKey("");
        setStatusApiKey("");
      }
      if (!current.has_api_key || !current.api_provider) {
        throw new Error("Choose a cost API and save a token before syncing.");
      }
      const range = syncFrom && syncTo ? { from: syncFrom, to: syncTo } : undefined;
      try {
        const { result, settings: next } = await sourcesApi.syncCost(sourceId, range);
        const fresh = next ?? (await sourcesApi.settings(sourceId)).settings;
        setSettings(fresh);
        setApiProvider(fresh.api_provider ?? "");
        const spendCurrency = providerSpendCurrency(fresh.api_provider) ?? currency;
        const summary = `Synced ${formatMoney(result.total_cents, spendCurrency)} for ${result.days?.length ? result.days[0] + (result.days.length > 1 ? ` – ${result.days[result.days.length - 1]}` : "") : "the requested days"} (${result.daily_stats_created} daily rows, ${result.clicks_updated} clicks updated).`;
        const queued = result.queued_groups
          ? `${result.queued_groups} spend ${result.queued_groups === 1 ? "group is" : "groups are"} queued. Reports will update as processing finishes.`
          : "";
        setNotice([summary, queued, result.warning].filter(Boolean).join(" "));
      } catch (err) {
        const fresh = await sourcesApi.settings(sourceId).catch(() => null);
        if (fresh) {
          setSettings(fresh.settings);
          setApiProvider(fresh.settings.api_provider ?? "");
        }
        throw err;
      }
    });

  if (sources.length === 0) return null;

  const costToken = tokens.find((token) => token.slot === "cost");
  const adcashCost =
    settings?.template === "adcash" ||
    costToken?.macro === "[cpm]" ||
    costToken?.macro === "[redirection_cost]";
  const costMacro = costToken?.macro?.trim() ?? "";
  const apiForm: SpendingApiForm | null = settings
    ? {
        busy,
        provider: apiProvider,
        savedProvider: settings.api_provider,
        apiKey,
        hasStoredKey: Boolean(settings.has_api_key),
        statusApiKey,
        linkedCampaigns,
      }
    : null;

  return (
    <>
      <div className="card p-5">
        <h2 className="font-semibold">URL parameters</h2>
        <p className="mt-1 text-sm text-[var(--velo-muted)]">
          Values the traffic source adds to the campaign link. The Cost row is the price of that
          visit. Leave the Spending API card alone.
        </p>
        {tokens.some((token) => token.param === "creativeid") && (
          <p className="mt-2 text-sm text-[var(--velo-muted)]">
            Creative is stored as <span className="mono">creativeid</span>
            {tokens.find((token) => token.param === "creativeid")?.macro
              ? ` (${tokens.find((token) => token.param === "creativeid")?.macro})`
              : ""}
            . Save, then regenerate the campaign tracking link. A manual A/B test can use{" "}
            <span className="mono">creative=A</span>, <span className="mono">creative=B</span> and{" "}
            <span className="mono">creative=C</span> on separate landing URLs instead of the macro.
          </p>
        )}
        {errorScope === "tokens" && <ErrorBox message={error} />}
        <label className="mt-4 block space-y-2">
          <span className="text-sm font-medium text-[var(--velo-muted)]">Traffic source</span>
          <select className="input" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
            <option value="">Choose…</option>
            {sources.map((s) => {
              const count = counts?.[s.id] ?? 0;
              const sharedName = sources.filter((other) => other.name === s.name).length > 1;
              const label = counts && (sharedName || count > 0) ? `${s.name} (${count})` : s.name;
              return (
                <option key={s.id} value={s.id}>
                  {label}
                </option>
              );
            })}
          </select>
        </label>

        {settings && (
          <form className="mt-4 space-y-4" onSubmit={onSaveTokens}>
            <label className="block space-y-2">
              <span className="text-sm font-medium text-[var(--velo-muted)]">Account currency</span>
              <span className="flex flex-wrap items-center gap-2">
                <input
                  className="input mono max-w-28"
                  list="source-settings-currencies"
                  maxLength={3}
                  value={currency}
                  disabled={!canWrite}
                  onChange={(e) => setCurrency(e.target.value.toUpperCase())}
                />
                <button
                  className="btn btn-secondary"
                  disabled={!canWrite || busy}
                  type="button"
                  onClick={() =>
                    run("tokens", async () => {
                      await api.updateTrafficSource(sourceId, { currency });
                      setNotice(`Click cost uses ${currency}.`);
                      onUpdated?.();
                    })
                  }
                >
                  Save currency
                </button>
              </span>
              <datalist id="source-settings-currencies">
                {((CURRENCY_CODES as readonly string[]).includes(currency) ? CURRENCY_CODES : [currency, ...CURRENCY_CODES]).map((code) => (
                  <option key={code} value={code} />
                ))}
              </datalist>
              <span className="text-xs text-[var(--velo-muted)]">
                Click cost stays in this currency. Adcash API spend is stored as EUR and PropellerAds API spend as USD. Those amounts are not converted into this currency.
              </span>
            </label>
            {(costToken || adcashCost) && (
              <div className="rounded-md border border-[var(--velo-border)] px-4 py-3 text-sm">
                <p className="font-medium">Visit price is the Cost row.</p>
                <p className="mt-1 text-[var(--velo-muted)]">
                  {adcashCost ? (
                    <>
                      Adcash fills <span className="mono">cost=[redirection_cost]</span> on the
                      campaign link. Save, then paste that link into the Adcash campaign.
                    </>
                  ) : (
                    <>The traffic source fills the Cost row&apos;s macro on the campaign link.</>
                  )}
                </p>
                {adcashCost && costMacro !== "[redirection_cost]" && (
                  <p className="mt-1">
                    This row is <span className="mono">{costMacro || "empty"}</span>. Adcash does not
                    fill that, so the visit is stored with no price. Set the source macro to{" "}
                    <span className="mono">[redirection_cost]</span>.
                  </p>
                )}
              </div>
            )}
            <div className="overflow-x-auto">
              <table className="table">
                <thead>
                  <tr>
                    <th>Param</th>
                    <th>Name</th>
                    <th>Stored in</th>
                    <th>Source macro</th>
                    <th>Role</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((token, i) => (
                    <tr key={i}>
                      <td>
                        <input className="input mono" value={token.param} disabled={!canWrite}
                          onChange={(e) => updateToken(i, { param: e.target.value })} />
                      </td>
                      <td>
                        <input className="input" value={token.name} disabled={!canWrite}
                          onChange={(e) => updateToken(i, { name: e.target.value })} />
                      </td>
                      <td>
                        <select className="input" value={token.slot} disabled={!canWrite}
                          onChange={(e) => updateToken(i, { slot: e.target.value as TokenSlot })}>
                          {TOKEN_SLOTS.map((slot) => (
                            <option key={slot} value={slot}>{slot}</option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input className="input mono" value={token.macro ?? ""} disabled={!canWrite}
                          onChange={(e) => updateToken(i, { macro: e.target.value || undefined })} />
                      </td>
                      <td>
                        <select className="input" value={token.kind ?? ""} disabled={!canWrite}
                          onChange={(e) =>
                            updateToken(i, { kind: (e.target.value || undefined) as SourceToken["kind"] })
                          }>
                          <option value="">—</option>
                          <option value="campaign">Source campaign id</option>
                          <option value="zone">Zone id</option>
                        </select>
                      </td>
                      <td>
                        {canWrite && (
                          <button className="underline" type="button"
                            onClick={() => setTokens((prev) => prev.filter((_, j) => j !== i))}>
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {canWrite && (
              <button className="underline text-sm" type="button"
                onClick={() => setTokens((prev) => [...prev, { ...EMPTY_TOKEN }])}>
                Add parameter
              </button>
            )}
            {noticeScope === "tokens" && notice && <p className="text-sm">{notice}</p>}
            {canWrite && (
              <div>
                <button className="btn btn-primary" disabled={busy} type="submit">Save parameters</button>
              </div>
            )}
          </form>
        )}
      </div>

      {sourceId && <PlatformIntegration key={sourceId} sourceId={sourceId} canWrite={canWrite} />}

      <div className="card p-5">
        <h2 className="font-semibold">
          Spending API{" "}
          <span className="text-sm font-normal text-[var(--velo-muted)]">optional</span>
        </h2>
        <p className="mt-1 text-sm text-[var(--velo-muted)]">
          Available on every traffic source. Adcash spend is stored as EUR (Spend €) and PropellerAds
          spend as USD (Spend $). The other column is that day&apos;s ECB rate. Click cost stays in the
          account currency and is not added to a different currency. Link each external campaign id
          below to show that spend in Spend € or Spend $. With no link, spend is only spread onto clicks.{" "}
          <Link className="underline" to="/app/api-connections">
            Manage all advertising platform tokens on API connections
          </Link>
          .
        </p>
        {!settings && (
          <p className="mt-4 text-sm text-[var(--velo-muted)]">Choose a traffic source above.</p>
        )}
        {settings && (
          <form className="mt-4 space-y-4" noValidate onSubmit={onSaveApi}>
            <CostApiFields
              providers={providers}
              apiProvider={apiProvider}
              hasApiKey={settings.has_api_key}
              canWrite={canWrite}
              apiKey={apiKey}
              onProvider={setApiProvider}
              onKey={setApiKey}
            />
            {apiProvider === "adcash" && (
              <div className="space-y-2">
                <Field
                  label={
                    settings.has_status_api_key
                      ? "Client API token (stored — leave empty to keep)"
                      : "Client API token (daily status)"
                  }
                  type="password"
                  autoComplete="off"
                  value={statusApiKey}
                  disabled={!canWrite}
                  onChange={(e) => setStatusApiKey(e.target.value)}
                />
                <p className="text-sm text-[var(--velo-muted)]">
                  Long-lived token from Adcash → API Tokens → Client API. Once a day Capve exchanges it
                  and sets each linked campaign to Active or Paused to match Adcash. The Reporting API
                  token cannot read status. Leave this empty to keep a stored token. With no token
                  stored, status sync is skipped for this source. Capve does not pause, resume or edit
                  campaigns on Adcash.
                </p>
                {canWrite && settings.has_status_api_key && (
                  <button
                    className="btn btn-secondary"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      run("api", async () => {
                        const { settings: s } = await sourcesApi.updateSettings(sourceId, { status_api_key: null });
                        setSettings(s);
                        setStatusApiKey("");
                        setNotice("Client API token removed. Linked campaigns keep their Capve status.");
                      })
                    }
                  >
                    Remove Client API token
                  </button>
                )}
              </div>
            )}
            {apiProvider === "propellerads" && (
              <p className="text-sm text-[var(--velo-muted)]">
                Once a day Capve reads each linked campaign with this API token and sets Active or
                Paused to match PropellerAds. No separate token. Capve does not pause, resume or edit
                campaigns on PropellerAds.
              </p>
            )}
            <p className={settings.last_sync_error ? "text-sm text-red-700" : "text-sm text-[var(--velo-muted)]"} role="status">
              {settings.last_sync_at
                ? `Last sync ${new Date(settings.last_sync_at).toLocaleString()}${settings.last_sync_error ? ` — ${settings.last_sync_error}` : " — ok"}`
                : "Never synced. The hourly job imports yesterday and today (UTC) at minute 17, after an API key is saved."}
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <label className="block space-y-2">
                <span className="text-sm font-medium text-[var(--velo-muted)]">From</span>
                <input className="input min-w-44" type="date" value={syncFrom} disabled={!canWrite}
                  onChange={(e) => setSyncFrom(e.target.value)} />
              </label>
              <label className="block space-y-2">
                <span className="text-sm font-medium text-[var(--velo-muted)]">To</span>
                <input className="input min-w-44" type="date" value={syncTo} disabled={!canWrite}
                  onChange={(e) => setSyncTo(e.target.value)} />
              </label>
            </div>
            <p className="text-sm text-[var(--velo-muted)]">
              Leave both empty to sync yesterday and today (UTC). A from/to range backfills every day in between, up to 366 days. An empty token field keeps the stored token.
            </p>
            {errorScope === "api" && <ErrorBox message={error} />}
            {noticeScope === "api" && notice && <p className="text-sm" role="status">{notice}</p>}
            {canWrite && (
              <div className="flex flex-wrap gap-3">
                <button className="btn btn-secondary" disabled={!apiForm || !spendingApiCanSave(apiForm)} type="submit">
                  Save API
                </button>
                <button className="btn btn-secondary" disabled={!apiForm || !spendingApiCanSync(apiForm)}
                  type="button" onClick={onSync}>
                  Sync cost now
                </button>
              </div>
            )}
            {canWrite && linksLoaded && apiForm && spendingApiSyncBlockReason(apiForm) && (
              <p className="text-sm text-[var(--velo-muted)]">{spendingApiSyncBlockReason(apiForm)}</p>
            )}
          </form>
        )}
        {settings && sourceId && (
          <CampaignMappings
            sourceId={sourceId}
            canWrite={canWrite}
            onCount={(count) => {
              setLinkedCampaigns(count);
              setLinksLoaded(true);
            }}
          />
        )}
      </div>
    </>
  );
}

/** External campaign id → Capve campaign. Required before API spend is stored. */
function CampaignMappings({
  sourceId,
  canWrite,
  onCount,
}: {
  sourceId: string;
  canWrite: boolean;
  onCount?: (count: number) => void;
}) {
  const [mappings, setMappings] = useState<CampaignMapping[]>([]);
  const [suggestions, setSuggestions] = useState<MappingSuggestion[]>([]);
  const [programs, setPrograms] = useState<Array<{ id: string; name: string }>>([]);
  const [programId, setProgramId] = useState("");
  const [externalId, setExternalId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const pending = useRef(false);

  async function reload(id: string) {
    const ticket = ++request.current;
    const [listed, mine, suggested] = await Promise.all([
      sourcesApi.campaignMappings(id),
      sourcesApi.sourceCampaigns(id),
      sourcesApi.mappingSuggestions(id).catch(() => ({ suggestions: [] as MappingSuggestion[] })),
    ]);
    if (ticket !== request.current) return;
    setMappings(listed.mappings);
    onCount?.(listed.mappings.length);
    setPrograms(mine.campaigns);
    setSuggestions(suggested.suggestions);
    setProgramId((current) => (mine.campaigns.some((program) => program.id === current) ? current : (mine.campaigns[0]?.id ?? "")));
  }

  useEffect(() => {
    setError("");
    reload(sourceId).catch((err) => setError(message(err)));
  }, [sourceId]);

  async function onAdd(e: FormEvent) {
    e.preventDefault();
    const external = externalId.trim();
    if (!programId || !external || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await sourcesApi.createCampaignMapping(sourceId, programId, external);
      setExternalId("");
      await reload(sourceId);
    } catch (err) {
      setError(message(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function onDelete(mappingId: string) {
    setBusy(true);
    setError("");
    try {
      await sourcesApi.deleteCampaignMapping(sourceId, mappingId);
      await reload(sourceId);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function onLinkSuggestion(suggestion: MappingSuggestion) {
    if (!suggestion.suggested_program_id || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await sourcesApi.createCampaignMapping(
        sourceId,
        suggestion.suggested_program_id,
        suggestion.external_campaign_id,
      );
      await reload(sourceId);
    } catch (err) {
      setError(message(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function onIgnoreSuggestion(suggestion: MappingSuggestion, ignored: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await sourcesApi.setMappingSuggestionIgnored(sourceId, suggestion.id, ignored);
      await reload(sourceId);
    } catch (err) {
      setError(message(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const nameById = new Map(programs.map((program) => [program.id, program.name]));
  const linkedExternal = new Set(mappings.map((mapping) => mapping.external_campaign_id));
  const openSuggestions = suggestions.filter((row) => !linkedExternal.has(row.external_campaign_id));
  const attentionSuggestions = openSuggestions.filter(
    (row) => row.match_kind !== "external" && row.ignored !== 1,
  );
  const otherSuggestions = openSuggestions.filter((row) => row.match_kind === "external");
  const visibleOther = otherSuggestions.filter((row) => row.ignored !== 1);
  const ignoredOther = otherSuggestions.filter((row) => row.ignored === 1);

  function suggestionCopy(suggestion: MappingSuggestion) {
    if (suggestion.match_kind === "unread") {
      return (
        suggestion.match_detail?.trim() ||
        "Couldn't read this campaign's landing URL from the advertising platform, so Capve can't tell which campaign it belongs to. Link it manually below if it's yours."
      );
    }
    if (suggestion.match_kind === "landing_url") {
      return suggestion.match_detail?.trim()
        ? `matched via landing URL — ${suggestion.match_detail}`
        : "matched via landing URL";
    }
    if (suggestion.match_kind === "name_guess") {
      return suggestion.match_detail?.trim()
        ? `name guess — ${suggestion.match_detail}`
        : "name guess from the advertising platform campaign name";
    }
    if (suggestion.match_kind === "external") {
      return suggestion.match_detail?.trim() || "not tracked by Capve";
    }
    return suggestion.match_detail?.trim() || "unmatched";
  }

  /** Real network names only — skip empty / placeholder labels like "Unread Adcash campaign". */
  function displayExternalName(suggestion: MappingSuggestion) {
    const name = suggestion.external_name?.trim();
    if (!name) return null;
    if (suggestion.match_kind === "unread" && /^unread\b/i.test(name)) return null;
    return name;
  }

  return (
    <div className="mt-6 border-t border-[var(--velo-border)] pt-4">
      <h3 className="font-semibold">Campaign IDs</h3>
      <p className="mt-1 text-sm text-[var(--velo-muted)]">
        Link each external campaign id (the id the advertising platform reports, for example 459729072) to the
        Capve campaign that uses this source. Without a link, that spend is only spread onto clicks.
        The hourly sync only covers yesterday and today in UTC. Use From and To
        above to backfill a range. Profit and ROI use imported spend on days that have it, and
        click cost on the other days.
      </p>
      {error && <ErrorBox message={error} />}
      {attentionSuggestions.length > 0 && (
        <div
          className={`campaign-alert-banner mt-3${
            attentionSuggestions.every((row) => row.match_kind === "landing_url" || row.match_kind === "name_guess")
              ? ""
              : " is-warning"
          }`}
          role="status"
        >
          <p className="font-medium">Suggested links</p>
          <ul className="mt-2 space-y-2 text-sm">
            {attentionSuggestions.map((suggestion) => (
              <li
                key={suggestion.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2"
              >
                <div className="min-w-0">
                  <span className="mono">{suggestion.external_campaign_id}</span>
                  {displayExternalName(suggestion) ? (
                    <span> ({displayExternalName(suggestion)})</span>
                  ) : null}
                  <span> — {suggestionCopy(suggestion)}</span>
                </div>
                {canWrite ? (
                  <div className="suggestion-actions flex shrink-0 items-center justify-self-end gap-2">
                    {suggestion.suggested_program_id ? (
                      <button
                        className="btn btn-secondary btn-sm"
                        type="button"
                        disabled={busy}
                        onClick={() => onLinkSuggestion(suggestion)}
                      >
                        Link to {nameById.get(suggestion.suggested_program_id) ?? "campaign"}
                      </button>
                    ) : null}
                    <button
                      className="underline text-sm whitespace-nowrap"
                      type="button"
                      disabled={busy}
                      onClick={() => onIgnoreSuggestion(suggestion, true)}
                    >
                      Ignore
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      {visibleOther.length > 0 && (
        <details className="mt-3 text-sm text-[var(--velo-muted)]">
          {/* Intentionally collapsed by default — Capve-unrelated IDs should stay out of the way. */}
          <summary>
            Other campaigns on this account (not tracked by Capve) — {visibleOther.length}
          </summary>
          <ul className="mt-2 space-y-2">
            {visibleOther.map((suggestion) => (
              <li
                key={suggestion.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2"
              >
                <div className="min-w-0">
                  <span className="mono text-[var(--velo-fg)]">{suggestion.external_campaign_id}</span>
                  {displayExternalName(suggestion) ? (
                    <span> ({displayExternalName(suggestion)})</span>
                  ) : null}
                  {suggestion.match_detail ? <span> — {suggestion.match_detail}</span> : null}
                </div>
                {canWrite ? (
                  <div className="suggestion-actions flex shrink-0 items-center justify-self-end gap-2">
                    <button
                      className="underline whitespace-nowrap"
                      type="button"
                      disabled={busy}
                      onClick={() => onIgnoreSuggestion(suggestion, true)}
                    >
                      Ignore
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      )}
      {ignoredOther.length > 0 && canWrite && (
        <details className="mt-2 text-sm text-[var(--velo-muted)]">
          <summary>Ignored other campaigns — {ignoredOther.length}</summary>
          <ul className="mt-2 space-y-2">
            {ignoredOther.map((suggestion) => (
              <li key={suggestion.id} className="flex flex-wrap items-center gap-2">
                <span className="mono text-[var(--velo-fg)]">{suggestion.external_campaign_id}</span>
                <button
                  className="underline"
                  type="button"
                  disabled={busy}
                  onClick={() => onIgnoreSuggestion(suggestion, false)}
                >
                  Show again
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {mappings.length === 0 && (
        <p className="mt-3 text-sm">No campaign ids linked: spend is only spread onto clicks.</p>
      )}
      {mappings.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Capve campaign</th>
                <th>External campaign id</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {mappings.map((mapping) => (
                <tr key={mapping.id}>
                  <td>{nameById.get(mapping.program_id) ?? mapping.program_id}</td>
                  <td className="mono">{mapping.external_campaign_id}</td>
                  <td>
                    {canWrite && (
                      <button className="underline" type="button" disabled={busy} onClick={() => onDelete(mapping.id)}>
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {canWrite && (
        <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={onAdd}>
          <label className="block space-y-2">
            <span className="text-sm font-medium text-[var(--velo-muted)]">Capve campaign</span>
            <select className="input" value={programId} onChange={(e) => setProgramId(e.target.value)} disabled={programs.length === 0}>
              {programs.length === 0 && <option value="">No campaigns use this source</option>}
              {programs.map((program) => (
                <option key={program.id} value={program.id}>{program.name}</option>
              ))}
            </select>
          </label>
          <Field
            label="External campaign id"
            value={externalId}
            onChange={(e) => setExternalId(e.target.value)}
            placeholder="459729072"
          />
          <button className="btn btn-secondary" type="submit" disabled={busy || !programId || !externalId.trim()}>
            Link campaign
          </button>
        </form>
      )}
    </div>
  );
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/** Campaign view: link with the source's macros, and manual cost updates. */
export function CampaignSourcePanel({ programId, canWrite }: { programId: string; canWrite: boolean }) {
  const [link, setLink] = useState<SourceLink | null>(null);
  const [updates, setUpdates] = useState<CostUpdate[]>([]);
  const [from, setFrom] = useState(todayIso());
  const [to, setTo] = useState(todayIso());
  const [total, setTotal] = useState("");
  const [filterDim, setFilterDim] = useState("");
  const [filterValue, setFilterValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const mountRev = useRef(0);
  const writeSeq = useRef(0);
  const pollSeq = useRef(0);
  const submitting = useRef(false);

  async function reload(mVer: number, wVer: number) {
    const [l, u] = await Promise.all([
      sourcesApi.sourceLink(programId),
      sourcesApi.costUpdates(programId),
    ]);
    if (mVer !== mountRev.current) return;
    setLink(l);
    if (wVer === writeSeq.current) setUpdates(u.cost_updates);
  }

  useEffect(() => {
    setError("");
    const mVer = ++mountRev.current;
    const wVer = ++writeSeq.current;
    pollSeq.current++;
    submitting.current = false;
    setBusy(false);
    reload(mVer, wVer).catch((err) => { if (mVer === mountRev.current) setError(message(err)); });
    return () => { mountRev.current++; };
  }, [programId]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const mVer = mountRev.current;
    pollSeq.current++;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const { cost_update } = await sourcesApi.updateCost(programId, {
        from,
        to,
        total_cents: Math.round(Number(total) * 100),
        ...(filterDim && filterValue.trim() ? { filter_dim: filterDim, filter_value: filterValue.trim() } : {}),
      });
      if (mVer !== mountRev.current) return;
      const wVer = ++writeSeq.current;
      setTotal("");
      if (cost_update.pending_adjustments) {
        setUpdates(rows => [cost_update, ...rows.filter(row => row.id !== cost_update.id)]);
      }
      await reload(mVer, wVer);
    } catch (err) {
      if (mVer === mountRev.current) setError(message(err));
    } finally {
      if (mVer === mountRev.current) {
        submitting.current = false;
        setBusy(false);
      }
    }
  }

  const pending = updates.some(update => update.pending_adjustments);
  useEffect(() => {
    if (!pending || busy) return;
    let cancelled = false;
    let polling = false;
    const timer = window.setInterval(() => {
      if (submitting.current || polling) return;
      polling = true;
      const pVer = pollSeq.current;
      sourcesApi.costUpdates(programId).then(result => {
        if (!cancelled && pVer === pollSeq.current) setUpdates(result.cost_updates);
      }).catch(() => { /* Keep the last known state and retry. */ }).finally(() => { polling = false; });
    }, 10_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [programId, pending, busy]);

  // A source token can be named like a built-in filter (e.g. Adcash `country`): keep the first.
  const filterOptions = [
    ...(link?.tokens ?? [])
      .filter((t) => t.slot !== "cost")
      .map((t) => ({ value: t.param, label: `${t.name} (${t.param})` })),
    ...Array.from({ length: 10 }, (_, i) => ({ value: `sub${i + 1}`, label: `sub${i + 1}` })),
    { value: "country", label: "Country" },
  ].filter((option, index, all) => all.findIndex((o) => o.value === option.value) === index);

  return (
    <>
    <div className="card p-5">
      <h2 className="font-semibold">Traffic source link</h2>
      {!canWrite && <ErrorBox message={error} />}
      {link?.tracking_url && (
        <div className="mt-4 space-y-2">
          <p className="text-sm text-[var(--velo-muted)]">
            Put this on the creative in the advertising platform. The platform fills the macros, and{" "}
            <span className="mono">cost=</span> is the price of that visit. The offer URL stays in
            the offer.
          </p>
          <CodeBlock>{link.tracking_url}</CodeBlock>
        </div>
      )}
      {link && !link.traffic_source_id && (
        <p className="mt-4 text-sm text-[var(--velo-muted)]">
          Set a traffic source with URL parameters on this campaign to get a link with its macros.
        </p>
      )}
    </div>

    {(canWrite || updates.length > 0) && (
      <div className="card p-5">
        <h2 className="font-semibold">
          Overwrite stored cost{" "}
          <span className="text-sm font-normal text-[var(--velo-muted)]">optional</span>
        </h2>
        {canWrite && <ErrorBox message={error} />}
        {canWrite && (
          <form className="mt-4 space-y-3" onSubmit={onSubmit}>
            <p className="text-sm text-[var(--velo-muted)]">
              Daily spend arrives on the link above, one price per visit. This replaces those stored
              prices with one total spread across the clicks.
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="From" type="date" value={from} onChange={(e) => setFrom(e.target.value)} required />
              <Field label="To" type="date" value={to} onChange={(e) => setTo(e.target.value)} required />
              <Field label="Total cost (USD)" type="number" min="0" step="0.01" value={total}
                onChange={(e) => setTotal(e.target.value)} required />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-2">
                <span className="text-sm font-medium text-[var(--velo-muted)]">Only clicks where</span>
                <select className="input" value={filterDim} onChange={(e) => setFilterDim(e.target.value)}>
                  <option value="">All clicks</option>
                  {filterOptions.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </label>
              <Field label="equals" value={filterValue} disabled={!filterDim}
                onChange={(e) => setFilterValue(e.target.value)} />
            </div>
            <button className="btn btn-secondary" disabled={busy} type="submit">Update cost</button>
          </form>
        )}

        {updates.length > 0 && (
          <div className="mt-4 overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Range</th>
                  <th>Filter</th>
                  <th>Total</th>
                  <th>Clicks</th>
                  <th>Origin</th>
                </tr>
              </thead>
              <tbody>
                {updates.map((u) => (
                  <tr key={u.id}>
                    <td className="mono text-xs">
                      {new Date(u.from_ms).toISOString().slice(0, 10)} →{" "}
                      {new Date(u.to_ms).toISOString().slice(0, 10)}
                    </td>
                    <td className="mono text-xs">
                      {u.filter_dim ? `${u.filter_dim}=${u.filter_value}` : "all"}
                    </td>
                    <td>{formatMoney(u.total_cents)}
                      {!!u.pending_adjustments && (
                        <div role="status" className="text-xs text-[var(--velo-muted)]">
                          Updating reports · {u.pending_adjustments} pending
                        </div>
                      )}
                      {!u.pending_adjustments && !!u.incomplete_adjustments && (
                        <div role="status" className="text-xs text-[var(--velo-muted)]">
                          Incomplete · {u.incomplete_adjustments} expired archive{" "}
                          {u.incomplete_adjustments === 1 ? "day" : "days"}
                        </div>
                      )}
                    </td>
                    <td>{u.clicks_updated}</td>
                    <td>{u.origin === "api" ? "API sync" : "Manual"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )}
    </>
  );
}
