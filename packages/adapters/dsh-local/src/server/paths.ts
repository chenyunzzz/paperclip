import fs from "node:fs/promises";
import path from "node:path";

/**
 * The DSH session-persistence backend encodes paths with the same scheme the
 * CLI itself uses (packages/session/session-persistence-jsonl/src/format.ts):
 * every unsafe code unit becomes `~XXXX` and separators inside project keys
 * become `-`. We mirror that here so the adapter can map a run's cwd back to
 * the directory that holds its session logs.
 */

const SAFE_RE = /^[A-Za-z0-9._-]$/;

/** Encode one arbitrary string as a single safe path segment. */
export function encodeSegment(raw: string): string {
  if (raw.length === 0) throw new Error("cannot encode an empty path segment");
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== "~" && SAFE_RE.test(ch)) {
      out += ch;
    } else {
      out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
    }
  }
  return out;
}

/**
 * Build the human-navigable project directory key for a cwd: separators and
 * drive separators become `-`; unsafe code units use the same `~XXXX` escape
 * as session ids; the result is truncated for filesystem component limits.
 */
export function projectKey(cwd: string): string {
  if (cwd.length === 0) throw new Error("cannot encode an empty project path");
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && SAFE_RE.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, "") || "root";
  return `--${slug.slice(0, 251)}--`;
}

/** The project sessions directory under a DSH home: $DSH_HOME/sessions/<key>. */
export function projectSessionsDir(dshHome: string, cwd: string): string {
  return path.join(dshHome, "sessions", projectKey(cwd));
}

/**
 * Decode one encoded session segment back to its raw id (inverse of
 * encodeSegment). Plain ids (e.g. `session-...`) pass through unchanged.
 */
export function decodeSessionSegment(encoded: string): string {
  if (!encoded.includes("~")) return encoded;
  let out = "";
  for (let i = 0; i < encoded.length; i++) {
    const ch = encoded[i];
    if (ch === "~" && i + 4 < encoded.length) {
      const hex = encoded.slice(i + 1, i + 5);
      if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

interface SessionDirEntry {
  name: string;
  mtimeMs: number;
  atimeMs: number;
}

async function statSessionDirs(dir: string, names: string[]): Promise<SessionDirEntry[]> {
  const withMtime = await Promise.all(
    names.map(async (name) => {
      const stat = await fs.stat(path.join(dir, name)).catch(() => null);
      return { name, mtimeMs: stat ? stat.mtimeMs : 0, atimeMs: stat ? stat.atimeMs : 0 };
    }),
  );
  return withMtime.filter((entry) => entry.mtimeMs > 0 || entry.atimeMs > 0);
}

/** Newest session directory inside one project directory (decoded id). */
async function newestSessionIdIn(dir: string, startedAt: string | null): Promise<string | null> {
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("session-"))
    .map((entry) => entry.name);
  if (names.length === 0) return null;
  const withMtime = await statSessionDirs(dir, names);
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const startedMs = Number.isFinite(Date.parse(startedAt ?? "")) ? Date.parse(startedAt!) : null;
  for (const entry of withMtime) {
    if (startedMs !== null && entry.atimeMs < startedMs) continue;
    return decodeSessionSegment(entry.name);
  }
  return null;
}

/** Newest session directory below $DSH_HOME/sessions across every project dir. */
async function newestSessionIdWildcard(sessionsRoot: string, startedAt: string | null): Promise<string | null> {
  let projectDirs: Array<{ name: string; path: string }>;
  try {
    projectDirs = (await fs.readdir(sessionsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("--"))
      .map((entry) => ({ name: entry.name, path: path.join(sessionsRoot, entry.name) }));
  } catch {
    return null;
  }
  const candidates: SessionDirEntry[] = [];
  await Promise.all(
    projectDirs.map(async (project) => {
      let names: string[];
      try {
        names = (await fs.readdir(project.path, { withFileTypes: true }))
          .filter((sub) => sub.isDirectory() && sub.name.startsWith("session-"))
          .map((sub) => sub.name);
      } catch {
        return;
      }
      if (names.length === 0) return;
      candidates.push(...(await statSessionDirs(project.path, names)));
    }),
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const startedMs = Number.isFinite(startedAt ? Date.parse(startedAt) : NaN) ? Date.parse(startedAt!) : null;
  for (const entry of candidates) {
    if (startedMs !== null && entry.atimeMs < startedMs) continue;
    return decodeSessionSegment(entry.name);
  }
  return null;
}

export interface SessionCaptureResult {
  /** Raw session id (decoded), or null when no matching session directory was found. */
  sessionId: string | null;
  /** The session directory resolved for this cwd (may not exist). */
  sessionDir: string;
}

/**
 * Capture the session id that a DSH run wrote for its cwd.
 *
 * DSH session persistence writes one directory per session under
 * `$DSH_HOME/sessions/<project-key>/<encoded-session-id>/`. A just-finished
 * run's session appears as the newest entry whose mtime is at or after
 * `startedAt` (when provided). Without a startedAt, the newest matching
 * directory is returned. The wildcard fallback finds sessions regardless of
 * whether the run's cwd matched our project-key derivation.
 */
export async function captureDshSessionId(
  dshHome: string,
  cwd: string,
  startedAt: string | null,
): Promise<SessionCaptureResult> {
  const dir = projectSessionsDir(dshHome, cwd);
  const fromExact = await newestSessionIdIn(dir, startedAt);
  if (fromExact !== null) return { sessionId: fromExact, sessionDir: dir };

  const sessionsRoot = path.join(dshHome, "sessions");
  const fromWildcard = await newestSessionIdWildcard(sessionsRoot, startedAt);
  if (fromWildcard !== null) return { sessionId: fromWildcard, sessionDir: dir };
  return { sessionId: null, sessionDir: dir };
}
