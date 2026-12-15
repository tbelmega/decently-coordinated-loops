import {spawn, type ChildProcessWithoutNullStreams} from "node:child_process";
import {closeSync, openSync, unlinkSync, writeSync} from "node:fs";
import {join} from "node:path";
import type {IndexedFile} from "./neon-evidence.ts";

// Only the trusted CLI uses the provider network and the login socket. The
// model gets no command interpreter, network tool or general filesystem API.
// Keep the work directory empty except for inert, read-only text files.
export function spawnReviewer(
  bin: string,
  args: string[],
  home: string,
  files?: readonly IndexedFile[],
): ChildProcessWithoutNullStreams {
  const env = {HOME: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8"};
  if (!files)
    return spawn(bin, args, {
      cwd: join(home, "work"),
      detached: true,
      env: {
        ...env,
        TMPDIR: join(home, "tmp"),
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      },
    });
  const flags = [
    "--die-with-parent",
    "--unshare-all",
    "--share-net",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--ro-bind",
    "/etc/resolv.conf",
    "/etc/resolv.conf",
    "--ro-bind",
    "/etc/hosts",
    "/etc/hosts",
    "--ro-bind",
    "/etc/ssl/certs",
    "/etc/ssl/certs",
    "--ro-bind",
    bin,
    "/agy",
    "--ro-bind",
    process.execPath,
    process.execPath,
    "--bind",
    home,
    home,
    "--tmpfs",
    "/work/files",
  ];
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS?.match(/^unix:path=(\/run\/user\/\d+\/bus)$/)?.[1];
  if (bus)
    flags.push("--ro-bind", bus, "/run/keyring", "--setenv", "DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/keyring");
  const descriptors: number[] = [];
  try {
    // Copy anonymous descriptors into a private tmpfs, then remount it
    // read-only. No host path remains for a symlink substitution or edit.
    for (const [index, file] of files.entries()) {
      if (file.location !== "/work/files/" + index + ".txt") throw new Error("invalid location");
      const path = join(home, "snapshot");
      const fd = openSync(path, "wx+", 0o600);
      descriptors.push(fd);
      unlinkSync(path);
      const bytes = Buffer.from(file.content);
      if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("short write");
      flags.push("--file", String(index + 3), file.location);
    }
    flags.push("--remount-ro", "/work/files", "--chdir", "/work", "/agy", ...args);
    return spawn("/usr/bin/bwrap", flags, {
      detached: true,
      cwd: home,
      env: {...env, TMPDIR: "/tmp"},
      stdio: ["pipe", "pipe", "pipe", ...descriptors],
    }) as ChildProcessWithoutNullStreams;
  } catch {
    throw new Error("Antigravity cannot prepare read-only snapshot. Check bubblewrap and file limits.");
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
}
