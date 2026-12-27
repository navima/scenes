import type { Id } from "../../../shared/model.ts";
import { FileButton, GainSlider, TextField, useFileDrop } from "../components/common.tsx";
import { importEffects } from "../media.ts";
import { deleteEffect, moveItem } from "../state/edits.ts";
import { stopEffects, triggerEffect, useLive } from "../state/live.ts";
import { edit, useProject } from "../state/project.ts";
import { confirm } from "../state/ui.ts";

export function EffectsView() {
  const effects = useProject((s) => s.project.effects);
  const scenes = useProject((s) => s.project.scenes);
  const issues = useProject((s) => s.issues);
  const playing = useLive((s) => s.effectsPlaying);
  const drop = useFileDrop((paths) => void importEffects(paths));

  const remove = async (id: Id, name: string) => {
    const pinnedIn = scenes.filter((s) => s.pinnedEffectIds.includes(id)).map((s) => s.name);
    const accepted =
      pinnedIn.length === 0 ||
      (await confirm({
        title: `Delete "${name}"?`,
        message: "It is pinned in these scenes and will be unpinned.",
        details: pinnedIn,
        action: "Delete effect",
      }));
    if (accepted) edit((p) => deleteEffect(p, id));
  };
  return (
    <div className={drop.over ? "effects-view drop-over" : "effects-view"} {...drop.props}>
      <div className="toolbar">
        <FileButton kind="audio" multiple className="primary" onPaths={(paths) => void importEffects(paths)}>
          Import effects
        </FileButton>
        <button type="button" disabled={playing === 0} onClick={stopEffects}>
          Stop effects
        </button>
        <span className="hint">Pin effects to a scene in the scene editor to trigger them with keys 1 to 9.</span>
      </div>
      {effects.length === 0 && (
        <div className="empty-state">
          <p>Drop audio files here, or use Import effects.</p>
        </div>
      )}
      <div className="effect-board">
        {effects.map((e, i) => (
          <article key={e.id} className="effect-card" aria-label={e.name}>
            <button type="button" className="effect" onClick={() => triggerEffect(e)}>
              Play {e.name}
            </button>
            {issues[e.assetId] && <p className="warning">This file is {issues[e.assetId]!.problem}. Import it again to repair it.</p>}
            <TextField label="Name" value={e.name} onCommit={(name) => edit((p) => void (p.effects[i]!.name = name))} />
            <GainSlider
              label={`Volume of ${e.name}`}
              value={e.gainDb}
              onChange={(gain) => edit((p) => void (p.effects[i]!.gainDb = gain), `${e.id}:gain`)}
            />
            <div className="button-row">
              <button type="button" aria-label={`Move ${e.name} earlier`} onClick={() => edit((p) => moveItem(p.effects, i, -1))}>
                ←
              </button>
              <button type="button" aria-label={`Move ${e.name} later`} onClick={() => edit((p) => moveItem(p.effects, i, 1))}>
                →
              </button>
              <button type="button" className="danger" onClick={() => void remove(e.id, e.name)}>
                Delete
              </button>
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
