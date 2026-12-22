import { useCallback, useEffect, useRef, useState } from "react";
import {
  commands,
  events,
  type NotificationCounts,
  type NotificationPermission,
  type NotificationRecord,
  type NotificationSettings,
} from "../bindings";
import { errorText } from "../data/hooks";

function asMessage(error: unknown): string {
  if (error && typeof error === "object" && "kind" in error) {
    return errorText(error as Parameters<typeof errorText>[0]);
  }
  return error instanceof Error ? error.message : "Something went wrong";
}

export function useNotificationSettings() {
  const [settings, setSettings] = useState<NotificationSettings | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    let unlisten: (() => void) | undefined;
    commands
      .notificationSettings()
      .then((result) => {
        if (!alive.current) return;
        if (result.status === "ok") setSettings(result.data);
        else setError(errorText(result.error));
      })
      .catch((e: unknown) => {
        if (alive.current) setError(asMessage(e));
      });
    events.notificationSettingsChanged
      .listen((event) => {
        if (alive.current) {
          setSettings(event.payload.settings);
          setError(null);
        }
      })
      .then((un) => {
        if (alive.current) unlisten = un;
        else un();
      })
      .catch(() => {});
    return () => {
      alive.current = false;
      unlisten?.();
    };
  }, []);

  const save = useCallback(async (next: NotificationSettings) => {
    setError(null);
    const result = await commands.saveNotificationSettings(next).catch((e: unknown) => ({
      status: "error" as const,
      error: { kind: "network" as const, message: e instanceof Error ? e.message : "" },
    }));
    if (!alive.current) return { ok: false, error: "closed" };
    if (result.status === "ok") {
      setSettings(result.data);
      return { ok: true };
    }
    const message = errorText(result.error);
    setError(message);
    return { ok: false, error: message };
  }, []);

  return { settings, error, save, setError };
}

export function useNotificationCounts() {
  const [counts, setCounts] = useState<NotificationCounts>({ unread: 0, mutedToday: 0 });
  const alive = useRef(true);

  const reload = useCallback(() => {
    commands
      .notificationCounts()
      .then((result) => {
        if (alive.current && result.status === "ok") setCounts(result.data);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    alive.current = true;
    reload();
    let unlisten: (() => void) | undefined;
    events.notificationsChanged
      .listen((event) => {
        if (alive.current) {
          setCounts({ unread: event.payload.unread, mutedToday: event.payload.mutedToday });
        }
      })
      .then((un) => {
        if (alive.current) unlisten = un;
        else un();
      })
      .catch(() => {});
    return () => {
      alive.current = false;
      unlisten?.();
    };
  }, [reload]);

  return { counts, reload };
}

export function useNotificationFeed(open: boolean) {
  const [items, setItems] = useState<NotificationRecord[] | undefined>(undefined);
  const alive = useRef(true);
  const request = useRef(0);

  const reload = useCallback(() => {
    const gen = ++request.current;
    commands
      .listNotifications(100)
      .then((result) => {
        if (!alive.current || gen !== request.current) return;
        if (result.status === "ok") setItems(result.data);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const gen = ++request.current;
    commands
      .listNotifications(100)
      .then((result) => {
        if (!alive.current || gen !== request.current) return;
        if (result.status === "ok") setItems(result.data);
      })
      .catch(() => {});
    let unlisten: (() => void) | undefined;
    events.notificationsChanged
      .listen(() => {
        if (alive.current) reload();
      })
      .then((un) => {
        if (alive.current) unlisten = un;
        else un();
      })
      .catch(() => {});
    return () => {
      unlisten?.();
    };
  }, [open, reload]);

  return { items, reload };
}

export function useNotificationPermission() {
  const [permission, setPermission] = useState<NotificationPermission | undefined>(undefined);
  const alive = useRef(true);

  const refresh = useCallback(async (request: boolean) => {
    const result = await commands.notificationPermission(request).catch(() => null);
    if (!alive.current || !result) return undefined;
    if (result.status === "ok") {
      setPermission(result.data);
      return result.data;
    }
    return undefined;
  }, []);

  useEffect(() => {
    alive.current = true;
    commands
      .notificationPermission(false)
      .then((result) => {
        if (alive.current && result.status === "ok") setPermission(result.data);
      })
      .catch(() => {});
    return () => {
      alive.current = false;
    };
  }, []);

  return { permission, setPermission, refresh };
}
