import { Link } from "react-router-dom";
import { Icon } from "../components/Icon";
import {
  AFFILIATE_PLATFORM_INTEGRATIONS,
  AI_CLIENT_INTEGRATIONS,
  ALL_INTEGRATIONS,
  DIRECT_AD_NETWORKS,
  HERO_LOGOS,
  INTEGRATION_TRADEMARK_NOTE,
  TEMPLATE_AD_NETWORKS,
  type IntegrationItem,
} from "./content/integrations";
import { SectionHeading } from "./blocks";

/** Renders either a wordmark logo or an icon + brand label with consistent optical balance. */
export function IntegrationMark({
  item,
  compact = false,
  showSubtitle = true,
}: {
  item: IntegrationItem;
  compact?: boolean;
  showSubtitle?: boolean;
}) {
  if (item.logoFormat === "wordmark") {
    const height = compact ? Math.round((item.logoHeight ?? 22) * 0.82) : (item.logoHeight ?? 22);
    return (
      <span className="inline-flex items-center gap-2">
        <img
          alt={item.subtitle ? `${item.name} (${item.subtitle})` : item.name}
          className="w-auto object-contain"
          decoding="async"
          loading="lazy"
          src={item.logo}
          style={{ height: `${height}px`, maxWidth: compact ? "118px" : "152px" }}
        />
        {!compact && showSubtitle && item.subtitle && (
          <span className="text-xs font-medium text-[var(--velo-muted)]">{item.subtitle}</span>
        )}
      </span>
    );
  }
  const iconSize = compact ? 18 : 22;
  return (
    <span className="inline-flex items-center gap-2">
      <img
        alt=""
        aria-hidden="true"
        className="shrink-0 object-contain"
        decoding="async"
        height={iconSize}
        loading="lazy"
        src={item.logo}
        style={{ height: `${iconSize}px`, width: `${iconSize}px` }}
        width={iconSize}
      />
      <span className={compact ? "text-[13.5px] font-semibold tracking-tight text-[var(--velo-ink)]" : "text-[15px] font-semibold tracking-tight text-[var(--velo-ink)]"}>
        {item.name}
      </span>
      {!compact && showSubtitle && item.subtitle && (
        <span className="text-xs font-medium text-[var(--velo-muted)]">{item.subtitle}</span>
      )}
    </span>
  );
}

/** High-trust horizontal logo strip directly below the homepage hero. */
export function HeroLogoStrip() {
  return (
    <div className="mt-8 border-t border-[var(--velo-border)] pt-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-[var(--velo-muted)]">
          Connects with the ad networks, affiliate platforms &amp; AI tools you already run
        </p>
        <Link className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--velo-ink)] hover:underline underline-offset-4" to="/integrations">
          All {ALL_INTEGRATIONS.length} integrations
          <Icon name="arrow" size={12} />
        </Link>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {HERO_LOGOS.map((item) => (
          <Link
            key={item.id}
            className="mk-logo-tile mk-logo-tile-hero"
            title={`${item.name}${item.subtitle ? ` (${item.subtitle})` : ""}`}
            to={`/integrations#${item.category}`}
          >
            <IntegrationMark compact item={item} showSubtitle={false} />
          </Link>
        ))}
      </div>
    </div>
  );
}

/** Compact row of logo pills for feature subpages. */
export function InlineLogoRow({
  items,
  label,
  href = "/integrations",
}: {
  items: IntegrationItem[];
  label: string;
  href?: string;
}) {
  return (
    <div className="mt-8 rounded-2xl border border-[var(--velo-border)] bg-white p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm font-semibold tracking-tight">{label}</p>
        <Link className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--velo-muted)] hover:text-[var(--velo-ink)]" to={href}>
          View all integrations
          <Icon name="arrow" size={12} />
        </Link>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        {items.map((item) => (
          <Link key={item.id} className="mk-logo-tile" to={`/integrations#${item.category}`}>
            <IntegrationMark compact item={item} showSubtitle={false} />
          </Link>
        ))}
      </div>
    </div>
  );
}

/** Grid of all 11 MCP AI clients. On dark surfaces each icon sits on a crisp white badge. */
export function AiClientLogoGrid({
  variant = "dark",
  columns = 4,
}: {
  variant?: "dark" | "light";
  columns?: 3 | 4;
}) {
  const isDark = variant === "dark";
  const gridCols = columns === 3 ? "grid-cols-2 gap-2.5 sm:grid-cols-3" : "grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4";
  return (
    <div className={`grid ${gridCols}`}>
      {AI_CLIENT_INTEGRATIONS.map((client) => (
        <Link
          key={client.id}
          className={isDark ? "mk-ai-chip-dark" : "mk-ai-chip-light"}
          to={client.docHref}
        >
          <span className={isDark ? "mk-ai-badge-dark" : "mk-ai-badge-light"}>
            <img
              alt=""
              aria-hidden="true"
              className="h-[18px] w-[18px] object-contain"
              decoding="async"
              height={18}
              loading="lazy"
              src={client.logo}
              width={18}
            />
          </span>
          <span className="min-w-0 truncate text-[13px] font-semibold">
            {client.name}
          </span>
        </Link>
      ))}
    </div>
  );
}

/** Flagship homepage section highlighting direct ad networks, templates, and affiliate platforms. */
export function IntegrationsShowcase() {
  return (
    <section className="border-y border-[var(--velo-border)] bg-white py-16 sm:py-24" id="integrations">
      <div className="mx-auto w-full max-w-6xl px-4 sm:px-6">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <SectionHeading
            kicker="Integrations"
            title="Real control across your traffic and affiliate stack."
            lead="Pause campaigns, adjust zone bids, sync hourly ad spend, and standardize registration and FTD postbacks from one dashboard."
          />
          <Link className="btn btn-secondary mk-btn-lg shrink-0" to="/integrations">
            Explore all {ALL_INTEGRATIONS.length} integrations
            <Icon name="arrow" size={15} />
          </Link>
        </div>

        {/* Tier 1: Direct API Control & Spend Sync */}
        <div className="mt-12">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <span className="mk-tier-dot mk-tier-dot-direct" aria-hidden="true" />
            <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--velo-ink)]">
              Direct ad-network control &amp; spend sync
            </h3>
            <span className="mk-muted text-sm">Manage live campaigns, bids and exclusions from Capve or MCP.</span>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {DIRECT_AD_NETWORKS.map((item) => (
              <Link className="mk-card mk-integration-card p-5" key={item.id} to="/integrations#ad-networks">
                <div className="flex h-10 items-center">
                  <IntegrationMark item={item} showSubtitle={false} />
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {item.capabilities.slice(0, 3).map((cap) => (
                    <span
                      key={cap}
                      className={cap.includes("Direct") ? "mk-cap-badge mk-cap-badge-accent" : "mk-cap-badge"}
                    >
                      {cap}
                    </span>
                  ))}
                </div>
                <p className="mk-muted mt-3 text-[13.5px] leading-relaxed">{item.description}</p>
              </Link>
            ))}
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2.5 rounded-2xl border border-[var(--velo-border)] bg-[var(--velo-bg)] px-4 py-3.5">
            <span className="w-full text-xs font-semibold uppercase tracking-wide text-[var(--velo-muted)] sm:mr-1 sm:w-auto">
              Paid traffic templates
            </span>
            {TEMPLATE_AD_NETWORKS.map((item) => (
              <Link key={item.id} className="mk-logo-tile" to="/integrations#ad-networks">
                <IntegrationMark compact item={item} showSubtitle={false} />
              </Link>
            ))}
            <span className="mk-muted w-full text-xs sm:ml-auto sm:w-auto">Pre-mapped URL tokens &amp; click IDs</span>
          </div>
        </div>

        {/* Tier 2: Affiliate Platforms & Postback Presets */}
        <div className="mt-12">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <span className="mk-tier-dot mk-tier-dot-preset" aria-hidden="true" />
            <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--velo-ink)]">
              Affiliate platforms &amp; postback presets
            </h3>
            <span className="mk-muted text-sm">Editable S2S templates for registrations, FTDs and payouts.</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {AFFILIATE_PLATFORM_INTEGRATIONS.map((item) => (
              <Link className="mk-card mk-integration-card flex flex-col p-4" key={item.id} to="/integrations#affiliate-platforms">
                <div className="flex h-9 items-center">
                  <IntegrationMark item={item} showSubtitle={false} />
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  {item.subtitle && (
                    <span className="mk-cap-badge">{item.subtitle}</span>
                  )}
                  <span className="mk-cap-badge">{item.capabilities[0]}</span>
                </div>
                <p className="mk-muted mt-2 text-xs leading-relaxed">{item.capabilities.slice(1).join(" · ") || item.description}</p>
              </Link>
            ))}
            <Link className="mk-card mk-integration-card flex flex-col justify-between border-dashed p-4" to="/docs/api/convert">
              <div>
                <div className="flex h-9 items-center gap-2">
                  <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--color-ink)] text-[var(--color-brand)]">
                    <Icon name="code" size={14} />
                  </span>
                  <span className="text-[15px] font-semibold tracking-tight">Custom S2S &amp; API</span>
                </div>
                <p className="mk-muted mt-2.5 text-xs leading-relaxed">
                  Any network with a postback URL, plus idempotent JSON <code className="mk-inline-code">/api/v1/convert</code>.
                </p>
              </div>
              <span className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-[var(--velo-ink)]">
                Read postback docs <Icon name="arrow" size={12} />
              </span>
            </Link>
          </div>
        </div>

        <p className="mk-muted mt-6 text-xs leading-relaxed">{INTEGRATION_TRADEMARK_NOTE}</p>
      </div>
    </section>
  );
}
