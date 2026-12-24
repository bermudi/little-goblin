import { androidPushBridge } from "./androidPush.ts";
import { appSegment } from "./api.ts";

// A finished turn pings the OS only when the window isn't looking —
// the notification carries the answer's first line. Permission is
// requested once, from the send path's user gesture.
export function notifyDone(title: string, text: string, conversationId: string, sentHere: boolean) {
  if (androidPushBridge() !== undefined) return;
  if (document.visibilityState !== "hidden") return;
  if (
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;
  const body = text.replace(/\s+/g, " ").trim().slice(0, 140);
  const heading = title === "" ? "goblin" : `goblin — ${title}`;
  try {
    new Notification(heading, { body });
  } catch {
    if (!sentHere) return;
    void navigator.serviceWorker
      ?.getRegistration("/app/")
      .then((registration) =>
        registration?.showNotification(heading, {
          body,
          icon: "/app/icon-192.png",
          data: { url: `/app/c/${appSegment(conversationId)}` },
        }),
      )
      .catch(() => console.warn("Could not show the reply notification."));
  }
}
