import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceLogo } from "./SpaceLogo";
import { resetSpaceLogosForTests } from "./spaceLogos";

const mocks = vi.hoisted(() => ({
  spaceLogos: vi.fn(),
  listenCache: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: { spaceLogos: mocks.spaceLogos },
  events: { cacheChanged: { listen: mocks.listenCache } },
}));

type CacheListener = (event: { payload: { spaces: boolean } }) => void;

beforeEach(() => {
  resetSpaceLogosForTests();
  vi.clearAllMocks();
  mocks.listenCache.mockResolvedValue(() => {});
});

afterEach(() => {
  resetSpaceLogosForTests();
  vi.useRealTimers();
});

describe("SpaceLogo", () => {
  it("shares one fetch across tiles, fades the logo over the letter and keeps a fallback", async () => {
    const unlisten = vi.fn();
    mocks.listenCache.mockImplementation(() => Promise.resolve(unlisten));
    const dataUrl = "data:image/svg+xml;base64,PHN2Zy8+";
    mocks.spaceLogos.mockResolvedValue({ status: "ok", data: [{ key: "HAL", dataUrl }] });

    const { container, unmount } = render(
      <>
        <SpaceLogo className="sl-logo" spaceKey="HAL" fallback="H" />
        <SpaceLogo className="logo" spaceKey="HAL" fallback="H" />
        <SpaceLogo className="sp-logo" spaceKey="INT" fallback="I" />
      </>,
    );
    await waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(2));
    expect(mocks.spaceLogos).toHaveBeenCalledTimes(1);
    expect(mocks.listenCache).toHaveBeenCalledTimes(1);

    const hal = container.querySelector(".sl-logo");
    expect(hal?.textContent).toBe("H");
    expect(hal?.classList.contains("space-logo")).toBe(true);
    const img = hal?.querySelector("img");
    expect(img?.getAttribute("src")).toBe(dataUrl);
    expect(img?.getAttribute("alt")).toBe("");
    expect(img?.className).toBe("");
    fireEvent.load(img as HTMLImageElement);
    expect(img?.className).toBe("on");

    expect(container.querySelector(".sp-logo img")).toBeNull();
    expect(container.querySelector(".sp-logo")?.textContent).toBe("I");

    unmount();
    await waitFor(() => expect(unlisten).toHaveBeenCalledTimes(1));
  });

  it("reloads the shared cache after a Spaces CacheChanged event", async () => {
    let listener: CacheListener | null = null;
    mocks.listenCache.mockImplementation((callback: CacheListener) => {
      listener = callback;
      return Promise.resolve(() => {});
    });
    mocks.spaceLogos
      .mockResolvedValueOnce({
        status: "ok",
        data: [{ key: "HAL", dataUrl: "data:image/png;base64,YQ==" }],
      })
      .mockResolvedValueOnce({
        status: "ok",
        data: [{ key: "HAL", dataUrl: "data:image/png;base64,Yg==" }],
      });

    const { container } = render(<SpaceLogo className="sl-logo" spaceKey="HAL" fallback="H" />);
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,YQ==");

    act(() => listener?.({ payload: { spaces: false } }));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(mocks.spaceLogos).toHaveBeenCalledTimes(1);

    act(() => listener?.({ payload: { spaces: true } }));
    await waitFor(
      () =>
        expect(container.querySelector("img")?.getAttribute("src")).toBe(
          "data:image/png;base64,Yg==",
        ),
      { timeout: 1500 },
    );
    expect(mocks.spaceLogos).toHaveBeenCalledTimes(2);
  });

  it("drops a pending reload timer on unmount and keeps the letter when the image fails", async () => {
    vi.useFakeTimers();
    let listener: CacheListener | null = null;
    const unlisten = vi.fn();
    mocks.listenCache.mockImplementation((callback: CacheListener) => {
      listener = callback;
      return Promise.resolve(unlisten);
    });
    mocks.spaceLogos.mockResolvedValue({
      status: "ok",
      data: [{ key: "HAL", dataUrl: "data:image/png;base64,YQ==" }],
    });

    const { container, unmount } = render(
      <SpaceLogo className="logo" spaceKey="HAL" fallback="H" />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    fireEvent.error(img as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".logo")?.textContent).toBe("H");

    act(() => listener?.({ payload: { spaces: true } }));
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(mocks.spaceLogos).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
