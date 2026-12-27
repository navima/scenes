import { containRect, coverRect } from "../../shared/geometry.ts";
import type { StageCommand, StageImage, StageReply } from "../../shared/ipc.ts";
import type { Id } from "../../shared/model.ts";

const MAX_LAYERS = 3;
const MAX_CACHED_IMAGES = 12;
const MAX_CACHED_PIXELS = 160_000_000;

interface Layer {
  key: string;
  element: HTMLElement;
  layout: () => void;
}

interface Request {
  seq: number;
  layer: Layer | null;
  fadeMs: number | null;
}

interface StageOptions {
  resolveUrl: (assetId: Id) => Promise<string>;
  onReply: (reply: StageReply) => void;
}

const keyOf = (image: StageImage | null) =>
  image ? `${image.assetId}|${image.fit}|${image.focal.x}|${image.focal.y}` : "black";

/**
 * Crossfades images by fading each new opaque layer in above the previous one (section 5.3).
 * Used by the display window and by the preview in the control window.
 */
export class Stage {
  private readonly root: HTMLElement;
  private readonly options: StageOptions;
  private readonly blackout = document.createElement("div");
  private readonly cache = new Map<Id, HTMLImageElement>();
  private layers: Layer[] = [];
  private request: Request | null = null;
  private waiting: { layer: Layer; fadeMs: number } | null = null;

  constructor(root: HTMLElement, options: StageOptions) {
    this.root = root;
    this.options = options;
    root.classList.add("stage");
    this.blackout.className = "stage-blackout";
    root.append(this.blackout);
    new ResizeObserver(() => {
      for (const layer of this.layers) layer.layout();
    }).observe(root);
  }

  handle(command: StageCommand): void {
    switch (command.type) {
      case "prepare":
        void this.prepare(command.seq, command.image);
        break;
      case "start":
        this.start(command.seq, command.fadeMs);
        break;
      case "blackout":
        this.blackout.style.transition = command.fadeMs > 0 ? `opacity ${command.fadeMs}ms ease-in-out` : "none";
        this.blackout.style.opacity = command.on ? "1" : "0";
        break;
      case "preload":
        void this.preload(command.assetIds);
        break;
      case "clearCache":
        this.cache.clear();
        break;
    }
  }

  private async prepare(seq: number, image: StageImage | null): Promise<void> {
    const request: Request = { seq, layer: null, fadeMs: null };
    this.request = request;
    let content: HTMLImageElement | null = null;
    let ok = true;
    if (image) {
      try {
        content = await this.load(image.assetId);
      } catch {
        ok = false;
      }
    }
    if (this.request !== request) return;
    request.layer = this.createLayer(keyOf(image), content, image);
    this.options.onReply({ type: "ready", seq, ok });
    if (request.fadeMs !== null) this.commit(request.layer, request.fadeMs);
  }

  private start(seq: number, fadeMs: number): void {
    if (this.request?.seq !== seq) return;
    this.request.fadeMs = fadeMs;
    if (this.request.layer) this.commit(this.request.layer, fadeMs);
  }

  private commit(layer: Layer, fadeMs: number): void {
    this.request = null;
    this.waiting = null;
    if (this.layers.at(-1)?.key === layer.key) return;
    if (fadeMs > 0 && this.layers.length >= MAX_LAYERS) this.waiting = { layer, fadeMs };
    else this.show(layer, fadeMs);
  }

  private show(layer: Layer, fadeMs: number): void {
    this.layers.push(layer);
    this.root.insertBefore(layer.element, this.blackout);
    layer.layout();
    if (fadeMs <= 0) {
      this.settle(layer);
      return;
    }
    // The resting style is opaque, so a dropped animation can only end early, never leave a gap.
    const animation = layer.element.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: fadeMs,
      easing: "ease-in-out",
    });
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      this.settle(layer);
    };
    const fallback = setTimeout(finish, fadeMs + 500);
    animation.finished.then(finish, finish);
  }

  /** Removes everything under a layer that is now opaque, then shows the latest waiting request. */
  private settle(layer: Layer): void {
    const index = this.layers.indexOf(layer);
    if (index < 0) return;
    for (const covered of this.layers.splice(0, index)) covered.element.remove();
    const next = this.waiting;
    if (next && this.layers.length < MAX_LAYERS) {
      this.waiting = null;
      this.show(next.layer, next.fadeMs);
    }
  }

  private createLayer(key: string, content: HTMLImageElement | null, image: StageImage | null): Layer {
    const element = document.createElement("div");
    element.className = "stage-layer";
    if (!content || !image) return { key, element, layout: () => {} };
    element.dataset.assetId = image.assetId;
    if (image.fit === "contain-blur") element.append(blurredBackground(content));
    element.append(content);
    const natural = { width: content.naturalWidth, height: content.naturalHeight };
    const layout = () => {
      const container = { width: this.root.clientWidth, height: this.root.clientHeight };
      const rect =
        image.fit === "cover" ? coverRect(container, natural, image.focal) : containRect(container, natural);
      for (const side of ["left", "top", "width", "height"] as const) content.style[side] = `${rect[side]}px`;
    };
    return { key, element, layout };
  }

  /** Resolves to a fresh, fully decoded element. The cached one keeps the decoded data alive. */
  private async load(assetId: Id): Promise<HTMLImageElement> {
    let cached = this.cache.get(assetId);
    if (!cached) {
      cached = new Image();
      cached.src = await this.options.resolveUrl(assetId);
      await cached.decode();
    }
    this.remember(assetId, cached);
    const copy = cached.cloneNode() as HTMLImageElement;
    await copy.decode();
    return copy;
  }

  private remember(assetId: Id, image: HTMLImageElement): void {
    this.cache.delete(assetId);
    this.cache.set(assetId, image);
    const pixels = () => [...this.cache.values()].reduce((sum, i) => sum + i.naturalWidth * i.naturalHeight, 0);
    while (this.cache.size > 1 && (this.cache.size > MAX_CACHED_IMAGES || pixels() > MAX_CACHED_PIXELS)) {
      this.cache.delete(this.cache.keys().next().value!);
    }
  }

  private async preload(assetIds: Id[]): Promise<void> {
    for (const id of assetIds.slice(0, MAX_CACHED_IMAGES - 2)) {
      if (!this.cache.has(id)) await this.load(id).catch(() => undefined);
    }
  }
}

/** Blurring a tiny copy once is far cheaper than a live CSS filter during a crossfade. */
function blurredBackground(image: HTMLImageElement): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 90;
  const context = canvas.getContext("2d")!;
  context.filter = "blur(6px) brightness(0.6)";
  const natural = { width: image.naturalWidth, height: image.naturalHeight };
  // Drawn larger than the canvas, so the blur does not fade out at the edges.
  const rect = coverRect({ width: 184, height: 114 }, natural, { x: 0.5, y: 0.5 });
  context.drawImage(image, rect.left - 12, rect.top - 12, rect.width, rect.height);
  return canvas;
}
