import { produce } from "immer";
import { create } from "zustand";
import type { MediaIssue, OpenedProject } from "../../../shared/ipc.ts";
import { createProject, type Asset, type Id, type Project } from "../../../shared/model.ts";

const MAX_UNDO = 200;
const COALESCE_MS = 1000;

interface ProjectState {
  project: Project;
  /** The project as last saved. Anything else counts as unsaved. */
  saved: Project | null;
  filePath: string | null;
  issues: Record<Id, MediaIssue>;
  past: Project[];
  future: Project[];
}

const initial = createProject();

export const useProject = create<ProjectState>(() => ({
  project: initial,
  saved: initial,
  filePath: null,
  issues: {},
  past: [],
  future: [],
}));

export const getProject = () => useProject.getState().project;
export const isUnsaved = () => {
  const { project, saved } = useProject.getState();
  return project !== saved;
};

let lastEdit = { key: "", at: 0 };

/**
 * Applies an undoable edit. Edits with the same key in quick succession, such as dragging a slider,
 * become one undo step.
 */
export function edit<R>(recipe: (draft: Project) => R, key = ""): R {
  const { project, past } = useProject.getState();
  let result!: R;
  const next = produce(project, (draft) => {
    result = recipe(draft as Project);
  });
  if (next === project) return result;
  const now = Date.now();
  const merge = key !== "" && key === lastEdit.key && now - lastEdit.at < COALESCE_MS;
  lastEdit = { key, at: now };
  useProject.setState({
    project: next,
    past: merge ? past : [...past, project].slice(-MAX_UNDO),
    future: [],
  });
  return result;
}

export function undo(): void {
  const { project, past, future } = useProject.getState();
  const previous = past.at(-1);
  if (!previous) return;
  lastEdit = { key: "", at: 0 };
  useProject.setState({ project: previous, past: past.slice(0, -1), future: [project, ...future] });
}

export function redo(): void {
  const { project, past, future } = useProject.getState();
  const [next, ...rest] = future;
  if (!next) return;
  lastEdit = { key: "", at: 0 };
  useProject.setState({ project: next, past: [...past, project], future: rest });
}

export function loadProject({ project, filePath, issues, recovered }: OpenedProject): void {
  lastEdit = { key: "", at: 0 };
  useProject.setState({
    project,
    saved: recovered?.unsaved ? null : project,
    filePath,
    issues: Object.fromEntries(issues.map((i) => [i.assetId, i])),
    past: [],
    future: [],
  });
}

export function markSaved(snapshot: Project, name: string, filePath: string, damaged: MediaIssue[]): void {
  useProject.setState(({ project, issues }) => {
    // The first save names an untitled project after its file.
    const renamed = name === snapshot.name ? snapshot : { ...snapshot, name };
    return {
      saved: renamed,
      project: project === snapshot ? renamed : project.name === snapshot.name ? { ...project, name } : project,
      filePath,
      issues: { ...issues, ...Object.fromEntries(damaged.map((i) => [i.assetId, i])) },
    };
  });
}

export function reportIssue(assetId: Id, problem: MediaIssue["problem"] = "damaged"): void {
  const { issues, project } = useProject.getState();
  if (issues[assetId]) return;
  const originalName = project.assets.find((a) => a.id === assetId)?.originalName ?? "Unknown file";
  useProject.setState({ issues: { ...issues, [assetId]: { assetId, originalName, problem } } });
}

export const isUsable = (assetId: Id) => !useProject.getState().issues[assetId];

/** Adds an asset record. A re-imported file also repairs a missing or damaged one. */
export function addAsset(draft: Project, asset: Asset): void {
  if (!draft.assets.some((a) => a.id === asset.id)) draft.assets.push(asset);
  if (isUsable(asset.id)) return;
  queueMicrotask(() =>
    useProject.setState(({ issues }) => ({
      issues: Object.fromEntries(Object.entries(issues).filter(([id]) => id !== asset.id)),
    })),
  );
}
