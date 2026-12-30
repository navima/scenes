import { FORMAT_VERSION, projectSchema, repairProject, type Project } from "../../shared/model.ts";

/** An error whose message is meant to be shown to the user. */
export class UserError extends Error {}

export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

type Migration = (manifest: Record<string, unknown>) => Record<string, unknown>;

/** Keyed by the version being upgraded from. Each entry produces the next version. */
const migrations: Record<number, Migration> = {
  // Version 2 removed ambience loops and renamed scene music to audio. Anything malformed is left
  // for the schema to reject.
  1: (manifest) => ({
    ...manifest,
    scenes: Array.isArray(manifest.scenes)
      ? manifest.scenes.map((scene: unknown) => {
          if (typeof scene !== "object" || scene === null) return scene;
          const upgraded: Record<string, unknown> = { ...scene, audio: (scene as { music?: unknown }).music };
          delete upgraded.ambience;
          delete upgraded.music;
          return upgraded;
        })
      : manifest.scenes,
  }),
};

export function upgradeManifest(
  raw: unknown,
  steps: Record<number, Migration> = migrations,
  target: number = FORMAT_VERSION,
): { manifest: Record<string, unknown>; upgraded: boolean } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new UserError("This file does not contain a valid Scenes project.");
  }
  let manifest = raw as Record<string, unknown>;
  let version = manifest.formatVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new UserError("This file does not contain a valid Scenes project.");
  }
  if (version > target) {
    throw new UserError(
      "This project was saved by a newer version of Scenes. Update the app to open it. The file has not been changed.",
    );
  }
  const upgraded = version < target;
  while (version < target) {
    const step = steps[version];
    if (!step) throw new UserError(`Projects in format version ${version} are no longer supported.`);
    manifest = { ...step(manifest), formatVersion: version + 1 };
    version++;
  }
  return { manifest, upgraded };
}

export function parseManifest(json: string): { project: Project; upgraded: boolean } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new UserError("The project data in this file is damaged and cannot be read.");
  }
  const { manifest, upgraded } = upgradeManifest(raw);
  const parsed = projectSchema.safeParse(manifest);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue ? ` (${issue.path.join(".") || "root"}: ${issue.message})` : "";
    throw new UserError(`The project data in this file is not valid${where}.`);
  }
  return { project: repairProject(parsed.data), upgraded };
}
