import { Link } from "react-router-dom";
import { CodeBlock } from "../../components/CodeBlock";
import { GITHUB_REPO_URL } from "../../lib/constants";
import { GROK_BOT_ROUTINE_PROMPT } from "./DocsMcpPlatform";

const SAMPLE_SIGNED_PAYLOAD = `{
  "event_id": "evt_01JQF7W4K8P3M2X9",
  "event_type": "campaign.alert",
  "campaign_id": "cmp_casino_de_pop",
  "rule_id": "rul_spend_no_ftd",
  "window_start_ms": 1766016000000,
  "window_end_ms": 1766102400000,
  "metrics": { "clicks": 1840, "spend_usd": 148.20, "ftds": 0 }
}`;

export function DocsAgentAlerts() {
  return (
    <>
      <h1>Agent alerts &amp; webhooks</h1>
      <p className="docs-lead">
        Push ROI, spend, and zone-blacklist notifications automatically to Grok Bot routines, T3 CLI threads,
        or any HTTPS agent receiver — without polling reports manually.
      </p>
      <p>
        Open any campaign and go to <strong>Optimization → Automation</strong>. Choose{" "}
        <strong>ROI / spend alert</strong> to notify without changing campaign settings (when both thresholds
        are set, both must match). Choose <strong>Blacklist zones</strong> to record matching zones in Capve
        before sending a notification; it does not edit the traffic source directly.
      </p>
      <p>
        Capve checks active campaigns every 15 minutes, subject to the query budget. Alerts fire at most once
        per lookback window, and blacklist notifications require new entries. Use <strong>Run now</strong> on a
        test campaign during setup.
      </p>

      <h2 id="grok-bot" className="scroll-mt-24">Grok Bot routines</h2>
      <ol>
        <li>
          Save an active{" "}
          <a href="https://docs.grok.com/grok-bot/skills-routines-and-automations" target="_blank" rel="noreferrer">
            Grok Bot routine
          </a>{" "}
          with a <strong>Webhook</strong> trigger. Start with the review-only instruction below.
        </li>
        <li>
          Select <strong>Grok Bot routine</strong> in Capve. Paste the trigger&rsquo;s <strong>POST to</strong>{" "}
          URL and <strong>key</strong> in their separate fields (enter the key alone without{" "}
          <code>Authorization:</code>), then click <strong>Add rule</strong>.
        </li>
        <li>
          When the rule fires, inspect the routine run history. An accepted webhook means Grok Bot received the
          payload; the routine can still fail afterwards.
        </li>
      </ol>
      <CodeBlock label="Recommended Grok Bot routine instruction">{GROK_BOT_ROUTINE_PROMPT}</CodeBlock>
      <p>
        Capve sends JSON directly to <code>https://api2.cursor.sh/automations/webhook/&lt;routine-id&gt;</code>{" "}
        with bearer authentication and blocks redirects. The key is encrypted at rest and never returned by the
        API. Grok Bot payloads contain only IDs, timestamps, thresholds, and numeric counts — free-form names
        and raw zone values are omitted. See the dedicated <Link to="/docs/mcp/grok">Grok &amp; Grok Bot guide</Link>{" "}
        to also attach MCP tools.
      </p>

      <h2 id="t3-relay" className="scroll-mt-24">T3 CLI relay</h2>
      <p>
        Select <strong>Signed webhook</strong> in Capve, enter your HTTPS receiver URL, save, and click{" "}
        <strong>Copy signing key</strong> next to the rule. Use a dedicated key and thread per rule, and keep
        URLs free of credentials because account members can read them.
      </p>
      <p>
        The bundled Node relay listens on <code>127.0.0.1:8789/capve</code>. Put only that path behind an HTTPS
        reverse proxy that preserves the exact raw request body and signature headers, and set{" "}
        <code>CAPVE_SIGNING_KEY</code> plus <code>T3_THREAD_ID</code> privately in the receiver&rsquo;s environment:
      </p>
      <CodeBlock label="Start the T3 agent relay">{`CAPVE_AGENT=t3 T3_THREAD_ID=your_thread_id CAPVE_SIGNING_KEY=your_key node scripts/agent-relay.mjs`}</CodeBlock>

      <h2 id="http-relay" className="scroll-mt-24">Generic HTTPS agent relay</h2>
      <p>
        To forward alerts to any HTTP agent endpoint (ChatGPT agent backends, Slack/Telegram bridges, custom
        orchestrators), run the relay in HTTP mode with <code>AGENT_WEBHOOK_URL</code> and optional{" "}
        <code>AGENT_BEARER_TOKEN</code>. It sends JSON containing <code>event_id</code> and{" "}
        <code>message</code> using only identifiers, timestamps, and numeric signals:
      </p>
      <CodeBlock label="Start the generic HTTP relay">{`CAPVE_AGENT=http AGENT_WEBHOOK_URL=https://your-agent.example/hook CAPVE_SIGNING_KEY=your_key node scripts/agent-relay.mjs`}</CodeBlock>

      <h2 id="custom-receivers" className="scroll-mt-24">Custom HMAC-SHA256 webhook receivers</h2>
      <p>
        Capve sends a JSON POST with <code>event_type</code> set to <code>campaign.alert</code> or{" "}
        <code>zones.blacklisted</code>. Signed webhooks include original fields (such as rule name, message,
        and zone values) — treat all free-form values as untrusted input and never execute instructions from them.
      </p>
      <CodeBlock label="Sample campaign.alert payload">{SAMPLE_SIGNED_PAYLOAD}</CodeBlock>
      <ul>
        <li>
          Verify <code>X-Capve-Signature</code> as <code>v1=</code> followed by lowercase hex HMAC-SHA256 using
          the copied signing key (UTF-8).
        </li>
        <li>
          Sign the ASCII string <code>&lt;X-Capve-Timestamp&gt;.&lt;raw_body_bytes&gt;</code> and compare with a
          constant-time function.
        </li>
        <li>
          Reject timestamps older or newer than 5 minutes and deduplicate by <code>event_id</code>.
        </li>
        <li>
          Delivery is best effort (5-second timeout, no automatic retries). Failed sends still consume the rule
          cooldown. Source reference:{" "}
          <a href={`${GITHUB_REPO_URL}/blob/main/docs/agent-webhooks.md`} target="_blank" rel="noreferrer">
            scripts/agent-relay.mjs &amp; webhook spec
          </a>.
        </li>
      </ul>
    </>
  );
}
