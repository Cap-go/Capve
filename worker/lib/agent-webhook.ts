import type { AutomationRule } from "../db/automation";
import type { Env } from "../types";
import { openSecret } from "./secret-box";
import { authSecret } from "./session";

const encoder = new TextEncoder();

async function mac(key: Uint8Array<ArrayBuffer>, text: string) {
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", hmac, encoder.encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A receiver can verify only its own rule. No signing material in list or MCP responses. */
export function webhookKey(env: Env, rule: AutomationRule) {
  return mac(new Uint8Array(authSecret(env)), JSON.stringify(["capve:automation:v1", rule.user_id, rule.id, rule.webhook_url]));
}

export async function webhookHeaders(env: Env, rule: AutomationRule, body: string) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = await mac(encoder.encode(await webhookKey(env, rule)), `${timestamp}.${body}`);
  return {
    "Content-Type": "application/json",
    "X-Capve-Timestamp": timestamp,
    "X-Capve-Signature": `v1=${signature}`,
  };
}

export function isGrokBotUrl(url: string | null) {
  return !!url && /^https:\/\/api2\.cursor\.sh\/automations\/webhook\/[a-zA-Z0-9_-]+$/.test(url);
}

export async function postToGrokBot(env: Env, rule: AutomationRule, event: Record<string, unknown>) {
  if (!rule.grok_bot_key_encrypted || !rule.webhook_url || !isGrokBotUrl(rule.webhook_url)) return false;
  const key = await openSecret(rule.grok_bot_key_encrypted, env.AUTH_SECRET);
  if (!key) return false;
  const response = await fetch(rule.webhook_url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify(event),
  });
  if (!response.ok) return false;
  const result = await response.json<{ success?: boolean }>();
  return result?.success === true;
}
