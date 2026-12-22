import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { Avatar } from "./Avatar";

describe("Avatar", () => {
  it("shows initials, then the photo once it loads", () => {
    const { container } = render(<Avatar label="PN" url="https://avatars.example/pn.png" />);
    const span = container.querySelector(".av");
    expect(span?.textContent).toBe("PN");
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://avatars.example/pn.png");
    expect(img?.className).toBe("");
    fireEvent.load(img as HTMLImageElement);
    expect(img?.className).toBe("on");
  });

  it("keeps the initials when the photo fails", () => {
    const { container } = render(<Avatar label="PN" url="https://avatars.example/missing.png" />);
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".av")?.textContent).toBe("PN");
  });

  it("only loads https addresses", () => {
    const { container } = render(<Avatar label="PN" url="http://avatars.example/pn.png" />);
    expect(container.querySelector("img")).toBeNull();
  });

  it("is hidden from assistive tech unless it is the only name", () => {
    const { container, rerender } = render(<Avatar label="PN" title="Priya Nair" />);
    expect(container.querySelector(".av")?.getAttribute("aria-hidden")).toBe("true");
    rerender(<Avatar label="PN" title="Priya Nair" named />);
    expect(container.querySelector(".av")?.getAttribute("aria-label")).toBe("Priya Nair");
    expect(container.querySelector(".av")?.getAttribute("role")).toBe("img");
  });
});
