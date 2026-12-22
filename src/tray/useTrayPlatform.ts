import { useEffect, useState } from "react";
import type { Platform } from "../bindings";
import { callCommand } from "../timesheet/commands";

/** Platform for tray labels and shortcut hints, safe before appInfo resolves. */
export function useTrayPlatform(): Platform {
  const [platform, setPlatform] = useState<Platform>("macos");
  useEffect(() => {
    let live = true;
    void callCommand<{ platform: Platform }>("appInfo").then((result) => {
      if (live && result?.status === "ok" && result.data?.platform) {
        setPlatform(result.data.platform);
      }
    });
    return () => {
      live = false;
    };
  }, []);
  return platform;
}
