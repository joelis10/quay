import { useEffect, useState } from "react";
import { commands, type Platform } from "../bindings";

let known: Platform | null = null;
let pending: Promise<Platform> | null = null;

function loadPlatform(): Promise<Platform> {
  pending ??= commands
    .appInfo()
    .then((result) => (result.status === "ok" ? result.data.platform : "macos"))
    .catch((): Platform => "macos");
  return pending;
}

/** The platform the app runs on, fetched once and shared. macOS until known. */
export function usePlatform(): Platform {
  const [platform, setPlatform] = useState<Platform>(known ?? "macos");
  useEffect(() => {
    if (known || typeof commands.appInfo !== "function") return;
    let live = true;
    void loadPlatform().then((value) => {
      known = value;
      if (live) setPlatform(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return platform;
}
