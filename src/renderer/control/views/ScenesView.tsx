import { useEffect, useMemo, useRef, useState } from "react";
import type { Folder, Id, Scene } from "../../../shared/model.ts";
import { TextField } from "../components/common.tsx";
import {
  addFolder,
  addScene,
  byOrder,
  deleteFolder,
  moveFolder,
  moveSceneToFolder,
  placeScene,
} from "../state/edits.ts";
import { useLive } from "../state/live.ts";
import { edit, useProject } from "../state/project.ts";
import { confirm, useUi } from "../state/ui.ts";
import { SceneEditor } from "./SceneEditor.tsx";

type Dragged = { type: "scene" | "folder"; id: Id };
const DRAG_TYPE = "application/x-scenes-item";

export function ScenesView() {
  const scenes = useProject((s) => s.project.scenes);
  const folders = useProject((s) => s.project.folders);
  const selectedId = useUi((s) => s.selectedSceneId);
  const searchRequest = useUi((s) => s.searchRequest);
  const [folderId, setFolderId] = useState<Id | null>(null);
  const [search, setSearch] = useState("");
  const [closed, setClosed] = useState<ReadonlySet<Id>>(new Set());
  const searchField = useRef<HTMLInputElement>(null);
  const selected = scenes.find((s) => s.id === selectedId);
  const folder = folders.find((f) => f.id === folderId);
  useEffect(() => {
    if (searchRequest > 0) searchField.current?.select();
  }, [searchRequest]);

  const select = (id: Id | null) => useUi.setState({ selectedSceneId: id });
  const query = search.trim().toLowerCase();
  const matches = useMemo(
    () => (query ? scenes.filter((s) => s.name.toLowerCase().includes(query)).sort(byOrder) : null),
    [scenes, query],
  );
  const drop = (dragged: Dragged, target: Id | null, afterSceneId?: Id) => {
    edit((p) => {
      if (dragged.type === "folder") moveFolder(p, dragged.id, target);
      else if (afterSceneId) placeScene(p, dragged.id, target, afterSceneId);
      else moveSceneToFolder(p, dragged.id, target);
    });
  };
  const tree: TreeProps = {
    folders,
    scenes,
    closed,
    selectedSceneId: selectedId,
    selectedFolderId: folderId,
    onScene: (id) => select(id),
    onFolder: (id) => {
      setFolderId(id === folderId ? null : id);
      const next = new Set(closed);
      if (!next.delete(id)) next.add(id);
      if (id !== folderId) next.delete(id);
      setClosed(next);
    },
    onDrop: drop,
  };
  return (
    <div className="scenes-view">
      <nav className="scene-tree" aria-label="Scenes and folders">
        <input
          ref={searchField}
          type="search"
          placeholder="Search scenes (Ctrl+F)"
          aria-label="Search scenes"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="button-row">
          <button type="button" className="primary" onClick={() => select(edit((p) => addScene(p, folder?.id ?? null)))}>
            New scene
          </button>
          <button type="button" onClick={() => setFolderId(edit((p) => addFolder(p, folder?.id ?? null)))}>
            New folder
          </button>
        </div>
        {folder && (
          <FolderEditor
            folder={folder}
            folders={folders}
            onDelete={async () => {
              const inside = scenes.some((s) => s.folderId === folder.id) || folders.some((f) => f.parentId === folder.id);
              const accepted =
                !inside ||
                (await confirm({
                  title: `Delete folder "${folder.name}"?`,
                  message: "Its scenes and folders move up one level. They are not deleted.",
                  action: "Delete folder",
                }));
              if (!accepted) return;
              edit((p) => deleteFolder(p, folder.id));
              setFolderId(null);
            }}
          />
        )}
        <div
          className="tree"
          onDragOver={(e) => e.dataTransfer.types.includes(DRAG_TYPE) && e.preventDefault()}
          onDrop={(e) => {
            const dragged = readDragged(e);
            if (dragged) drop(dragged, null);
          }}
        >
          {matches ? (
            matches.map((s) => <SceneRow key={s.id} scene={s} depth={0} tree={tree} />)
          ) : (
            <TreeLevel parentId={null} depth={0} tree={tree} />
          )}
          {scenes.length === 0 && <p className="hint">No scenes yet.</p>}
          {matches?.length === 0 && <p className="hint">No scenes found.</p>}
        </div>
      </nav>
      <main className="editor">
        {selected ? (
          <SceneEditor key={selected.id} scene={selected} onSelect={select} />
        ) : (
          <div className="empty-state">
            <p>Select a scene to edit it, or create a new one. Nothing you do here is shown to players.</p>
          </div>
        )}
      </main>
    </div>
  );
}

function FolderEditor({ folder, folders, onDelete }: { folder: Folder; folders: Folder[]; onDelete: () => void }) {
  return (
    <div className="folder-editor">
      <TextField
        label="Folder name"
        value={folder.name}
        onCommit={(name) => edit((p) => void (p.folders.find((f) => f.id === folder.id)!.name = name))}
      />
      <label className="field">
        <span>Inside</span>
        <FolderSelect
          folders={folders}
          value={folder.parentId}
          exclude={folder.id}
          onChange={(parentId) => edit((p) => moveFolder(p, folder.id, parentId))}
        />
      </label>
      <button type="button" className="danger" onClick={onDelete}>
        Delete folder
      </button>
    </div>
  );
}

interface FolderSelectProps {
  folders: Folder[];
  value: Id | null;
  /** This folder and everything in it are left out. */
  exclude?: Id;
  onChange: (id: Id | null) => void;
}

export function FolderSelect({ folders, value, exclude, onChange }: FolderSelectProps) {
  const options: { id: Id; label: string }[] = [];
  const visit = (parentId: Id | null, prefix: string) => {
    for (const f of folders.filter((other) => other.parentId === parentId).sort(byOrder)) {
      if (f.id === exclude) continue;
      options.push({ id: f.id, label: prefix + f.name });
      visit(f.id, `${prefix}${f.name} / `);
    }
  };
  visit(null, "");
  return (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">(Top level)</option>
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

interface TreeProps {
  folders: Folder[];
  scenes: Scene[];
  closed: ReadonlySet<Id>;
  selectedSceneId: Id | null;
  selectedFolderId: Id | null;
  onScene: (id: Id) => void;
  onFolder: (id: Id) => void;
  onDrop: (dragged: Dragged, folderId: Id | null, afterSceneId?: Id) => void;
}

function readDragged(e: React.DragEvent): Dragged | null {
  const data = e.dataTransfer.getData(DRAG_TYPE);
  if (!data) return null;
  e.preventDefault();
  e.stopPropagation();
  return JSON.parse(data) as Dragged;
}

const dragProps = (dragged: Dragged, onDrop: (dragged: Dragged) => void) => ({
  draggable: true,
  onDragStart: (e: React.DragEvent) => {
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(dragged));
    e.dataTransfer.effectAllowed = "move";
  },
  onDragOver: (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes(DRAG_TYPE)) e.preventDefault();
  },
  onDrop: (e: React.DragEvent) => {
    const other = readDragged(e);
    if (other && other.id !== dragged.id) onDrop(other);
  },
});

function TreeLevel({ parentId, depth, tree }: { parentId: Id | null; depth: number; tree: TreeProps }) {
  const folders = tree.folders.filter((f) => f.parentId === parentId).sort(byOrder);
  const scenes = tree.scenes.filter((s) => s.folderId === parentId).sort(byOrder);
  return (
    <>
      {folders.map((f) => {
        const open = !tree.closed.has(f.id);
        return (
          <div key={f.id}>
            <button
              type="button"
              className="folder"
              style={{ paddingLeft: 8 + depth * 14 }}
              aria-expanded={open}
              aria-pressed={tree.selectedFolderId === f.id}
              onClick={() => tree.onFolder(f.id)}
              {...dragProps({ type: "folder", id: f.id }, (dragged) => tree.onDrop(dragged, f.id))}
            >
              <span aria-hidden="true">{open ? "▾" : "▸"}</span> {f.name}
            </button>
            {open && <TreeLevel parentId={f.id} depth={depth + 1} tree={tree} />}
          </div>
        );
      })}
      {scenes.map((s) => (
        <SceneRow key={s.id} scene={s} depth={depth} tree={tree} />
      ))}
    </>
  );
}

function SceneRow({ scene, depth, tree }: { scene: Scene; depth: number; tree: TreeProps }) {
  const live = useLive((s) => s.applied?.scene.id === scene.id);
  return (
    <button
      type="button"
      className="tree-scene"
      style={{ paddingLeft: 24 + depth * 14 }}
      aria-pressed={tree.selectedSceneId === scene.id}
      onClick={() => tree.onScene(scene.id)}
      {...dragProps({ type: "scene", id: scene.id }, (dragged) => {
        if (dragged.type === "scene") tree.onDrop(dragged, scene.folderId, scene.id);
        else tree.onDrop(dragged, scene.folderId);
      })}
    >
      {scene.name}
      {live && <span className="live-tag">Live</span>}
    </button>
  );
}
