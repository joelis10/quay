import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { EmojiPicker } from "./EmojiPicker";
import type { EmojiCatalogEntry } from "./emojiCatalog";

describe("EmojiPicker", () => {
  it("shows categories, recent emoji and applies the default skin tone", async () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    render(
      <EmojiPicker
        recentIds={["1f44d"]}
        skinTone={1}
        onPick={onPick}
        onClose={onClose}
      />,
    );
    const search = await screen.findByRole("searchbox", { name: "Search emoji" }, { timeout: 4000 });
    expect(document.activeElement).toBe(search);
    await waitFor(() => expect(screen.getByRole("group", { name: "Recent" })).toBeTruthy(), {
      timeout: 4000,
    });
    const recent = screen.getByRole("group", { name: "Recent" });
    const recentButton = within(recent).getByRole("button", { name: /:thumbsup_tone1: thumbs up/ });
    expect(recentButton.textContent).toBe("👍🏻");
    expect(screen.getByRole("group", { name: "Smileys & emotion" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Components" })).toBeNull();

    const cards = screen.getByRole("group", { name: "People & body" });
    expect(within(cards).getByRole("button", { name: /:thumbsup_tone1: thumbs up/ })).toBeTruthy();
    const excluded = new Set(["🏻", "🏼", "🏽", "🏾", "🏿", "🦰", "🦱", "🦳", "🦲"]);
    for (const button of within(cards).getAllByRole("button")) {
      expect(excluded.has(button.textContent ?? "")).toBe(false);
    }

    fireEvent.click(recentButton);
    expect(onPick).toHaveBeenCalledTimes(1);
    const entry = onPick.mock.calls[0]?.[0] as EmojiCatalogEntry;
    expect(entry.id).toBe("1f44d");
  });

  it("searches emoji and never offers component modifiers", async () => {
    const onPick = vi.fn();
    render(<EmojiPicker recentIds={[]} skinTone={0} onPick={onPick} onClose={vi.fn()} />);
    const search = await screen.findByRole("searchbox", { name: "Search emoji" }, { timeout: 4000 });
    await waitFor(() => expect(screen.getByRole("group", { name: "Smileys & emotion" })).toBeTruthy(), {
      timeout: 4000,
    });
    fireEvent.change(search, { target: { value: "party" } });
    const results = await screen.findByRole("group", { name: "Results" });
    const button = within(results).getByRole("button", { name: /:tada: party popper/ });
    expect(button.textContent).toBe("🎉");
    fireEvent.click(button);
    expect(onPick.mock.calls[0]?.[0]).toMatchObject({ id: "1f389" });

    fireEvent.change(search, { target: { value: "light skin tone" } });
    expect(await screen.findByText("No emoji found")).toBeTruthy();
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("closes on Escape and on a click outside", async () => {
    const onClose = vi.fn();
    const { container } = render(
      <EmojiPicker recentIds={[]} skinTone={0} onPick={vi.fn()} onClose={onClose} />,
    );
    await screen.findByRole("searchbox", { name: "Search emoji" }, { timeout: 4000 });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
