import type { Schema } from "@cfworker/json-schema";

// Contracts follow the existing API envelopes; adding schemas does not rename response fields.
const text: Schema = { type: "string" };
const nullableText: Schema = { anyOf: [{ type: "string" }, { type: "null" }] };
const number: Schema = { type: "number" };
const integer: Schema = { type: "integer" };
const nullableInteger: Schema = { anyOf: [{ type: "integer" }, { type: "null" }] };
const nullableNumber: Schema = { anyOf: [{ type: "number" }, { type: "null" }] };
const boolean: Schema = { type: "boolean" };
const timestamp: Schema = { type: "integer", description: "Unix timestamp in milliseconds." };
const cents: Schema = { type: "number", description: "Amount in cents; use the accompanying currency where present. Some stored costs and payouts can contain fractional cents." };
const describe = (value: Schema, description: string): Schema => ({ ...value, description });
const array = (items: Schema, description?: string): Schema => ({ type: "array", items, ...(description ? { description } : {}) });
const object = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
  type: "object", properties, required, additionalProperties: true,
});
const dictionary = (values: Schema, description: string): Schema => ({ type: "object", additionalProperties: values, description });
const nullable = (value: Schema): Schema => ({ anyOf: [value, { type: "null" }] });
const entityFields = {
  id: describe(text, "Record id to pass to tools that operate on this entity."),
  user_id: describe(text, "Owner account id for this record."),
  name: describe(text, "Display name shown in the dashboard and reports."),
  created_at: describe(timestamp, "Record creation time, in Unix milliseconds."),
};
const entity = object(entityFields);
const programFields = {
  ...entityFields,
  slug: describe(text, "Campaign slug generated from its name."),
  destination_url: describe(nullableText, "Default redirect destination; null when none is configured."),
  offer_id: describe(nullableText, "Offer selected for this campaign. Null when unset or when the campaign is locked to no offer. A direct link uses this offer's brand deal when the postback payout is missing or zero."),
  offer_locked: describe(integer, "1 when the campaign keeps offer_id, including an explicit none. 0 when Capve matches the destination URL and may replace offer_id. A locked none does not take a destination-token deal."),
  brand_id: describe(nullableText, "Brand linked to this campaign for the campaigns list and filter. Null when unbranded."),
  brand_locked: describe(integer, "1 when the user set brand_id (including explicit none). 0 lets Capve infer from the offer, affiliate URL host, or campaign name prefix."),
  brand_name: describe(nullableText, "Display name of brand_id, or null when unbranded."),
  campaign_key: describe(nullableText, "Public key used in /c/{key} tracking links; not a conversion secret."),
  group_id: describe(nullableText, "Assigned campaign group id, or null when ungrouped."),
  traffic_source_id: describe(nullableText, "Assigned traffic source id, or null when unassigned."),
  tags: describe(nullableText, "Stored tag text, conventionally comma-separated; null when cleared."),
  status: describe(text, "Campaign lifecycle state: active, paused or archived."),
};
const program = describe(object(programFields), "Campaign configuration; API field names use program for a campaign.");
const programListItem = describe(object({
  ...programFields,
  linked_external_campaign_ids: array(text, "External advertising-platform campaign ids linked for this Capve campaign. Empty when none."),
  source_api_provider: describe(nullableText, "Cost/status API provider id when the traffic source has one configured."),
  source_api_provider_name: describe(nullableText, "Human-readable advertising platform name for source_api_provider."),
}), "Campaign row from list_campaigns, including advertising-platform link status.");
const source = describe(object({
  ...entityFields,
  cost_type: describe(text, "Charging model: CPC per click, CPM per thousand clicks, or CPA once per converted click."),
  default_cost_cents: describe(cents, "Fallback charge in cents for one unit of the cost model; may contain fractional cents."),
  postback_percent: describe(number, "Percentage of approved conversions sent to the source’s outgoing postbacks."),
  currency: describe(text, "ISO 4217 code of this source’s click cost and imported API spend. Capve does not convert it."),
}), "Stored traffic-source configuration.");
const lander = describe(object({ ...entityFields, url: describe(text, "Landing-page destination URL used by campaign paths.") }), "Reusable landing-page record.");
const deal = describe(object({
  id: describe(text, "Deal version id."),
  brand_id: describe(text, "Brand this payout agreement belongs to. Every offer of the brand shares it."),
  event_type: describe(text, "Deal kind: ftd (CPA or hybrid with revshare_bps), registration (CPA), or revshare (RS % only)."),
  amount_cents: describe(integer, "Fixed payout in cents for CPA / hybrid FTD. Zero on pure revshare deals."),
  currency: describe(text, "USD or EUR. Revenue in this currency is never added to another currency."),
  revshare_bps: describe(nullableInteger, "Revenue share in basis points (2500 = 25%). Null on CPA-only deals. Set on revshare and hybrid FTD + RS %."),
  effective_from: describe(text, "First account-timezone day this version applies, YYYY-MM-DD, inclusive."),
  effective_to: describe(nullableText, "Last account-timezone day this version applies, inclusive. Null while it is the current deal."),
  note: describe(nullableText, "Optional note stored with this version."),
  created_at: describe(timestamp, "When this version was saved, in Unix milliseconds."),
  created_by: describe(text, "User id that saved this version."),
  created_by_label: describe(text, "Name or email of the user that saved this version."),
}), "One version of a brand deal. Changing a deal closes this row and inserts another.");
const offer = describe(object({
  ...entityFields, network_id: describe(nullableText, "Affiliate network grouping this offer, or null when unassigned."),
  brand_id: describe(nullableText, "Brand whose deal prices this offer. Null when the offer is not linked to a brand."),
  brand_name: describe(nullableText, "Display name of brand_id, or null when the offer has no brand."),
  url: describe(text, "Offer destination URL, which may contain tracking macros."),
  payout_cents: describe(cents, "Base conversion payout in cents when the postback omits its amount; event-specific payouts are handled separately."),
}), "Reusable conversion-offer record.");
const affiliateFields = {
  id: describe(text, "Affiliate record id."), program_id: describe(text, "Campaign this affiliate belongs to."),
  name: describe(text, "Display label for the affiliate or traffic placement."),
  code: describe(text, "Public tracking code used in /r/{code} links and affiliate_code conversion calls."),
  created_at: timestamp,
};
const affiliate = describe(object(affiliateFields), "Affiliate identity and tracking code for a campaign.");
const metricFields = {
  clicks: describe(integer, "Recorded clicks in this report row."),
  bot_clicks: describe(integer, "Clicks flagged as bots within the click total."),
  lp_clicks: describe(integer, "Tracked clicks from landing pages to offers."),
  leads: describe(integer, "Distinct converted clicks plus conversions without a click; multiple events on one click count once."),
  revenue_cents: describe(cents, "Approved revenue in cents in the accompanying report currency."),
  cost_cents: describe(cents, "Click-based traffic cost in cents in cost_currency. Zero when cost_by_currency has more than one currency; do not add this across rows. On campaign reports this is not replaced by imported API spend."),
  profit_cents: describe(nullableNumber, "Profit in euro cents. USD revenue and USD cost are converted at the ECB rate for each day, then subtracted. EUR amounts are not converted. Null when a non-EUR amount has no ECB rate; the dashboard shows an em dash. On campaign reports the accounting cost uses imported spend on days that have a daily-stats row and click cost on the other days."),
  lp_ctr: describe(number, "Landing-page clicks divided by non-bot clicks, as a percentage."),
  cr: describe(number, "Conversions divided by non-bot clicks, as a percentage capped at 100."),
  epc_cents: describe(cents, "Revenue per non-bot click in cents."),
  cpc_cents: describe(cents, "Accounting cost per non-bot click, in cents. On campaign reports this uses imported spend on days that have a daily-stats row and click cost on the other days."),
  roi: { ...nullableNumber, description: "Return on investment percent from the accounting cost; null when that cost is zero. On campaign reports the accounting cost uses imported spend on days that have a daily-stats row and click cost on the other days." },
};
const eventFields = {
  events: dictionary(integer, "Approved conversion counts keyed by event name."),
  event_metrics: dictionary(object({
    count: describe(integer, "Approved conversions for this event."),
    revenue_cents: describe(cents, "Approved event revenue in cents in the report currency."),
    cr: describe(number, "Event conversions divided by non-bot clicks, as a percentage capped at 100."),
    cpa_cents: describe(nullableNumber, "Accounting cost per event conversion in cents; null when that cost or the event count is zero. On campaign reports this uses imported spend on days that have a daily-stats row and click cost on the other days."),
  }), "Metrics keyed by conversion event name."),
  revenue_by_currency: dictionary(cents, "Revenue by currency code; never sum different currencies."),
};
const costCurrencyFields = {
  cost_currency: describe(nullableText, "ISO code of click cost and imported spend. Null when the row mixes traffic sources that use different currencies."),
  cost_by_currency: dictionary(cents, "Click cost in cents by traffic-source currency. Never sum different currencies into one total."),
  profit_by_currency: describe(nullable(dictionary(cents, "Profit in cents for one currency.")), "Profit in euro cents under EUR. Always one currency. USD revenue and USD cost are converted per day at the ECB rate, then subtracted. Null when a non-EUR amount has no ECB rate. Never a side-by-side total."),
};
const groupedFields = {
  key: nullableText, label: text, unique_clicks: integer, bot_clicks: integer,
  metrics: object(metricFields), currency: text, ...eventFields, ...costCurrencyFields,
};
const statsFields = {
  clicks: integer, bots: integer, conversions: integer, revenue_cents: cents, conversion_rate: number, ...eventFields,
};
const path = describe(object({
  id: describe(text, "Path id for update_path, delete_path or fixed-path selection."),
  rotation_id: describe(text, "Campaign rotation containing this path."),
  name: describe(text, "Display label identifying the path."),
  flow_type: describe(text, "Visitor journey: direct URL, lander, offer, or lander followed by offer."),
  weight: describe(integer, "Relative traffic share among paths; zero receives no traffic."),
  sort_order: describe(integer, "Selection priority for top_to_bottom rotation, lower first."),
  direct_url: describe(nullableText, "Destination for a direct flow, or null when unset."),
  lander_id: describe(nullableText, "Single landing-page target, or null; weighted landers can override this."),
  offer_id: describe(nullableText, "Single offer target, or null; weighted offers can override this."),
  enabled: describe(boolean, "Whether the path is available for traffic selection."),
  created_at: timestamp,
  rule_id: describe(nullableText, "Routing rule owning the path; null means the default path pool."),
}), "Traffic path configuration within a campaign rotation.");
const rule = describe(object({
  id: describe(text, "Routing rule id for updates, deletion or assigning paths."),
  program_id: describe(text, "Campaign whose incoming clicks this rule evaluates."),
  name: describe(text, "Display label identifying the rule."),
  sort_order: describe(integer, "Evaluation priority, lower first."),
  timezone: describe(text, "IANA timezone used for weekday and hour conditions."),
  enabled: describe(boolean, "Whether routing evaluates this rule."),
  created_at: timestamp,
  conditions: array(object({
    field: describe(text, "Click attribute being tested."),
    op: describe(text, "in matches any listed value; not_in excludes all listed values."),
    values: array(text, "Alternative match values for this condition, normalized for the selected field."),
  }), "Conditions that must all match for the rule to apply."),
  paths: array(path, "Traffic paths assigned to this rule, when included by the endpoint."),
}, ["id", "program_id", "name", "conditions", "timezone", "enabled", "sort_order", "created_at"]), "Campaign routing rule; the first matching enabled rule supplies its paths.");
const rotation = object({
  rotation: describe(object({
    id: describe(text, "Rotation configuration id."), program_id: describe(text, "Campaign whose paths are selected."),
    mode: describe(text, "Path selection strategy: weighted random, sticky visitor assignment, fixed path or ordered selection."),
    fixed_path_id: describe(nullableText, "Selected path for fix_on mode, or null when unset."), created_at: timestamp,
  }), "Campaign-level path selection settings."),
  paths: array(path, "Default traffic paths used when no routing rule supplies paths."),
  rules: array(rule, "Routing rules in evaluation order, including their assigned paths."),
});
const filter = describe(object({
  program_id: describe(text, "Campaign whose traffic is classified and routed."),
  bot_action: describe(text, "route follows normal routing for flagged clicks; safe_page redirects them to the configured safe page."),
  safe_page_url: describe(nullableText, "Safe-page destination for flagged clicks, or null when unset."),
  block_datacenter: describe(boolean, "Whether known cloud/hosting ASNs are flagged as bots."),
}), "Bot handling configuration, including account-blocklisted traffic.");
const blocklist = object({
  id: describe(text, "Entry id accepted by remove_from_blocklist."),
  kind: describe(text, "Matching method: IP/CIDR, ASN or user-agent substring."),
  value: describe(text, "Address, network, ASN or substring matched against incoming clicks."), created_at: timestamp,
});
const postback = describe(object({
  id: describe(text, "Outgoing postback id for editing, deletion or inspecting deliveries."),
  user_id: entityFields.user_id,
  program_id: describe(nullableText, "Campaign owning this postback, or null for another owner type."),
  traffic_source_id: describe(nullableText, "Traffic source owning this postback, or null for another owner type."),
  network_id: describe(nullableText, "Affiliate network owning this postback, or null for another owner type."),
  event: describe(nullableText, "Conversion event that triggers this postback; null matches every event."),
  url: describe(text, "Outgoing notification URL template; macros are substituted during delivery."), created_at: timestamp,
}), "Outgoing conversion-notification configuration.");
const postbackKey = object({ postback_key: describe(object({
  key: describe(text, "Current incoming postback authentication key; share only with the sending network/server."),
  required: describe(boolean, "Whether incoming postbacks without a valid key are rejected."),
  postback_url: describe(text, "Incoming postback URL template containing the current key for network setup."),
}), "Current account incoming-postback credentials and enforcement setting.") });
const automationRule = describe(object({
  ...entityFields, program_id: describe(text, "Campaign evaluated by the rule."),
  kind: describe(text, "zone_blacklist records unconverted zones; alert evaluates campaign ROI/spend thresholds."),
  dimension: describe(nullableText, "Click field holding zone identifiers for blacklisting; null when unused."),
  min_clicks: describe(nullableNumber, "Minimum clicks per zone before checking for zero conversions; null when unused."),
  event: describe(nullableText, "Conversion event counted by a blacklist rule; null counts any conversion."),
  roi_below: describe(nullableNumber, "Alert ROI threshold in percent; null disables this condition."),
  spend_above_cents: describe(nullableNumber, "Alert cost threshold in cents; null disables this condition."),
  window_hours: describe(integer, "Lookback duration in hours and cooldown between repeated alert notifications."),
  notify_email: describe(nullableText, "Notification recipient email, or null when email is not configured."),
  grok_bot: describe(boolean, "Whether this rule sends directly to a Grok Bot routine."),
  webhook_url: describe(nullableText, "Notification endpoint receiving JSON POSTs, or null when unused."),
  enabled: describe(boolean, "Whether scheduled evaluation is enabled."),
  last_run_at: describe(nullableNumber, "Last evaluation time in Unix milliseconds, or null if never run."),
  last_fired_at: describe(nullableNumber, "Last time the rule fired, in Unix milliseconds, or null if never fired."),
}), "Stored automation configuration and latest evaluation timestamps.");
const zone = object({
  id: describe(text, "Blacklist entry id accepted by remove_blacklisted_zone."), user_id: entityFields.user_id,
  program_id: describe(text, "Campaign this blacklist entry belongs to."),
  dimension: describe(text, "Click field holding the traffic-source zone identifier."),
  value: describe(text, "Zone identifier recorded for export to the traffic source."),
  rule_id: describe(nullableText, "Id of the automation rule that created the entry, retained even if the rule is deleted; null for manual entries."),
  reason: describe(nullableText, "Recorded explanation for blacklisting, or null when absent."), created_at: timestamp,
});
const domain = describe(object({
  id: describe(text, "Tracking-domain id for campaign assignment or deletion."), user_id: entityFields.user_id,
  hostname: describe(text, "Custom hostname used for tracking links."), created_at: timestamp,
  status: describe(text, "Setup state: pending, active, failed or manual."),
  ssl_status: describe(nullableText, "Cloudflare certificate provisioning status, or null when unavailable."),
  dns_records: array(object({
    type: describe(text, "DNS record type to create."), name: describe(text, "DNS record hostname."),
    value: describe(text, "DNS record target or verification value."),
  }), "DNS records required to complete hostname setup."),
  errors: array(text, "Reported setup or certificate errors."),
  checked_at: describe(nullableNumber, "Last provisioning check in Unix milliseconds, or null if not checked."),
}), "Registered tracking hostname and provisioning details.");
const token = object({
  param: describe(text, "Incoming tracking URL query parameter."),
  name: describe(text, "Human-readable report label for this parameter."),
  slot: describe(text, "Click field storing the parameter value."),
  macro: describe(text, "Traffic-source placeholder inserted into the campaign URL."),
  kind: describe(text, "Whether this token identifies the source campaign or zone for cost synchronization."),
}, ["param", "name", "slot"]);
const sourceSettings = describe(object({
  traffic_source_id: describe(text, "Traffic source these integration settings belong to."),
  template: describe(nullableText, "Preset id used to create this source, or null for a custom source."),
  tokens: array(token, "Named query-parameter mappings used in tracking URLs and reports."),
  api_provider: describe(nullableText, "Configured cost API provider id, or null when disabled."),
  has_api_key: describe(boolean, "Whether an encrypted cost API key is stored; the key itself is not returned."),
  has_status_api_key: describe(boolean, "Whether a long-lived Adcash Client API token is stored for daily status sync. The token is not returned. PropellerAds status sync uses the cost API key instead."),
  last_sync_at: describe(nullableNumber, "Last recorded cost-sync attempt in Unix milliseconds, or null if none."),
  last_sync_error: describe(nullableText, "Latest recorded sync error; null when no error is stored."),
  last_status_sync_at: describe(nullableNumber, "Last recorded campaign status-sync attempt in Unix milliseconds, or null if none."),
  last_status_sync_error: describe(nullableText, "Latest recorded status-sync error; null when no error is stored."),
}), "Traffic-source token mappings and cost integration status, without credentials.");
const costUpdate = describe(object({
  id: describe(text, "Cost-update audit record id."), user_id: entityFields.user_id,
  program_id: describe(nullableText, "Campaign targeted by a manual update; null for source-wide updates."),
  traffic_source_id: describe(nullableText, "Traffic source targeted by an API update, or null for campaign-only updates."),
  from_ms: describe(timestamp, "Inclusive start of the affected click window, in Unix milliseconds."),
  to_ms: describe(timestamp, "Inclusive end of the affected click window, in Unix milliseconds."),
  filter_dim: describe(nullableText, "Click-filter dimensions stored as comma-separated names; null for an unfiltered update."),
  filter_value: describe(nullableText, "Filter values stored in the same order as filter_dim, comma-separated; null when unfiltered."),
  total_cents: describe(cents, "Aggregate spend submitted for the matching clicks, in cents."),
  clicks_updated: describe(integer, "Number of clicks whose costs were replaced."),
  origin: describe(text, "Whether the update was submitted manually or through API cost synchronization."), created_at: timestamp,
}), "Audit record of a cost replacement over a click window.");
const note = describe(object({
  id: describe(text, "Note record id."), user_id: entityFields.user_id,
  entity_type: describe(text, "Record category the note belongs to; program means campaign."),
  entity_id: describe(text, "Id of the record this note is attached to."), body: describe(text, "Saved note text."),
  created_at: timestamp, updated_at: describe(timestamp, "Last note update time, in Unix milliseconds."),
}), "Note attached to a campaign or account entity.");
const member = describe(object({
  id: describe(text, "Membership or invitation id accepted by remove_team_member."),
  owner_user_id: describe(text, "Owner account the invitation grants access to."),
  email: describe(text, "Invited teammate’s email address."),
  role: describe(text, "Granted account access: admin can edit; viewer can read."), created_at: timestamp,
  accepted_at: describe(nullableNumber, "Invitation acceptance time in Unix milliseconds; null for a pending invite."),
}), "Team membership or pending invitation; distinct from a user record.");
const trigger = describe(object({
  ...entityFields, program_id: describe(nullableText, "Campaign receiving this trigger; null applies across the account."),
  event: describe(text, "Tracking event that invokes the webhook: click or conversion."),
  action_type: describe(text, "Configured trigger action type (webhook)."),
  action_url: describe(text, "HTTP GET webhook URL template, expanded with event payload values."),
  enabled: describe(boolean, "Whether matching tracking events invoke this trigger."),
}), "Stored tracking-event webhook configuration.");
const success = object({ ok: { type: "boolean", const: true, description: "The requested removal or archival completed successfully." } });
const postbackUrls = object({
  default: describe(text, "Incoming conversion postback template using this network’s macros."),
  registration: describe(text, "Incoming postback template for registration events."),
  ftd: describe(text, "Incoming postback template for first-time-deposit events."),
});

const biddingConfig = describe(object({
  enabled: describe(boolean, "Whether this campaign has opted into the recommendation beta."),
  dimension: describe(text, "Click sub-token containing the Adcash zone identifier."),
  currency: describe(text, "Confirmed spend currency used to compare revenue; no currency conversion is performed."),
  window_hours: describe(integer, "Duration in hours of the analyzed click window."),
  conversion_lag_hours: describe(integer, "Recent hours excluded from the click window to allow conversions to arrive."),
  min_clicks: describe(integer, "Minimum zone clicks before a bid change can be recommended."),
  min_spend_cents: describe(integer, "Minimum zone spend in cents before a bid change can be recommended."),
  min_conversions: describe(integer, "Minimum distinct converted clicks before recommending a bid increase."),
  target_roi: describe(integer, "Target profit divided by cost, as a percentage."),
  max_change_pct: describe(integer, "Maximum absolute recommended percentage change to the existing bid."),
}), "Opt-in and evidence limits for review-only bidding recommendations; these do not apply external bids.");
const biddingSettings = {
  config: biddingConfig,
  revision: describe(integer, "Settings revision attached to analyses; changing settings invalidates the visible latest run."),
  next_run_at: describe(timestamp, "Earliest next analysis after the cooldown, in Unix milliseconds; zero when no cooldown is stored. This does not schedule a run."),
};
const biddingRun = describe(object({
  id: describe(text, "Stored analysis run id."), created_at: timestamp,
  result: describe(object({
    model: describe(text, "Workers AI model used for this analysis."),
    from: describe(timestamp, "Inclusive start of the mature click window, in Unix milliseconds."),
    to: describe(timestamp, "Exclusive end of the mature click window, in Unix milliseconds."), config: biddingConfig,
    decisions: array(object({
      zone: describe(text, "Adcash zone identifier from the configured click dimension."),
      clicks: describe(integer, "Eligible non-bot clicks for the zone in the analyzed window."),
      conversions: describe(integer, "Distinct clicks with an approved, non-pending conversion; multiple events on one click count once."),
      cost_cents: describe(cents, "Recorded zone spend in cents in the configured currency."),
      revenue_cents: describe(cents, "Approved zone revenue in cents in the configured currency."),
      roi: describe(nullableNumber, "Zone profit divided by cost as a percentage; null when cost is zero."),
      change_pct: describe(integer, "Suggested bid change percentage; zero means hold. No bid is applied."),
      reason: describe(text, "Explanation for holding, raising or lowering the bid recommendation."),
    }), "Per-zone recommendations and their supporting aggregate metrics."),
  }), "Model output after deterministic evidence and bid-change limits are enforced."),
}), "Saved review-only bidding analysis.");

const onboarding = object({
  accountId: text, campaignId: nullableText,
  steps: object({ verify: boolean, campaign: boolean, click: boolean, conversion: boolean }),
  nextStep: { anyOf: [{ type: "string", enum: ["verify", "campaign", "click", "conversion"] }, { type: "null" }] },
  complete: boolean, dismissed: boolean, emailTips: boolean,
});
const contracts: Record<string, Schema> = {
  get_onboarding: onboarding,
  update_onboarding: onboarding,
  get_bidding_settings: object({
    ...biddingSettings, available: describe(boolean, "Whether this install has a Workers AI binding; not a live model-health check."),
    model: describe(text, "Workers AI model configured for recommendations."), beta: describe(boolean, "Marks this feature as beta."),
  }),
  set_bidding_settings: object(biddingSettings),
  analyze_bidding: object({ run: biddingRun }),
  get_bid_recommendations: object({ run: describe(nullable(biddingRun), "Latest analysis for the current settings revision; null if none exists or settings changed.") }),
  whoami: object({ user: describe(nullable(object({
    id: describe(text, "Authenticated user id."), email: describe(text, "Authenticated user’s email address."),
    role: describe(text, "Effective role in the selected account: owner, admin or viewer."),
    account_id: describe(text, "Account owner id used to scope dashboard data."),
    account_email: describe(text, "Selected account owner’s email address."),
    impersonating: describe(boolean, "Whether the session is using support impersonation."),
    is_platform_admin: describe(boolean, "Whether the authenticated user has platform administration access."),
    email_verified: describe(boolean, "Whether the authenticated user’s email is verified."),
  })), "Authenticated identity and effective account context; null if there is no authenticated user.") }),
  get_stripe_setup_status: object({
    checkedAt: describe(timestamp, "Time these diagnostics were requested, in Unix milliseconds."),
    billingEnabled: describe(boolean, "Whether hosted billing and reporting limits are enabled on this install."),
    automaticTaxEnabled: describe(boolean, "Whether Checkout is configured to collect automatic tax."),
    mode: describe(text, "Stripe key mode: live, test or unknown."),
    accountId: describe(nullableText, "Stripe account id verified by the live probe; null if unavailable."),
    checks: array(object({
      id: describe(text, "Diagnostic identifier."), label: describe(text, "Human-readable check name."),
      status: describe(text, "ready passed, attention needs action, disabled is not enabled, and unknown could not be verified."),
      detail: describe(text, "Observed configuration or reason the check needs attention."),
      href: describe(text, "Relevant Stripe dashboard page when available."),
    }, ["id", "label", "status", "detail"]), "Configuration and live Stripe probe results; no credential values are returned."),
  }),
  get_billing_status: object({
    enabled: describe(boolean, "Whether hosted billing and reporting limits are enabled."),
    plan: describe(text, "Account billing plan identifier."), trialEndsAt: describe(timestamp, "Trial expiration in Unix milliseconds."),
    subscriptionStatus: describe(nullableText, "Stored Stripe subscription state; null when no state is recorded."),
    unlimited: describe(boolean, "Whether the account is comped with no click allowance or trial expiry."),
    clicks: describe(integer, "Account click usage in the reported UTC calendar month."),
    clickLimit: describe(integer, "Monthly click allowance for the account’s plan; not enforced when unlimited is true."),
    period: describe(text, "Usage month in UTC, formatted YYYY-MM."),
    reportsAllowed: describe(boolean, "Whether billing currently permits report access."),
    reason: describe(nullableText, "Reporting lock reason: traffic_limit or trial_expired; null when reports are allowed."),
    checkoutReady: describe(boolean, "Whether Stripe key and Test, Starter and Pro monthly price ids are configured; does not verify them with Stripe."),
    hasCustomer: describe(boolean, "Whether the account has a stored Stripe customer id."),
  }),
  list_campaigns: object({ programs: array(programListItem, "Campaigns visible to this account; archived campaigns are excluded. Includes linked external campaign ids when set.") }),
  get_campaign: object({ program }),
  create_campaign: object({ program, convert_secret: { type: "string", description: "Server-only conversion secret shown once. Store securely; never embed in client code." } }),
  update_campaign: object({ program }),
  clone_campaign: object({ program }),
  bulk_update_campaigns: object({ updated: describe(integer, "Number of owned campaign records updated.") }),
  get_campaign_tracking: object({ tracking: describe(object({
    postback_url: describe(text, "Incoming postback URL template to configure at the network."),
    postback_key_required: describe(boolean, "Whether incoming postbacks require the account’s valid key."),
    campaign_url: describe(nullableText, "Campaign tracking link, or null when no tracking key exists."),
    tracking_domain: describe(nullable(object({ id: describe(text, "Assigned tracking-domain record id."), hostname: describe(text, "Assigned custom tracking hostname.") })), "Assigned custom tracking domain, or null when the app hostname is used."),
    offer_url_macro: describe(text, "Click-id macro to include in offer URLs for conversion attribution."),
    redirect_params: array(text, "Tracking parameters available on redirect URLs."),
  }), "Links and macros for connecting traffic sources and affiliate networks.") }),
  get_campaign_stats: object({ program, totals: object(statsFields), currency: text, affiliates: array(object({ ...affiliateFields, ...statsFields })) }),
  list_clicks: object({ clicks: array(object({
    id: describe(text, "Tracked click id used for conversion attribution."), program_id: describe(text, "Campaign that received the click."),
    affiliate_id: describe(text, "Affiliate credited with the click."), ip: describe(nullableText, "Recorded visitor IP address, or null when unavailable."),
    user_agent: describe(nullableText, "Recorded browser user-agent string, or null when unavailable."), created_at: timestamp,
    affiliate_name: describe(text, "Affiliate display name."), affiliate_code: describe(text, "Affiliate’s public tracking code."),
    converted: describe(boolean, "Whether any conversion record is linked to this click, regardless of approval status."),
  }), "Requested page of campaign click records, newest first.") }),
  list_conversions: object({ conversions: array(object({
    id: describe(text, "Conversion record id."), program_id: describe(text, "Campaign credited with the conversion."),
    affiliate_id: describe(text, "Affiliate credited with the conversion."),
    click_id: describe(nullableText, "Attributed click id, or null for a conversion without a click."),
    order_id: describe(text, "Order or transaction reference supplied with the conversion."),
    amount_cents: describe(cents, "Postback payout in cents. Zero when the postback omitted a payout or sent zero. Reports then use the offer deal."),
    status: describe(text, "Stored conversion approval status."), status2: describe(nullableText, "Additional status supplied by the sender, or null."),
    event: describe(nullableText, "Conversion event name, or null for an unspecified event."),
    currency: describe(text, "Currency of the postback payout."),
    revenue_cents: describe(cents, "Report revenue in cents: the postback payout when it is greater than zero, otherwise the offer deal for this event on the conversion's account-timezone day."),
    revenue_currency: describe(text, "Currency of revenue_cents. The deal currency when a deal fills a missing or zero payout."),
    created_at: timestamp,
    affiliate_name: describe(text, "Affiliate display name."), affiliate_code: describe(text, "Affiliate’s public tracking code."),
  }), "Requested page of campaign conversion records, newest first.") }),
  list_affiliates: object({ affiliates: array(affiliate, "Affiliates registered for the selected campaign.") }),
  create_affiliate: object({ affiliate, tracking_url: describe(text, "Ready-to-use /r/{code} link for this affiliate.") }),
  get_rotation: rotation,
  set_rotation: rotation,
  create_path: object({ path }),
  update_path: object({ path }),
  list_rules: object({ rules: array(rule, "Campaign routing rules in evaluation order, with their paths.") }),
  create_rule: object({ rule }),
  update_rule: object({ rule }),
  get_traffic_filter: object({ filter }),
  set_traffic_filter: object({ filter }),
  list_blocklist: object({ entries: array(blocklist, "Account-wide bot-matching entries."), datacenter_asns: array(integer, "Built-in cloud/hosting ASN numbers used by datacenter filtering.") }),
  add_to_blocklist: object({ entries: array(blocklist, "Complete account blocklist after adding the submitted values, including existing entries.") }),
  list_groups: object({ groups: array(entity, "Campaign groups owned by this account.") }),
  create_group: object({ group: describe(entity, "Created campaign organization group.") }),
  list_traffic_sources: object({ traffic_sources: array(source, "Traffic sources owned by this account.") }),
  create_traffic_source: object({ traffic_source: source }),
  update_traffic_source: object({ traffic_source: source }),
  list_networks: object({ networks: array(entity, "Affiliate networks owned by this account.") }),
  create_network: object({ network: describe(entity, "Created affiliate-network grouping record.") }),
  update_network: object({ network: describe(entity, "Affiliate-network record after the requested rename.") }),
  list_landers: object({ landers: array(lander, "Reusable landing pages owned by this account.") }),
  create_lander: object({ lander }),
  update_lander: object({ lander }),
  list_offers: object({ offers: array(offer, "Reusable offers owned by this account.") }),
  list_brands: object({
    timezone: describe(text, "Account IANA timezone. Deal dates are calendar days in this timezone."),
    brands: array(object({ ...entityFields, deals: array(deal, "Every version of this brand's deals, newest period first.") }), "Brands owned by this account. A deal on the brand applies to every offer linked to it."),
  }),
  create_brand: object({ brand: describe(entity, "Created brand. Link offers to it, then set the deal.") }),
  update_brand: object({ brand: describe(entity, "Brand after the rename.") }),
  list_deals: object({
    timezone: describe(text, "Account IANA timezone. Deal dates are calendar days in this timezone."),
    deals: array(deal, "Every version of this brand's deals, newest period first. Amounts are not edited in place."),
  }),
  change_deal: object({
    deal: describe(deal, "The new open version."),
    closed: describe(nullable(deal), "The previous open version, now closed the day before the new start. Null when this is the first deal for the event."),
  }),
  create_offer: object({ offer }),
  update_offer: object({ offer }),
  list_postbacks: object({ postbacks: array(postback, "Outgoing postbacks matching the owner filters.") }),
  create_postback: object({ postback }),
  update_postback: object({ postback }),
  get_postback_key: postbackKey,
  set_postback_key_required: postbackKey,
  rotate_postback_key: postbackKey,
  list_postback_deliveries: object({ deliveries: array(object({
    id: describe(text, "Delivery-attempt record id."), postback_id: describe(text, "Outgoing postback configuration that was delivered."),
    conversion_id: describe(nullableText, "Conversion that initiated delivery, or null when not recorded."),
    url: describe(text, "Actual notification URL after macro substitution."),
    status_code: describe(nullableNumber, "HTTP response status, or null when no HTTP response was received."),
    error: describe(nullableText, "Recorded delivery error, or null when none was recorded."),
    attempt: describe(integer, "Attempt number: one for the initial request, two for its retry."),
    ok: describe(boolean, "Whether the delivery received a successful HTTP response."), created_at: timestamp,
  }), "Recent attempts for the selected outgoing postback, newest first.") }),
  report_campaigns: object({ campaigns: array(object({
    ...programFields, metrics: object(metricFields), currency: text, ...eventFields, ...costCurrencyFields,
    imported_spend_cents: describe(nullableNumber, "Sum of traffic-source API spend in cents for the report range, in the wallet currency stored on the rows (Adcash EUR, PropellerAds USD). Null when no daily stats were imported or the rows mix EUR and USD. Profit, ROI, CPC and event CPA use this instead of click cost only on days whose wallet currency matches the click-cost currency."),
    spend_eur_cents: describe(nullableNumber, "API spend in euro cents. The network amount when the stored currency is EUR; otherwise the ECB conversion of a USD amount. Null when nothing was imported, the currency is neither EUR nor USD, a rate is missing, or EUR and USD rows were not combined."),
    spend_usd_cents: describe(nullableNumber, "API spend in US dollar cents. The network amount when the stored currency is USD; otherwise the ECB conversion of a EUR amount. Null when nothing was imported, the currency is neither EUR nor USD, a rate is missing, or EUR and USD rows were not combined."),
    spend_native: describe(nullableText, "EUR or USD when every imported row is stored in that currency. Null when nothing was imported, the currency is neither, or the campaign mixes EUR and USD."),
    spend_rates: array(object({
      date: describe(text, "Stats day, YYYY-MM-DD."),
      source_date: describe(text, "ECB business day the rate was published. Earlier than date on weekends and holidays."),
      rate: describe(number, "US dollars for 1 euro."),
    }), "Rates used to fill the converted spend column. Empty when nothing was converted."),
    impressions: describe(nullableNumber, "Imported impressions for the report range. Null when no daily stats were imported."),
    cost_source: describe(text, "daily_stats when imported_spend_cents is not null; clicks when the row is click cost only."),
  })) }),
  report_grouped: object({ by: text, rows: array(object(groupedFields)) }),
  report_creatives: object({
    campaign_id: describe(text, "Campaign this breakdown belongs to."),
    slot: describe(nullableText, "Click sub slot that stores the creative id, or null when the source has no Creative token."),
    param: describe(nullableText, "Campaign URL parameter for the creative id, usually creativeid."),
    macro: describe(nullableText, "Network macro that fills param, such as [ban] or {bannerid}. Null for a manual creative=A/B/C parameter."),
    manual_param: describe(text, "Query parameter accepted when the network macro is absent. Always creative."),
    currency: describe(nullableText, "Traffic-source currency of every row's cost_cents when they share one code. Null when costs are in more than one currency and must not be summed or converted. When the grouped row has no cost_currency yet, this is that row's currency."),
    compared: describe(nullableText, "Rate used to rank creatives: ftd_per_click when any creative has an FTD, otherwise reg_per_click. Null when no creative has clicks."),
    verdict: object({
      leader: describe(nullableText, "Creative id with the best compared rate, or null when none can be ranked."),
      status: describe(text, "significant, not_significant, not_enough_clicks, not_enough_events, need_second_creative, no_creatives, or no_token."),
      z: describe(nullableNumber, "Two-proportion z of the leader versus the next creative. Null until both have enough clicks and expected events."),
      min_clicks: describe(integer, "Clicks required on each of the two leading creatives before the z-test runs."),
      threshold: describe(number, "z value treated as a 95% confidence lead. The test uses 1.96."),
      label: describe(text, "Plain-language leader and significance hint for the dashboard."),
    }),
    rows: array(object({
      creative: describe(nullableText, "Creative id, or null for clicks that arrived without one."),
      label: describe(text, "Creative id, or No creative id."),
      clicks: describe(integer, "Non-bot clicks. Bot clicks are excluded from this count and from CR."),
      bot_clicks: describe(integer, "Bot clicks for this creative. They are not included in clicks."),
      registrations: describe(integer, "registration events."),
      ftds: describe(integer, "ftd events."),
      reg_cr: describe(nullableNumber, "Registrations / clicks, in percent. Null when clicks is 0."),
      ftd_cr: describe(nullableNumber, "FTDs / registrations, in percent. Null when registrations is 0."),
      cost_cents: describe(cents, "Click cost for this creative, in currency. Zero when cost_by_currency lists more than one currency."),
      currency: describe(nullableText, "Traffic-source currency of cost_cents. Null when this creative's cost is split across currencies."),
      cost_by_currency: describe(nullable(dictionary(cents, "Click cost in cents for one currency.")), "Per-currency click cost when this creative mixes currencies. Null when currency is set. Do not sum the values and do not convert them."),
      revenue_cents: describe(cents, "Approved conversion revenue in cents, in revenue_currency. Zero when revenue_by_currency lists more than one currency. A postback payout above zero wins; a missing or zero payout uses the offer deal."),
      revenue_currency: describe(nullableText, "Currency of revenue_cents. Null when this creative's revenue is split across currencies or there is none."),
      revenue_by_currency: describe(nullable(dictionary(cents, "Approved revenue in cents for one currency, including the offer deal when the postback payout is missing or zero.")), "Per-currency revenue when this creative mixes currencies. Null when revenue_currency is set. Do not sum the values."),
      name: describe(nullableText, "Campaign creative name. Null when this row is a network creative id with no matching creative."),
      status: describe(nullableText, "active, off or archived for a campaign creative. Null for a network creative id."),
      leader: describe(boolean, "True for the creative named in verdict.leader."),
    }), "One row per creative id, leader first."),
  }),
  report_trends: object({ trends: array(object({
    date: describe(text, "Report day in the account timezone, formatted YYYY-MM-DD."),
    clicks: metricFields.clicks, lp_clicks: metricFields.lp_clicks, leads: metricFields.leads,
    revenue_cents: describe(cents, "Approved revenue in cents in the most-used report currency. This endpoint omits that code on revenue_cents; revenue_by_currency lists every currency and they are never summed."),
    revenue_by_currency: dictionary(cents, "Approved revenue in cents by currency for this day, including offer deals. Never sum different currencies."),
    cost_cents: describe(cents, "Chart cost in cents for this day. Imported spend when the day has a daily-stats row, otherwise the click cost. One imported day does not zero the others, so the series sums to the campaign accounting cost."),
    click_cost_cents: describe(cents, "Per-click cost summed for this day. Not replaced by imported spend."),
    imported_spend_cents: describe(nullableNumber, "Imported API spend for this day, in the wallet currency stored on the row (Adcash EUR, PropellerAds USD), or null when the day has no daily-stats row or mixes EUR and USD."),
    spend_eur_cents: describe(nullableNumber, "This day's API spend in euro cents. Original when the stored currency is EUR; otherwise converted at that day's ECB rate. Null when the day has no import, the rate is missing, or EUR and USD were not combined."),
    spend_usd_cents: describe(nullableNumber, "This day's API spend in US dollar cents. Original when the stored currency is USD; otherwise converted at that day's ECB rate. Null when the day has no import, the rate is missing, or EUR and USD were not combined."),
    spend_native: describe(nullableText, "EUR or USD when this day's imported spend is stored in that currency. Null when the day has no import or mixes both."),
    spend_rates: array(object({
      date: describe(text, "Stats day, YYYY-MM-DD."),
      source_date: describe(text, "ECB business day the rate was published. Earlier than date on weekends and holidays."),
      rate: describe(number, "US dollars for 1 euro."),
    }), "The rate used when this day's other spend column was converted. Empty when nothing was converted."),
    impressions: describe(nullableNumber, "Imported impressions for this day, or null when the day has no daily-stats row."),
    cost_source: describe(text, "daily_stats when this day has an imported row; clicks otherwise."),
    profit_by_currency: describe(nullable(dictionary(cents, "Profit in cents for one currency.")), "This day's profit in euro cents under EUR. USD revenue and USD cost are converted at this day's ECB rate, then subtracted. Null when that day has no ECB rate."),
    events: eventFields.events,
  }), "Daily campaign aggregates for the requested window."),
  cost_currency: describe(text, "ISO code of this campaign’s click cost and imported spend, from its traffic source. USD when the campaign has no source."),
}),
  report_drilldown: {
    ...object({ by: array(text), timezone: text, rows: array({ $ref: "#/$defs/row" }) }),
    $defs: { row: object({ ...groupedFields, dimension: text, children: array({ $ref: "#/$defs/row" }) }, Object.keys(groupedFields)) },
  },
  list_triggers: object({ triggers: array(trigger, "Account event webhooks matching the campaign filter.") }),
  create_trigger: object({ trigger }),
  get_settings: object({ settings: describe(object({ timezone: describe(text, "Account IANA timezone for report date grouping and date-only bounds.") }), "Current reporting settings.") }),
  update_settings: object({ settings: describe(object({ timezone: describe(text, "Account IANA timezone for report date grouping and date-only bounds.") }), "Reporting settings after the timezone update.") }),
  list_automation_rules: object({ rules: array(automationRule, "Account automation rules matching the campaign filter.") }),
  create_automation_rule: object({ rule: automationRule }),
  set_automation_rule_enabled: object({ rule: automationRule }),
  run_automation_rule: object({ result: describe(object({
    rule_id: describe(text, "Automation rule evaluated."),
    fired: describe(boolean, "Whether this run added blacklist entries or triggered an alert outside its cooldown."),
    message: describe(nullableText, "Notification text generated when the rule fired; null otherwise."),
    blacklisted: array(text, "Zone values newly added by this run; existing entries are excluded."),
    notified: describe(object({
      email: describe(boolean, "Whether the configured email send completed without throwing. This does not prove delivery; an install without email transport can return true without sending. False also covers no email attempt."),
      webhook: describe(boolean, "Whether a webhook returned a successful HTTP response; false also covers no webhook attempt."),
    }), "Notification outcomes for this evaluation."),
  }), "Immediate evaluation outcome, including blacklist changes and notifications.") }),
  list_zone_blacklist: {
    type: "object",
    description: "JSON format returns blacklist entries. Text and CSV formats return the export string in result; the MCP text content is the JSON serialization of this same envelope.",
    properties: {
      blacklist: array(zone, "Stored entries for JSON format, including ids required to remove individual entries."),
      result: { type: "string", description: "Export payload for txt or csv: newline-separated unique zone values, or CSV with dimension,value,reason,rule_id,blacklisted_at columns. Read this string rather than treating the MCP text content as raw CSV." },
    },
    anyOf: [{ required: ["blacklist"] }, { required: ["result"] }], additionalProperties: false,
  },
  add_zones_to_blacklist: object({ added: array(text, "Newly blacklisted zone values; existing entries are excluded.") }),
  list_tracking_domains: object({
    tracking_domains: array(domain, "Tracking hostnames registered to this account."),
    automatic: describe(boolean, "Whether automatic Cloudflare hostname provisioning is configured on this install."),
    cname_target: describe(nullableText, "CNAME destination for automatic setup, or null when unavailable."),
    setup: describe(text, "Instructions for completing tracking hostname setup."),
  }),
  add_tracking_domain: object({ tracking_domain: domain, setup: describe(text, "Instructions for completing this hostname’s setup.") }),
  set_campaign_tracking_domain: object({
    ok: describe(boolean, "Whether the campaign domain assignment was saved."),
    tracking_domain_id: describe(nullableText, "Assigned tracking-domain id; null selects the app URL."),
  }),
  list_notes: object({ notes: array(note, "Notes for the requested record, newest updated first.") }),
  add_note: object({ note }),
  list_team: object({
    members: array(member, "Teammate memberships and pending invitations; the owner is not a membership row."),
    role: describe(text, "Caller’s effective role in this account."), account_id: describe(text, "Owner account id for this team."),
  }),
  list_activity: object({ entries: array(object({
    id: describe(text, "Audit entry id."), actor_email: describe(text, "Email of the actor recorded for this change."),
    action: describe(text, "Human-readable description of the recorded account action."), created_at: timestamp,
  }), "Recent account audit entries, newest first; excludes click traffic.") }),
  invite_team_member: object({ member }),
  resend_team_invite: object({
    ok: describe(boolean, "True when the invite email was queued."),
  }),
  list_notifications: object({
    unread: describe(integer, "Notifications still waiting on the user. Pending team invites count until accepted or declined."),
    items: array(object({
      id: describe(text, "Stable notification id."),
      type: describe(text, "Notification kind. team_invite is implemented; later kinds use the same shape."),
      title: describe(text, "Short text shown for this notification."),
      body: describe(text, "Detail text. Locked team invites omit who sent them."),
      href: describe(text, "App path where the user acts on this notification."),
      created_at: timestamp,
      locked: describe(boolean, "True when the address must be verified before the sender is shown or the invite can be accepted."),
      role: describe(text, "Team role on a team_invite: admin or viewer."),
      invite_id: describe(text, "Pending team_members id when the invite can be accepted. Omitted while locked."),
    }, ["id", "type", "title", "body", "href", "created_at", "locked"]), "Notifications for the signed-in user, newest first."),
  }),
  list_source_templates: object({
    traffic_sources: array(object({
      id: describe(text, "Preset id accepted by create_traffic_source_from_template."), name: describe(text, "Traffic-source preset name."),
      cost_type: describe(text, "Charging model supplied by this traffic-source preset."),
      tokens: array(token, "Preset query parameters, source macros and click-slot mappings."),
      postback_url: describe(nullableText, "Single all-events postback, or null when the preset uses per-event postbacks."),
      postbacks: array(object({
        event: describe(nullableText, "Conversion event that fires this postback, or null for every event."),
        url: describe(text, "Outgoing postback URL with placeholders such as YOUR_KEY or YOUR_ID to replace before use."),
      }, ["event", "url"]), "Postbacks created with the source. One all-events URL, or one URL per event."),
      cost_api: describe(nullableText, "Cost API pre-selected for this preset, or null when none exists."),
      verified: describe(boolean, "Whether this preset is marked verified in the built-in catalog."),
    }), "Built-in traffic-source presets."),
    networks: array(object({
      id: describe(text, "Preset id accepted by create_network_from_template."), name: describe(text, "Affiliate-network preset name."),
      incoming_postback_urls: describe(postbackUrls, "Network-specific incoming conversion URL templates."),
      offer_url_suffix: describe(text, "Query parameter suffix to append to offer URLs for click attribution."),
    }), "Built-in affiliate-network presets."),
    cost_providers: array(object({
      id: describe(text, "Provider id accepted by update_traffic_source_settings."),
      name: describe(text, "Cost API provider display name."),
      key_label: describe(text, "API key field label for this provider."),
      key_help: describe(text, "Help text for the API key field."),
      docs_url: describe(text, "Documentation URL for creating the token or reading the API."),
    }), "Supported cost-sync integrations. The same list is offered on every traffic source."),
  }),
  create_traffic_source_from_template: object({
    traffic_source: source,
    settings: sourceSettings,
    postback: nullable(postback),
    postbacks: array(postback, "Every outgoing postback created from the preset."),
  }),
  create_network_from_template: object({
    network: describe(entity, "Created affiliate-network record."), template: describe(text, "Preset id used to create the network."),
    incoming_postback_urls: describe(postbackUrls, "Network-specific incoming conversion URL templates."),
    offer_url_suffix: describe(text, "Query parameter suffix to append to offer URLs for click attribution."),
  }),
  list_api_connections: object({
    missing_required: describe(boolean, "True when any required advertising-platform credential is missing."),
    warnings: array(
      object({
        source_id: describe(text, "Traffic source missing a required credential."),
        source_name: describe(text, "Display name of that traffic source."),
        message: describe(text, "Plain-language warning for the dashboard banner."),
      }),
      "Missing-credential warnings. Empty when every required token is saved.",
    ),
    sources: array(
      object({
        id: describe(text, "Traffic source id."),
        name: describe(text, "Traffic source display name."),
        template: describe(nullableText, "Preset id, or null for a custom source."),
        api_provider: describe(nullableText, "Configured cost API provider id, or null."),
        provider_name: describe(nullableText, "Human-readable advertising platform name, or null."),
        has_api_integration: describe(boolean, "True when a registered cost API provider is selected."),
        linked_campaign_ids: describe(integer, "Number of external campaign ids linked for this source."),
        credentials: array(
          object({
            id: describe(text, "Credential slot: api_key or status_api_key."),
            label: describe(text, "Field label shown in the dashboard."),
            powers: describe(text, "What this credential enables, in plain words."),
            status: describe(text, "saved or missing. Token values are never returned."),
            required: describe(boolean, "True when missing this credential blocks spend or status sync."),
          }),
          "Credentials for this advertising platform. Presence only; never the secret.",
        ),
        spend_sync: object({
          last_at: describe(nullableNumber, "Last spend-sync attempt in Unix milliseconds, or null."),
          last_error: describe(nullableText, "Latest spend-sync error, or null."),
        }),
        status_sync: object({
          last_at: describe(nullableNumber, "Last status-sync attempt in Unix milliseconds, or null."),
          last_error: describe(nullableText, "Latest status-sync error, or null."),
        }),
        traffic_source_href: describe(text, "Dashboard path to Spending API / Campaign IDs for this source."),
      }),
      "One card per traffic source.",
    ),
    brands: array(
      object({
        id: describe(text, "Brand id."),
        name: describe(text, "Brand display name."),
        click_id_param: describe(nullableText, "Optional click-id query key for redirects."),
        network_name: describe(nullableText, "Inferred affiliate network name, or null."),
        network_api: object({
          supported: describe(boolean, "Always false until Capve adds affiliate-network API credentials."),
          message: describe(text, "Not-supported copy naming the network when known."),
        }),
        postback_url: describe(text, "Account incoming postback URL for network setup."),
        postback_urls: array(
          object({
            event: describe(text, "Conversion event, e.g. registration or ftd."),
            label: describe(text, "Human-readable event label."),
            url: describe(text, "Ready-to-paste incoming postback URL with that event= param."),
          }),
          "Per-event postback URLs (at least registration and FTD).",
        ),
        last_postback_at: describe(nullableNumber, "Latest conversion timestamp for this brand, or null."),
        received_recently: describe(boolean, "True when a conversion arrived within the last 7 days."),
        deals_in_effect: array(
          object({
            event_type: describe(text, "Open deal kind: ftd, registration, or revshare."),
            amount_cents: describe(integer, "Fixed payout in cents."),
            currency: describe(text, "USD or EUR."),
            revshare_bps: describe(nullableInteger, "Revenue share in basis points, or null."),
          }),
          "Open brand deals (effective_to is null).",
        ),
      }),
      "Brand postback and deal summary from existing brand APIs.",
    ),
    postback_url: describe(text, "Account-level incoming postback URL."),
  }),
  get_traffic_source_settings: object({ settings: sourceSettings }),
  update_traffic_source_settings: object({ settings: sourceSettings }),
  sync_traffic_source_cost: object({ result: describe(object({
    traffic_source_id: describe(text, "Source whose spend was fetched and applied."), provider: describe(text, "Cost API provider used."),
    days: array(text, "Requested UTC spend days, formatted YYYY-MM-DD."),
    rows: describe(integer, "Spend rows returned by the provider before filtering to the requested days."),
    updates: describe(integer, "Cost-update records written for spend that had no campaign-id mapping. Mapped spend is stored as daily stats and does not replace click costs."),
    clicks_updated: describe(integer, "Clicks whose costs were replaced. Mapped campaigns keep their per-click costs."),
    total_cents: describe(cents, "Sum of in-range spend returned by the provider, in cents."),
    daily_stats_created: describe(integer, "Daily spend rows written for external campaign ids linked to a Capve campaign."),
    total_impressions: describe(integer, "Impressions stored on those daily rows."),
    warning: describe(nullableText, "Why some spend was not stored as daily stats, or null when every in-range row was imported."),
  }), "Cost-sync results across this source’s campaigns.") }),
  get_campaign_source_link: object({
    traffic_source_id: describe(nullableText, "Assigned traffic source id, or null when unassigned."),
    campaign_url: describe(nullableText, "Base /c/{key} URL on the app hostname, or null when no tracking key exists."),
    tracking_url: describe(nullableText, "Campaign URL with source macros appended, ready to paste into the traffic source; null without a tracking key."),
    tokens: array(token, "Token mappings used to build the link."),
    labels: dictionary(text, "Report labels keyed by click slot, for example sub1."),
  }),
  list_cost_updates: object({ cost_updates: array(costUpdate, "Recent campaign-specific and source-wide cost updates relevant to the campaign, newest first.") }),
  update_campaign_cost: object({ cost_update: costUpdate }),
};

const platformSettings = object({
  traffic_source_id: text, provider: nullableText, enabled: boolean, allow_writes: boolean,
  has_credential: boolean, revision: integer,
});
const platformResult = object({
  provider: text, action: text, status: { type: "string", enum: ["accepted", "failed", "unknown"] },
  data: { description: "Provider-specific JSON response with credentials redacted; null for transport failures. Interpret using the provider action documentation." },
  operation_id: nullableText, message: text,
});
contracts.list_platform_integrations = object({ beta: boolean, providers: array(object({
  id: text, name: text, credential_label: text, setup: text, documentation_url: text, limitation: nullableText,
  actions: array(object({ id: text, title: text, description: text, read_only: boolean, input_schema: { type: "object", description: "JSON Schema for the provider-specific action parameters." } })),
})) });
contracts.get_platform_connection = object({ settings: platformSettings });
contracts.configure_platform_connection = object({ settings: platformSettings });
contracts.read_platform_data = object({ result: platformResult });
contracts.execute_platform_action = object({ result: platformResult });
contracts.list_platform_operations = object({ operations: array(object({
  operation_id: text, actor_id: text, provider: text, action: text, created_at: timestamp,
  request: { type: "object", description: "Provider, connection revision, action and parameters recorded before dispatch." }, result: nullable(platformResult),
})) });

const campaignMapping = object({
  id: describe(text, "Mapping id, used to delete the link."),
  user_id: entityFields.user_id,
  traffic_source_id: describe(text, "Traffic source whose cost API reports this external campaign id."),
  program_id: describe(text, "Capve campaign that receives this external campaign's imported spend and impressions."),
  external_campaign_id: describe(text, "Campaign id at the traffic source, such as an Adcash campaign id."),
  created_at: timestamp,
});
contracts.list_traffic_source_campaigns = object({
  campaigns: array(object({
    id: describe(text, "Capve campaign id."),
    name: describe(text, "Campaign name."),
  }), "Campaigns whose traffic source is this row, excluding archived campaigns."),
});
contracts.list_campaign_mappings = object({
  mappings: array(campaignMapping, "Links from this traffic source's external campaign ids to Capve campaigns. Daily API spend is stored only for linked ids."),
});
contracts.list_campaign_mapping_suggestions = object({
  suggestions: array(
    object({
      id: describe(text, "Suggestion row id."),
      traffic_source_id: describe(text, "Traffic source id."),
      external_campaign_id: describe(text, "Unlinked external campaign id with spend."),
      suggested_program_id: describe(nullableText, "Suggested Capve campaign id, when one match exists."),
      match_kind: describe(
        text,
        "landing_url, name_guess, unmatched, unread, or external (creatives do not point at Capve).",
      ),
      match_detail: describe(nullableText, "Why this suggestion was made."),
      external_name: describe(nullableText, "Campaign name from the advertising platform, when known."),
      spend_cents: describe(integer, "Imported spend cents seen for this external id in the last sync."),
      ignored: describe(integer, "1 when the operator hid this id from warnings."),
      updated_at: timestamp,
    }),
    "Suggested Capve links for unmapped external campaign ids. Confirm with create_campaign_mapping.",
  ),
});
contracts.create_campaign_mapping = object({
  mapping: campaignMapping,
  status_sync: nullable(
    object({
      updated: describe(boolean, "True when Capve changed the campaign status after linking."),
      status: describe(nullableText, "active or paused when known."),
      reason: describe(nullableText, "Why status sync skipped or failed."),
    }),
  ),
});

const creativeHistory = object({
  id: describe(text, "History row id."),
  creative_id: describe(text, "Creative this change belongs to."),
  program_id: describe(text, "Campaign id."),
  action: describe(text, "created, name, url or status."),
  name: describe(text, "Creative name after this change."),
  destination_url: describe(text, "Destination URL after this change."),
  status: describe(text, "active, off or archived after this change."),
  created_at: timestamp,
});
const creativeFields = {
  id: describe(text, "Stable creative id used as cr= on the tracking link."),
  program_id: describe(text, "Campaign id."),
  name: describe(text, "Display name, for example Brand X - landing A."),
  destination_url: describe(text, "Landing URL for this creative. Click macros are filled on the redirect."),
  status: describe(text, "active sends traffic to destination_url and skips paths. off and archived stay listed; the click follows paths, rules and the campaign destination."),
  created_at: timestamp,
  updated_at: timestamp,
};
const creativeSaved = object({
  ...creativeFields,
  has_clicks: describe(boolean, "True for recorded clicks or uncertain history. When history_unavailable is true, click history could not be verified."),
  tracking_url: describe(nullableText, "Campaign tracking link plus cr=<id>, including the traffic source macros. Null when the campaign has no tracking key."),
});
contracts.list_campaign_creatives = object({
  can_write: describe(boolean, "Whether this session can add or edit creatives."),
  creatives: array(object({
    ...creativeFields,
    has_clicks: describe(boolean, "True for recorded clicks or uncertain history. When history_unavailable is true, click history could not be verified."),
    tracking_url: describe(nullableText, "Campaign tracking link plus cr=<id>, including the traffic source macros. Null when the campaign has no tracking key."),
    history: array(creativeHistory, "Append-only changes, newest first."),
  }), "Creatives on this campaign, oldest first, including archived ones."),
});
contracts.create_campaign_creative = object({ creative: creativeSaved });
contracts.update_campaign_creative = contracts.create_campaign_creative;
contracts.delete_campaign_creative = object({
  ok: describe(boolean, "True when the creative was archived."),
  archived: describe(boolean, "Always true. The creative and its history stay."),
  creative: describe(object(creativeFields), "The archived creative."),
});
contracts.send_test_conversion = object({
  ok: describe(boolean, "True when the test click and $0 test conversion were recorded."),
  click_id: describe(text, "Synthetic non-bot click id recorded for the test."),
  conversion_id: describe(text, "Synthetic $0 approved test conversion id recorded for the test."),
});

for (const name of [
  "delete_campaign", "delete_path", "delete_rule", "remove_from_blocklist", "delete_group",
  "delete_traffic_source", "delete_network", "delete_lander", "delete_offer", "delete_postback",
  "delete_trigger", "delete_automation_rule", "remove_blacklisted_zone", "delete_tracking_domain", "remove_team_member",
  "delete_campaign_mapping",
]) contracts[name] = success;

export function outputSchemaFor(name: string): Schema {
  const result = contracts[name];
  if (!result) throw new Error(`Missing MCP output schema for ${name}`);
  return result;
}
