/**
 * Shared allowlist for read-only show commands (MCP `command` action + island-axi `show`).
 * Keep MCP and AXI surfaces in sync — edit this file only.
 */

export const ALLOWED_SHOW_COMMANDS = [
  // System
  "show version", "show version history", "show hardware", "show clock",
  "show users", "show free-space", "show public-key",
  // Configuration
  "show running-config", "show running-config differences",
  "show startup-config",
  // Event history & logs
  "show history", "show dumps", "show log", "show syslog",
  // Interfaces
  "show interface", "show interface summary",
  "show interface transceivers", "show interface transceivers diagnostics",
  // IP & networking
  "show ip interface", "show ip routes", "show ip neighbors",
  "show ip sockets", "show ip dhcp-reservations",
  "show ip recommendations",
  // VPN / NTP
  "show vpns", "show ntp", "show ntp associations", "show ntp status",
  // Packages
  "show packages", "show packages detail",
  // Stats
  "show stats",
  // SSH & security
  "show config authorized-keys", "show config known-hosts",
  "show config email",
  "show ssh-client-keys", "show ssh-client-keys detail",
  // Speed test
  "show speedtest",
] as const;

// Reject ASCII control characters (\x00-\x1f, \x7f including \r, \n, \0) and shell chaining metacharacters.
// eslint-disable-next-line no-control-regex
const UNSAFE_COMMAND_RE = /[\x00-\x1f\x7f;&|`$(){}]/;

export function isCommandAllowed(cmd: string): boolean {
  if (UNSAFE_COMMAND_RE.test(cmd)) {
    return false;
  }
  const n = cmd.trim().toLowerCase();
  const withShow = n.startsWith("show ") ? n : `show ${n}`;
  const listed = ALLOWED_SHOW_COMMANDS.some(
    (a) => withShow === a.toLowerCase() || withShow.startsWith(`${a.toLowerCase()} `),
  );
  // `show log clear` erases the log, so it is not a read; a stray quote could hide it.
  const found = checkQualifiers(withShow);
  return listed && !found?.erase && !found?.strayQuote;
}

export function normalizeShowCommand(cmd: string): string {
  // Trim only ASCII spaces so control characters (e.g., \r, \n, \t) cannot be silently laundered.
  const trimmed = cmd.replace(/^ +| +$/g, "");
  return trimmed.toLowerCase().startsWith("show ") ? trimmed : `show ${trimmed}`;
}

/**
 * How far back a bare `show history` reads. It prints every event: one hour was 4.5 MB on a
 * home network (fw 4.1.1), over the output cap, and ten minutes was 0.4 MB.
 */
export const DEFAULT_HISTORY_TIME = "10m";

/**
 * Allowed commands with qualifiers that must not be sent. `erase` qualifiers change the
 * router, `tail` ones print new records until Ctrl-C (`show log end` implies `wait`), and
 * `valued` ones are followed by one value. `show speedtest wait` is not documented, but
 * `speedtest wait` is (it waits for a running test), so it is refused too.
 */
const CHECKED_COMMANDS = [
  { command: "show history", erase: [], tail: ["wait"], valued: ["begin", "end", "first", "format", "where"] },
  { command: "show log", erase: ["clear"], tail: ["wait", "end"], valued: ["module", "priority", "where"] },
  { command: "show speedtest", erase: [], tail: ["wait"], valued: ["begin", "first"] },
] as const;

/**
 * Find the qualifiers in `command` that need a decision; null when it has none to check.
 *
 * A word right after a `valued` qualifier is its value, and a value in double quotes is one
 * word, so `where type=wait`, `format wait` and `where "a wait b"` are not tail mode. Anything
 * less clear counts as the qualifier: `where type = wait`, and `clear` as an unquoted value,
 * because erasing cannot be undone. The router accepts abbreviations, so `cl` is `clear`.
 *
 * `strayQuote` is set when a quote is anywhere but around a whole word (`"x"clear`, `a="b c"`,
 * `'x'`, `\"`): the router may split such words differently than we do.
 */
function checkQualifiers(command: string) {
  const spec = CHECKED_COMMANDS.find(({ command: c }) => `${command.toLowerCase()} `.startsWith(`${c} `));
  if (!spec) return null;

  const rest = command.slice(spec.command.length).trim();
  let erase: string | undefined;
  let tail: string | undefined;
  let hasBegin = false;
  let hasEnd = false;
  let strayQuote = rest.includes('\\"');
  let valueOf: string | undefined;
  for (const word of rest.match(/"[^"]*"(?= |$)|[^ ]+/g) ?? []) {
    // Compare what the router may read: without quotes, escapes or the `?` help key.
    const parts = word.replace(/["'\\?]/g, "").toLowerCase().split(/[^\x21-\x7e]+/).filter(Boolean);
    const match = (names: readonly string[]) => names.find((n) => parts.some((p) => n.startsWith(p)));
    const quoted = /^"[^"]*"$/.test(word);
    if (!quoted && /["']/.test(word)) strayQuote = true;

    if (!valueOf || !quoted) erase ??= match(spec.erase);
    if (valueOf) {
      if (valueOf === "begin" && parts.length > 0) hasBegin = true;
      valueOf = undefined;
      continue;
    }
    tail ??= match(spec.tail);
    valueOf = match(spec.valued);
    if (valueOf === "end") hasEnd = true;
  }
  return { command: spec.command, rest, erase, tail, strayQuote, hasBegin, hasEnd };
}

/**
 * Make an allowed show command (from `normalizeShowCommand`) one that is safe to send and
 * ends, and return the command to send. Throws on erasing qualifiers and stray quotes
 * (which `isCommandAllowed` refuses too) and on tail mode. `show history` without `begin`
 * streamed about 12 MB/s with no end in sight on fw 4.1.1, so it gets `begin 10m`; with
 * only `end` that could be an empty range, so it is refused.
 */
export function boundShowCommand(cmd: string): string {
  const command = cmd.trim();
  const found = checkQualifiers(command);
  if (!found) return command;

  const quoteHint = "Remove it, or put the whole value in double quotes if the word is part of a value.";
  if (found.erase) {
    throw new Error(
      `Command not allowed: '${command}'. '${found.erase}' erases the router's log, and reads must not change the router. ${quoteHint}`,
    );
  }
  if (found.tail) {
    throw new Error(
      `Command not allowed: '${command}'. '${found.tail}' turns on tail mode, which waits for new records. ${quoteHint}`,
    );
  }
  if (found.strayQuote) {
    throw new Error(
      `Command not allowed: '${command}'. The router may split a word with a quote inside it. ` +
        `Put double quotes around the whole value, as in 'where "a b"'.`,
    );
  }
  if (found.command !== "show history" || found.hasBegin) return command;
  if (found.hasEnd) {
    throw new Error(
      `Command not allowed: '${command}'. 'end' needs a start time: add 'begin <time>', as in 'show history begin 1d end 2h'.`,
    );
  }
  return `show history begin ${DEFAULT_HISTORY_TIME} ${found.rest}`.trimEnd();
}
