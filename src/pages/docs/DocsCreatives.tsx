import { Link } from "react-router-dom";
import { CodeBlock } from "../../components/CodeBlock";
import { appBaseUrl } from "../../lib/constants";

export function DocsCreatives() {
  const base = appBaseUrl();

  return (
    <>
      <h1>A/B test creatives</h1>
      <p className="docs-lead">
        Brands send creatives as landing URLs. Add one creative per URL on the campaign. Each
        one gets its own tracking link, and the Creatives A/B table tells you which to keep.
      </p>
      <p>
        The campaign itself is the one in{" "}
        <Link to="/docs/start-a-campaign">Start a campaign</Link>: a destination URL, a traffic
        source (Adcash or PropellerAds), and the postbacks already in place. This page only
        adds the extra landings.
      </p>

      <h2>Add one creative per URL</h2>
      <p>
        Open the campaign and click <strong>Creatives</strong>. The first card is also titled{" "}
        <strong>Creatives</strong>. For each landing URL the brand sent, fill{" "}
        <strong>Name</strong> and <strong>Destination URL</strong>, then click{" "}
        <strong>Add creative</strong>. Put <code>{"{click_id}"}</code> or{" "}
        <code>{"{clickid}"}</code> in the brand&apos;s click-id parameter, the same placeholder
        as the campaign destination. Capve fills it on the way out.
      </p>
      <p>Three landings is a normal test. One row each:</p>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Destination URL</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Brand X - landing A</td>
            <td>
              <code>{"https://brand.example/a?cid={clickid}"}</code>
            </td>
          </tr>
          <tr>
            <td>Brand X - landing B</td>
            <td>
              <code>{"https://brand.example/b?cid={clickid}"}</code>
            </td>
          </tr>
          <tr>
            <td>Brand X - landing C</td>
            <td>
              <code>{"https://brand.example/c?cid={clickid}"}</code>
            </td>
          </tr>
        </tbody>
      </table>
      <p>
        The name field&apos;s own placeholder is <code>Brand X - landing A</code>, and the URL
        field&apos;s is <code>https://brand.example/landing?cid={"{clickid}"}</code>. Use the
        parameter the brand actually stores if it is not <code>cid</code>. An empty list says{" "}
        <em>No creatives yet. Add the landing URL the brand sent.</em>
      </p>

      <h2>Copy each creative&apos;s link</h2>
      <p>
        Each creative shows <code>cr=</code> and its id, then a tracking link. Copy that link.
        It is the campaign&apos;s traffic-source link with <code>cr</code> and the creative id
        added. The Adcash and PropellerAds macros stay in the link, unencoded.
      </p>
      <CodeBlock label="Adcash creative">{`${base}/c/YOUR_CAMPAIGN_KEY?zoneid=[zone]&campaignid=[campaign]&country=[country]&creativeid=[ban]&cost=[redirection_cost]&clickid=[clickid]&cr=cr_EXAMPLE`}</CodeBlock>
      <p>
        A PropellerAds creative is the same idea: that source&apos;s macros, including{" "}
        <code>creativeid={"{bannerid}"}</code> and <code>clickid={"${SUBID}"}</code>, then{" "}
        <code>&amp;cr=cr_EXAMPLE</code>. Copy the link from the creative. Do not build it by
        hand.
      </p>
      <p>
        In Adcash or PropellerAds, add each link as its own creative or ad. Three Capve
        creatives means three ads. Do not point every ad at the campaign URL without{" "}
        <code>cr</code>, or the test has nothing to compare.
      </p>
      <p>
        The copied link is a campaign link (<code>/c/…</code>). Affiliate links on{" "}
        <strong>Tracking</strong> (<code>/r/…</code>) ignore <code>cr</code>.
      </p>

      <h2>Turn a creative on or off</h2>
      <p>
        The status pill reads <strong>On</strong>, <strong>Off</strong>, or{" "}
        <strong>Archived</strong>. <strong>Turn off</strong> keeps the creative and the clicks
        it already has. Later clicks on that link do not use its destination. They follow the
        campaign as if the link had no <code>cr</code>: paths, rules, the safe page, and the
        campaign destination. The click still stores the id, so it stays on this creative in
        the A/B table. <strong>Turn on</strong> sends clicks to the destination again. While a
        creative is On, the click uses that destination and skips path rotation. A safe page,
        when the campaign has one, still replaces that destination.
      </p>
      <p>
        An unknown <code>cr</code>, or an id from another campaign, is treated the same as
        off: the visitor follows the campaign, and the id that arrived is still stored.
      </p>

      <h2>Archive keeps the history</h2>
      <p>
        <strong>Archive</strong> asks you to confirm. The creative stays in the list, including
        when it has no clicks. It is not deleted. Later clicks on its link follow the campaign,
        the same as off, and still record the id. <strong>Turn on</strong> brings an archived
        creative back.
      </p>
      <p>
        Open <strong>History</strong> on the creative. The table columns are{" "}
        <strong>When</strong>, <strong>Change</strong>, <strong>Name</strong>,{" "}
        <strong>URL</strong> and <strong>Status</strong>. Change is <strong>Created</strong>,{" "}
        <strong>Name</strong>, <strong>URL</strong>, or <strong>On/off</strong>. Turning a
        creative off, on, or archiving it is an On/off row. Status in that row is On, Off, or
        Archived. Archive appends a row. It does not remove earlier ones.
      </p>

      <h2>Read the Creatives A/B table</h2>
      <p>
        The second card on the tab is <strong>Creatives A/B</strong>. The{" "}
        <strong>Date range</strong> menu is <strong>Last 7 days</strong>,{" "}
        <strong>Last 14 days</strong> (the default), <strong>Last 30 days</strong>, or{" "}
        <strong>All time</strong>. Counts, rates, and the z-test use that range. A creative
        you added with no clicks in the range still has a row of zeros.
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Column</th>
            <th>What it is</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Creative</td>
            <td>
              The name you gave it. The id is shown beside the name. A{" "}
              <strong>Leader</strong> badge marks the one ahead.
            </td>
          </tr>
          <tr>
            <td>Status</td>
            <td>On, Off, Archived, or an em dash when the row is not a Capve creative.</td>
          </tr>
          <tr>
            <td>Clicks</td>
            <td>Human clicks. Bot clicks are left out of this column and of both rates.</td>
          </tr>
          <tr>
            <td>Reg</td>
            <td>Registration events.</td>
          </tr>
          <tr>
            <td>FTD</td>
            <td>FTD events.</td>
          </tr>
          <tr>
            <td>CR (reg/clicks)</td>
            <td>Registrations divided by clicks.</td>
          </tr>
          <tr>
            <td>CR (FTD/reg)</td>
            <td>FTDs divided by registrations. Blank when there are no registrations.</td>
          </tr>
          <tr>
            <td>Revenue</td>
            <td>
              Amount from the brand postbacks, in the currency they sent (
              <code>cnv_currency</code>, otherwise USD). Mixed currencies stay split and are
              not added together.
            </td>
          </tr>
          <tr>
            <td>Cost</td>
            <td>
              Click cost in the traffic source&apos;s account currency. Adcash is EUR,
              PropellerAds is USD, until you change <strong>Account currency</strong>. Cost
              is not converted.
            </td>
          </tr>
        </tbody>
      </table>
      <p>
        The sentence under the title is the verdict. Ranking uses{" "}
        <strong>FTD / clicks</strong> when any creative in the range has an FTD. Otherwise it
        uses <strong>registrations / clicks</strong>. Clicks with no creative id are listed
        and left out of that comparison.
      </p>
      <p>The z-test does not decide on the first clicks. In order:</p>
      <ol role="list">
        <li>A second creative needs clicks. One creative can be the leader, and the test waits.</li>
        <li>
          The leader and the next creative each need at least <strong>100 clicks</strong> in
          the selected range. Until then the note says the z-test is waiting, and it shows the
          two counts.
        </li>
        <li>
          Each of those two then needs about <strong>5 expected</strong> conversions (FTDs or
          registrations, whichever the ranking uses) and about 5 expected clicks that did not
          convert. The note says the z-test waits until each has about 5 expected FTDs, or
          registrations.
        </li>
        <li>
          The two-proportion z is then compared with <strong>1.96</strong> (95% confidence).
          At or above 1.96, the note says the result is above 1.96. Below 1.96, it says the
          lead is too close to call.
        </li>
      </ol>
      <p>
        The <strong>Leader</strong> badge is the current ranking, including while the test is
        still waiting. When the note says the z-test is above 1.96, <strong>Turn off</strong>{" "}
        the other creatives. Leave them on while the note says the test is waiting or the lead
        is too close to call.
      </p>

      <h2>Clicks that have no cr</h2>
      <p>
        A click with <code>cr</code> is counted on that creative. It is not also counted on
        the network&apos;s creative id.
      </p>
      <p>
        A click without <code>cr</code> is grouped by the network creative id, when the
        traffic source has one. Adcash fills <code>creativeid</code> from <code>[ban]</code>.
        PropellerAds fills <code>creativeid</code> from <code>{"{bannerid}"}</code>. The row
        label is that raw id, and Status is an em dash. The note names the macro, for example{" "}
        <code>creativeid=[ban]</code> or <code>creativeid={"{bannerid}"}</code>.
      </p>
      <p>
        If that macro is missing or the format does not replace it, a landing URL can carry{" "}
        <code>creative=A</code>, <code>creative=B</code> or <code>creative=C</code>. Capve
        stores that value in the same Creative slot when <code>creativeid</code> is empty.
        The note calls this the manual fallback. Clicks with neither <code>cr</code> nor a
        network creative id show as <em>No creative id</em>.
      </p>
      <p>
        Back to <Link to="/docs/start-a-campaign">Start a campaign</Link>, or{" "}
        <Link to="/docs/traffic-sources">traffic source tokens</Link> for the{" "}
        <code>creativeid</code> parameter itself.
      </p>
    </>
  );
}
