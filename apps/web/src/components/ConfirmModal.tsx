import { useEffect, useState } from "react";

interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  inputLabel?: string;
  inputPlaceholder?: string;
  busy?: boolean;
  onConfirm: (inputValue?: string) => void;
  onCancel: () => void;
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "default",
  inputLabel,
  inputPlaceholder,
  busy = false,
  onConfirm,
  onCancel
}: ConfirmModalProps) {
  const [inputValue, setInputValue] = useState("");

  useEffect(() => {
    if (open) setInputValue("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div className="nx-modal-backdrop" role="presentation" onClick={() => !busy && onCancel()}>
      <div
        className="nx-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="nx-modal-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="nx-modal-header">
          <h3 id="nx-modal-title">{title}</h3>
          <button
            type="button"
            className="nx-icon-button"
            onClick={onCancel}
            disabled={busy}
            aria-label="Close dialog"
          >
            ×
          </button>
        </div>
        <p className="nx-modal-description">{description}</p>
        {inputLabel && (
          <label className="field nx-modal-field">
            <span>{inputLabel}</span>
            <input
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              placeholder={inputPlaceholder}
              maxLength={1_000}
              autoFocus
            />
          </label>
        )}
        <div className="nx-modal-actions">
          <button type="button" className="nx-btn-secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={tone === "danger" ? "nx-btn-danger" : "nx-btn-primary"}
            onClick={() => onConfirm(inputLabel ? inputValue.trim() || undefined : undefined)}
            disabled={busy}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
