import { updateApp } from "../actions.ts";
import { useUi } from "../state/ui.ts";

/** The one button that updates the app (UP-2). Shows nothing when there is no update. */
export function UpdateButton() {
  const update = useUi((s) => s.update);
  if (update.state === "downloading") {
    return (
      <label className="busy">
        Downloading update <progress max={1} value={update.fraction} />
      </label>
    );
  }
  if (update.state !== "available" && update.state !== "ready") return null;
  return (
    <button type="button" title={`Install Scenes ${update.version} and restart`} onClick={() => void updateApp()}>
      {update.state === "ready" ? "Restart to update" : "Update and restart"}
    </button>
  );
}
