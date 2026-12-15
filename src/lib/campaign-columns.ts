import { FTD_COST_FORMULA, REG_COST_FORMULA } from "../../shared/event-cost";

export type CampaignColumnKey =
  | "status"
  | "campaign"
  | "brand"
  | "id"
  | "source"
  | "created"
  | "clicks"
  | "registrations"
  | "ftd"
  | "conversions"
  | "revenue"
  | "cost"
  | "spendEur"
  | "regCost"
  | "ftdCost"
  | "spendUsd"
  | "impressions"
  | "profit"
  | "roi";

export type CampaignColumn = {
  key: CampaignColumnKey;
  label: string;
  className?: string;
  defaultVisible: boolean;
  title?: string;
};

export const CAMPAIGN_COLUMNS: CampaignColumn[] = [
  { key: "status", label: "Status", className: "col-status", defaultVisible: true },
  { key: "campaign", label: "Campaign", defaultVisible: true },
  { key: "brand", label: "Brand", defaultVisible: true },
  { key: "id", label: "ID", defaultVisible: false },
  { key: "source", label: "Source", defaultVisible: true },
  { key: "created", label: "Created", defaultVisible: true },
  { key: "clicks", label: "Clicks", className: "num", defaultVisible: true },
  { key: "registrations", label: "Registrations", className: "num", defaultVisible: true },
  { key: "ftd", label: "FTD", className: "num", defaultVisible: true },
  { key: "conversions", label: "Conversions", className: "num", defaultVisible: true },
  { key: "revenue", label: "Revenue", className: "num", defaultVisible: true },
  { key: "cost", label: "Cost", className: "num", defaultVisible: true },
  { key: "spendEur", label: "Spend € (EUR)", className: "num", defaultVisible: true },
  { key: "regCost", label: "Reg cost", className: "num", defaultVisible: true, title: REG_COST_FORMULA },
  { key: "ftdCost", label: "FTD cost", className: "num", defaultVisible: true, title: FTD_COST_FORMULA },
  { key: "spendUsd", label: "Spend $ (USD)", className: "num", defaultVisible: true },
  { key: "impressions", label: "Impressions", className: "num", defaultVisible: false },
  { key: "profit", label: "Profit", className: "num", defaultVisible: true },
  { key: "roi", label: "ROI", className: "num", defaultVisible: true },
];

const COLUMN_KEYS = new Set<string>(CAMPAIGN_COLUMNS.map((column) => column.key));

export function isCampaignColumnKey(key: string): key is CampaignColumnKey {
  return COLUMN_KEYS.has(key);
}

/** Bump when a new default-on column should appear for people who already saved a layout. */
export const COLUMN_PREFS_VERSION = 3;

function defaultVisible(): CampaignColumnKey[] {
  return CAMPAIGN_COLUMNS.filter((column) => column.defaultVisible).map((column) => column.key);
}

/**
 * Saved layouts from before Reg cost / FTD cost gain those columns once.
 * Version 3 adds Brand for layouts saved before that column existed.
 * A later save keeps them off if the person unchecked them.
 * An older list that stored one "spend" column turns on both currency columns.
 */
export function visibleColumnsFromStorage(raw: string | null): CampaignColumnKey[] {
  if (!raw) return defaultVisible();
  try {
    const parsed = JSON.parse(raw) as string[] | { columns?: string[]; v?: number };
    const list = Array.isArray(parsed) ? parsed : parsed.columns;
    if (!Array.isArray(list)) return defaultVisible();
    const visible = new Set(list);
    if (Array.isArray(parsed) || visible.has("spend")) {
      visible.delete("spend");
      visible.add("spendEur");
      visible.add("spendUsd");
    }
    const version = Array.isArray(parsed) ? 0 : typeof parsed.v === "number" ? parsed.v : 1;
    if (version < 2) {
      visible.add("regCost");
      visible.add("ftdCost");
    }
    if (version < COLUMN_PREFS_VERSION) {
      visible.add("brand");
    }
    return [...visible].filter(isCampaignColumnKey);
  } catch {
    return defaultVisible();
  }
}

export function columnPrefsPayload(visible: Iterable<CampaignColumnKey>): string {
  return JSON.stringify({ v: COLUMN_PREFS_VERSION, columns: [...visible] });
}
