import { clickIdTrackingHint } from "../../shared/click-id-param";

/**
 * Non-blocking hint under destination / creative URL fields.
 * Warns when Capve cannot pass a click id; confirms when brand or auto-detect handles it.
 */
export function ClickIdUrlHint({
  url,
  brandClickIdParam,
}: {
  url: string;
  brandClickIdParam?: string | null;
}) {
  const hint = clickIdTrackingHint(url, brandClickIdParam);
  if (!hint) return null;

  if (hint.kind === "missing") {
    return (
      <p className="click-id-url-hint is-warn" role="status">
        This URL has no click-ID placeholder, so Capve will not pass its click id to the brand.
        Set the brand&apos;s click-ID parameter (for example <span className="mono">payload</span>), or add{" "}
        <span className="mono">?param={"{click_id}"}</span> using the parameter name the brand expects.
      </p>
    );
  }

  if (hint.kind === "brand") {
    return (
      <p className="click-id-url-hint is-ok" role="status">
        Capve will append <span className="mono">{hint.param}</span>=(click id) from this campaign&apos;s
        brand setting.
      </p>
    );
  }

  if (hint.kind === "auto") {
    return (
      <p className="click-id-url-hint is-ok" role="status">
        Capve detected this affiliate link and will append{" "}
        <span className="mono">{hint.param}</span>=(click id) automatically.
      </p>
    );
  }

  return (
    <p className="click-id-url-hint is-ok" role="status">
      Capve will fill the click-ID placeholder in this URL on redirect.
    </p>
  );
}

/** Short help under the brand click-ID parameter field. */
export function BrandClickIdParamHelp({ value }: { value: string }) {
  const trimmed = value.trim();
  return (
    <p className="text-sm text-[var(--velo-muted)]">
      Query parameter Capve adds on redirect when a creative or destination has no{" "}
      <span className="mono">{"{click_id}"}</span> placeholder (for example{" "}
      <span className="mono">payload</span>, <span className="mono">afp</span>, or{" "}
      <span className="mono">aff_click_id</span>). Leave empty if your links already include the
      placeholder, or if they match a known pattern such as{" "}
      <span className="mono">record.…/_…/1/</span> (uses <span className="mono">payload</span>
      automatically)
      {trimmed ? (
        <>
          . Current value: <span className="mono">{trimmed}</span>
        </>
      ) : (
        "."
      )}
    </p>
  );
}
