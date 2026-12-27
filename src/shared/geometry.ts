export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Size {
  left: number;
  top: number;
}

/**
 * Fills the container and puts the focal point as close to its centre as possible without
 * exposing an edge. CSS `object-position` percentages cannot express this.
 */
export function coverRect(container: Size, image: Size, focal: { x: number; y: number }): Rect {
  const scale = Math.max(container.width / image.width, container.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  const offset = (available: number, size: number, point: number) =>
    Math.min(0, Math.max(available - size, available / 2 - point * size));
  return {
    left: offset(container.width, width, focal.x),
    top: offset(container.height, height, focal.y),
    width,
    height,
  };
}

export function containRect(container: Size, image: Size): Rect {
  const scale = Math.min(container.width / image.width, container.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  return { left: (container.width - width) / 2, top: (container.height - height) / 2, width, height };
}
