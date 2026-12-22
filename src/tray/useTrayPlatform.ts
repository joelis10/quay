import { useEffect, useState } from "react";
import type { Platform } from "../bindings";
import { callCommand } from "../timesheet/commands";

/** Platform once appInfo resolves, or null while it is still unknown. */
export function useKnownPlatform(): Platform | null {
  const [platform, setPlatform] = useState<Platform | null>(null);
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

/** Platform for tray labels and shortcut hints, safe before appInfo resolves. */
export function useTrayPlatform(): Platform {
  return useKnownPlatform() ?? "macos";
}
