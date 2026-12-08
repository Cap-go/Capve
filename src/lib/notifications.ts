export const NOTIFICATIONS_EVENT = "capve:notifications";

export function notifyNotificationsChanged(): void {
  window.dispatchEvent(new Event(NOTIFICATIONS_EVENT));
}
