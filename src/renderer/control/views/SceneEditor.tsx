import { useMemo, useState, type ReactNode } from "react";
import {
  emptyFilter,
  newId,
  type ActiveValues,
  type AmbienceRef,
  type Fit,
  type Id,
  type ImageRef,
  type Project,
  type Scene,
  type TagFilter,
} from "../../../shared/model.ts";
import {
  chooseVariant,
  effectiveFilter,
  findContradictions,
  normaliseValues,
  trackFits,
} from "../../../shared/resolve.ts";
import { FileButton, GainSlider, SecondsField, TagPicker, TextField, useFileDrop } from "../components/common.tsx";
import { ConditionEditor, FocalPicker } from "../components/widgets.tsx";
import { importImage, importLoop } from "../media.ts";
import { deleteScene, duplicateScene, moveItem, moveSceneBy, moveSceneToFolder } from "../state/edits.ts";
import { useLive } from "../state/live.ts";
import { addAsset, edit, useProject } from "../state/project.ts";
import { FolderSelect } from "./ScenesView.tsx";

type EditScene = (recipe: (scene: Scene, project: Project) => void, key?: string) => void;
type FilterMusic = Extract<Scene["music"], { mode: "filter" }>;

export function SceneEditor({ scene, onSelect }: { scene: Scene; onSelect: (id: Id | null) => void }) {
  const project = useProject((s) => s.project);
  const live = useLive((s) => s.active);
  const [tried, setTried] = useState<ActiveValues | null>(null);
  const { parameters } = project;
  // Follows the live values until the GM tries something else here.
  const values = useMemo(() => normaliseValues(parameters, tried ?? live), [parameters, tried, live]);

  const change: EditScene = (recipe, key) =>
    edit((p) => {
      const draft = p.scenes.find((s) => s.id === scene.id);
      if (draft) recipe(draft, p);
    }, key && `${scene.id}:${key}`);

  return (
    <div className="scene-editor">
      <header className="editor-head">
        <TextField label="Scene name" value={scene.name} onCommit={(name) => change((s) => void (s.name = name))} />
        <label className="field">
          <span>Folder</span>
          <FolderSelect
            folders={project.folders}
            value={scene.folderId}
            onChange={(folderId) => edit((p) => moveSceneToFolder(p, scene.id, folderId))}
          />
        </label>
        <div className="button-row">
          <button type="button" onClick={() => edit((p) => moveSceneBy(p, scene.id, -1))}>
            Move up
          </button>
          <button type="button" onClick={() => edit((p) => moveSceneBy(p, scene.id, 1))}>
            Move down
          </button>
          <button type="button" onClick={() => onSelect(edit((p) => duplicateScene(p, scene.id)))}>
            Duplicate
          </button>
          <button
            type="button"
            className="danger"
            onClick={() => {
              edit((p) => deleteScene(p, scene.id));
              onSelect(null);
            }}
          >
            Delete
          </button>
        </div>
      </header>

      {parameters.length > 0 && (
        <section className="try-values" aria-label="Try parameter values">
          <strong>Try values</strong>
          {parameters.map((p) => (
            <label key={p.id}>
              {p.name}{" "}
              <select value={values[p.id]} onChange={(e) => setTried({ ...values, [p.id]: e.target.value })}>
                {p.values.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <span className="hint">Only affects this editor. Items marked "Chosen" would be used.</span>
        </section>
      )}

      <ImageSection scene={scene} values={values} change={change} />
      <AmbienceSection scene={scene} values={values} change={change} />
      <MusicSection scene={scene} values={values} change={change} />
      <PinnedSection scene={scene} change={change} />

      <section className="editor-section">
        <h2>Presentation</h2>
        <div className="field-row">
          <label className="field">
            <span>Image fit</span>
            <select
              value={scene.fit ?? "cover"}
              onChange={(e) => {
                const fit = e.target.value as Fit;
                change((s) => {
                  if (fit === "cover") delete s.fit;
                  else s.fit = fit;
                });
              }}
            >
              <option value="cover">Fill the screen, cropping if needed</option>
              <option value="contain-blur">Whole image, blurred borders</option>
              <option value="contain-black">Whole image, black borders</option>
            </select>
          </label>
          <SecondsField
            label="Image fade"
            valueMs={scene.imageFadeMs}
            fallbackMs={project.settings.imageFadeMs}
            onChange={(ms) => change((s) => (ms === undefined ? void delete s.imageFadeMs : void (s.imageFadeMs = ms)))}
          />
          <SecondsField
            label="Audio fade"
            valueMs={scene.audioFadeMs}
            fallbackMs={project.settings.audioFadeMs}
            onChange={(ms) => change((s) => (ms === undefined ? void delete s.audioFadeMs : void (s.audioFadeMs = ms)))}
          />
        </div>
      </section>
    </div>
  );
}

interface SectionProps {
  scene: Scene;
  values: ActiveValues;
  change: EditScene;
}

const Chosen = ({ when }: { when: boolean }) => (when ? <span className="chosen">Chosen</span> : null);

interface VariantCardProps {
  title: string;
  chosen: boolean;
  onMove?: (delta: -1 | 1) => void;
  onRemove?: () => void;
  children: ReactNode;
}

function VariantCard({ title, chosen, onMove, onRemove, children }: VariantCardProps) {
  return (
    <article className={chosen ? "variant chosen-card" : "variant"} aria-label={title}>
      <header>
        <h3>{title}</h3>
        <Chosen when={chosen} />
        <span className="spacer" />
        {onMove && (
          <>
            <button type="button" aria-label={`Move ${title} earlier`} onClick={() => onMove(-1)}>
              ↑
            </button>
            <button type="button" aria-label={`Move ${title} later`} onClick={() => onMove(1)}>
              ↓
            </button>
          </>
        )}
        {onRemove && (
          <button type="button" className="danger" onClick={onRemove}>
            Remove
          </button>
        )}
      </header>
      {children}
    </article>
  );
}

function ImageSection({ scene, values, change }: SectionProps) {
  const parameters = useProject((s) => s.project.parameters);
  const { default: base, variants } = scene.image;
  const chosen = chooseVariant(variants, parameters, values);
  const pick = async (path: string | undefined, apply: (s: Scene, ref: ImageRef) => void) => {
    const asset = path && (await importImage(path));
    if (!asset) return;
    change((s, p) => {
      addAsset(p, asset);
      apply(s, { assetId: asset.id, focal: { x: 0.5, y: 0.5 } });
    });
  };
  const addVariant = (path: string | undefined) =>
    pick(path, (s, content) => void s.image.variants.push({ id: newId(), when: {}, content }));
  const drop = useFileDrop(([path]) => void pick(path, (s, ref) => void (s.image.default = ref)));
  return (
    <section className="editor-section">
      <h2>Images</h2>
      <div className={drop.over ? "variants drop-over" : "variants"} {...drop.props}>
        <VariantCard
          title="Default image"
          chosen={!chosen && base !== null}
          onRemove={base ? () => change((s) => void (s.image.default = null)) : undefined}
        >
          {base ? (
            <ImageEditor image={base} onFocal={(focal) => change((s) => void (s.image.default!.focal = focal), "focal")} />
          ) : (
            <p className="hint">No default image. Without a matching variant, players see black.</p>
          )}
          <FileButton kind="image" onPaths={([path]) => void pick(path, (s, ref) => void (s.image.default = ref))}>
            {base ? "Replace image" : "Choose image"}
          </FileButton>
        </VariantCard>
        {variants.map((v, i) => (
          <VariantCard
            key={v.id}
            title={`Image variant ${i + 1}`}
            chosen={chosen?.id === v.id}
            onMove={(delta) => change((s) => moveItem(s.image.variants, i, delta))}
            onRemove={() => change((s) => void s.image.variants.splice(i, 1))}
          >
            <ImageEditor
              image={v.content}
              onFocal={(focal) => change((s) => void (s.image.variants[i]!.content.focal = focal), `focal${v.id}`)}
            />
            <FileButton kind="image" onPaths={([path]) => void pick(path, (s, ref) => void (s.image.variants[i]!.content = ref))}>
              Replace image
            </FileButton>
            <ConditionEditor
              when={v.when}
              parameters={parameters}
              onChange={(when) => change((s) => void (s.image.variants[i]!.when = when))}
            />
          </VariantCard>
        ))}
      </div>
      <FileButton kind="image" onPaths={([path]) => void addVariant(path)}>
        Add image variant
      </FileButton>
    </section>
  );
}

function ImageEditor({ image, onFocal }: { image: ImageRef; onFocal: (focal: ImageRef["focal"]) => void }) {
  const issue = useProject((s) => s.issues[image.assetId]);
  if (issue) {
    return (
      <p className="warning">
        {issue.originalName} is {issue.problem}. Import the same file again to repair it.
      </p>
    );
  }
  return (
    <>
      <FocalPicker image={image} onChange={onFocal} />
      <p className="hint">Click the most important point. It stays in view when the image is cropped.</p>
    </>
  );
}

function AmbienceSection({ scene, values, change }: SectionProps) {
  const parameters = useProject((s) => s.project.parameters);
  const { default: base, variants } = scene.ambience;
  const chosen = chooseVariant(variants, parameters, values);
  const pick = async (path: string | undefined, apply: (s: Scene, ref: AmbienceRef) => void) => {
    const asset = path && (await importLoop(path));
    if (!asset) return;
    change((s, p) => {
      addAsset(p, asset);
      apply(s, { assetId: asset.id, gainDb: 0 });
    });
  };
  const setDefault = (s: Scene, ref: AmbienceRef) => void (s.ambience.default = ref);
  const drop = useFileDrop(([path]) => void pick(path, setDefault));
  return (
    <section className="editor-section">
      <h2>Ambience</h2>
      <div className={drop.over ? "variants drop-over" : "variants"} {...drop.props}>
        <VariantCard
          title="Default ambience"
          chosen={!chosen && base !== null}
          onRemove={base ? () => change((s) => void (s.ambience.default = null)) : undefined}
        >
          {base ? (
            <LoopEditor loop={base} onGain={(gain) => change((s) => void (s.ambience.default!.gainDb = gain), "loop-gain")} />
          ) : (
            <p className="hint">Silence.</p>
          )}
          <FileButton kind="audio" onPaths={([path]) => void pick(path, setDefault)}>
            {base ? "Replace loop" : "Choose loop"}
          </FileButton>
        </VariantCard>
        {variants.map((v, i) => (
          <VariantCard
            key={v.id}
            title={`Ambience variant ${i + 1}`}
            chosen={chosen?.id === v.id}
            onMove={(delta) => change((s) => moveItem(s.ambience.variants, i, delta))}
            onRemove={() => change((s) => void s.ambience.variants.splice(i, 1))}
          >
            {v.content ? (
              <LoopEditor
                loop={v.content}
                onGain={(gain) => change((s) => void (s.ambience.variants[i]!.content!.gainDb = gain), `loop-gain${v.id}`)}
              />
            ) : (
              <p className="hint">Silence.</p>
            )}
            <div className="button-row">
              <FileButton kind="audio" onPaths={([path]) => void pick(path, (s, ref) => void (s.ambience.variants[i]!.content = ref))}>
                {v.content ? "Replace loop" : "Choose loop"}
              </FileButton>
              {v.content && (
                <button type="button" onClick={() => change((s) => void (s.ambience.variants[i]!.content = null))}>
                  Set to silence
                </button>
              )}
            </div>
            <ConditionEditor
              when={v.when}
              parameters={parameters}
              onChange={(when) => change((s) => void (s.ambience.variants[i]!.when = when))}
            />
          </VariantCard>
        ))}
      </div>
      <button
        type="button"
        onClick={() => change((s) => void s.ambience.variants.push({ id: newId(), when: {}, content: null }))}
      >
        Add ambience variant
      </button>
    </section>
  );
}

function LoopEditor({ loop, onGain }: { loop: AmbienceRef; onGain: (gainDb: number) => void }) {
  const name = useProject((s) => s.project.assets.find((a) => a.id === loop.assetId)?.originalName);
  const issue = useProject((s) => s.issues[loop.assetId]);
  return (
    <>
      <p className="file-name">{name ?? "Unknown file"}</p>
      {issue && <p className="warning">This file is {issue.problem}. Import it again to repair it.</p>}
      <GainSlider label="Loop volume" value={loop.gainDb} onChange={onGain} />
    </>
  );
}

const LISTS: [keyof TagFilter, string][] = [
  ["allOf", "All of"],
  ["anyOf", "Any of"],
  ["noneOf", "None of"],
];

function FilterEditor({ filter, onChange }: { filter: TagFilter; onChange: (list: keyof TagFilter, tagIds: Id[]) => void }) {
  return LISTS.map(([list, label]) => (
    <TagPicker key={list} label={label} tagIds={filter[list]} onChange={(tagIds) => onChange(list, tagIds)} />
  ));
}

function MusicSection({ scene, values, change }: SectionProps) {
  const project = useProject((s) => s.project);
  const { music } = scene;
  const editFilter = (recipe: (draft: FilterMusic) => void) =>
    change((s) => {
      if (s.music.mode === "filter") recipe(s.music);
    });
  return (
    <section className="editor-section">
      <h2>Music</h2>
      <div className="radio-row" role="radiogroup" aria-label="Music mode">
        <label>
          <input type="radio" checked={music.mode === "none"} onChange={() => change((s) => void (s.music = { mode: "none" }))} />
          No music
        </label>
        <label>
          <input
            type="radio"
            checked={music.mode === "filter"}
            onChange={() => change((s) => void (s.music = { mode: "filter", filter: emptyFilter(), rules: [] }))}
          />
          Choose tracks by tag
        </label>
      </div>
      {music.mode === "filter" && (
        <>
          <FilterEditor filter={music.filter} onChange={(list, ids) => editFilter((m) => void (m.filter[list] = ids))} />
          <p className="hint">Empty lists add no restriction. With no tags at all, every track fits.</p>
          <h3>Parameter rules</h3>
          <div className="variants">
            {music.rules.map((rule, i) => (
              <VariantCard
                key={rule.id}
                title={`Music rule ${i + 1}`}
                chosen={false}
                onRemove={() => editFilter((m) => void m.rules.splice(i, 1))}
              >
                <strong>When</strong>
                <ConditionEditor
                  when={rule.when}
                  parameters={project.parameters}
                  onChange={(when) => editFilter((m) => void (m.rules[i]!.when = when))}
                />
                <strong>also require</strong>
                <FilterEditor filter={rule.add} onChange={(list, ids) => editFilter((m) => void (m.rules[i]!.add[list] = ids))} />
              </VariantCard>
            ))}
          </div>
          <button type="button" onClick={() => editFilter((m) => void m.rules.push({ id: newId(), when: {}, add: emptyFilter() }))}>
            Add music rule
          </button>
          <FittingTracks project={project} music={music} values={values} />
        </>
      )}
    </section>
  );
}

function FittingTracks({ project, music, values }: { project: Project; music: FilterMusic; values: ActiveValues }) {
  const fitting = useMemo(() => {
    const filter = effectiveFilter(music, values)!;
    return project.tracks.filter((t) => trackFits(t, filter));
  }, [project.tracks, music, values]);
  const contradictions = useMemo(() => findContradictions(music, project.parameters), [music, project.parameters]);
  const tagName = (id: Id) => project.tags.find((t) => t.id === id)?.name ?? "deleted tag";
  const describe = (active: ActiveValues) =>
    Object.entries(active)
      .map(([parameterId, valueId]) => {
        const p = project.parameters.find((other) => other.id === parameterId);
        return `${p?.name} is ${p?.values.find((v) => v.id === valueId)?.name}`;
      })
      .join(" and ");
  return (
    <>
      {contradictions.slice(0, 3).map(({ values: active, tagIds }, i) => (
        <p key={i} className="warning">
          {Object.keys(active).length > 0 ? `When ${describe(active)}, no` : "No"} track can ever fit:{" "}
          {tagIds.map(tagName).join(", ")} {tagIds.length === 1 ? "is" : "are"} both wanted and excluded.
        </p>
      ))}
      {contradictions.length > 3 && <p className="warning">{contradictions.length - 3} more combinations can never match.</p>}
      <details className="fitting">
        <summary>
          {fitting.length} of {project.tracks.length} tracks fit{project.parameters.length > 0 && " with the values being tried"}
        </summary>
        <ul>
          {fitting.slice(0, 200).map((t) => (
            <li key={t.id}>
              {t.title}
              {t.artist && ` (${t.artist})`}
            </li>
          ))}
          {fitting.length > 200 && <li>and {fitting.length - 200} more</li>}
        </ul>
      </details>
    </>
  );
}

function PinnedSection({ scene, change }: Pick<SectionProps, "scene" | "change">) {
  const effects = useProject((s) => s.project.effects);
  const pinned = scene.pinnedEffectIds.flatMap((id) => effects.find((e) => e.id === id) ?? []);
  const others = effects.filter((e) => !scene.pinnedEffectIds.includes(e.id));
  return (
    <section className="editor-section">
      <h2>Pinned effects</h2>
      {effects.length === 0 && <p className="hint">Add sound effects in the Effects tab first.</p>}
      <ol className="pinned-list">
        {pinned.map((e, i) => (
          <li key={e.id}>
            <span>
              {i < 9 && <kbd>{i + 1}</kbd>} {e.name}
            </span>
            <button type="button" aria-label={`Move ${e.name} earlier`} onClick={() => change((s) => moveItem(s.pinnedEffectIds, i, -1))}>
              ↑
            </button>
            <button type="button" aria-label={`Move ${e.name} later`} onClick={() => change((s) => moveItem(s.pinnedEffectIds, i, 1))}>
              ↓
            </button>
            <button type="button" onClick={() => change((s) => void s.pinnedEffectIds.splice(i, 1))}>
              Unpin
            </button>
          </li>
        ))}
      </ol>
      {others.length > 0 && (
        <select
          value=""
          aria-label="Pin an effect"
          onChange={(e) => {
            const { value } = e.target;
            change((s) => void s.pinnedEffectIds.push(value));
          }}
        >
          <option value="" disabled>
            Pin an effect...
          </option>
          {others.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
      )}
    </section>
  );
}
