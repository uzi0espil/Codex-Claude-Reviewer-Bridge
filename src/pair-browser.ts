import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { runtimeDirectory } from "./paths.js";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const privateSuffixes = [".home.arpa", ".internal", ".test", ".localhost"];

export const pairBrowserOptionsSchema = z.strictObject({
  host: z.string().max(253).transform((value) => value.toLowerCase()).refine((value) =>
    privateSuffixes.some((suffix) => value.endsWith(suffix)) && value.split(".").every((label) => dnsLabel.test(label)),
  "Use an exact private DNS name ending in .home.arpa, .internal, .test, or .localhost.").optional(),
  spki: z.string().regex(/^[A-Za-z0-9+/]{43}=$/).refine((value) =>
    Buffer.from(value, "base64").toString("base64") === value,
  "Use the padded base64 SHA-256 hash of the certificate's SPKI.").optional()
}).refine((options) => Boolean(options.host || options.spki), "Supply a browser host, an SPKI pin, or both.");

export type PairBrowserOptions = z.infer<typeof pairBrowserOptionsSchema>;

export function pairBrowserArguments(options: PairBrowserOptions): string[] {
  const args: string[] = [];
  if (options.host) args.push(`--host-resolver-rules=MAP ${options.host} 127.0.0.1`);
  if (options.spki) args.push(`--ignore-certificate-errors-spki-list=${options.spki}`);
  return args;
}

export function pairBrowserConfigPath(options?: PairBrowserOptions): string | undefined {
  if (!options) return;
  const args = pairBrowserArguments(options);
  const content = JSON.stringify({ browser: { launchOptions: { args } } });
  const hash = createHash("sha256").update(content).digest("hex");
  const directory = path.join(runtimeDirectory, "pair-browser");
  const config = path.join(directory, `${hash}.json`);
  fs.mkdirSync(directory, { recursive: true });
  try { fs.writeFileSync(config, content, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || fs.readFileSync(config, "utf8") !== content) throw error;
  }
  return config;
}
