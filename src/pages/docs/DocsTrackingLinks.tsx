import { Link } from "react-router-dom";
import { CodeBlock } from "../../components/CodeBlock";
import { appBaseUrl, GITHUB_REPO_URL } from "../../lib/constants";
import { buildPostbackUrl, buildTrackingUrl } from "../../lib/tracking";

export function DocsTrackingLinks() {
  const base = appBaseUrl();
  return (
    <>
      <h1>Tracking links</h1>
      <p>
        Each affiliate gets a short link. When clicked, Capve records the visit, assigns a click
        ID, and redirects to your campaign destination URL.
      </p>
      <p>For a worked example, read <Link to="/docs/click-ids">Click IDs &amp; SubIDs</Link>.</p>
      <h2>Campaign links</h2>
      <p>
        Campaigns also have a public <code>/c/:key</code> link. Copy the campaign's generated
        traffic source link to include its source macros.{" "}
        <Link to="/docs/start-a-campaign">Start a campaign</Link> is the minimum setup. See{" "}
        <Link to="/docs/campaigns">multi-provider campaigns</Link> to combine several networks and
        offers, or <Link to="/docs/ab-test-creatives">A/B test creatives</Link> when each landing
        URL needs its own <code>cr=</code> link.
      </p>
      <CodeBlock>{`${base}/c/{campaign_key}`}</CodeBlock>
      <h2>Affiliate link format</h2>
      <CodeBlock>{buildTrackingUrl(base, "{affiliate_code}")}</CodeBlock>
      <h2>Redirect parameters</h2>
      <p>Capve appends these query parameters to your destination URL:</p>
      <ul>
        <li>
          <code>velo_ref</code> — affiliate code (legacy / readable)
        </li>
        <li>
          <code>click_id</code> — unique click token (use this for postbacks)
        </li>
      </ul>
      <h2>Same-host deep links</h2>
      <p>
        Optional <code>?url=</code> override is allowed only when the host matches your campaign
        destination (prevents open redirects).
      </p>
      <CodeBlock>{`${buildTrackingUrl(base, "abc123")}?url=${encodeURIComponent("https://yourapp.com/checkout?plan=pro")}`}</CodeBlock>
      <h2>Click parameters</h2>
      <p>
        Traffic sources can append <code>sub1</code>…<code>sub10</code>, their own click ID as{" "}
        <code>clickid</code> (or <code>external_id</code>) and the click cost as{" "}
        <code>cost</code> (currency units, e.g. <code>0.05</code>). Per-click cost overrides the
        source&apos;s fixed CPC/CPM in reports. Country, region, city, ISP, device, OS, browser and
        referrer are captured automatically; reports can be grouped by any of them.
      </p>
      <p className="text-sm text-[var(--velo-muted)]">
        Example with Adcash macros:
      </p>
      <CodeBlock>{`${buildTrackingUrl(base, "abc123")}?sub1=[zone]&clickid=[clickid]&cost=[redirection_cost]`}</CodeBlock>
      <h2>Lander and offer URL macros</h2>
      <p>
        Lander, offer and destination URLs support <code>{"{clickid}"}</code> /{" "}
        <code>{"{click_id}"}</code>, <code>{"{campaign_id}"}</code>, <code>{"{offer_id}"}</code>,{" "}
        <code>{"{lander_id}"}</code>, <code>{"{country}"}</code>, <code>{"{external_id}"}</code>,{" "}
        <code>{"{sub1}"}</code>…<code>{"{sub10}"}</code> and <code>{"{lp_click_url}"}</code>.
      </p>
      <h2>Lander → offer (LP click)</h2>
      <p>
        On lander + offer paths, link the lander&apos;s CTA to the LP click URL. Capve counts the
        LP click and redirects to the offer chosen for that click&apos;s path. Pass it to your
        lander with <code>{"?next={lp_click_url}"}</code>, or build it from the{" "}
        <code>click_id</code> query parameter:
      </p>
      <CodeBlock>{`${base}/lp/{click_id}`}</CodeBlock>
      <h2>Network postback configuration</h2>
      <p>
        Configure the affiliate network to send postbacks to Capve when a conversion happens. Use the
        network&apos;s own macros for the click ID and payout. Do not copy{" "}
        <code>{"{click_id}"}</code> or <code>{"{payout}"}</code> literally.
      </p>
      <CodeBlock>{buildPostbackUrl(base)}</CodeBlock>
      <p className="text-sm text-[var(--velo-muted)]">
        Replace <code>{"{click_id}"}</code>, <code>{"{payout}"}</code>, and{" "}
        <code>{"{status}"}</code> with the network&apos;s actual macros. Examples:
      </p>
      <ul className="text-sm text-[var(--velo-muted)]">
        <li>
          <strong>TUNE / HasOffers:</strong> <code>{"cnv_id={aff_sub}&payout={payout}"}</code>
        </li>
        <li>
          <strong>Everflow:</strong> <code>{"cnv_id={sub1}&payout={payout_amount}"}</code>
        </li>
        <li>
          <strong>Affilka (YesPlay):</strong> If your offer URL uses{" "}
          <code>{"?subid1={click_id}"}</code>, send{" "}
          <code>{"cnv_id=${subid1}"}</code> (Affilka macros use <code>{"${...}"}</code>). Pass a
          numeric payout or omit it.
        </li>
      </ul>
      <h2 id="tracking-domain">Your own tracking domain</h2>
      <p>
        Links can run on a hostname you own, such as <code>track.example.com</code>, instead of{" "}
        {new URL(base).host}. It serves only <code>/r</code>, <code>/c</code>, <code>/lp</code> and{" "}
        <code>/click</code>; every other path returns 404, so it never exposes your dashboard.
      </p>
      <ol>
        <li>
          In <Link to="/app/settings">Settings</Link> → Tracking domains, add the hostname. Use a
          subdomain: most DNS providers don&apos;t allow a CNAME on the root domain.
        </li>
        <li>
          At your DNS provider, add the CNAME record Capve shows (disable any orange-cloud or proxy
          toggle so the record stays DNS-only).
        </li>
        <li>
          Once the record is live, Capve issues the HTTPS certificate, usually within a few minutes,
          and the domain turns <strong>Active</strong>.
        </li>
        <li>
          Pick the domain on a campaign&apos;s Tracking tab. Its campaign link, affiliate links, LP
          click URL and postback URL then use the domain.
        </li>
      </ol>
      <p className="text-sm text-[var(--velo-muted)]">
        Self-hosted installs without automatic certificate provisioning configure custom hostnames
        directly in their hosting setup. See the{" "}
        <a href={`${GITHUB_REPO_URL}/blob/main/docs/tracking-domains.md`} rel="noreferrer" target="_blank">
          tracking domains guide
        </a>
        .
      </p>
    </>
  );
}
