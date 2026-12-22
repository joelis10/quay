import { describe, expect, it } from "vitest";
import { parseStreamingSummary } from "./summaryParse";

const FULL =
  "What's happened:\n- Scanners stopped syncing.\n* Firmware ruled out.\n\nOpen actions:\n- Us: Confirm the fix\n- Client: Restart the scanners\n- Them: Send logs\n- Check the dashboard\n";

describe("parseStreamingSummary", () => {
  it("reads a finished summary like the backend does", () => {
    expect(parseStreamingSummary(FULL)).toEqual({
      happened: ["Scanners stopped syncing.", "Firmware ruled out."],
      actions: [
        { side: "us", text: "Confirm the fix" },
        { side: "client", text: "Restart the scanners" },
        { side: "client", text: "Send logs" },
        { side: "us", text: "Check the dashboard" },
      ],
    });
  });

  it("skips lines before the first heading unless they are bullets", () => {
    expect(parseStreamingSummary("Here is the summary\n- Early point\nWhat happened\n- Later\n")).toEqual({
      happened: ["Early point", "Later"],
      actions: [],
    });
  });

  it("never shows a heading or side prefix that is still arriving", () => {
    expect(parseStreamingSummary("What's hap")).toEqual({ happened: [], actions: [] });
    expect(parseStreamingSummary("What's happened:\n- One\nOpen act")).toEqual({
      happened: ["One"],
      actions: [],
    });
    expect(parseStreamingSummary("Open actions:\n- Cli")?.actions).toEqual([]);
    expect(parseStreamingSummary("Open actions:\n- Us")?.actions).toEqual([]);
    expect(parseStreamingSummary("Open actions:\n- Us: Conf")?.actions).toEqual([{ side: "us", text: "Conf" }]);
  });

  it("shows a line that is still arriving once it can't become a heading", () => {
    expect(parseStreamingSummary("What's happened:\n- Scanners sto")?.happened).toEqual(["Scanners sto"]);
  });

  it("leaves out None written as an action, even while it arrives", () => {
    expect(parseStreamingSummary("Open actions:\n- None\n- Us: none.\nNo open actions\n")?.actions).toEqual([]);
    expect(parseStreamingSummary("Open actions:\n- Non")?.actions).toEqual([]);
    expect(parseStreamingSummary("Open actions:\n- Us: Notify the client")?.actions).toEqual([
      { side: "us", text: "Notify the client" },
    ]);
  });

  it("waits for a JSON reply to finish", () => {
    expect(parseStreamingSummary('{"happened": ["a"')).toBeNull();
    expect(parseStreamingSummary("```json\n{")).toBeNull();
  });
});
