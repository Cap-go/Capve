/** Shared popover for Campaigns list checkbox filters (brand, traffic source). */

export type CheckboxFilterOption = {
  id: string;
  name: string;
};

export function CheckboxFilterMenu({
  open,
  onClose,
  heading,
  clearLabel,
  onClear,
  noneLabel,
  noneChecked,
  onToggleNone,
  options,
  selected,
  onToggle,
}: {
  open: boolean;
  onClose: () => void;
  heading: string;
  clearLabel: string;
  onClear: () => void;
  noneLabel: string;
  noneChecked: boolean;
  onToggleNone: () => void;
  options: ReadonlyArray<CheckboxFilterOption>;
  selected: ReadonlyArray<string>;
  onToggle: (id: string) => void;
}) {
  if (!open) return null;
  return (
    <div className="columns-menu">
      <div className="columns-menu-backdrop" onClick={onClose} />
      <div className="columns-menu-panel brand-filter-menu">
        <h3>{heading}</h3>
        <button type="button" className="brand-filter-clear" onClick={onClear}>
          {clearLabel}
        </button>
        <label>
          <input type="checkbox" checked={noneChecked} onChange={onToggleNone} />
          {noneLabel}
        </label>
        {options.map((option) => (
          <label key={option.id}>
            <input
              type="checkbox"
              checked={selected.includes(option.id)}
              onChange={() => onToggle(option.id)}
            />
            {option.name}
          </label>
        ))}
      </div>
    </div>
  );
}
