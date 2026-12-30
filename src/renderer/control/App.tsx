import { Component, useEffect, useMemo, type ReactNode } from "react";
import { newProject, openProject, save } from "./actions.ts";
import { UpdateButton } from "./components/update.tsx";
import { Dialogs, Toasts } from "./components/widgets.tsx";
import { hasUnappliedChanges, audio, pinnedEffects, toggleBlackout, triggerEffect, updateLive, useLive } from "./state/live.ts";
import { getProject, redo, undo, useProject } from "./state/project.ts";
import { api, useUi, type View } from "./state/ui.ts";
import { EffectsView } from "./views/EffectsView.tsx";
import { LiveView, NoMatchWarning } from "./views/LiveView.tsx";
import { AudioView } from "./views/AudioView.tsx";
import { ScenesView } from "./views/ScenesView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";

const VIEWS: Record<View, { label: string; component: () => ReactNode }> = {
  live: { label: "Live", component: LiveView },
  scenes: { label: "Scenes", component: ScenesView },
  audio: { label: "Audio", component: AudioView },
  effects: { label: "Effects", component: EffectsView },
  settings: { label: "Settings", component: SettingsView },
};

function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (useUi.getState().dialog || e.altKey) return;
      const typing = target.matches("input:not([type=checkbox], [type=radio], [type=range]), textarea");
      const handled = (e.ctrlKey ? withCtrl(e, typing) : withoutCtrl(e, target, typing)) !== false;
      if (handled) e.preventDefault();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
}

/** Both return false when the key is not a shortcut here. */
function withCtrl(e: KeyboardEvent, typing: boolean): boolean {
  const { view } = useUi.getState();
  switch (e.key.toLowerCase()) {
    case "s":
      void save(e.shiftKey);
      return true;
    case "o":
      void openProject();
      return true;
    case "z":
      if (typing) return false; // The text field has its own undo.
      if (e.shiftKey) redo();
      else undo();
      return true;
    case "y":
      if (typing) return false;
      redo();
      return true;
    case "f":
      useUi.setState((s) => ({ view: view === "scenes" ? "scenes" : "live", searchRequest: s.searchRequest + 1 }));
      return true;
    default:
      return false;
  }
}

function withoutCtrl(e: KeyboardEvent, target: HTMLElement, typing: boolean): boolean {
  if (e.key === "F11") {
    if (!e.repeat) void api.toggleDisplayFullscreen();
    return true;
  }
  // Form controls keep their own keys. Buttons are pressed with Enter, because Space controls the audio.
  if (typing || e.metaKey || target.matches("input, select, summary")) return false;
  if (e.repeat) return e.key === " ";
  switch (e.key.toLowerCase()) {
    case " ":
      if (!useLive.getState().audioStopped) audio.togglePause();
      return true;
    case "n":
      audio.skip();
      return true;
    case "b":
      toggleBlackout();
      return true;
  }
  if (/^[1-9]$/.test(e.key)) {
    const effect = pinnedEffects(getProject(), useLive.getState().applied?.scene.id)[Number(e.key) - 1];
    if (effect) triggerEffect(effect);
    return true;
  }
  return false;
}

export function App() {
  useShortcuts();
  const view = useUi((s) => s.view);
  const Current = VIEWS[view].component;
  return (
    <div className="app">
      <Header />
      <Notices />
      <div className="view">
        <ErrorBoundary key={view}>
          <Current />
        </ErrorBoundary>
      </div>
      <Dialogs />
      <Toasts />
    </div>
  );
}

function Header() {
  const view = useUi((s) => s.view);
  const saving = useUi((s) => s.saving);
  const importing = useUi((s) => s.importing);
  const recentFiles = useUi((s) => s.recentFiles);
  const project = useProject((s) => s.project);
  const saved = useProject((s) => s.saved);
  const filePath = useProject((s) => s.filePath);
  const canUndo = useProject((s) => s.past.length > 0);
  const canRedo = useProject((s) => s.future.length > 0);
  const unsaved = project !== saved;
  useEffect(() => {
    document.title = `${unsaved ? "* " : ""}${project.name} - Scenes`;
  }, [project.name, unsaved]);
  return (
    <header className="app-header">
      <nav aria-label="Views">
        {Object.entries(VIEWS).map(([id, { label }]) => (
          <button key={id} type="button" className="tab" aria-current={view === id ? "page" : undefined} onClick={() => useUi.setState({ view: id as View })}>
            {label}
          </button>
        ))}
      </nav>
      <span className="spacer" />
      <UpdateButton />
      {importing && (
        <span className="busy">
          Importing {importing.done + 1} of {importing.total}
        </span>
      )}
      {saving !== null && (
        <label className="busy">
          Saving <progress max={1} value={saving} />
        </label>
      )}
      <span className="project-name" title={filePath ?? "Not saved yet"}>
        {project.name}
        {unsaved && <span className="unsaved"> (unsaved)</span>}
      </span>
      <button type="button" disabled={!canUndo} title="Undo (Ctrl+Z)" onClick={undo}>
        Undo
      </button>
      <button type="button" disabled={!canRedo} title="Redo (Ctrl+Y)" onClick={redo}>
        Redo
      </button>
      <button type="button" className="primary" title="Save (Ctrl+S)" onClick={() => void save()}>
        Save
      </button>
      <select
        className="project-menu"
        aria-label="Project menu"
        value=""
        onChange={(e) => {
          const { value } = e.target;
          if (value === "new") void newProject();
          else if (value === "open") void openProject();
          else if (value === "saveAs") void save(true);
          else void openProject(value);
        }}
      >
        <option value="" disabled>
          Project
        </option>
        <option value="new">New project</option>
        <option value="open">Open... (Ctrl+O)</option>
        <option value="saveAs">Save as... (Ctrl+Shift+S)</option>
        {recentFiles.length > 0 && (
          <optgroup label="Recent">
            {recentFiles.map((path) => (
              <option key={path} value={path}>
                {path}
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </header>
  );
}

/** Things the GM must notice in every view. */
function Notices() {
  const project = useProject((s) => s.project);
  const issues = useProject((s) => s.issues);
  const view = useUi((s) => s.view);
  const applied = useLive((s) => s.applied);
  const active = useLive((s) => s.active);
  const noMatch = useLive((s) => s.audio.noMatch);
  // `issues` matters too, because unusable media changes what a scene resolves to.
  const unapplied = useMemo(() => hasUnappliedChanges(project, { applied, active }), [project, applied, active, issues]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!unapplied && !(noMatch && view !== "live")) return null;
  return (
    <div className="notices">
      {unapplied && (
        <p>
          "{applied?.scene.name}" is live and has changes players do not see yet.{" "}
          <button type="button" className="primary" onClick={updateLive}>
            Update live
          </button>
        </p>
      )}
      {noMatch && view !== "live" && <NoMatchWarning />}
    </div>
  );
}

/** Keeps the rest of the app, and all audio, running if one view fails. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="empty-state" role="alert">
        <p>This view stopped working: {error.message}</p>
        <button type="button" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </div>
    );
  }
}
