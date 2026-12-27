import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Conditions, Id, ImageRef, Parameter } from "../../../shared/model.ts";
import { isBroken } from "../../../shared/resolve.ts";
import { thumbUrl } from "../../../shared/ipc.ts";
import { ensureThumbnail } from "../media.ts";
import { dismissToast, useUi } from "../state/ui.ts";

export function Dialogs() {
  const dialog = useUi((s) => s.dialog);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog && !ref.current?.open) ref.current?.showModal();
  }, [dialog]);
  if (!dialog) return null;
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        dialog.resolve("cancel");
      }}
    >
      <h2 id="dialog-title">{dialog.title}</h2>
      {dialog.message && <p>{dialog.message}</p>}
      {dialog.details && dialog.details.length > 0 && (
        <ul className="details">
          {dialog.details.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      <div className="dialog-buttons">
        {dialog.buttons.map((b) => (
          <button key={b.id} type="button" className={b.kind} autoFocus={b.kind === "primary"} onClick={() => dialog.resolve(b.id)}>
            {b.label}
          </button>
        ))}
      </div>
    </dialog>
  );
}

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>
            {t.kind === "error" && <strong>Problem: </strong>}
            {t.text}
          </span>
          <button type="button" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

interface ConditionEditorProps {
  when: Conditions;
  parameters: Parameter[];
  onChange: (when: Conditions) => void;
}

export function ConditionEditor({ when, parameters, onChange }: ConditionEditorProps) {
  const without = (id: Id) => Object.fromEntries(Object.entries(when).filter(([key]) => key !== id));
  const toggle = (parameterId: Id, valueId: Id) => {
    const accepted = when[parameterId] ?? [];
    const next = accepted.includes(valueId) ? accepted.filter((v) => v !== valueId) : [...accepted, valueId];
    onChange(next.length > 0 ? { ...when, [parameterId]: next } : without(parameterId));
  };
  const deleted = Object.keys(when).filter((id) => !parameters.some((p) => p.id === id));
  return (
    <div className="conditions">
      {parameters.length === 0 && deleted.length === 0 && (
        <p className="hint">Add parameters in Settings to use conditions.</p>
      )}
      {parameters.map((p) => {
        const accepted = when[p.id];
        const lost = accepted !== undefined && !p.values.some((v) => accepted.includes(v.id));
        return (
          <fieldset key={p.id} className="condition">
            <legend>{p.name}</legend>
            {p.values.map((v) => (
              <label key={v.id} className="check-chip">
                <input type="checkbox" checked={accepted?.includes(v.id) ?? false} onChange={() => toggle(p.id, v.id)} />
                {v.name}
              </label>
            ))}
            {lost && (
              <span className="warning">
                Its value was deleted.{" "}
                <button type="button" className="link" onClick={() => onChange(without(p.id))}>
                  Remove condition
                </button>
              </span>
            )}
          </fieldset>
        );
      })}
      {deleted.map((id) => (
        <p key={id} className="warning">
          Uses a deleted parameter.{" "}
          <button type="button" className="link" onClick={() => onChange(without(id))}>
            Remove condition
          </button>
        </p>
      ))}
      {isBroken(when, parameters) && (
        <p className="warning" role="note">
          Inactive: {Object.keys(when).length === 0 ? "choose at least one value." : "a condition has no values left, so this never matches."}
        </p>
      )}
    </div>
  );
}

const clamp = (n: number) => Math.min(1, Math.max(0, n));

/** Sets the focal point by clicking, or with the arrow keys (SC-7). */
export function FocalPicker({ image, onChange }: { image: ImageRef; onChange: (focal: ImageRef["focal"]) => void }) {
  const { focal, assetId } = image;
  const [version, setVersion] = useState(0);
  return (
    <button
      type="button"
      className="focal"
      aria-label={`Focal point: ${Math.round(focal.x * 100)}% across, ${Math.round(focal.y * 100)}% down. Click the image or use the arrow keys to move it.`}
      onClick={(e) => {
        if (e.detail === 0) return; // Activated by keyboard, so there is no position.
        const box = e.currentTarget.getBoundingClientRect();
        onChange({ x: clamp((e.clientX - box.left) / box.width), y: clamp((e.clientY - box.top) / box.height) });
      }}
      onKeyDown={(e) => {
        const [dx, dy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key] ?? [];
        if (dx === undefined || dy === undefined) return;
        e.preventDefault();
        const step = e.shiftKey ? 0.1 : 0.02;
        onChange({ x: clamp(focal.x + dx * step), y: clamp(focal.y + dy * step) });
      }}
    >
      <img
        alt=""
        draggable={false}
        src={`${thumbUrl(assetId)}?v=${version}`}
        onError={() => void ensureThumbnail(assetId).then((ok) => ok && version < 3 && setVersion(version + 1))}
      />
      <span className="focal-marker" style={{ left: `${focal.x * 100}%`, top: `${focal.y * 100}%` }} />
    </button>
  );
}

interface VirtualListProps<T> {
  items: T[];
  rowHeight: number;
  render: (item: T, index: number) => ReactNode;
  className?: string;
}

/** Renders only visible rows, so libraries with thousands of tracks stay responsive. */
export function VirtualList<T>({ items, rowHeight, render, className }: VirtualListProps<T>) {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 800 });
  useEffect(() => {
    const element = ref.current!;
    const update = () => setView({ top: element.scrollTop, height: element.clientHeight });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    element.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", update);
    };
  }, []);
  const first = Math.max(0, Math.floor(view.top / rowHeight) - 5);
  const last = Math.min(items.length, Math.ceil((view.top + view.height) / rowHeight) + 5);
  return (
    <div ref={ref} className={`virtual-list ${className ?? ""}`}>
      <div style={{ height: items.length * rowHeight, position: "relative" }}>
        <div style={{ position: "absolute", insetInline: 0, top: first * rowHeight }}>
          {items.slice(first, last).map((item, i) => render(item, first + i))}
        </div>
      </div>
    </div>
  );
}
