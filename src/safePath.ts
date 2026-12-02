/**
 * Confine operator-supplied filesystem paths to the working directory or home.
 * Inventory files and SSH private keys must not be able to read arbitrary paths.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class PathAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathAccessError";
  }
}

const MAX_SYMLINK_HOPS = 40;

function realpathOrResolve(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInsideRoot(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target.startsWith(prefix);
}

/**
 * Canonicalize `targetPath` by resolving symlinks even when the leaf path
 * does not exist yet (e.g. a new `.env` or `devices.json` file) or passes
 * through a dangling symlink.
 */
function resolveCanonicalPath(targetPath: string, label: string): string {
  let current = path.resolve(targetPath);
  let hops = 0;

  while (hops <= MAX_SYMLINK_HOPS) {
    try {
      return fs.realpathSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new PathAccessError(`Cannot resolve ${label}: symlink loop detected`);
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new PathAccessError(`Cannot resolve ${label}: ${(err as Error).message}`);
      }
    }

    const trailingSegments: string[] = [];
    let probe = current;
    let followedSymlink = false;

    while (true) {
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(probe);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw new PathAccessError(`Cannot resolve ${label}: ${(err as Error).message}`);
        }
      }

      if (stat) {
        if (stat.isSymbolicLink()) {
          hops += 1;
          if (hops > MAX_SYMLINK_HOPS) {
            throw new PathAccessError(`Cannot resolve ${label}: too many symlink levels`);
          }
          const linkTarget = fs.readlinkSync(probe);
          const resolvedLink = path.resolve(path.dirname(probe), linkTarget);
          current = trailingSegments.length > 0
            ? path.join(resolvedLink, ...trailingSegments)
            : resolvedLink;
          followedSymlink = true;
          break;
        }

        const realAncestor = fs.realpathSync(probe);
        return trailingSegments.length > 0
          ? path.join(realAncestor, ...trailingSegments)
          : realAncestor;
      }

      const parent = path.dirname(probe);
      if (parent === probe) {
        return trailingSegments.length > 0
          ? path.join(probe, ...trailingSegments)
          : probe;
      }
      trailingSegments.unshift(path.basename(probe));
      probe = parent;
    }

    if (!followedSymlink) {
      break;
    }
  }

  throw new PathAccessError(`Cannot resolve ${label}: too many symlink levels`);
}

/** Resolve `input` and reject paths (including symlinks) that escape the cwd or the home directory. */
export function resolveLocalPath(input: string, label: string): string {
  if (input.length === 0 || input.includes("\0")) {
    throw new PathAccessError(`Invalid ${label}`);
  }

  let expanded = input;
  if (input === "~") {
    expanded = os.homedir();
  } else if (input.startsWith("~/")) {
    expanded = path.join(os.homedir(), input.slice(2));
  }

  const resolved = resolveCanonicalPath(expanded, label);
  const roots = [process.cwd(), os.homedir()].map(realpathOrResolve);
  const allowed = roots.some((root) => isInsideRoot(resolved, root));
  if (!allowed) {
    throw new PathAccessError(
      `${label} must be a file inside the working directory or home directory`,
    );
  }
  return resolved;
}
