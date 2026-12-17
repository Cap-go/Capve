import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api, type Brand } from "../lib/api";
import { findBrandByName } from "../lib/offer-deals";
import { BrandClickIdParamHelp } from "./ClickIdUrlHint";

export type BrandPickerValue = {
  /** Empty string means Auto (no manual brand). */
  brandId: string;
  /** True when the user picked a brand or created one (including after create). */
  locked: boolean;
};

/**
 * Searchable brand select for campaign create/settings.
 * Empty = Auto (auto-link). A chosen or newly created brand is locked.
 */
export function BrandPicker({
  label = "Brand",
  brands,
  value,
  onChange,
  onBrandsChange,
  disabled,
  allowAuto = true,
  hint,
}: {
  label?: string;
  brands: Brand[];
  value: BrandPickerValue;
  onChange: (next: BrandPickerValue) => void;
  /** Called after a brand is created so the parent list updates. */
  onBrandsChange?: (brands: Brand[]) => void;
  disabled?: boolean;
  allowAuto?: boolean;
  hint?: string;
}) {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newClickIdParam, setNewClickIdParam] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const selected = value.brandId ? brands.find((brand) => brand.id === value.brandId) : null;
  const buttonLabel = selected
    ? selected.name
    : value.locked
      ? "None"
      : allowAuto
        ? "Auto (optional)"
        : "Select a brand";

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    const list = [...brands].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    if (!term) return list;
    return list.filter((brand) => brand.name.toLowerCase().includes(term));
  }, [brands, query]);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        setCreating(false);
      }
    }
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function pick(next: BrandPickerValue) {
    onChange(next);
    setOpen(false);
    setCreating(false);
    setQuery("");
    setNewName("");
    setNewClickIdParam("");
    setError("");
  }

  async function createBrand() {
    const name = newName.trim();
    if (!name) {
      setError("Brand name required");
      return;
    }
    const existing = findBrandByName(brands, name);
    if (existing) {
      pick({ brandId: existing.id, locked: true });
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { brand } = await api.createBrand(name, newClickIdParam.trim() || null);
      const created: Brand = {
        ...brand,
        deals: brand.deals ?? [],
      };
      const nextBrands = [...brands, created].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      );
      onBrandsChange?.(nextBrands);
      pick({ brandId: brand.id, locked: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create brand");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="block space-y-2" ref={rootRef}>
      <span className="text-sm font-medium text-[var(--velo-muted)]" id={`${listId}-label`}>
        {label}
      </span>
      <div className="relative">
        <button
          type="button"
          className="input brand-picker-trigger"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-labelledby={`${listId}-label`}
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
            setOpen((was) => !was);
            setCreating(false);
            setError("");
          }}
        >
          <span className={selected || value.locked ? "" : "text-[var(--velo-muted)]"}>{buttonLabel}</span>
          <span className="brand-picker-caret" aria-hidden="true">
            ▾
          </span>
        </button>
        {open && (
          <div className="brand-picker-menu" role="listbox" aria-labelledby={`${listId}-label`}>
            {!creating ? (
              <>
                <input
                  className="input brand-picker-search"
                  type="search"
                  aria-label="Search brands"
                  placeholder="Search brands"
                  value={query}
                  autoFocus
                  onChange={(event) => setQuery(event.target.value)}
                />
                <div className="brand-picker-options">
                  {allowAuto && (
                    <button
                      type="button"
                      role="option"
                      className="brand-picker-option"
                      aria-selected={!value.locked && !value.brandId}
                      onClick={() => pick({ brandId: "", locked: false })}
                    >
                      Auto (optional)
                    </button>
                  )}
                  {filtered.map((brand) => (
                    <button
                      key={brand.id}
                      type="button"
                      role="option"
                      className="brand-picker-option"
                      aria-selected={value.brandId === brand.id}
                      onClick={() => pick({ brandId: brand.id, locked: true })}
                    >
                      {brand.name}
                    </button>
                  ))}
                  {filtered.length === 0 && (
                    <p className="brand-picker-empty">No brands match “{query.trim()}”.</p>
                  )}
                </div>
                <button
                  type="button"
                  className="brand-picker-create"
                  onClick={() => {
                    setCreating(true);
                    setNewName(query.trim());
                    setError("");
                  }}
                >
                  Create new brand
                </button>
              </>
            ) : (
              <div className="brand-picker-new">
                <p className="brand-picker-new-title">New brand</p>
                <input
                  className="input"
                  aria-label="New brand name"
                  placeholder="e.g. Betsson"
                  value={newName}
                  autoFocus
                  maxLength={120}
                  onChange={(event) => setNewName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void createBrand();
                    }
                  }}
                />
                <label className="block space-y-1">
                  <span className="text-sm font-medium text-[var(--velo-muted)]">Click-ID parameter (optional)</span>
                  <input
                    className="input mono"
                    aria-label="Click-ID parameter"
                    placeholder="e.g. payload"
                    value={newClickIdParam}
                    maxLength={64}
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(event) => setNewClickIdParam(event.target.value)}
                  />
                </label>
                <BrandClickIdParamHelp value={newClickIdParam} />
                {error ? (
                  <p className="brand-picker-error" role="alert">
                    {error}
                  </p>
                ) : null}
                <div className="brand-picker-new-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy}
                    onClick={() => {
                      setCreating(false);
                      setError("");
                    }}
                  >
                    Back
                  </button>
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void createBrand()}>
                    {busy ? "Creating…" : "Create brand"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      {hint ? <p className="text-sm text-[var(--velo-muted)]">{hint}</p> : null}
    </div>
  );
}
