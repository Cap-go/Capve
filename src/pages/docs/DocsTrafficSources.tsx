import { Link } from "react-router-dom";
import { CodeBlock } from "../../components/CodeBlock";
import { appBaseUrl } from "../../lib/constants";

export function DocsTrafficSources() {
  const base = appBaseUrl();
  return (
    <>
      <h1>Traffic sources, tokens and cost</h1>
      <p>
        Create a traffic source from a template (Adcash, PropellerAds, RichAds, Zeropark,
        TrafficStars, Facebook, Google Ads, TikTok). The template sets the cost model, the outgoing
        postback and <strong>named tokens</strong>: each source URL parameter is stored in a sub
        slot and shown by name in reports.
      </p>

      <p>
        Read <Link to="/docs/start-a-campaign">Start a campaign</Link> for the minimum setup,{" "}
        <Link to="/docs/campaigns">multi-provider campaigns</Link> for several offers, and{" "}
        <Link to="/docs/click-ids">Click IDs &amp; SubIDs</Link> before mapping your source's ID.
      </p>
      <h2>Cost currency</h2>
      <p>
        Each traffic source has an account currency (ISO code, USD until you change it). Click cost
        from the source&apos;s <code>{"{cost}"}</code> macro stays in that currency. Set it under{" "}
        <strong>Traffic sources</strong>, in the source row or in{" "}
        <strong>URL parameters → Account currency</strong>. A table that mixes sources shows each
        cost on its own, for example €22.75 + $77.71. Profit is in the traffic source's currency:
        Adcash in EUR, PropellerAds in USD. When revenue is USD and the cost is EUR, each day's
        revenue is converted at the same ECB euro/dollar rate as Spend € and Spend $, then the cost
        is subtracted. A day with no stored rate uses the nearest rate already loaded for the
        report, then the newest rate already stored. Profit is the two amounts side by side only
        when no rate exists at all, and it is never n/a. Click cost is not converted. Imported API spend is stored in the
        network wallet currency (Adcash EUR, PropellerAds USD) and shown as Spend € or Spend $.
        The matching column is the amount the network sent. The other column is converted at the
        ECB euro/dollar rate for that stats day, or the previous business day when the market was
        closed. EUR and USD are never added together. A total that includes both shows them
        separately, for example −€10.00 + −$4.00.
        Reg cost is Spend € divided by registrations, and FTD cost is Spend € divided by
        first-time deposits. Each is blank when that count is 0 or Spend € is missing. The
        total row divides the Spend € total by the count total.
      </p>
      <h2>Named tokens</h2>
      <p>The Adcash template maps:</p>
      <table className="table">
        <thead>
          <tr>
            <th>Param</th>
            <th>Name</th>
            <th>Stored in</th>
          </tr>
        </thead>
        <tbody>
          <tr><td className="mono">zoneid</td><td>Zone</td><td className="mono">sub1</td></tr>
          <tr><td className="mono">campaignid</td><td>Campaign</td><td className="mono">sub2</td></tr>
          <tr><td className="mono">country</td><td>Country</td><td className="mono">sub3</td></tr>
          <tr><td className="mono">creativeid</td><td>Creative</td><td className="mono">sub4</td></tr>
          <tr><td className="mono">cost</td><td>Cost</td><td className="mono">cost</td></tr>
          <tr><td className="mono">clickid</td><td>Click ID</td><td className="mono">external_id</td></tr>
        </tbody>
      </table>
      <p>
        Campaigns using the source get a tracking URL with the source's macros appended (campaign
        view → <em>Traffic source link</em>):
      </p>
      <CodeBlock>{`${base}/c/casino_ab12cd34?zoneid=[zone]&campaignid=[campaign]&country=[country]&creativeid=[ban]&cost=[redirection_cost]&clickid=[clickid]`}</CodeBlock>
      <p>
        <code>creativeid</code> is the ad creative. Adcash fills <code>[ban]</code> (Creative ID in{" "}
        <a href="https://support.adcash.com/en/articles/41-campaign-url-macros" target="_blank" rel="noreferrer">Campaign URL Macros</a>
        ). PropellerAds fills <code>{"{bannerid}"}</code> (unique ID of the creative in{" "}
        <a href="https://help.propellerads.com/en/articles/1954809-how-to-integrate-propellerads-s2s-conversion-tracking" target="_blank" rel="noreferrer">
          S2S conversion tracking
        </a>
        ). Existing sources pick the token up on the next load: it is appended on a free sub id, and
        the parameters already in the link stay where they are. Regenerate the tracking link and
        paste it into the network. Old links keep working; those clicks show as{" "}
        <em>No creative id</em> until the new link is live.
      </p>
      <p>
        If a format does not offer that macro (PropellerAds lists the tokens for the format under
        the Target URL field), give each creative its own landing URL and set{" "}
        <code>creative=A</code>, <code>creative=B</code> or <code>creative=C</code>. Capve stores
        that value in the same Creative slot when <code>creativeid</code> is empty. The campaign{" "}
        <strong>Creatives</strong> tab compares clicks, registrations, FTDs, revenue, both conversion rates
        and cost, and marks the leader with a two-proportion z-test hint.
      </p>
      <p>
        To send each landing page to its own URL, open the campaign and add a creative: a name and
        the destination, with the same <code>{"{clickid}"}</code> placeholders as the campaign URL.
        Each creative has a stable id and a copy of the tracking link above with <code>cr=</code> and
        that id. An active creative is where the click goes, and that click skips path rotation.
        If it is off, archived or unknown, the click follows paths, rules, the safe page and the
        campaign destination, the same as a click without <code>cr</code>. The click still stores
        the id that came in. Archiving keeps the creative and its history. Network creative ids
        keep working on clicks that do not use <code>cr</code>.{" "}
        <Link to="/docs/ab-test-creatives">A/B test creatives</Link> walks through adding the URLs,
        copying each link, and reading the leader.
      </p>
      <p>
        On each click the mapped params are copied into their slot, so <code>Group by → Zone (sub1)</code>{" "}
        works in reports and <code>{"{external_id}"}</code> in the outgoing postback returns the
        source's click id. Templates marked <em>check macros</em> use names we could not verify:
        compare them with the source's tracking settings and edit the tokens in{" "}
        <strong>Traffic sources → URL parameters</strong>.
      </p>
      <div className="docs-callout">
        <strong>Adcash postbacks</strong>
        <p>
          The Adcash template creates a <code>registration</code> postback and an <code>ftd</code>{" "}
          postback. Both use{" "}
          <code>https://www.adcash.com/script/register_event.php?key=YOUR_KEY&amp;cid={"{external_id}"}</code>.
          Replace <code>YOUR_KEY</code> on each with that event's conversion key from Adcash →
          Conversion tracking. Payout is left off; append <code>&amp;payout={"{payout}"}</code> only
          when sending revenue. <code>cid={"{external_id}"}</code> is Adcash's click id, from{" "}
          <code>clickid=[clickid]</code> on the campaign link. <code>cid={"{click_id}"}</code> sends
          Capve's <code>clk_…</code> id, and Adcash does not match the conversion.
        </p>
      </div>

      <h2>Affiliate network templates</h2>
      <p>
        Network templates (generic, TUNE/HasOffers, Everflow, CAKE, Affise, Cellxpert, Affilka,
        MyAffiliates) give the offer URL parameter and the incoming postbacks with the network's
        macros, one per event:
      </p>
      <CodeBlock label="Offer URL (in Capve)">{"https://casino.example/?aff_sub={click_id}"}</CodeBlock>
      <CodeBlock label="Default postback (in the network)">{`${base}/click?cnv_id={aff_sub}&payout={payout}`}</CodeBlock>
      <CodeBlock label="Registration postback">{`${base}/click?cnv_id={aff_sub}&payout={payout}&event=registration`}</CodeBlock>
      <CodeBlock label="FTD postback">{`${base}/click?cnv_id={aff_sub}&payout={payout}&event=ftd`}</CodeBlock>

      <h2>Cost updates</h2>
      <p>
        Set the real spend for a campaign over a date range, optionally for one token value (e.g.
        one zone). The total is spread evenly over the matching clicks and{" "}
        <strong>replaces</strong> their cost, so cost, profit, ROI and CPC in every report follow.
        Clicks outside the range or filter keep their cost.
      </p>
      <CodeBlock>{`curl -X POST ${base}/api/campaigns/prg_…/costs \\
  -H "Authorization: Bearer capve_…" -H "Content-Type: application/json" \\
  -d '{"date":"2026-10-14","total_cents":4250,"filter_dim":"zoneid","filter_value":"9001"}'`}</CodeBlock>
      <p>
        <code>filter_dim</code> is a token param of the campaign's source (<code>zoneid</code>) or a
        click field (<code>sub1</code>…<code>sub10</code>, <code>country</code>,{" "}
        <code>external_id</code>). Use <code>from</code>/<code>to</code> (ISO or Unix ms) for a
        range. <code>GET /api/campaigns/:id/costs</code> lists past updates.
      </p>
      <h3>From a report row</h3>
      <p>
        In <strong>Reports → Breakdown</strong>, group by a token, country or external ID and use{" "}
        <strong>Set cost</strong> on a row. It sends the same update for that value over the
        report's date range. Rows grouped by a token also have <strong>Blacklist</strong>, which adds
        the zone to the campaign's blacklist export. Group by <strong>Path</strong> to pause or resume
        a path; a paused path gets no new traffic and keeps its stats.
      </p>

      <h2>Cost on the campaign URL</h2>
      <p>
        The traffic-source link carries the price of each visit. That does not need an API key.
        Adcash fills <code>cost=[redirection_cost]</code> with the price of that redirect, in the
        wallet currency. In <strong>URL parameters</strong>, the Cost row's source macro is{" "}
        <code>[redirection_cost]</code>. Save, then paste each campaign's{" "}
        <strong>Traffic source link</strong> into the Adcash campaign. Adcash keeps
        calling the previous URL until you paste the new one.
      </p>
      <p>
        Capve stores that price on the click, including a fraction of a cent. A pop at €0.001 is
        kept and the report total is the sum of the visits. Clicks already saved with no price
        stay at 0. The Reporting API below copies Adcash's spending total instead.
      </p>

      <h2>Cost from the traffic source API</h2>
      <p>
        Spending API is on every traffic source, including custom sources and sources created from
        any template. The Cost API dropdown lists every registered provider. Pick one, paste its
        token, and link each external campaign id under Campaign IDs. The key is encrypted with{" "}
        <code>AUTH_SECRET</code> and never returned; after rotating <code>AUTH_SECRET</code>, enter
        it again. An hourly cron imports yesterday and today (UTC) for every source with a cost
        provider and a stored key, including sources with no campaign id linked.{" "}
        <strong>Sync cost now</strong>{" "}
        (or <code>POST /api/sources/:id/sync-cost</code>) runs the same import on demand. Leave
        From and To empty for that default window, or set both to backfill an inclusive range.
      </p>
      <p>
        Linked campaign ids are stored as daily spend and impressions and do not replace the
        per-click price. Unlinked ids are spread onto matching clicks, using the tokens marked{" "}
        <em>Source campaign id</em> and <em>Zone id</em>. Spend is stored in cents in the
        network&apos;s currency: Adcash as EUR, PropellerAds as USD. Reports put that amount in
        Spend € or Spend $ and convert only the other column at the ECB rate for each stats day.
        EUR and USD are never added together.
      </p>
      <p>
        Adcash: open <strong>Settings → API Tokens</strong>, turn on <strong>Reporting API</strong>{" "}
        (“Get your campaign data through the Reporting API”), and paste that token. Capve exchanges
        it for a short-lived access token and reads <code>spending</code> per campaign per day.
        Client API creates campaigns; Capve does not call it for spend. The Adcash template
        pre-selects Cost API → Adcash.
      </p>
      <p>
        PropellerAds: create a token in <strong>Profile → API Access</strong> and paste it. The
        PropellerAds template pre-selects Cost API → PropellerAds and account currency USD.
        Statistics are requested in UTC. <code>spent</code> is stored as USD, so Spend $ is the
        amount PropellerAds sent and Spend € is the ECB conversion. The Adcash template
        pre-selects account currency EUR. Adcash <code>spending</code> is stored as EUR, so
        Spend € is the amount Adcash sent. Changing account currency does not relabel rows
        already imported.
      </p>

      <h2>API and MCP</h2>
      <ul>
        <li><code>GET /api/sources/templates</code> — <code>list_source_templates</code></li>
        <li><code>POST /api/sources/from-template</code> — <code>create_traffic_source_from_template</code></li>
        <li><code>POST /api/sources/networks/from-template</code> — <code>create_network_from_template</code></li>
        <li><code>GET|PUT /api/sources/:id/settings</code> — <code>get_traffic_source_settings</code>, <code>update_traffic_source_settings</code></li>
        <li><code>POST /api/sources/:id/sync-cost</code> — <code>sync_traffic_source_cost</code> (<code>date</code>, or <code>from</code> and <code>to</code>)</li>
        <li><code>GET /api/sources/:id/campaigns</code> — <code>list_traffic_source_campaigns</code></li>
        <li><code>GET /api/campaigns/:id/source-link</code> — <code>get_campaign_source_link</code></li>
        <li><code>GET|POST /api/campaigns/:id/costs</code> — <code>list_cost_updates</code>, <code>update_campaign_cost</code></li>
      </ul>
      <p>
        See <Link to="/docs/mcp">MCP server</Link> to connect an assistant.
      </p>
    </>
  );
}
