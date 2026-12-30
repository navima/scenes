import { useEffect, useState } from "react";
import { newId, type Parameter } from "../../../shared/model.ts";
import type { UpdateStatus } from "../../../shared/ipc.ts";
import { setCheckForUpdates, setOutputDevice } from "../actions.ts";
import { SecondsField, TextField } from "../components/common.tsx";
import { UpdateButton } from "../components/update.tsx";
import { addParameter, deleteParameter, deleteParameterValue, moveItem, parameterUsage } from "../state/edits.ts";
import { engine, useLive } from "../state/live.ts";
import { edit, getProject, useProject } from "../state/project.ts";
import { api, confirm, useUi } from "../state/ui.ts";

export function SettingsView() {
  const project = useProject((s) => s.project);
  return (
    <div className="settings-view">
      <section className="editor-section">
        <h2>Project</h2>
        <div className="field-row">
          <TextField label="Project name" value={project.name} onCommit={(name) => edit((p) => void (p.name = name))} />
          <SecondsField
            label="Image fade"
            valueMs={project.settings.imageFadeMs}
            onChange={(ms) => ms !== undefined && edit((p) => void (p.settings.imageFadeMs = ms))}
          />
          <SecondsField
            label="Audio fade"
            valueMs={project.settings.audioFadeMs}
            onChange={(ms) => ms !== undefined && edit((p) => void (p.settings.audioFadeMs = ms))}
          />
        </div>
        <p className="hint">0 means an instant cut. Scenes can override these.</p>
      </section>
      <section className="editor-section">
        <h2>Parameters</h2>
        <p className="hint">
          Each parameter has one active value at a time, such as Time: day, dusk, night. When two variants match equally
          well, the parameter higher in this list wins.
        </p>
        {project.parameters.map((p, i) => (
          <ParameterEditor key={p.id} parameter={p} index={i} />
        ))}
        <button type="button" onClick={() => edit((p) => addParameter(p, "New parameter", ["Value 1", "Value 2"]))}>
          Add parameter
        </button>
      </section>
      <DisplaySettings />
      <AudioSettings />
      <UpdateSettings />
      <p className="hint">Display, audio and update settings are kept on this computer, not in the project.</p>
    </div>
  );
}

async function confirmRemoval(what: string, usage: string[], remove: () => void): Promise<void> {
  const accepted =
    usage.length === 0 ||
    (await confirm({
      title: `Delete ${what}?`,
      message: "It is used here. Conditions left without any value become inactive and are marked in the scene editor.",
      details: usage,
      action: "Delete",
    }));
  if (accepted) remove();
}

function ParameterEditor({ parameter, index }: { parameter: Parameter; index: number }) {
  const { id, name, values, defaultValueId } = parameter;
  const change = (recipe: (p: Parameter) => void) =>
    edit((project) => {
      const draft = project.parameters.find((p) => p.id === id);
      if (draft) recipe(draft);
    });
  return (
    <article className="variant parameter-editor" aria-label={`Parameter ${name}`}>
      <header>
        <TextField hideLabel label="Parameter name" value={name} onCommit={(text) => change((p) => void (p.name = text))} />
        <span className="spacer" />
        <button type="button" aria-label={`Move ${name} up`} onClick={() => edit((p) => moveItem(p.parameters, index, -1))}>
          ↑
        </button>
        <button type="button" aria-label={`Move ${name} down`} onClick={() => edit((p) => moveItem(p.parameters, index, 1))}>
          ↓
        </button>
        <button
          type="button"
          className="danger"
          onClick={() =>
            void confirmRemoval(`parameter "${name}"`, parameterUsage(getProject(), id), () => edit((p) => deleteParameter(p, id)))
          }
        >
          Delete parameter
        </button>
      </header>
      <ul>
        {values.map((v, i) => (
          <li key={v.id}>
            <TextField
              hideLabel
              label={`Value ${i + 1} of ${name}`}
              value={v.name}
              onCommit={(text) => change((p) => void (p.values[i]!.name = text))}
            />
            <label>
              <input
                type="radio"
                name={`default-${id}`}
                checked={defaultValueId === v.id}
                onChange={() => change((p) => void (p.defaultValueId = v.id))}
              />
              Default
            </label>
            <button type="button" aria-label={`Move ${v.name} up`} onClick={() => change((p) => moveItem(p.values, i, -1))}>
              ↑
            </button>
            <button type="button" aria-label={`Move ${v.name} down`} onClick={() => change((p) => moveItem(p.values, i, 1))}>
              ↓
            </button>
            <button
              type="button"
              className="danger"
              disabled={values.length < 2}
              aria-label={`Delete value ${v.name}`}
              onClick={() =>
                void confirmRemoval(`value "${v.name}"`, parameterUsage(getProject(), id, v.id), () =>
                  edit((p) => deleteParameterValue(p, id, v.id)),
                )
              }
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => change((p) => void p.values.push({ id: newId(), name: `Value ${p.values.length + 1}` }))}>
        Add value
      </button>
    </article>
  );
}

function DisplaySettings() {
  const display = useLive((s) => s.display);
  return (
    <section className="editor-section">
      <h2>Display window</h2>
      <div className="field-row">
        <label className="field">
          <span>Screen</span>
          <select value={display.screenId ?? ""} onChange={(e) => void api.setDisplayScreen(Number(e.target.value))}>
            {display.screens.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
                {s.hasControl ? " - this window's screen" : ""}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => void api.setDisplayOpen(!display.open)}>
          {display.open ? "Close display" : "Open display"}
        </button>
        <button type="button" disabled={!display.open} aria-pressed={display.fullscreen} onClick={() => void api.toggleDisplayFullscreen()}>
          Fullscreen <kbd>F11</kbd>
        </button>
      </div>
    </section>
  );
}

function AudioSettings() {
  const outputDeviceId = useUi((s) => s.outputDeviceId);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const refresh = () => void engine.listOutputDevices().then(setDevices, () => setDevices([]));
    refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, []);
  const known = outputDeviceId === "" || devices.some((d) => d.deviceId === outputDeviceId);
  return (
    <section className="editor-section">
      <h2>Audio output</h2>
      <label className="field">
        <span>Device</span>
        <select value={outputDeviceId} onChange={(e) => void setOutputDevice(e.target.value)}>
          <option value="">System default</option>
          {!known && <option value={outputDeviceId}>Chosen device (not connected)</option>}
          {devices.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `Device ${i + 1}`}
            </option>
          ))}
        </select>
      </label>
    </section>
  );
}

function updateText(update: UpdateStatus): string {
  switch (update.state) {
    case "unsupported":
      return "Updates are only available in the installed app.";
    case "idle":
      return "";
    case "checking":
      return "Checking for updates...";
    case "current":
      return "This is the latest version.";
    case "failed":
      return "Could not check for updates. Check your internet connection and try again.";
    case "available":
      return `Version ${update.version} is available.${update.downloadFailed ? " The last download failed." : ""}`;
    case "downloading":
      return `Downloading version ${update.version}. You can keep working.`;
    case "ready":
      return `Version ${update.version} is ready to install.`;
  }
}

function UpdateSettings() {
  const version = useUi((s) => s.version);
  const update = useUi((s) => s.update);
  const automatic = useUi((s) => s.checkForUpdates);
  const canCheck = ["idle", "current", "failed", "available"].includes(update.state);
  return (
    <section className="editor-section" aria-label="Updates">
      <h2>Updates</h2>
      <p>This is Scenes {version}.</p>
      <p role="status">{updateText(update)}</p>
      <div className="button-row">
        <UpdateButton />
        <button type="button" disabled={!canCheck} onClick={() => void api.checkForUpdates()}>
          Check for updates
        </button>
        <label>
          <input type="checkbox" checked={automatic} onChange={(e) => void setCheckForUpdates(e.target.checked)} /> Check when
          Scenes starts
        </label>
      </div>
    </section>
  );
}
