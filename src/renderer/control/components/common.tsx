import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { thumbUrl } from "../../../shared/ipc.ts";
import type { Asset, Id, Tag } from "../../../shared/model.ts";
import { droppedPaths, ensureThumbnail, pickFiles } from "../media.ts";
import { ensureTag, findTag } from "../state/edits.ts";
import { edit, getProject, useProject } from "../state/project.ts";

interface TextFieldProps {
  value: string;
  label: string;
  onCommit: (value: string) => void;
  hideLabel?: boolean;
  allowEmpty?: boolean;
  className?: string;
}

/** Commits on Enter or when focus leaves. Escape restores the old value. */
export function TextField({ value, label, onCommit, hideLabel, allowEmpty, className }: TextFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  const input = (
    <input
      type="text"
      className={className}
      aria-label={hideLabel ? label : undefined}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const text = draft?.trim();
        if (!cancelled.current && text !== undefined && text !== value && (text || allowEmpty)) onCommit(text);
        cancelled.current = false;
        setDraft(null);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") cancelled.current = true;
        if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
      }}
    />
  );
  return hideLabel ? (
    input
  ) : (
    <label className="field">
      <span>{label}</span>
      {input}
    </label>
  );
}

interface SecondsFieldProps {
  label: string;
  valueMs: number | undefined;
  /** When given, the field may be left empty to use this value. */
  fallbackMs?: number;
  onChange: (ms: number | undefined) => void;
}

export function SecondsField({ label, valueMs, fallbackMs, onChange }: SecondsFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = valueMs === undefined ? "" : String(valueMs / 1000);
  return (
    <label className="field">
      <span>{label}</span>
      <span className="with-unit">
        <input
          type="number"
          min={0}
          max={60}
          step={0.5}
          value={draft ?? shown}
          placeholder={fallbackMs === undefined ? undefined : `${fallbackMs / 1000} (project)`}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            if (draft !== null) {
              const seconds = Number(draft);
              if (draft.trim() === "") {
                if (fallbackMs !== undefined) onChange(undefined);
              } else if (Number.isFinite(seconds)) onChange(Math.round(Math.min(60, Math.max(0, seconds)) * 1000));
            }
            setDraft(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
        seconds
      </span>
    </label>
  );
}

interface GainSliderProps {
  label: string;
  value: number;
  onChange: (gainDb: number) => void;
}

export function GainSlider({ label, value, onChange }: GainSliderProps) {
  return (
    <span className="gain">
      <input
        type="range"
        min={-24}
        max={12}
        step={0.5}
        value={value}
        aria-label={label}
        aria-valuetext={`${value} decibels`}
        title={`${label}. Double-click to reset.`}
        onChange={(e) => onChange(Number(e.target.value))}
        onDoubleClick={() => onChange(0)}
      />
      <output>{value > 0 ? `+${value}` : value} dB</output>
    </span>
  );
}

export function Thumb({ assetId }: { assetId: Id | undefined }) {
  const issue = useProject((s) => (assetId ? s.issues[assetId] : undefined));
  const [version, setVersion] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [assetId, issue]);
  if (!assetId) return <span className="thumb empty">No image</span>;
  if (issue || failed) return <span className="thumb empty warning">Image {issue?.problem ?? "unavailable"}</span>;
  return (
    <img
      className="thumb"
      alt=""
      loading="lazy"
      draggable={false}
      src={`${thumbUrl(assetId)}?v=${version}`}
      onError={() =>
        void ensureThumbnail(assetId).then((ok) => (ok && version < 3 ? setVersion(version + 1) : setFailed(true)))
      }
    />
  );
}

export function useFileDrop(onPaths: (paths: string[]) => void) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: {
      onDragOver: (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      },
      onDragLeave: () => setOver(false),
      onDrop: (e: React.DragEvent) => {
        setOver(false);
        const paths = droppedPaths(e);
        if (paths.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        onPaths(paths);
      },
    },
  };
}

interface FileButtonProps {
  kind: Asset["kind"];
  multiple?: boolean;
  onPaths: (paths: string[]) => void;
  children: ReactNode;
  className?: string;
}

export function FileButton({ kind, multiple = false, onPaths, children, className }: FileButtonProps) {
  return (
    <button
      type="button"
      className={className}
      onClick={() => void pickFiles(kind, multiple).then((paths) => paths.length > 0 && onPaths(paths))}
    >
      {children}
    </button>
  );
}

interface TagPickerProps {
  label: string;
  tagIds: Id[];
  onChange: (tagIds: Id[]) => void;
  hideLabel?: boolean;
}

/** Tag chips with an input that finds existing tags or creates new ones. */
export function TagPicker({ label, tagIds, onChange, hideLabel }: TagPickerProps) {
  const tags = useProject((s) => s.project.tags);
  return (
    <div className="tag-picker" role="group" aria-label={label}>
      {!hideLabel && <span className="tag-picker-label">{label}</span>}
      {tagIds.map((id) => {
        const name = tags.find((t) => t.id === id)?.name;
        return (
          <span key={id} className={name ? "chip" : "chip warning"}>
            {name ?? "Deleted tag"}
            <button type="button" aria-label={`Remove ${name ?? "deleted tag"}`} onClick={() => onChange(tagIds.filter((t) => t !== id))}>
              ×
            </button>
          </span>
        );
      })}
      <TagInput label={`Add tag to ${label}`} exclude={tagIds} onAdd={(id) => onChange([...tagIds, id])} />
    </div>
  );
}

export function TagInput({ label, exclude, onAdd }: { label: string; exclude: Id[]; onAdd: (id: Id) => void }) {
  const tags = useProject((s) => s.project.tags);
  const listId = useId();
  const [text, setText] = useState("");
  const commit = (value: string) => {
    setText("");
    if (!value.trim()) return;
    const id = edit((project) => ensureTag(project, value));
    if (id && !exclude.includes(id)) onAdd(id);
  };
  return (
    <>
      <input
        type="text"
        className="tag-input"
        list={listId}
        value={text}
        placeholder="Add tag"
        aria-label={label}
        onChange={(e) => {
          const { value } = e.target;
          // Choosing a suggestion arrives as a change without typing.
          const { inputType } = e.nativeEvent as InputEvent;
          if (inputType === undefined || inputType === "insertReplacementText") commit(value);
          else setText(value);
        }}
        // Leaving a half-typed name must not create a tag.
        onBlur={() => findTag(getProject(), text) && commit(text)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            commit(text);
          } else if (e.key === "Escape") setText("");
        }}
      />
      <datalist id={listId}>
        {sortTags(tags)
          .filter((t) => !exclude.includes(t.id))
          .map((t) => (
            <option key={t.id} value={t.name} />
          ))}
      </datalist>
    </>
  );
}

export const sortTags = (tags: Tag[]) => [...tags].sort((a, b) => a.name.localeCompare(b.name));

export function formatTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
