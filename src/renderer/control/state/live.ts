import { create } from "zustand";
import { mediaUrl, thumbUrl, type DisplayStatus, type StageImage, type StageReply } from "../../../shared/ipc.ts";
import type { ActiveValues, Effect, Id, LiveState, Parameter, Project, Scene, Track } from "../../../shared/model.ts";
import { defaultValues, normaliseValues, resolveScene, type ResolvedScene } from "../../../shared/resolve.ts";
import { Stage } from "../../stage/stage.ts";
import { AmbienceController } from "../audio/ambience.ts";
import { EffectsPlayer } from "../audio/effects.ts";
import { AudioEngine } from "../audio/engine.ts";
import { MusicController } from "../audio/music.ts";
import { ensureThumbnail } from "../media.ts";
import { getProject, isUsable, reportIssue, useProject } from "./project.ts";
import { api, toast, useUi } from "./ui.ts";

const DISPLAY_READY_TIMEOUT_MS = 500;
const MUSIC_TICK_MS = 200;
const HOVER_MS = 80;

interface LiveStoreState {
  active: ActiveValues;
  /** The scene content that was applied. Later edits wait for "Update live" (TR-7). */
  applied: { scene: Scene; resolved: ResolvedScene } | null;
  blackout: boolean;
  audioStopped: boolean;
  display: DisplayStatus;
  music: { track: Track | null; manual: boolean; paused: boolean; noMatch: boolean };
  effectsPlaying: number;
}

export const useLive = create<LiveStoreState>(() => ({
  active: {},
  applied: null,
  blackout: false,
  audioStopped: false,
  display: { open: false, fullscreen: false, aspectRatio: 16 / 9, screenId: null, screens: [] },
  music: { track: null, manual: false, paused: false, noMatch: false },
  effectsPlaying: 0,
}));

export const engine = new AudioEngine();

export const music: MusicController = new MusicController({
  createVoice: (track) => engine.acquire(engine.bus("music"), mediaUrl(track.assetId), track.gainDb),
  tracks: () => getProject().tracks.filter((t) => isUsable(t.assetId)),
  onChange: () =>
    useLive.setState({
      music: { track: music.track, manual: music.isManual, paused: music.paused, noMatch: music.noMatch },
    }),
  onBroken: (track) => {
    reportIssue(track.assetId);
    toast(`"${track.title}" could not be played and was skipped.`, "error");
  },
});

const brokenAudio = (what: string) => (assetId: Id) => {
  reportIssue(assetId);
  toast(`${what} could not be played: ${useProject.getState().issues[assetId]?.originalName}`, "error");
};
const ambience = new AmbienceController(engine, brokenAudio("Ambience"));
const effects = new EffectsPlayer(engine, brokenAudio("An effect"), () =>
  useLive.setState({ effectsPlaying: effects.playingCount }),
);

/** The preview runs the same code as the display window, on thumbnails. */
export const previewElement = document.createElement("div");
const preview = new Stage(previewElement, {
  resolveUrl: async (assetId) => ((await ensureThumbnail(assetId)) ? thumbUrl(assetId) : mediaUrl(assetId)),
  onReply: () => {},
});

const imageKey = (image: ResolvedScene["image"]) => JSON.stringify(image);

let seq = 0;
let shownImage: ResolvedScene["image"] = null;
let pending: { seq: number; image: ResolvedScene["image"]; go: () => void; timer: ReturnType<typeof setTimeout> } | null = null;

const toStageImage = (image: ResolvedScene["image"]): StageImage | null =>
  image && { assetId: image.ref.assetId, focal: image.ref.focal, fit: image.fit };

/** Follows section 5.2: prepare, wait for the decoded image, then start image and audio together. */
function transition(resolved: ResolvedScene): void {
  const startAudio = () => {
    music.apply(resolved.filter, resolved.audioFadeMs);
    const loop = resolved.ambience;
    ambience.apply(loop && isUsable(loop.assetId) ? loop : null, resolved.audioFadeMs);
  };
  if (!pending && imageKey(resolved.image) === imageKey(shownImage)) {
    startAudio();
    return;
  }
  if (pending) clearTimeout(pending.timer);
  const current = ++seq;
  const go = () => {
    if (pending?.seq !== current) return;
    clearTimeout(pending.timer);
    pending = null;
    shownImage = resolved.image;
    const start = { type: "start", seq: current, fadeMs: resolved.imageFadeMs } as const;
    preview.handle(start);
    api.sendToDisplay(start);
    startAudio();
  };
  pending = { seq: current, image: resolved.image, go, timer: setTimeout(go, DISPLAY_READY_TIMEOUT_MS) };
  const prepare = { type: "prepare", seq: current, image: toStageImage(resolved.image) } as const;
  preview.handle(prepare);
  api.sendToDisplay(prepare);
  if (!useLive.getState().display.open) go();
}

export function onDisplayReply(reply: StageReply): void {
  if (pending?.seq !== reply.seq) return;
  const { image, go } = pending;
  if (!reply.ok && image) {
    reportIssue(image.ref.assetId);
    toast("The image for this scene could not be shown.", "error");
  }
  go();
}

/** Brings a newly opened display window to the current image without a fade (DW-4). */
export function onDisplayReady(): void {
  const { blackout } = useLive.getState();
  const image = pending ? pending.image : shownImage;
  // A separate number keeps the preview's own request, if any, untouched.
  const current = ++seq;
  api.sendToDisplay({ type: "blackout", on: blackout, fadeMs: 0 });
  api.sendToDisplay({ type: "prepare", seq: current, image: toStageImage(image) });
  api.sendToDisplay({ type: "start", seq: current, fadeMs: 0 });
  preloadVariants();
}

function apply(scene: Scene): void {
  const { active } = useLive.getState();
  const resolved = resolveScene(getProject(), scene, active, isUsable);
  useLive.setState({ applied: { scene, resolved } });
  transition(resolved);
  preloadVariants();
}

function preload(assetIds: Id[]): void {
  const command = { type: "preload", assetIds: [...new Set(assetIds)].filter(isUsable) } as const;
  if (command.assetIds.length > 0) api.sendToDisplay(command);
}

function preloadVariants(): void {
  const scene = useLive.getState().applied?.scene;
  if (!scene) return;
  const refs = [scene.image.default, ...scene.image.variants.map((v) => v.content)];
  preload(refs.flatMap((ref) => (ref ? [ref.assetId] : [])));
  preloadEffects();
}

let hoverTimer: ReturnType<typeof setTimeout> | undefined;

/** Waits briefly, so sweeping the pointer across many thumbnails does not decode them all. */
export function preloadScene(scene: Scene): void {
  clearTimeout(hoverTimer);
  const { default: image } = scene.image;
  if (image) hoverTimer = setTimeout(() => preload([image.assetId]), HOVER_MS);
}

/** Pinned effects first, then as much of the board as fits. */
function preloadEffects(): void {
  const project = getProject();
  const usable = (list: Effect[]) => list.map((e) => e.assetId).filter(isUsable);
  void effects
    .preload(usable(pinnedEffects(project, useLive.getState().applied?.scene.id)))
    .then(() => effects.preload(usable(project.effects), true));
}

export function pinnedEffects(project: Project, sceneId: Id | undefined): Effect[] {
  const scene = project.scenes.find((s) => s.id === sceneId);
  return (scene?.pinnedEffectIds ?? []).flatMap((id) => project.effects.find((e) => e.id === id) ?? []);
}

const currentLiveScene = (project: Project, applied: LiveStoreState["applied"]) =>
  applied && project.scenes.find((s) => s.id === applied.scene.id);

export function goLive(sceneId: Id): void {
  const scene = getProject().scenes.find((s) => s.id === sceneId);
  if (scene) apply(scene);
}

export function updateLive(): void {
  const { applied } = useLive.getState();
  if (applied) apply(currentLiveScene(getProject(), applied) ?? applied.scene);
}

export function setParameter(parameterId: Id, valueId: Id): void {
  const { active } = useLive.getState();
  if (active[parameterId] === valueId) return;
  useLive.setState({ active: { ...active, [parameterId]: valueId } });
  updateLive();
}

/** The parts of a scene that players notice. Renaming or moving a scene needs no update. */
const playerContent = ({ image, ambience: loops, music: tracks, fit, imageFadeMs, audioFadeMs }: Scene) =>
  JSON.stringify([image, loops, tracks, fit, imageFadeMs, audioFadeMs]);

const outcome = ({ image, ambience: loop, filter }: ResolvedScene) => JSON.stringify([image, loop, filter]);

export function hasUnappliedChanges(
  project: Project,
  { applied, active }: Pick<LiveStoreState, "applied" | "active">,
): boolean {
  const scene = currentLiveScene(project, applied);
  if (!applied || !scene) return false;
  return (
    (scene !== applied.scene && playerContent(scene) !== playerContent(applied.scene)) ||
    // Also covers edits to parameters, such as reordering them.
    outcome(resolveScene(project, scene, active, isUsable)) !== outcome(applied.resolved)
  );
}

export function toggleBlackout(): void {
  setBlackout(!useLive.getState().blackout, getProject().settings.imageFadeMs);
}

function setBlackout(on: boolean, fadeMs: number): void {
  useLive.setState({ blackout: on });
  const command = { type: "blackout", on, fadeMs } as const;
  preview.handle(command);
  api.sendToDisplay(command);
}

export function toggleStopAudio(): void {
  setAudioStopped(!useLive.getState().audioStopped, getProject().settings.audioFadeMs);
}

function setAudioStopped(stopped: boolean, fadeMs: number): void {
  useLive.setState({ audioStopped: stopped });
  engine.setStopped(stopped, fadeMs);
  music.setStopped(stopped, fadeMs);
  ambience.setStopped(stopped, fadeMs);
  if (stopped) effects.stopAll(fadeMs);
}

export function triggerEffect(effect: Effect): void {
  if (useLive.getState().audioStopped) {
    toast("All audio is stopped. Turn off Stop audio to play effects.");
  } else if (isUsable(effect.assetId)) {
    effects.trigger(effect);
  } else {
    toast(`"${effect.name}" is missing or damaged.`, "error");
  }
}

export const stopEffects = () => effects.stopAll();

export const liveState = (): LiveState => {
  const { applied, active, blackout } = useLive.getState();
  return { sceneId: applied?.scene.id ?? null, activeValues: active, blackout };
};

/** Starts over for a newly loaded project: black, silent, default parameters (section 1.2). */
export function resetLive(recovered: LiveState | null = null): void {
  if (pending) clearTimeout(pending.timer);
  pending = null;
  music.reset();
  ambience.reset();
  effects.reset();
  for (const command of [
    { type: "prepare", seq: ++seq, image: null },
    { type: "start", seq, fadeMs: 0 },
    { type: "clearCache" },
  ] as const) {
    preview.handle(command);
    api.sendToDisplay(command);
  }
  shownImage = null;
  const { parameters } = getProject();
  useLive.setState({
    active: recovered ? normaliseValues(parameters, recovered.activeValues) : defaultValues(parameters),
    applied: null,
    effectsPlaying: 0,
  });
  setBlackout(recovered?.blackout ?? false, 0);
  // After a crash the picture returns at once, but sound waits for the GM (SV-4).
  setAudioStopped(!!recovered?.sceneId, 0);
  if (recovered?.sceneId) goLive(recovered.sceneId);
  else preloadEffects();
}

export function startLiveServices(): void {
  setInterval(() => music.tick(), MUSIC_TICK_MS);
  const syncParameters = (parameters: Parameter[]) =>
    useLive.setState(({ active }) => ({ active: normaliseValues(parameters, active) }));
  useProject.subscribe((state, previous) => {
    if (state.project.parameters !== previous.project.parameters) syncParameters(state.project.parameters);
    if (state.project.tracks !== previous.project.tracks || state.issues !== previous.issues) {
      music.libraryChanged();
    }
    if (state.project.effects !== previous.project.effects) preloadEffects();
  });
  useUi.subscribe((state, previous) => {
    if (state.volumes !== previous.volumes) engine.setVolumes(state.volumes);
  });
}
