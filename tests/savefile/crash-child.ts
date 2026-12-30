import { ProjectSession } from "../../src/main/session.ts";
import type { SaveStep } from "../../src/main/savefile/write.ts";

// Run by savefile.test.ts in its own process, which dies abruptly at the requested step.
const [workRoot, file, step, mode] = process.argv.slice(2) as [string, string, SaveStep, "append" | "rewrite"];
const { session, project } = await ProjectSession.open(workRoot, file);
const live = { sceneId: null, activeValues: {}, blackout: false };
await session.autosave({ ...project, name: "Edited" }, live, true);
await session.save({ ...project, name: "Edited" }, file, () => {}, {
  rewrite: mode === "rewrite",
  onStep: (at) => {
    if (at === step) process.kill(process.pid, "SIGKILL");
  },
});
process.exit(3);
