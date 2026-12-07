import { Link } from "react-router-dom";
import { CodeBlock } from "../../components/CodeBlock";
import { appBaseUrl } from "../../lib/constants";

export function DocsStartCampaign() {
  const base = appBaseUrl();
  const host = base.replace(/^https?:\/\//, "");

  return (
    <>
      <h1>Start a campaign</h1>
      <p className="docs-lead">
        The shortest setup: one brand landing URL, one traffic source, and the two postbacks
        that close the loop. Send a test click and a test conversion before you buy traffic.
      </p>
      <div className="docs-callout">
        <strong>Optional, and not part of this guide</strong>
        <p>
          Targeting, Paths, Budget and Optimization can stay as they are. So can Group (leave
          it on None). You do not need offers, landers, rules, or a cost API for the first
          campaign.{" "}
          <Link to="/docs/campaigns">Multi-provider campaigns</Link> covers several offers.{" "}
          <Link to="/docs/ab-test-creatives">A/B test creatives</Link> covers several landing
          URLs.
        </p>
      </div>

      <h2>What has to exist first</h2>
      <p>
        Create these under Inventory before the campaign. The campaign does not create them
        for you.
      </p>
      <ol className="docs-steps" role="list">
        <li>
          <strong>Affiliate network</strong>
          <p>
            Open <Link to="/app/affiliate-networks">Affiliate networks</Link> and use{" "}
            <strong>Create from template</strong>. Pick the brand&apos;s platform in{" "}
            <strong>Network platform</strong> (for example YesPlay, Affilka / SOFTSWISS
            (casino), or TUNE / HasOffers). This is the program that pays you. The preview
            shows the field to add to the destination and the postbacks to paste into the
            brand. You do not need an offer for this setup.
          </p>
        </li>
        <li>
          <strong>Traffic source, with its macros</strong>
          <p>
            Open <Link to="/app/traffic-sources">Traffic sources</Link> and use{" "}
            <strong>Create from template</strong>. Pick <strong>Adcash</strong> or{" "}
            <strong>PropellerAds</strong>. The template writes the URL parameters and the
            outgoing postbacks. Click the source row. Under <strong>URL parameters</strong>,
            the row whose <strong>Name</strong> is Click ID is the one the ad network fills:
          </p>
          <table className="table">
            <thead>
              <tr>
                <th>Template</th>
                <th>Parameter</th>
                <th>Macro the network fills</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Adcash</td>
                <td>
                  <code>clickid</code>
                </td>
                <td>
                  <code>[clickid]</code>
                </td>
              </tr>
              <tr>
                <td>PropellerAds</td>
                <td>
                  <code>clickid</code>
                </td>
                <td>
                  <code>{"${SUBID}"}</code>
                </td>
              </tr>
            </tbody>
          </table>
          <p>
            Adcash also adds <code>zoneid=[zone]</code>, <code>campaignid=[campaign]</code>,{" "}
            <code>country=[country]</code>, <code>creativeid=[ban]</code> and{" "}
            <code>cost=[redirection_cost]</code>. PropellerAds adds{" "}
            <code>zoneid={"{zone_id}"}</code>, <code>campaignid={"{campaign_id}"}</code>,{" "}
            <code>creativeid={"{bannerid}"}</code>, <code>country={"{country}"}</code> and{" "}
            <code>cost={"{cost}"}</code>. Leave those macros as the template set them.
          </p>
        </li>
      </ol>

      <h2>Create the campaign</h2>
      <ol className="docs-steps" role="list">
        <li>
          <strong>Open the form</strong>
          <p>
            Go to <Link to="/app/campaigns">Campaigns</Link> and click{" "}
            <strong>Create a campaign</strong>.
          </p>
        </li>
        <li>
          <strong>Name, destination, source</strong>
          <p>
            Fill <strong>New campaign name</strong>. In{" "}
            <strong>Destination URL (optional)</strong>, paste the brand&apos;s landing URL and
            put <code>{"{click_id}"}</code> or <code>{"{clickid}"}</code> in the parameter the
            brand stores. Both placeholders become Capve&apos;s click id (<code>clk_…</code>).
            Set <strong>Traffic source</strong> to the source you just created. Leave{" "}
            <strong>Group</strong> on None.
          </p>
          <CodeBlock label="Destination URL">
            {"https://network.example/offer?subid1={click_id}"}
          </CodeBlock>
          <p>
            That <code>subid1</code> example matches the field on the form. Use the parameter
            from your network template if it is different (<code>aff_sub</code>,{" "}
            <code>var</code>, and so on). Capve also adds <code>click_id</code> and{" "}
            <code>velo_ref</code> on the redirect. The brand only keeps the parameter you named,
            so the placeholder has to be in the URL you save.
          </p>
        </li>
        <li>
          <strong>Create campaign</strong>
          <p>
            Capve opens the campaign on <strong>Tracking</strong>. A campaign secret is shown
            once, for <Link to="/docs/server-conversions">server-side conversions</Link>. You
            do not put that secret in a postback.
          </p>
        </li>
      </ol>

      <h2>Copy the tracking link</h2>
      <p>
        On <strong>Tracking</strong>, find <strong>Ad creative link for traffic source</strong>.
        The first URL is the campaign click URL. The one to paste is the next block, labelled{" "}
        <strong>Paste this into</strong> your traffic source (Adcash or PropellerAds creative).
        It is the same <code>/c/…</code> link with the source macros still unfilled. Put that
        URL in the ad network as the ad or creative URL.
      </p>
      <CodeBlock label="Adcash">{`${base}/c/YOUR_CAMPAIGN_KEY?zoneid=[zone]&campaignid=[campaign]&country=[country]&creativeid=[ban]&cost=[redirection_cost]&clickid=[clickid]`}</CodeBlock>
      <CodeBlock label="PropellerAds">{`${base}/c/YOUR_CAMPAIGN_KEY?zoneid={zone_id}&campaignid={campaign_id}&creativeid={bannerid}&country={country}&cost={cost}&clickid=\${SUBID}`}</CodeBlock>
      <p>
        The ad network replaces its own macros. <code>clickid</code> is their click id, which
        Capve stores and later sends back. Do not replace <code>[clickid]</code> or{" "}
        <code>{"${SUBID}"}</code> yourself.
      </p>

      <h2>Postbacks</h2>
      <p>
        Two different URLs, in two different places. The brand calls Capve. Capve calls the ad
        network. Mixing them up is the usual reason a conversion shows on one side only.
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Side</th>
            <th>Where the URL is saved</th>
            <th>URL</th>
            <th>What that side receives</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Brand, registration</td>
            <td>
              In the brand&apos;s postback settings. Copy it from the campaign&apos;s{" "}
              <strong>Tracking</strong> tab, the block <strong>Postback URL for affiliate
              network</strong>, labelled <strong>Registration postback</strong>. Pick the brand
              in the <strong>Network</strong> dropdown so <code>cnv_id</code> uses their macro.
            </td>
            <td>
              <code>{`${host}/click?cnv_id=\${subid1}&event=registration&key=YOUR_POSTBACK_KEY`}</code>
            </td>
            <td>
              The brand already received Capve&apos;s click id in the destination parameter
              (here <code>subid1</code>) and as <code>click_id=clk_…</code>. Their macro must
              send that same value back. YesPlay&apos;s macro is <code>{"${subid1}"}</code>.
              Capve records a registration on that click. Do not paste{" "}
              <code>{"{click_id}"}</code> into the brand&apos;s postback: the brand does not
              fill Capve&apos;s placeholders.
            </td>
          </tr>
          <tr>
            <td>Brand, FTD or a later deposit</td>
            <td>
              Same card. Use the block labelled <strong>FTD postback</strong>. A deposit after
              the first one is the same URL with <code>event=deposit</code>. Add one URL per
              event in the brand.
            </td>
            <td>
              <code>{`${host}/click?cnv_id=\${subid1}&event=ftd&key=YOUR_POSTBACK_KEY`}</code>
            </td>
            <td>
              Capve records a separate conversion on the same click. Registration and FTD stay
              in their own columns. <code>event=deposit</code> is a third conversion, not a
              replacement for FTD.
            </td>
          </tr>
          <tr>
            <td>Brand, amount and currency (optional)</td>
            <td>
              On that same card, tick <code>payout</code> to append the network&apos;s payout
              macro. <code>amount</code> is accepted in place of <code>payout</code>. Add{" "}
              <code>cnv_currency</code> on the URL when the amount is not USD. The card&apos;s
              only amount control is the <code>payout</code> checkbox.
            </td>
            <td>
              <code>{"&payout={payout}&cnv_currency=EUR"}</code>
            </td>
            <td>
              Capve stores the amount and the currency code. An event with no payout is stored
              as 0. With no <code>cnv_currency</code>, the currency is USD. Copy the key from{" "}
              <strong>Postback key</strong> on this card into <code>key=</code>. The examples
              use <code>YOUR_POSTBACK_KEY</code> on purpose.
            </td>
          </tr>
          <tr>
            <td>Adcash</td>
            <td>
              In Capve, on the traffic source. Open{" "}
              <Link to="/app/traffic-sources">Traffic sources</Link> and the{" "}
              <strong>Postbacks</strong> count on the Adcash row. The template already added
              two rows, Event <code>registration</code> and Event <code>ftd</code>. Replace{" "}
              <code>YOUR_KEY</code> on each with that event&apos;s key from Adcash → Conversion
              tracking.
            </td>
            <td>
              <code>{"https://www.adcash.com/script/register_event.php?key=YOUR_KEY&cid={external_id}"}</code>
            </td>
            <td>
              Capve calls this URL after the brand&apos;s postback. Adcash receives its own
              click id in <code>cid</code>. That id arrived as <code>clickid=[clickid]</code>{" "}
              on the campaign link. <code>cid={"{click_id}"}</code> sends Capve&apos;s{" "}
              <code>clk_…</code> id, and Adcash does not match it. Payout is left off. Append{" "}
              <code>&amp;payout={"{payout}"}</code> only when you want to send revenue.
            </td>
          </tr>
          <tr>
            <td>PropellerAds</td>
            <td>
              Same <strong>Postbacks</strong> list on the PropellerAds source. The template
              creates one row whose Event is <strong>All events</strong>, so a registration, an
              FTD and a deposit each call it. Replace <code>YOUR_AID</code> and{" "}
              <code>YOUR_TID</code> with the values from PropellerAds → Tracking.
            </td>
            <td>
              <code>{"https://ad.propellerads.com/conversion.php?aid=YOUR_AID&pid=&tid=YOUR_TID&visitor_id={external_id}&payout={payout}"}</code>
            </td>
            <td>
              Capve calls this URL. PropellerAds receives its own click id in{" "}
              <code>visitor_id</code> (from <code>clickid={"${SUBID}"}</code> on the campaign
              link) and the conversion amount in <code>payout</code>.
            </td>
          </tr>
        </tbody>
      </table>
      <p>
        The brand&apos;s macro has to be the one that returns the field on your destination.
        The table uses YesPlay (<code>subid1</code> / <code>{"${subid1}"}</code>) because that
        is the destination example on the create form. Another network uses another macro. The{" "}
        <strong>Network</strong> dropdown fills it. The full list is on{" "}
        <Link to="/docs/networks">Connect an affiliate network</Link>. Parameter names for the
        incoming URL are on <Link to="/docs/postback">Postback URL</Link>.
      </p>

      <h2>Check, then go live</h2>
      <ol className="docs-steps" role="list">
        <li>
          <strong>Send a test click</strong>
          <p>
            Open the <strong>Paste this into</strong> link in a private window. You should land
            on the brand URL with a <code>clk_…</code> value in the parameter you set, and the
            same value in <code>click_id</code>.
          </p>
        </li>
        <li>
          <strong>See the click</strong>
          <p>
            On the campaign, open <strong>Clicklog</strong>. The new row lists that id under{" "}
            <strong>Click ID</strong>. Clicks on the <code>/c/…</code> link are attributed to{" "}
            <strong>Campaign traffic</strong>.
          </p>
        </li>
        <li>
          <strong>Fire a test postback</strong>
          <p>
            Use the click id from Clicklog. This calls Capve the way the brand will. Then use
            the brand&apos;s own test postback, if it has one, and expect the same{" "}
            <code>ok</code>.
          </p>
          <CodeBlock>{`curl "${base}/click?cnv_id=clk_EXAMPLE&event=registration&key=YOUR_POSTBACK_KEY"`}</CodeBlock>
        </li>
        <li>
          <strong>See the conversion</strong>
          <p>
            Open <strong>Conversions</strong>. The row shows that <strong>Click ID</strong> and
            the <strong>Event</strong> (Registration). Tracking also shows a Registrations
            count. Nothing in Conversions means the brand&apos;s macro or the key is wrong, not
            that the ad network failed.
          </p>
        </li>
        <li>
          <strong>Go live</strong>
          <p>
            Leave the campaign status on <strong>Active</strong>. Paused links return 404.
            Paste the tracking link into the ad if it is not there yet, and start the ad. The
            ad network&apos;s postback fires from Capve when a real registration or FTD arrives.
          </p>
        </li>
      </ol>
      <p>
        The test click and the test conversion stay in Clicklog, Conversions, and the campaign
        stats. Opening the <strong>Paste this into</strong> link by hand leaves the source click
        id unfilled, so Capve stores the literal macro (<code>[clickid]</code> or{" "}
        <code>{"${SUBID}"}</code>), or nothing when <code>clickid</code> is missing. It does not
        skip the Adcash or PropellerAds call. It sends that literal id in <code>cid</code> or{" "}
        <code>visitor_id</code>, or leaves the parameter empty. There is no way to delete the
        row. Send the same postback again, with the same click id and event, and add{" "}
        <code>cnv_status=rejected</code>. Reports then leave that conversion out of counts and
        revenue. The Conversions list still shows it, with status rejected. That later postback
        does not cancel the call already sent to the ad network.
      </p>
      <p>
        Next: <Link to="/docs/ab-test-creatives">A/B test creatives</Link> when the brand sends
        more than one landing URL,{" "}
        <Link to="/docs/traffic-sources">traffic sources and cost</Link>, or{" "}
        <Link to="/docs/postback">the postback reference</Link>.
      </p>
    </>
  );
}
