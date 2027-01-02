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
        A new brand on PropellerAds or Adcash. Leave Targeting, Paths, Budget and
        Optimization as they are.
      </p>
      <ol className="docs-steps" role="list">
        <li>
          <h2>Add the brand</h2>
          <p>
            Open <Link to="/app/affiliate-networks">Affiliate networks</Link>. Under{" "}
            <strong>Create from template</strong>, pick the brand&apos;s platform in{" "}
            <strong>Network platform</strong>. The preview shows the parameter for the
            landing URL, plus <strong>Registration postback</strong> and{" "}
            <strong>FTD postback</strong>. <strong>Name</strong> is optional. Click{" "}
            <strong>Create from template</strong>.
          </p>
          <p>
            The landing URL goes on the campaign in step 3. You do not need an offer.
          </p>
        </li>
        <li>
          <h2>Add PropellerAds or Adcash</h2>
          <p>
            Open <Link to="/app/traffic-sources">Traffic sources</Link>. Under{" "}
            <strong>Create from template</strong>, pick <strong>PropellerAds</strong> or{" "}
            <strong>Adcash</strong> in <strong>Template</strong>. Click{" "}
            <strong>Create from template</strong>. Open the <strong>Postbacks</strong>{" "}
            count on that row and replace the placeholders.
          </p>
          <table className="table">
            <thead>
              <tr>
                <th></th>
                <th>PropellerAds</th>
                <th>Adcash</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Event</td>
                <td>
                  <strong>All events</strong>
                </td>
                <td>
                  <code>registration</code> and <code>ftd</code>, one row each
                </td>
              </tr>
              <tr>
                <td>URL</td>
                <td>
                  <code>
                    {
                      "https://ad.propellerads.com/conversion.php?aid=YOUR_AID&pid=&tid=YOUR_TID&visitor_id={external_id}&payout={payout}"
                    }
                  </code>
                </td>
                <td>
                  <code>
                    {"https://www.adcash.com/script/register_event.php?key=YOUR_KEY&cid={external_id}"}
                  </code>
                </td>
              </tr>
              <tr>
                <td>Replace</td>
                <td>
                  <code>YOUR_AID</code> and <code>YOUR_TID</code>, from PropellerAds →
                  Tracking
                </td>
                <td>
                  <code>YOUR_KEY</code> on each row, from Adcash → Conversion tracking
                </td>
              </tr>
            </tbody>
          </table>
        </li>
        <li>
          <h2>Create the campaign</h2>
          <p>
            Go to <Link to="/app/campaigns">Campaigns</Link> and click{" "}
            <strong>Create a campaign</strong>. Fill <strong>New campaign name</strong>.
            In <strong>Destination URL (optional)</strong>, paste the landing URL and
            put <code>{"{click_id}"}</code> or <code>{"{clickid}"}</code> in the
            parameter from the network preview. Set <strong>Traffic source</strong> to
            the source from step 2. Leave <strong>Group</strong> on None. Click{" "}
            <strong>Create campaign</strong>.
          </p>
          <CodeBlock label="Destination URL">
            {"https://network.example/offer?subid1={click_id}"}
          </CodeBlock>
          <p>
            Capve opens <strong>Tracking</strong>. The campaign secret lives under{" "}
            <strong>Advanced</strong> (shown once) for{" "}
            <Link to="/docs/server-conversions">server-side conversions</Link>. Do not
            put that secret in a postback.
          </p>
        </li>
        <li>
          <h2>Paste the tracking link into the ad</h2>
          <p>
            On <strong>Tracking</strong>, <strong>Step 1</strong>, copy{" "}
            <strong>Creative / ad destination URL</strong>. Put that URL on the creative
            in the advertising platform. Leave the click-id macro as it is.
          </p>
          <table className="table">
            <thead>
              <tr>
                <th></th>
                <th>PropellerAds</th>
                <th>Adcash</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Click id</td>
                <td>
                  <code>clickid={"${SUBID}"}</code>
                </td>
                <td>
                  <code>clickid=[clickid]</code>
                </td>
              </tr>
              <tr>
                <td>URL</td>
                <td>
                  <code>{`${base}/c/YOUR_CAMPAIGN_KEY?zoneid={zone_id}&campaignid={campaign_id}&creativeid={bannerid}&country={country}&cost={cost}&clickid=\${SUBID}`}</code>
                </td>
                <td>
                  <code>{`${base}/c/YOUR_CAMPAIGN_KEY?zoneid=[zone]&campaignid=[campaign]&country=[country]&creativeid=[ban]&cost=[redirection_cost]&clickid=[clickid]`}</code>
                </td>
              </tr>
            </tbody>
          </table>
        </li>
        <li>
          <h2>Send the registration and FTD postbacks</h2>
          <p>
            Still on <strong>Tracking</strong>, <strong>Step 2</strong>, set{" "}
            <strong>Brand / network platform</strong> to the brand&apos;s platform. Copy{" "}
            <strong>Registration postback</strong> and <strong>FTD postback</strong>{" "}
            and send both to the brand / affiliate network. A later deposit is the FTD
            URL with <code>event=deposit</code>. Copy <strong>Postback key</strong> into{" "}
            <code>key=</code>. Leave <code>payout</code> and <code>cnv_status</code>{" "}
            unticked unless you want them.
          </p>
          <p>
            <strong>Brand / network platform</strong> fills <code>cnv_id</code>. YesPlay,
            which matches the <code>subid1</code> example above, looks like this. Another
            platform uses another macro. Do not put <code>{"{click_id}"}</code> in these
            URLs.
          </p>
          <CodeBlock label="Registration postback">{`${host}/click?cnv_id=\${subid1}&event=registration&key=YOUR_POSTBACK_KEY`}</CodeBlock>
          <CodeBlock label="FTD postback">{`${host}/click?cnv_id=\${subid1}&event=ftd&key=YOUR_POSTBACK_KEY`}</CodeBlock>
        </li>
        <li>
          <h2>Test the click, then reject the test conversion</h2>
          <p>
            Open the <strong>Step 1</strong> creative URL in a private window. You
            should land on the brand URL with a <code>clk_…</code> value in the
            parameter you set, and the same value in <code>click_id</code>.
          </p>
          <p>
            Open <strong>Clicklog</strong>. The new row lists that id under{" "}
            <strong>Click ID</strong>. <strong>Affiliate</strong> is{" "}
            <strong>Campaign traffic</strong>.
          </p>
          <p>Run this with the click id from Clicklog:</p>
          <CodeBlock>{`curl "${base}/click?cnv_id=clk_EXAMPLE&event=registration&key=YOUR_POSTBACK_KEY"`}</CodeBlock>
          <p>
            Open <strong>Conversions</strong>. The row shows that{" "}
            <strong>Click ID</strong> and Event <strong>Registration</strong>.
          </p>
          <p>
            The click and the conversion stay in Clicklog, Conversions, and the
            campaign stats. A link you open by hand stores the literal{" "}
            <code>[clickid]</code> or <code>{"${SUBID}"}</code>, or nothing if{" "}
            <code>clickid</code> is missing. Capve still calls PropellerAds (
            <code>visitor_id</code>) or Adcash (<code>cid</code>) with that value, or
            with the parameter empty. There is no delete. Send the same postback
            again, same click id and event, with <code>cnv_status=rejected</code>.
            Reports then leave that conversion out of counts and revenue. The
            Conversions row stays, with status rejected. That later postback does not
            cancel the call already sent.
          </p>
          <p>
            Leave the campaign status on <strong>Active</strong>. Paused is an
            organisational label: tracking links keep redirecting and recording
            clicks. Pause spend on the advertising platform if you want traffic
            to stop.
          </p>
        </li>
      </ol>
      <p>
        Next: <Link to="/docs/ab-test-creatives">A/B test creatives</Link> when you
        have more than one landing URL,{" "}
        <Link to="/docs/traffic-sources">traffic sources and cost</Link>, or{" "}
        <Link to="/docs/postback">the postback reference</Link>.
      </p>
    </>
  );
}
