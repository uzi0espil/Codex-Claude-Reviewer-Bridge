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
  return profileFor(JSON.parse(fs.readFileSync(filename, "utf8")));
}

export function readReminderSettings(filename = localConfigPath) {
  const config = JSON.parse(fs.readFileSync(filename, "utf8"));
  const minutes = config.reminderMinutes === undefined ? 10 : config.reminderMinutes;
  if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 1440) {
    throw new Error("bridge.local.json reminderMinutes must be an integer from 0 to 1440.");
  }
  return { minutes: minutes as number, profile: profileFor(config) };
}

function profileFor({ desktopNotifications = true, notificationProfile = "attention" }:
  { desktopNotifications?: unknown; notificationProfile?: unknown }): NotificationProfile {
  if (typeof desktopNotifications !== "boolean") throw new Error("bridge.local.json desktopNotifications must be true or false.");
  if (!desktopNotifications) return "off";
  if (notificationProfile === "all" || notificationProfile === "attention" || notificationProfile === "critical") {
    return notificationProfile;
  }
  throw new Error("bridge.local.json notificationProfile must be all, attention or critical.");
}
