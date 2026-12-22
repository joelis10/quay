import { useEffect } from "react";
import { callCommand } from "../timesheet/commands";
import { useTrayPlatform } from "../tray/useTrayPlatform";

/** Cmd+Q on macOS, Ctrl+Q elsewhere, at the root of the main window so it
 * works on every screen including ConnectScreen. */
export function QuitShortcut() {
  const platform = useTrayPlatform();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modifier = platform === "macos" ? event.metaKey : event.ctrlKey;
      if (
        modifier &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "q"
      ) {
        event.preventDefault();
        void callCommand("quitApp");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [platform]);
  return null;
}
