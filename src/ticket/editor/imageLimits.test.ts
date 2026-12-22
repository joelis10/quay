import { describe, expect, it } from "vitest";
import type { LocalImageInfo } from "./convert";
import { imageLimitProblem, leftOutMessage } from "./imageLimits";

function image(key: string, size = 1000): LocalImageInfo {
  return { key, fileName: `${key}.png`, size, mime: "image/png", url: "", width: 1, height: 1 };
}

describe("image limits", () => {
  it("allows ten images and refuses more, counting a copied image once", () => {
    const ten = Array.from({ length: 10 }, (_, index) => image(`img-${index}`));
    expect(imageLimitProblem(ten)).toBeNull();
    expect(imageLimitProblem([...ten, image("img-0")])).toBeNull();
    expect(imageLimitProblem([...ten, image("img-10")])).toBe("Up to 10 images per reply. Remove 1 to send.");
  });

  it("refuses more than 40 MB in total", () => {
    const big = Array.from({ length: 4 }, (_, index) => image(`big-${index}`, 10 * 1024 * 1024));
    expect(imageLimitProblem(big)).toBeNull();
    expect(imageLimitProblem([...big, image("small", 1)])).toBe(
      "Those images are too large to send together. Remove some to send.",
    );
  });

  it("says how many images were left out", () => {
    expect(leftOutMessage("Up to 10 images per reply", 1)).toBe("Up to 10 images per reply. 1 image wasn't added.");
    expect(leftOutMessage("Up to 10 images per reply", 3)).toBe("Up to 10 images per reply. 3 images weren't added.");
    expect(leftOutMessage("Images only, up to 10 MB", 0)).toBe("Images only, up to 10 MB");
  });
});
