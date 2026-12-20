import fs from "node:fs";
import { localConfigPath } from "./paths.js";
import { DefaultBridgeMode } from "./types.js";
import type { NotificationProfile } from "./desktop-notifications.js";

const defaultModes: DefaultBridgeMode[] = ["off", "manual", "auto"];

export function readInstanceDefaultMode(filename = localConfigPath): DefaultBridgeMode {
  const parsed = JSON.parse(fs.readFileSync(filename, "utf8")) as { defaultMode?: unknown };
  if (parsed.defaultMode === undefined) return "manual";
  if (defaultModes.includes(parsed.defaultMode as DefaultBridgeMode)) {
    return parsed.defaultMode as DefaultBridgeMode;
  }
  throw new Error("bridge.local.json defaultMode must be off, manual, or auto.");
}

export function readNotificationProfile(filename = localConfigPath): NotificationProfile {
  const { desktopNotifications = true, notificationProfile = "attention" } = JSON.parse(fs.readFileSync(filename, "utf8"));
  if (typeof desktopNotifications !== "boolean") throw new Error("bridge.local.json desktopNotifications must be true or false.");
  if (!desktopNotifications) return "off";
  if (notificationProfile === "all" || notificationProfile === "attention" || notificationProfile === "critical") {
    return notificationProfile;
  }
  throw new Error("bridge.local.json notificationProfile must be all, attention or critical.");
}
