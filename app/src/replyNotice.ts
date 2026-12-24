import { headOf } from "../../src/text-head.ts";
import { androidPushBridge } from "./androidPush.ts";
import { appSegment } from "./api.ts";

export function notifyDone(title: string, text: string, conversationId: string, sentHere: boolean) {
  if (androidPushBridge() !== undefined) return;
  if (document.visibilityState !== "hidden") return;
  if (
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;
  const body = headOf(text.replace(/\s+/g, " ").trim(), 140);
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
