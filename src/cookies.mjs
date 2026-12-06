// Cookie helpers for rudder.chat.
//
// Rudder keeps its login in Supabase's chunked cookie:
//   sb-auth-auth-token.0 / sb-auth-auth-token.1
// Both chunks must be sent together. The site does not rotate them on normal
// API calls, so a pasted header stays valid until the Supabase session ends.
import { execFileSync } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const AUTH = /^sb-.*auth-token(?:\.\d+)?$/;
const SITE_COOKIES = new Set(["th_act", "th_sid", "th_who", "th_geo", "th_cookie_consent"]);
const SQL = "select name, value, hex(encrypted_value) from cookies where host_key like '%rudder.chat%' and (name like 'sb-%auth-token%' or name in ('th_act','th_sid','th_who','th_geo','th_cookie_consent')) order by name;";

function pairsOf(text) {
  const pairs = new Map();
  for (const part of String(text ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    let value = part.slice(at + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (name) pairs.set(name, value);
  }
  return pairs;
}

export function cookieHeaderOf(input) {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text) return "";
  const curl = [...text.matchAll(/(?:-H|--header)\s+(['"])(.*?)\1/gims)]
    .map((match) => match[2])
    .find((header) => /^\s*cookie\s*:/i.test(header));
  const line = curl
    ?? text.split(/\r?\n/).find((entry) => /^\s*cookie\s*:/i.test(entry))
    ?? text;
  const pairs = pairsOf(line.replace(/^\s*cookie\s*:\s*/i, ""));
  return [...pairs]
    .filter(([name]) => AUTH.test(name) || SITE_COOKIES.has(name))
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

export function hasSession(header) {
  return [...pairsOf(header).keys()].some((name) => AUTH.test(name));
}

function browserRoots() {
  const home = homedir();
  if (process.platform === "darwin") {
    return [
      { dir: join(home, "Library", "Application Support", "Google", "Chrome"), service: "Chrome Safe Storage" },
      { dir: join(home, "Library", "Application Support", "Microsoft Edge"), service: "Microsoft Edge Safe Storage" },
      { dir: join(home, "Library", "Application Support", "BraveSoftware", "Brave-Browser"), service: "Brave Safe Storage" },
      { dir: join(home, "Library", "Application Support", "Chromium"), service: "Chromium Safe Storage" },
    ];
  }
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [
      { dir: join(local, "Google", "Chrome", "User Data"), service: null },
      { dir: join(local, "Microsoft", "Edge", "User Data"), service: null },
      { dir: join(local, "BraveSoftware", "Brave-Browser", "User Data"), service: null },
    ];
  }
  return [
    { dir: join(home, ".config", "google-chrome"), service: null },
    { dir: join(home, ".config", "chromium"), service: null },
    { dir: join(home, ".config", "BraveSoftware", "Brave-Browser"), service: null },
  ];
}

function chromeKey(service) {
  if (process.platform === "darwin") {
    const password = execFileSync("security", ["find-generic-password", "-s", service, "-w"], { encoding: "utf8" }).replace(/\n$/, "");
    return pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  }
  if (process.platform === "linux") return pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  return null;
}

function decrypt(value, key) {
  if (!key || value.subarray(0, 3).toString() !== "v10") return "";
  const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  decipher.setAutoPadding(false);
  let out = Buffer.concat([decipher.update(value.subarray(3)), decipher.final()]);
  if (out.length > 32) out = out.subarray(32);
  const pad = out[out.length - 1];
  if (pad > 0 && pad <= 16 && out.subarray(out.length - pad).every((byte) => byte === pad)) out = out.subarray(0, out.length - pad);
  return out.toString("utf8");
}

function cookiesIn(db, key) {
  const rows = execFileSync("sqlite3", ["-separator", "\t", db, SQL], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
    .trim()
    .split("\n")
    .filter(Boolean);
  const pairs = new Map();
  for (const row of rows) {
    const [name, plain, hex] = row.split("\t");
    const value = plain || decrypt(Buffer.from(hex ?? "", "hex"), key);
    if (name && value) pairs.set(name, value);
  }
  return pairs;
}

// chromeCookieHeader reads the first Chromium profile that has a Rudder
// Supabase session. Returns null when Chrome is not installed, not logged in,
// or the platform's cookie encryption is unavailable (Windows).
export function chromeCookieHeader() {
  const failures = [];
  for (const { dir, service } of browserRoots()) {
    if (!existsSync(dir)) continue;
    const profiles = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (entry.name === "Default" || /^Profile \d+$/.test(entry.name)))
      .map((entry) => entry.name);
    for (const profile of profiles) {
      const db = join(dir, profile, "Cookies");
      if (!existsSync(db)) continue;
      let key;
      try {
        key = chromeKey(service);
      } catch (error) {
        failures.push(error);
        continue;
      }
      let pairs;
      try {
        pairs = cookiesIn(db, key);
      } catch (error) {
        failures.push(error);
        continue;
      }
      const header = [...pairs]
        .filter(([name]) => AUTH.test(name) || SITE_COOKIES.has(name))
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");
      if (hasSession(header)) return header;
    }
  }
  if (failures.length) throw new Error(`Could not read Chrome cookies: ${String(failures[0]?.message ?? failures[0]).slice(0, 200)}`);
  return null;
}
