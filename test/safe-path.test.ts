import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathAccessError, resolveLocalPath } from "../src/safePath.js";
import { resolveInventoryPath } from "../src/devices.js";

describe("resolveLocalPath", () => {
  const cleanupPaths: string[] = [];

  afterEach(() => {
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop()!;
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it("allows a relative path inside the working directory", () => {
    expect(resolveLocalPath("devices.json", "inventory path")).toBe(
      path.resolve("devices.json"),
    );
  });

  it("rejects paths that escape the working directory and home", () => {
    expect(() => resolveLocalPath("/etc/passwd", "inventory path")).toThrow(PathAccessError);
    expect(() => resolveLocalPath("../../../../../../etc/passwd", "privateKeyPath")).toThrow(
      PathAccessError,
    );
  });

  it("allows a path under the home directory", () => {
    const key = path.join(os.homedir(), ".ssh", "id_ed25519");
    expect(resolveLocalPath(key, "privateKeyPath")).toBe(key);
    expect(resolveLocalPath("~/.ssh/id_ed25519", "privateKeyPath")).toBe(key);
  });

  it("requires inventory files to be json", () => {
    expect(resolveInventoryPath("devices.json")).toBe(path.resolve("devices.json"));
    expect(() => resolveInventoryPath("devices.txt")).toThrow(PathAccessError);
  });

  it("rejects symlinks inside cwd that point outside cwd and home", () => {
    const scratchDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-safepath-"));
    cleanupPaths.push(scratchDir);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "island-outside-"));
    cleanupPaths.push(outsideDir);
    const outsideFile = path.join(outsideDir, "secret.json");
    fs.writeFileSync(outsideFile, "{}");

    // Direct symlink to an existing file outside cwd/home
    const fileLink = path.join(scratchDir, "escape.json");
    fs.symlinkSync(outsideFile, fileLink);
    expect(() => resolveLocalPath(fileLink, "inventory path")).toThrow(PathAccessError);

    // Direct symlink to /etc/hosts
    const etcLink = path.join(scratchDir, "hosts.json");
    fs.symlinkSync("/etc/hosts", etcLink);
    expect(() => resolveLocalPath(etcLink, "inventory path")).toThrow(PathAccessError);

    // Symlinked directory pointing outside with a non-existent child file
    const dirLink = path.join(scratchDir, "outside-dir");
    fs.symlinkSync(outsideDir, dirLink);
    expect(() =>
      resolveLocalPath(path.join(dirLink, "new-file.json"), "inventory path"),
    ).toThrow(PathAccessError);

    // Dangling symlink pointing to a non-existent file outside cwd/home
    const danglingLink = path.join(scratchDir, "dangling.json");
    fs.symlinkSync(path.join(outsideDir, "does-not-exist.json"), danglingLink);
    expect(() => resolveLocalPath(danglingLink, "inventory path")).toThrow(PathAccessError);
  });

  it("allows normal existing and non-existent files inside cwd", () => {
    const scratchDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-safepath-"));
    cleanupPaths.push(scratchDir);

    const existingFile = path.join(scratchDir, "devices.json");
    fs.writeFileSync(existingFile, "[]");
    expect(resolveLocalPath(existingFile, "inventory path")).toBe(fs.realpathSync(existingFile));

    const newFile = path.join(scratchDir, "nested", "new-devices.json");
    expect(resolveLocalPath(newFile, "inventory path")).toBe(
      path.join(fs.realpathSync(scratchDir), "nested", "new-devices.json"),
    );
  });
});
