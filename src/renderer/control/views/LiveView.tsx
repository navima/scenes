import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Bus } from "../../../shared/ipc.ts";
import type { Folder, Id, Scene } from "../../../shared/model.ts";
import { formatTime, Thumb } from "../components/common.tsx";
import { byOrder, descendantFolderIds, foldersIn } from "../state/edits.ts";
import {
  goLive,
  music,
  pinnedEffects,
  preloadScene,
  previewElement,
  setParameter,
  stopEffects,
  toggleBlackout,
  toggleStopAudio,
  triggerEffect,
  useLive,
} from "../state/live.ts";
import { useProject } from "../state/project.ts";
import { api, editScene, setVolume, useUi } from "../state/ui.ts";

export function ParameterBar() {
  const parameters = useProject((s) => s.project.parameters);
  const active = useLive((s) => s.active);
  if (parameters.length === 0) return null;
  return (
    <div className="parameter-bar">
      {parameters.map((p) => (
        <div key={p.id} role="group" aria-label={p.name} className="parameter">
          <span className="parameter-name">{p.name}</span>
          {p.values.map((v) => (
            <button
              key={v.id}
              type="button"
              aria-pressed={active[p.id] === v.id}
              className="segment"
              onClick={() => setParameter(p.id, v.id)}
            >
              {v.name}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

const SceneCard = memo(function SceneCard({ scene, live }: { scene: Scene; live: boolean }) {
  return (
    <div className={live ? "scene-card live" : "scene-card"}>
      <button
        type="button"
        className="scene-go"
        aria-label={`Go live: ${scene.name}`}
        aria-current={live || undefined}
        onClick={() => goLive(scene.id)}
        onMouseEnter={() => preloadScene(scene)}
        onFocus={() => preloadScene(scene)}
      >
        <Thumb assetId={scene.image.default?.assetId ?? scene.image.variants[0]?.content.assetId} />
        {live && <span className="live-badge">LIVE</span>}
        <span className="scene-name">{scene.name}</span>
      </button>
      <button type="button" className="scene-edit" aria-label={`Edit ${scene.name}`} onClick={() => editScene(scene.id)}>
        Edit
      </button>
    </div>
  );
});

interface FolderListProps {
  folders: Folder[];
  parentId: Id | null;
  depth: number;
  selected: Id | null;
  onSelect: (id: Id) => void;
}

function FolderList({ folders, parentId, depth, selected, onSelect }: FolderListProps) {
  return folders
    .filter((f) => f.parentId === parentId)
    .sort(byOrder)
    .map((f) => (
      <div key={f.id}>
        <button
          type="button"
          className="folder"
          style={{ paddingLeft: 10 + depth * 14 }}
          aria-pressed={selected === f.id}
          onClick={() => onSelect(f.id)}
        >
          {f.name}
        </button>
        <FolderList folders={folders} parentId={f.id} depth={depth + 1} selected={selected} onSelect={onSelect} />
      </div>
    ));
}

/** Scenes in the order they appear in the folder tree. */
function useOrderedScenes(folderId: Id | null, search: string): Scene[] {
  const scenes = useProject((s) => s.project.scenes);
  const folders = useProject((s) => s.project.folders);
  return useMemo(() => {
    const rank = new Map<Id | null, number>();
    const visit = (id: Id | null) => {
      for (const f of foldersIn(folders, id)) visit(f.id);
      rank.set(id, rank.size);
    };
    visit(null);
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    const inside = folderId === null || words.length > 0 ? null : descendantFolderIds(folders, folderId);
    return scenes
      .filter((s) => !inside || (s.folderId !== null && inside.has(s.folderId)))
      .filter((s) => words.every((w) => s.name.toLowerCase().includes(w)))
      .sort((a, b) => rank.get(a.folderId)! - rank.get(b.folderId)! || byOrder(a, b));
  }, [scenes, folders, folderId, search]);
}

export function LiveView() {
  const folders = useProject((s) => s.project.folders);
  const hasScenes = useProject((s) => s.project.scenes.length > 0);
  const liveId = useLive((s) => s.applied?.scene.id);
  const searchRequest = useUi((s) => s.searchRequest);
  const [folderId, setFolderId] = useState<Id | null>(null);
  const [search, setSearch] = useState("");
  const searchField = useRef<HTMLInputElement>(null);
  const selected = folders.some((f) => f.id === folderId) ? folderId : null;
  const scenes = useOrderedScenes(selected, search);
  useEffect(() => {
    if (searchRequest > 0) searchField.current?.select();
  }, [searchRequest]);
  return (
    <div className="live-view">
      <ParameterBar />
      <nav className="live-folders" aria-label="Scene folders">
        <input
          ref={searchField}
          type="search"
          placeholder="Search scenes (Ctrl+F)"
          aria-label="Search scenes"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button type="button" className="folder" aria-pressed={selected === null} onClick={() => setFolderId(null)}>
          All scenes
        </button>
        <FolderList folders={folders} parentId={null} depth={0} selected={selected} onSelect={setFolderId} />
      </nav>
      <section className="scene-grid" aria-label="Scenes">
        {scenes.map((s) => (
          <SceneCard key={s.id} scene={s} live={s.id === liveId} />
        ))}
        {scenes.length === 0 && (
          <div className="empty-state">
            {hasScenes ? (
              <p>No scenes found{search ? ` for "${search}"` : " in this folder"}.</p>
            ) : (
              <>
                <p>This project has no scenes yet.</p>
                <button type="button" className="primary" onClick={() => useUi.setState({ view: "scenes" })}>
                  Create scenes
                </button>
              </>
            )}
          </div>
        )}
      </section>
      <aside className="live-side">
        <PlayerView />
        <NowPlaying />
      </aside>
      <footer className="live-footer">
        <EffectButtons />
        <Mixer />
      </footer>
    </div>
  );
}

function PlayerView() {
  const display = useLive((s) => s.display);
  const blackout = useLive((s) => s.blackout);
  const holder = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    holder.current!.append(previewElement);
  }, []);
  return (
    <section className="panel" aria-label="Player view">
      <h2>
        Player view{" "}
        <small>{display.open ? (display.fullscreen ? "Fullscreen" : "In a window") : "Display closed"}</small>
      </h2>
      <div ref={holder} className="preview" style={{ aspectRatio: display.aspectRatio }} />
      <div className="button-row">
        <button type="button" aria-pressed={blackout} onClick={toggleBlackout}>
          Blackout <kbd>B</kbd>
        </button>
        <button type="button" aria-pressed={display.fullscreen} onClick={() => void api.toggleDisplayFullscreen()}>
          {display.open ? "Fullscreen" : "Open display"} <kbd>F11</kbd>
        </button>
      </div>
      {blackout && <p className="notice">Blackout is on. Players see black.</p>}
    </section>
  );
}

function NowPlaying() {
  const { track, manual, paused, noMatch } = useLive((s) => s.music);
  const stopped = useLive((s) => s.audioStopped);
  const hasMusic = useLive((s) => s.applied !== null && s.applied.resolved.filter !== null);
  return (
    <section className="panel" aria-label="Music">
      <h2>Music</h2>
      {track ? (
        <>
          <p className="track-title">{track.title}</p>
          {(track.artist || manual) && (
            <p className="track-artist">
              {track.artist}
              {manual && <span className="chip">Chosen by you</span>}
            </p>
          )}
          <Progress />
        </>
      ) : (
        <p className="hint">{noMatch ? "Nothing is playing." : hasMusic ? "Choosing a track..." : "No music for this scene."}</p>
      )}
      {noMatch && <NoMatchWarning />}
      <div className="button-row">
        <button type="button" disabled={stopped} aria-pressed={paused} onClick={() => music.togglePause()}>
          {paused ? "Resume" : "Pause"} <kbd>Space</kbd>
        </button>
        <button type="button" disabled={stopped || (!track && !hasMusic)} onClick={() => music.skip()}>
          Next <kbd>N</kbd>
        </button>
        <button type="button" aria-pressed={stopped} onClick={toggleStopAudio}>
          Stop audio
        </button>
      </div>
      {stopped && <p className="notice">All audio is stopped.</p>}
    </section>
  );
}

export const NoMatchWarning = () => (
  <p className="warning" role="alert">
    Warning: no track fits this scene, so no music is playing.
  </p>
);

function Progress() {
  const [progress, setProgress] = useState(() => music.progress);
  useEffect(() => {
    const timer = setInterval(() => setProgress(music.progress), 500);
    return () => clearInterval(timer);
  }, []);
  if (!progress) return null;
  const { position, duration } = progress;
  return (
    <div className="progress">
      <progress aria-label="Track position" max={duration || 1} value={Math.min(position, duration || 1)} />
      <span>
        {formatTime(position)} / {formatTime(duration)}
      </span>
    </div>
  );
}

function EffectButtons() {
  const project = useProject((s) => s.project);
  const liveId = useLive((s) => s.applied?.scene.id);
  const playing = useLive((s) => s.effectsPlaying);
  const pinned = pinnedEffects(project, liveId);
  const others = project.effects.filter((e) => !pinned.includes(e));
  return (
    <section className="effect-buttons" aria-label="Effects">
      {pinned.map((e, i) => (
        <button key={e.id} type="button" className="effect pinned" onClick={() => triggerEffect(e)}>
          {i < 9 && <kbd>{i + 1}</kbd>} {e.name}
        </button>
      ))}
      {others.map((e) => (
        <button key={e.id} type="button" className="effect" onClick={() => triggerEffect(e)}>
          {e.name}
        </button>
      ))}
      {project.effects.length === 0 && <span className="hint">Add sound effects in the Effects tab.</span>}
      {project.effects.length > 0 && (
        <button type="button" className="danger" disabled={playing === 0} onClick={stopEffects}>
          Stop effects{playing > 0 && ` (${playing})`}
        </button>
      )}
    </section>
  );
}

const CHANNELS: [Bus, string][] = [
  ["master", "Master"],
  ["music", "Music"],
  ["ambience", "Ambience"],
  ["effects", "Effects"],
];

function Mixer() {
  const volumes = useUi((s) => s.volumes);
  return (
    <section className="mixer" aria-label="Volumes">
      {CHANNELS.map(([bus, name]) => (
        <div key={bus} className="channel">
          <span>{name}</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            aria-label={`${name} volume`}
            aria-valuetext={`${Math.round(volumes[bus].level * 100)}%`}
            value={volumes[bus].level}
            onChange={(e) => setVolume(bus, { level: Number(e.target.value) })}
          />
          <button type="button" aria-label={`Mute ${name}`} aria-pressed={volumes[bus].muted} onClick={() => setVolume(bus, { muted: !volumes[bus].muted })}>
            {volumes[bus].muted ? "Muted" : "Mute"}
          </button>
        </div>
      ))}
    </section>
  );
}
