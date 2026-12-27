import { mediaUrl, type DisplayApi } from "../../shared/ipc.ts";
import { Stage } from "../stage/stage.ts";

declare const stageApi: DisplayApi;

const CURSOR_IDLE_MS = 2000;

const stage = new Stage(document.getElementById("stage")!, {
  resolveUrl: async (assetId) => mediaUrl(assetId),
  onReply: (reply) => stageApi.reply(reply),
});
stageApi.onCommand((command) => stage.handle(command));

let idleTimer: ReturnType<typeof setTimeout> | undefined;
let lastPointer = "";
function showCursor(event?: MouseEvent): void {
  // Chromium sends synthetic moves when content changes under a still pointer.
  const pointer = event ? `${event.screenX},${event.screenY}` : "";
  if (event && pointer === lastPointer) return;
  lastPointer = pointer;
  document.body.classList.remove("idle");
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add("idle"), CURSOR_IDLE_MS);
}
addEventListener("mousemove", showCursor);
showCursor();

addEventListener("dblclick", () => stageApi.toggleFullscreen());
for (const type of ["contextmenu", "dragover", "drop"]) {
  addEventListener(type, (event) => event.preventDefault());
}

stageApi.ready();
