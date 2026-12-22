import type { LocalImageInfo } from "./convert";

/** Jira's limits for one reply, as the backend enforces them. */
export const MAX_IMAGE_COUNT = 10;
export const MAX_IMAGE_TOTAL_BYTES = 40 * 1024 * 1024;
export const TOO_MANY_IMAGES_MESSAGE = "Up to 10 images per reply";
export const IMAGES_TOO_LARGE_MESSAGE = "Those images are too large to send together";

/** "Up to 10 images per reply. 2 images weren't added." */
export function leftOutMessage(reason: string, leftOut: number): string {
  if (leftOut <= 0) return reason;
  return `${reason}. ${leftOut} ${leftOut === 1 ? "image wasn't" : "images weren't"} added.`;
}

/**
 * Why a draft's images can't be sent, or null when they can. A copied image
 * shares its key with the original and is uploaded once, so it counts once.
 */
export function imageLimitProblem(images: readonly LocalImageInfo[]): string | null {
  const seen = new Set<string>();
  let count = 0;
  let bytes = 0;
  for (const image of images) {
    if (seen.has(image.key)) continue;
    seen.add(image.key);
    count += 1;
    bytes += image.size;
  }
  if (count > MAX_IMAGE_COUNT) {
    const extra = count - MAX_IMAGE_COUNT;
    return `${TOO_MANY_IMAGES_MESSAGE}. Remove ${extra} to send.`;
  }
  if (bytes > MAX_IMAGE_TOTAL_BYTES) return `${IMAGES_TOO_LARGE_MESSAGE}. Remove some to send.`;
  return null;
}
