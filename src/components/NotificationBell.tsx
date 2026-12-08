import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type AppNotification } from "../lib/api";
import { NOTIFICATIONS_EVENT, notifyNotificationsChanged } from "../lib/notifications";
import { Icon } from "./Icon";

const POLL_MS = 60_000;

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<AppNotification[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stopped = false;
    let last = 0;
    let request = 0;
    const load = (force: boolean) => {
      const now = Date.now();
      if (!force && now - last < 2000) return;
      last = now;
      const id = ++request;
      api
        .notifications()
        .then((data) => {
          if (stopped || id !== request) return;
          setUnread(data.unread);
          setItems(data.items);
        })
        .catch(() => {
          if (!stopped && id === request) setItems((current) => current ?? []);
        });
    };
    const onFocus = () => {
      if (document.visibilityState === "hidden") return;
      load(false);
    };
    const onChanged = () => load(true);
    load(true);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener(NOTIFICATIONS_EVENT, onChanged);
    const timer = window.setInterval(() => load(true), POLL_MS);
    return () => {
      stopped = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener(NOTIFICATIONS_EVENT, onChanged);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: MouseEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function respond(inviteId: string, accept: boolean) {
    setBusy(true);
    setError("");
    try {
      if (accept) {
        await api.acceptInvite(inviteId);
        window.location.reload();
        return;
      }
      await api.declineInvite(inviteId);
      notifyNotificationsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update invite");
    } finally {
      setBusy(false);
    }
  }

  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";

  return (
    <div className="notif" ref={root}>
      <button
        className="notif-bell"
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="bell" size={18} />
        {unread > 0 ? (
          <span className="notif-badge" aria-hidden="true">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="notif-menu" role="dialog" aria-label="Notifications">
          <p className="notif-menu-title">Notifications</p>
          {error ? <p className="notif-error">{error}</p> : null}
          {items === null ? (
            <p className="notif-empty">Loading…</p>
          ) : items.length === 0 ? (
            <p className="notif-empty">No notifications</p>
          ) : (
            <ul>
              {items.map((item) => (
                <li key={item.id}>
                  <Link className="notif-item" to={item.href} onClick={() => setOpen(false)}>
                    <strong>{item.title}</strong>
                    <span>{item.body}</span>
                  </Link>
                  {item.type === "team_invite" && !item.locked && item.invite_id ? (
                    <div className="notif-actions">
                      <button
                        className="btn btn-primary btn-sm"
                        type="button"
                        disabled={busy}
                        onClick={() => respond(item.invite_id!, true)}
                      >
                        Accept
                      </button>
                      <button
                        className="btn btn-secondary btn-sm"
                        type="button"
                        disabled={busy}
                        onClick={() => respond(item.invite_id!, false)}
                      >
                        Decline
                      </button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
