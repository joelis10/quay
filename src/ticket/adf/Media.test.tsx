import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Adf } from "./Adf";
import { AdfContext, type AdfAttachment, type AdfEnv } from "./context";
import { formatBytes, matchAttachment } from "./Media";

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  convertFileSrc: vi.fn((path: string, protocol: string) => `${protocol}://localhost/${path}`),
}));

vi.mock("../../bindings", () => ({
  commands: { openExternal: mocks.openExternal },
}));

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: mocks.convertFileSrc,
}));

const SITE = "https://example.atlassian.net";

const IMAGE: AdfAttachment = {
  id: "91001",
  filename: "depot-scan.png",
  mimeType: "image/png",
  size: 184 * 1024,
  created: 1_000_000,
};

const PDF: AdfAttachment = {
  id: "92002",
  filename: "invoice-footer.pdf",
  mimeType: "application/pdf",
  size: 86 * 1024,
  created: 1_000_000,
};

function doc(content: unknown[]): string {
  return JSON.stringify({ type: "doc", version: 1, content });
}

function renderDoc(
  content: unknown[],
  attachments: AdfAttachment[] = [],
  options: { at?: number; siteOrigin?: string; pending?: boolean } = {},
) {
  const env: AdfEnv = {
    attachments,
    siteOrigin: options.siteOrigin ?? SITE,
    attachmentsPending: options.pending,
  };
  const node = (at?: number) => (
    <AdfContext.Provider value={env}>
      <Adf json={doc(content)} at={at} />
    </AdfContext.Provider>
  );
  const result = render(node(options.at));
  return { ...result, rerenderAt: (at?: number) => result.rerender(node(at)) };
}

function mediaSingle(attrs: Record<string, unknown> = {}) {
  return [
    {
      type: "mediaSingle",
      attrs: { layout: "center" },
      content: [
        {
          type: "media",
          attrs: { id: "media-1", type: "file", fileName: "depot-scan.png", alt: "depot-scan.png", ...attrs },
        },
      ],
    },
  ];
}

beforeEach(() => {
  mocks.openExternal.mockReset();
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.convertFileSrc.mockClear();
});

describe("attachment matching", () => {
  it("matches exact names first, then case-insensitively", () => {
    const attachments: AdfAttachment[] = [
      { ...IMAGE, id: "1", filename: "Depot.png" },
      { ...IMAGE, id: "2", filename: "depot.png" },
    ];
    expect(matchAttachment(attachments, "depot.png")?.id).toBe("2");
    expect(matchAttachment(attachments, "DEPOT.PNG")?.id).toBe("1");
    expect(matchAttachment(attachments, "")).toBeUndefined();
    expect(matchAttachment(attachments, "other.png")).toBeUndefined();
  });

  it("picks the attachment created closest to the content time", () => {
    const attachments: AdfAttachment[] = [
      { ...IMAGE, id: "11", created: 1_000 },
      { ...IMAGE, id: "12", created: 5_000 },
      { ...IMAGE, id: "13", created: 9_000 },
    ];
    expect(matchAttachment(attachments, "depot-scan.png", 4_800)?.id).toBe("12");
    expect(matchAttachment(attachments, "depot-scan.png", 8_000)?.id).toBe("13");
    expect(matchAttachment(attachments, "depot-scan.png", 100)?.id).toBe("11");
  });

  it("uses the Adf time to pick between duplicate filenames", () => {
    const attachments: AdfAttachment[] = [
      { ...IMAGE, id: "91005", created: 1_000 },
      { ...IMAGE, id: "91006", created: 9_000 },
    ];
    const { container, rerenderAt } = renderDoc(mediaSingle(), attachments, { at: 1_100 });
    expect(container.querySelector("img")?.getAttribute("src")).toContain("attachment/91005");
    rerenderAt(8_900);
    expect(container.querySelector("img")?.getAttribute("src")).toContain("attachment/91006");
  });
});

describe("media rendering", () => {
  it("renders matched raster images inline with reserved sizing", () => {
    const { container } = renderDoc(
      [
        {
          type: "mediaSingle",
          attrs: { layout: "center", width: 50 },
          content: [
            {
              type: "media",
              attrs: {
                id: "media-1",
                type: "file",
                fileName: "depot-scan.png",
                width: 720,
                height: 420,
              },
            },
          ],
        },
      ],
      [IMAGE],
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("alt")).toBe("depot-scan.png");
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("src")).toBe("quay-media://localhost/attachment/91001");
    const trigger = container.querySelector<HTMLButtonElement>(".adf-img-trigger");
    expect(trigger?.style.width).toBe("50%");
    expect(trigger?.style.maxWidth).toBe("min(720px, 100%)");
    const frame = container.querySelector<HTMLElement>(".adf-img-frame");
    expect(frame?.style.aspectRatio).toBe("720 / 420");
    expect(frame?.classList.contains("loading")).toBe(true);
    expect(container.querySelector(".adf-img-placeholder.tk-o")).not.toBeNull();
    fireEvent.load(img as HTMLImageElement);
    expect(frame?.classList.contains("ready")).toBe(true);
    expect(container.querySelector(".adf-img-placeholder")).toBeNull();
  });

  it("uses the width attribute as a max-width when there is no mediaSingle percentage", () => {
    const { container } = renderDoc(mediaSingle({ width: 480, height: 300 }), [IMAGE]);
    const trigger = container.querySelector<HTMLButtonElement>(".adf-img-trigger");
    expect(trigger?.style.maxWidth).toBe("min(480px, 100%)");
    expect(container.querySelector("img")?.getAttribute("width")).toBeNull();
  });

  it("renders mediaGroup images as a wrapping thumbnail row", () => {
    const { container } = renderDoc(
      [
        {
          type: "mediaGroup",
          content: [
            { type: "media", attrs: { type: "file", fileName: "depot-scan.png", width: 480, height: 300 } },
            { type: "media", attrs: { type: "file", fileName: "depot-scan.png", width: 480, height: 300 } },
          ],
        },
      ],
      [IMAGE],
    );
    const row = container.querySelector(".adf-media-row");
    expect(row?.classList.contains("group")).toBe(true);
    expect(container.querySelectorAll("img")).toHaveLength(2);
    expect(container.querySelectorAll(".adf-img-trigger.thumb")).toHaveLength(2);
  });

  it("renders external https media directly and rejects other external URLs", () => {
    const { container } = renderDoc([
      {
        type: "mediaSingle",
        content: [
          {
            type: "media",
            attrs: { type: "external", url: "https://images.example.test/photo.png", alt: "Photo" },
          },
        ],
      },
      {
        type: "mediaSingle",
        content: [
          {
            type: "media",
            attrs: { type: "external", url: "http://insecure.example.test/photo.png", alt: "Old" },
          },
        ],
      },
    ]);
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://images.example.test/photo.png");
    expect(img?.getAttribute("alt")).toBe("Photo");
    const chips = container.querySelectorAll(".adf-attachment");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toContain("Old");
  });

  it("falls back to the file chip with a note when an image fails to load", () => {
    const { container } = renderDoc(mediaSingle(), [IMAGE]);
    const img = container.querySelector("img");
    fireEvent.error(img as HTMLImageElement);
    expect(container.querySelector("img")).toBeNull();
    const chip = container.querySelector(".adf-attachment");
    expect(chip?.tagName).toBe("BUTTON");
    expect(chip?.textContent).toContain("depot-scan.png");
    expect(chip?.textContent).toContain("184 KB");
    expect(chip?.textContent).toContain("Image unavailable");
    fireEvent.click(chip as HTMLButtonElement);
    expect(mocks.openExternal).toHaveBeenCalledWith(
      `${SITE}/rest/api/3/attachment/content/91001`,
    );
  });

  it("renders file chips for PDFs and opens the Jira attachment URL", () => {
    const { container } = renderDoc(
      [
        {
          type: "mediaSingle",
          content: [{ type: "media", attrs: { type: "file", fileName: "invoice-footer.pdf" } }],
        },
      ],
      [PDF],
    );
    const chip = container.querySelector<HTMLButtonElement>(".adf-attachment.adf-file");
    expect(chip?.tagName).toBe("BUTTON");
    expect(chip?.textContent).toContain("invoice-footer.pdf");
    expect(chip?.textContent).toContain("86 KB");
    expect(chip?.querySelector(".adf-file-icon")).not.toBeNull();
    fireEvent.click(chip as HTMLButtonElement);
    expect(mocks.openExternal).toHaveBeenCalledWith(
      `${SITE}/rest/api/3/attachment/content/92002`,
    );
  });

  it("renders unmatched media as a non-clickable chip with the name", () => {
    const { container } = renderDoc(
      [
        {
          type: "mediaSingle",
          content: [{ type: "media", attrs: { type: "file", fileName: "missing-photo.png" } }],
        },
      ],
      [IMAGE],
    );
    const chip = container.querySelector(".adf-attachment");
    expect(chip?.tagName).toBe("SPAN");
    expect(chip?.textContent).toContain("missing-photo.png");
    expect(container.querySelector("img")).toBeNull();
    fireEvent.click(chip as HTMLElement);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("holds an image's place while the ticket's attachments are still being fetched", () => {
    const pending = renderDoc(mediaSingle({ width: 720, height: 420 }), [], { pending: true });
    const frame = pending.container.querySelector(".adf-img-frame");
    expect(frame?.classList.contains("loading")).toBe(true);
    expect((frame as HTMLElement).style.aspectRatio).toBe("720 / 420");
    expect(pending.container.querySelector(".adf-attachment")).toBeNull();
    expect(pending.container.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: "Loading depot-scan.png" })).toBeTruthy();
    pending.unmount();

    // With no size in the content, the frame is a modest default, not zero wide.
    const unsized = renderDoc(mediaSingle({ width: undefined, height: undefined }), [], { pending: true });
    const trigger = unsized.container.querySelector<HTMLElement>(".adf-img-trigger");
    expect(trigger?.style.width).toBe("min(320px, 100%)");
    unsized.unmount();

    // Once attachments are known, an unmatched image is the file badge.
    const settled = renderDoc(mediaSingle(), [], { pending: false });
    expect(settled.container.querySelector(".adf-attachment")?.textContent).toContain("depot-scan.png");
  });

  it("opens a lightbox, shows the full image, and closes with Escape returning focus", () => {
    const { container } = renderDoc(mediaSingle({ width: 480, height: 300 }), [IMAGE]);
    const img = container.querySelector("img") as HTMLImageElement;
    fireEvent.load(img);
    const trigger = container.querySelector<HTMLButtonElement>(".adf-img-trigger");
    expect(trigger?.disabled).toBe(false);
    fireEvent.click(trigger as HTMLButtonElement);
    const dialog = screen.getByRole("dialog", { name: "depot-scan.png" });
    expect(dialog.querySelector(".adf-lightbox-img")?.getAttribute("src")).toContain(
      "attachment/91001",
    );
    expect(document.activeElement).toBe(dialog.querySelector(".adf-lightbox-close"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes the lightbox when the overlay is clicked", () => {
    const { container } = renderDoc(mediaSingle({ width: 480, height: 300 }), [IMAGE]);
    fireEvent.load(container.querySelector("img") as HTMLImageElement);
    const trigger = container.querySelector<HTMLButtonElement>(".adf-img-trigger");
    fireEvent.click(trigger as HTMLButtonElement);
    const dialog = screen.getByRole("dialog");
    fireEvent.click(dialog);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("formats sizes for file chips", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(86 * 1024)).toBe("86 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(25 * 1024 * 1024)).toBe("25 MB");
  });
});
