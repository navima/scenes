import { useMemo, useRef, useState } from "react";
import type { Id, Tag, Track } from "../../../shared/model.ts";
import { findUnusedTracks, possibleFilters } from "../../../shared/resolve.ts";
import { FileButton, formatTime, GainSlider, sortTags, TagInput, TagPicker, TextField, useFileDrop } from "../components/common.tsx";
import { VirtualList } from "../components/widgets.tsx";
import { importTracks } from "../media.ts";
import { cancelNormalise, normaliseTracks } from "../normalize.ts";
import { findTag, normaliseTag, replaceTag, setTrackTag, tagUsage } from "../state/edits.ts";
import { audio, useLive } from "../state/live.ts";
import { edit, getProject, useProject } from "../state/project.ts";
import { ask, confirm, useUi } from "../state/ui.ts";

const ROW_HEIGHT = 44;

const editTrack = (id: Id, recipe: (track: Track) => void, key?: string) =>
  edit((p) => {
    const track = p.tracks.find((t) => t.id === id);
    if (track) recipe(track);
  }, key && `${id}:${key}`);

export function AudioView() {
  const tracks = useProject((s) => s.project.tracks);
  const tags = useProject((s) => s.project.tags);
  const scenes = useProject((s) => s.project.scenes);
  const parameters = useProject((s) => s.project.parameters);
  const filters = useMemo(() => possibleFilters(scenes, parameters), [scenes, parameters]);
  const unused = useMemo(() => findUnusedTracks(tracks, filters), [tracks, filters]);
  const [search, setSearch] = useState("");
  const [tagFilter, setTagFilter] = useState("all");
  const [selection, setSelection] = useState<ReadonlySet<Id>>(new Set());
  const lastClicked = useRef<Id | null>(null);
  const drop = useFileDrop((paths) => void importTracks(paths).then((ids) => ids.length > 0 && setSelection(new Set(ids))));

  const activeFilter = tagFilter === "all" || tagFilter === "untagged" || tags.some((t) => t.id === tagFilter) ? tagFilter : "all";
  const visible = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return tracks
      .filter((t) => activeFilter === "all" || (activeFilter === "untagged" ? t.tagIds.length === 0 : t.tagIds.includes(activeFilter)))
      .filter((t) => {
        const text = `${t.title} ${t.artist ?? ""}`.toLowerCase();
        return words.every((w) => text.includes(w));
      })
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [tracks, search, activeFilter]);
  // Undo can remove selected tracks.
  const selected = useMemo(() => new Set(tracks.filter((t) => selection.has(t.id)).map((t) => t.id)), [tracks, selection]);
  const allVisible = visible.length > 0 && visible.every((t) => selected.has(t.id));

  const toggle = (id: Id, range: boolean) => {
    const next = new Set(selected);
    const from = visible.findIndex((t) => t.id === lastClicked.current);
    const to = visible.findIndex((t) => t.id === id);
    if (range && from >= 0) {
      for (const t of visible.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(t.id);
    } else if (!next.delete(id)) next.add(id);
    lastClicked.current = id;
    setSelection(next);
  };
  return (
    <div className="audio-view">
      <section className={drop.over ? "library drop-over" : "library"} aria-label="Audio library" {...drop.props}>
        <div className="toolbar">
          <FileButton kind="audio" multiple className="primary" onPaths={(paths) => void importTracks(paths)}>
            Import tracks
          </FileButton>
          <input
            type="search"
            placeholder="Search title or artist"
            aria-label="Search title or artist"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select aria-label="Filter by tag" value={activeFilter} onChange={(e) => setTagFilter(e.target.value)}>
            <option value="all">All tracks</option>
            <option value="untagged">Untagged</option>
            {sortTags(tags).map((t) => (
              <option key={t.id} value={t.id}>
                Tag: {t.name}
              </option>
            ))}
          </select>
          <NormaliseButton tracks={tracks} selected={selected} />
          <span className="hint">
            {visible.length} of {tracks.length} tracks
          </span>
        </div>
        <SelectionBar selected={selected} tracks={tracks} tags={tags} onClear={() => setSelection(new Set())} />
        <div className="track-row track-head">
          <input
            type="checkbox"
            aria-label="Select all shown tracks"
            checked={allVisible}
            onChange={() => setSelection(allVisible ? new Set() : new Set(visible.map((t) => t.id)))}
          />
          <span />
          <span>Title</span>
          <span>Artist</span>
          <span>Length</span>
          <span>Tags</span>
          <span>Volume</span>
        </div>
        {tracks.length === 0 ? (
          <div className="empty-state">
            <p>Drop audio files here, or use Import tracks.</p>
          </div>
        ) : (
          <VirtualList
            items={visible}
            rowHeight={ROW_HEIGHT}
            render={(t) => <TrackRow key={t.id} track={t} selected={selected.has(t.id)} unused={unused.has(t.id)} onToggle={toggle} />}
          />
        )}
      </section>
      <TagManager />
    </div>
  );
}

function NormaliseButton({ tracks, selected }: { tracks: Track[]; selected: ReadonlySet<Id> }) {
  const progress = useUi((s) => s.normalising);
  if (progress !== null) {
    return (
      <>
        <span className="busy" role="status">
          Normalizing {Math.floor(progress * 100)}%
        </span>
        <button type="button" onClick={cancelNormalise}>
          Cancel
        </button>
      </>
    );
  }
  return (
    <button
      type="button"
      disabled={tracks.length === 0}
      title="Set track volumes so that they sound equally loud"
      onClick={() => void normaliseTracks(selected.size > 0 ? tracks.filter((t) => selected.has(t.id)) : tracks)}
    >
      {selected.size > 0 ? "Normalize selected" : "Normalize all"}
    </button>
  );
}

interface TrackRowProps {
  track: Track;
  selected: boolean;
  unused: boolean;
  onToggle: (id: Id, range: boolean) => void;
}

function TrackRow({ track, selected, unused, onToggle }: TrackRowProps) {
  const issue = useProject((s) => s.issues[track.assetId]);
  const playing = useLive((s) => s.audio.track?.id === track.id);
  const stopped = useLive((s) => s.audioStopped);
  return (
    <div className={`track-row${selected ? " selected" : ""}${playing ? " playing" : ""}`} style={{ height: ROW_HEIGHT }}>
      <input
        type="checkbox"
        aria-label={`Select ${track.title}`}
        checked={selected}
        onChange={(e) => onToggle(track.id, (e.nativeEvent as MouseEvent).shiftKey)}
      />
      <button
        type="button"
        disabled={!!issue || stopped}
        title={stopped ? "All audio is stopped" : "Play now, for the players"}
        aria-label={`Play ${track.title} now`}
        aria-current={playing}
        className="play-button"
        onClick={() => audio.playTrack(track)}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
          {/* Bars while this track plays, a triangle otherwise. */}
          <path d={playing ? "M2 7h3v7H2zM6.5 2h3v12h-3zM11 5h3v9h-3z" : "M4 2l10 6-10 6z"} />
        </svg>
      </button>
      <span className="cell">
        <TextField hideLabel label="Title" className="flat" value={track.title} onCommit={(title) => editTrack(track.id, (t) => void (t.title = title))} />
        {issue && <span className="warning">{issue.problem}</span>}
        {!issue && unused && (
          <span className="warning" title="No scene's audio filter can pick this track, whatever the parameter values">
            Unused
          </span>
        )}
      </span>
      <TextField
        hideLabel
        allowEmpty
        label={`Artist of ${track.title}`}
        className="flat"
        value={track.artist ?? ""}
        onCommit={(artist) => editTrack(track.id, (t) => (artist ? void (t.artist = artist) : void delete t.artist))}
      />
      <span>{track.durationMs > 0 ? formatTime(track.durationMs / 1000) : "-"}</span>
      <TagPicker hideLabel label={track.title} tagIds={track.tagIds} onChange={(tagIds) => editTrack(track.id, (t) => void (t.tagIds = tagIds))} />
      <GainSlider label={`Volume of ${track.title}`} value={track.gainDb} onChange={(gain) => editTrack(track.id, (t) => void (t.gainDb = gain), "gain")} />
    </div>
  );
}

interface SelectionBarProps {
  selected: Set<Id>;
  tracks: Track[];
  tags: Tag[];
  onClear: () => void;
}

function SelectionBar({ selected, tracks, tags, onClear }: SelectionBarProps) {
  if (selected.size === 0) return null;
  const used = sortTags(tags.filter((tag) => tracks.some((t) => selected.has(t.id) && t.tagIds.includes(tag.id))));
  return (
    <div className="selection-bar" role="group" aria-label="Selected tracks">
      <strong>{selected.size} selected</strong>
      <TagInput label="Add tag to selected tracks" exclude={[]} onAdd={(tagId) => edit((p) => setTrackTag(p, selected, tagId, true))} />
      <select
        aria-label="Remove tag from selected tracks"
        value=""
        disabled={used.length === 0}
        onChange={(e) => {
          const { value } = e.target;
          edit((p) => setTrackTag(p, selected, value, false));
        }}
      >
        <option value="" disabled>
          Remove tag...
        </option>
        {used.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="danger"
        onClick={() => {
          edit((p) => void (p.tracks = p.tracks.filter((t) => !selected.has(t.id))));
          onClear();
        }}
      >
        Delete tracks
      </button>
      <button type="button" onClick={onClear}>
        Clear selection
      </button>
    </div>
  );
}

function usageLines(tagId: Id): string[] {
  const { tracks, filters } = tagUsage(getProject(), tagId);
  return [...(tracks > 0 ? [`${tracks} ${tracks === 1 ? "track" : "tracks"}`] : []), ...filters];
}

async function renameTag(tag: Tag, name: string): Promise<void> {
  const clean = normaliseTag(name);
  const existing = findTag(getProject(), clean);
  if (existing && existing.id !== tag.id) {
    const answer = await ask({
      title: `Merge "${tag.name}" into "${existing.name}"?`,
      message: `A tag named "${existing.name}" already exists. Tracks and filters using "${tag.name}" will use it instead.`,
      details: usageLines(tag.id),
      buttons: [
        { id: "cancel", label: "Cancel" },
        { id: "merge", label: "Merge", kind: "primary" },
      ],
    });
    if (answer === "merge") edit((p) => replaceTag(p, tag.id, existing.id));
    return;
  }
  edit((p) => void (p.tags.find((t) => t.id === tag.id)!.name = clean));
}

async function deleteTag(tag: Tag): Promise<void> {
  const usage = usageLines(tag.id);
  const accepted =
    usage.length === 0 ||
    (await confirm({
      title: `Delete tag "${tag.name}"?`,
      message: "It will be removed from these places. Filters without it may match more tracks.",
      details: usage,
      action: "Delete tag",
    }));
  if (accepted) edit((p) => replaceTag(p, tag.id, null));
}

function TagManager() {
  const tags = useProject((s) => s.project.tags);
  const tracks = useProject((s) => s.project.tracks);
  const counts = useMemo(() => {
    const result = new Map<Id, number>();
    for (const t of tracks) for (const id of t.tagIds) result.set(id, (result.get(id) ?? 0) + 1);
    return result;
  }, [tracks]);
  const sorted = sortTags(tags);
  return (
    <aside className="tag-manager" aria-label="Tags">
      <h2>Tags</h2>
      {tags.length === 0 && <p className="hint">Add tags to tracks to see them here.</p>}
      <ul>
        {sorted.map((tag) => (
          <li key={tag.id}>
            <TextField hideLabel label={`Name of tag ${tag.name}`} className="flat" value={tag.name} onCommit={(name) => void renameTag(tag, name)} />
            <span className="hint">{counts.get(tag.id) ?? 0}</span>
            <select
              aria-label={`Merge ${tag.name} into another tag`}
              value=""
              disabled={tags.length < 2}
              onChange={(e) => {
                const { value } = e.target;
                edit((p) => replaceTag(p, tag.id, value));
              }}
            >
              <option value="" disabled>
                Merge...
              </option>
              {sorted
                .filter((t) => t.id !== tag.id)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    into {t.name}
                  </option>
                ))}
            </select>
            <button type="button" className="danger" aria-label={`Delete tag ${tag.name}`} onClick={() => void deleteTag(tag)}>
              Delete
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}
