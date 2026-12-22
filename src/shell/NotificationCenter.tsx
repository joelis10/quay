import { useCallback, useEffect, useRef, useState } from "react";
import { commands, type NotificationRecord, type SpaceSummary } from "../bindings";
import { assigneeInitials } from "../dashboard/TicketPanel";
import { useNotificationCounts, useNotificationFeed, useNotificationSettings } from "../notifications/hooks";
import { dndActive, dndUntil, formatNotificationTime } from "../notifications/model";
import { Avatar } from "../ui/Avatar";
import { spaceStyle } from "../ui/colour";
import { Spinner } from "../ui/Icon";
import { BellButton, DndButton } from "./HeaderTools";
import "../styles/notifications.css";

const FALLBACK_SPACE_COLOUR = "#6b7480";

function RecordText({
  record,
  spaces,
}: {
  record: NotificationRecord;
  spaces: SpaceSummary[];
}) {
  if (record.event === "summary") {
    return (
      <>
        <b>{record.actorName}</b> {record.body ?? record.text}
      </>
    );
  }
  const space = spaces.find((summary) => summary.space.key === record.spaceKey);
  const style = spaceStyle(space?.colour ?? FALLBACK_SPACE_COLOUR);
  return (
    <>
      <b>{record.actorName}</b> {record.text}
      {record.ticketKey ? (
        <>
          {" "}
          on <span className="key" style={style}>{record.ticketKey}</span>
          {record.ticketSummary ? <> {record.ticketSummary}</> : null}
        </>
      ) : record.ticketSummary ? (
        <> {record.ticketSummary}</>
      ) : null}
    </>
  );
}

export function NotificationTools({
  spaces,
  onOpenSettings,
  onOpenTicket,
}: {
  spaces: SpaceSummary[];
  onOpenSettings: () => void;
  onOpenTicket: (key: string) => void;
}) {
  const { settings, save } = useNotificationSettings();
  const { counts, reload: reloadCounts } = useNotificationCounts();
  const [open, setOpen] = useState(false);
  const { items, reload } = useNotificationFeed(open);
  const [now, setNow] = useState(() => Date.now());
  const wrapRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointer, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const dndOn = settings ? dndActive(settings.dnd, now) : false;

  const toggleDnd = () => {
    if (!settings) return;
    const nextNow = new Date();
    const next = !dndActive(settings.dnd, nextNow.getTime());
    setNow(nextNow.getTime());
    void save({
      ...settings,
      dnd: {
        ...settings.dnd,
        enabled: next,
        until: next ? dndUntil(settings.dnd.duration, nextNow) : null,
      },
    });
  };

  const toggleOpen = () => {
    setNow(Date.now());
    setOpen((value) => !value);
  };

  const openRecord = useCallback(
    (record: NotificationRecord) => {
      setOpen(false);
      if (!record.read) {
        commands
          .markNotificationRead(record.id)
          .then(() => {
            if (alive.current) {
              reloadCounts();
              reload();
            }
          })
          .catch(() => {});
      }
      if (record.ticketKey) onOpenTicket(record.ticketKey);
    },
    [onOpenTicket, reload, reloadCounts],
  );

  const markAll = () => {
    commands
      .markAllNotificationsRead()
      .then(() => {
        if (alive.current) {
          reloadCounts();
          reload();
        }
      })
      .catch(() => {});
  };

  const openRules = () => {
    setOpen(false);
    onOpenSettings();
  };

  return (
    <div className="notif-wrap" ref={wrapRef}>
      <DndButton on={dndOn} onToggle={toggleDnd} />
      <BellButton count={counts.unread} onClick={toggleOpen} />
      {open ? (
        <div className="pop notif-pop on" role="dialog" aria-label="Notifications">
          <header>
            <h3>Notifications</h3>
            <button type="button" className="btn ghost sm" onClick={openRules}>
              Rules
            </button>
          </header>
          {items === undefined ? (
            <div className="notif-loading" role="status" aria-busy="true">
              <Spinner />
              <span>Loading notifications</span>
            </div>
          ) : items.length === 0 ? (
            <div className="notif-empty">You're all caught up.</div>
          ) : (
            <ol>
              {items.map((record) => (
                <li key={record.id} data-read={record.read ? "true" : "false"}>
                  <button
                    type="button"
                    className={"notif-item" + (record.read ? "" : " unread")}
                    onClick={() => openRecord(record)}
                  >
                    <Avatar
                      label={assigneeInitials(record.actorName)}
                      url={record.actorAvatarUrl}
                      className="av lg"
                    />
                    <div>
                      <p>
                        <RecordText record={record} spaces={spaces} />
                      </p>
                      <time>{formatNotificationTime(record.created, now)}</time>
                    </div>
                  </button>
                </li>
              ))}
            </ol>
          )}
          <footer>
            <span>{counts.mutedToday} muted today</span>
            {counts.unread > 0 ? (
              <button type="button" className="linkbtn" onClick={markAll}>
                Mark all read
              </button>
            ) : (
              <span />
            )}
          </footer>
        </div>
      ) : null}
    </div>
  );
}
