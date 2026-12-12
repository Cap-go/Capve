import { Container, CtaBand, PageHero } from "../blocks";
import { DIRECTORY_BADGES } from "../content/badges";
import { MarketingLayout } from "../Layout";

/**
 * Hidden page for third-party directory badges: noindex,follow (registry.ts), not in nav, footer or sitemap.
 * Badge links are plain followable anchors so directories can verify the backlink. Add badges in content/badges.ts.
 */
export function FeaturedPage() {
  return (
    <MarketingLayout>
      <PageHero
        crumbs={[{ label: "Home", href: "/" }, { label: "Capve on the web" }]}
        eyebrow="Capve on the web"
        lead="Directories and launch sites where you can find Capve, read what others think and leave a review or an upvote."
        title="As featured on."
      />
      <section className="pb-16 sm:pb-24">
        <Container>
          {DIRECTORY_BADGES.length > 0 ? (
            <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Directory listings">
              {DIRECTORY_BADGES.map((badge) => (
                <li key={badge.href}>
                  <a className="mk-card flex h-full flex-col items-center justify-center gap-4 p-6 text-center" href={badge.href} rel="noopener" target="_blank">
                    <img
                      alt={badge.alt}
                      className="h-auto max-h-16 w-auto max-w-full"
                      height={badge.height}
                      loading="lazy"
                      src={badge.imgSrc}
                      width={badge.width}
                    />
                    <span className="mk-muted text-sm font-semibold">{badge.name}</span>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <div className="mk-card mx-auto max-w-2xl p-8 text-center">
              <h2 className="text-[17px] font-semibold tracking-tight">Listings are on their way</h2>
              <p className="mk-muted mt-2 text-[15px] leading-relaxed">
                Capve is being added to software directories and launch sites. Their badges will show up here as each listing goes live.
              </p>
            </div>
          )}
        </Container>
      </section>
      <CtaBand />
    </MarketingLayout>
  );
}
