/**
 * installer/ui.ts — Branded banner, vibrant ocean/coral palette, NO_COLOR & narrow-width
 * graceful degradation, step progress headers, status badges, and completion summary card.
 */

import path from "node:path";

export interface TerminalCapabilities {
  isColor: boolean;
  isUnicode: boolean;
  columns: number;
}

export interface Palette {
  ocean: (text: string) => string;
  sky: (text: string) => string;
  coral: (text: string) => string;
  emerald: (text: string) => string;
  amber: (text: string) => string;
  crimson: (text: string) => string;
  muted: (text: string) => string;
  bold: (text: string) => string;
  badge: (text: string) => string;
}

export interface Symbols {
  pass: string;
  warn: string;
  fail: string;
  info: string;
  arrow: string;
  tl: string;
  tr: string;
  bl: string;
  br: string;
  h: string;
  v: string;
  divider: string;
}

export interface InstallSummary {
  configRoot: string;
  router?: {
    id: string;
    host: string;
    port: number;
    username: string;
    authMethod: "password" | "key";
    /** Where the password was saved, e.g. "macOS Keychain" (set when entered this run). */
    passwordStore?: string;
    /** `undefined` when the router step did not run, so nothing was checked this run. */
    verified?: boolean;
    firmware?: string;
    hostname?: string;
  };
  aiClients: Array<{
    name: string;
    configPath: string;
    status: "configured" | "skipped" | "malformed" | "manual";
    backupPath?: string;
  }>;
  axiHooks?: {
    configured: boolean;
    detail: string;
  };
  grafana?: {
    mode: "skipped" | "local-running" | "local-scaffolded" | "existing";
    url?: string;
    username?: string;
    observabilityDir?: string;
    syslogConfigured?: boolean | null;
    syslogTarget?: string;
    includeTrafficEtl?: boolean;
    customTopics?: string[];
    dockerNote?: string;
    /** Local stack only: false when containers started but health probes did not pass. */
    healthy?: boolean;
    scaffoldReason?: "docker-unavailable" | "compose-failed";
  };
  nextCommands: string[];
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** Remove ANSI escape codes so visible width can be measured accurately. */
export function stripAnsi(value: string): string {
  return value.replace(ANSI_RE, "");
}

/** Detect color, UTF-8/Unicode, and column width capabilities from env & stream. */
export function detectTerminalCapabilities(
  env: NodeJS.ProcessEnv = process.env,
  stream: { isTTY?: boolean; columns?: number } = process.stdout,
  platform: NodeJS.Platform = process.platform,
): TerminalCapabilities {
  const noColor = env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "";
  const forceColor =
    env["FORCE_COLOR"] !== undefined &&
    env["FORCE_COLOR"] !== "" &&
    env["FORCE_COLOR"] !== "0";

  let isColor: boolean;
  if (noColor) {
    isColor = false;
  } else if (forceColor) {
    isColor = true;
  } else {
    isColor = Boolean(stream.isTTY && env["TERM"] !== "dumb");
  }

  const rawCols = stream.columns;
  const columns =
    typeof rawCols === "number" && Number.isFinite(rawCols) && rawCols > 0
      ? Math.max(40, Math.floor(rawCols))
      : 80;

  const locale = `${env["LC_ALL"] ?? ""}:${env["LC_CTYPE"] ?? ""}:${env["LANG"] ?? ""}`.toLowerCase();
  const hasUtf8Locale =
    locale.includes("utf-8") ||
    locale.includes("utf8") ||
    (platform === "win32" && Boolean(env["WT_SESSION"] || env["TERM_PROGRAM"] === "vscode"));

  const isUnicode = hasUtf8Locale && columns >= 80 && env["TERM"] !== "dumb";

  return { isColor, isUnicode, columns };
}

function ansiWrap(code: string, enabled: boolean): (text: string) => string {
  if (!enabled) {
    return (text: string) => text;
  }
  return (text: string) => `\x1b[${code}m${text}\x1b[0m`;
}

/** Cohesive Island Router palette: ocean teal, sky cyan, warm coral, emerald, amber. */
export function createPalette(isColor: boolean): Palette {
  return {
    ocean: ansiWrap("38;5;37", isColor),
    sky: ansiWrap("38;5;45", isColor),
    coral: ansiWrap("38;5;209", isColor),
    emerald: ansiWrap("38;5;42", isColor),
    amber: ansiWrap("38;5;214", isColor),
    crimson: ansiWrap("38;5;203", isColor),
    muted: ansiWrap("90", isColor),
    bold: ansiWrap("1", isColor),
    badge: ansiWrap("1;30;48;5;45", isColor),
  };
}

export function getSymbols(isUnicode: boolean): Symbols {
  if (isUnicode) {
    return {
      pass: "✔",
      warn: "▲",
      fail: "✖",
      info: "◆",
      arrow: "▸",
      tl: "╭",
      tr: "╮",
      bl: "╰",
      br: "╯",
      h: "─",
      v: "│",
      divider: "─",
    };
  }
  return {
    pass: "[OK]",
    warn: "[!]",
    fail: "[X]",
    info: "*",
    arrow: ">",
    tl: "+",
    tr: "+",
    bl: "+",
    br: "+",
    h: "-",
    v: "|",
    divider: "-",
  };
}

/** Word-wrap plain text so no line exceeds `maxWidth`. */
export function wrapPlainText(text: string, maxWidth: number): string[] {
  const width = Math.max(10, maxWidth);
  const out: string[] = [];

  for (const rawLine of text.split("\n")) {
    if (rawLine.length <= width) {
      out.push(rawLine);
      continue;
    }

    const words = rawLine.split(" ");
    let current = "";

    for (const word of words) {
      if (word.length > width) {
        if (current) {
          out.push(current);
          current = "";
        }
        for (let i = 0; i < word.length; i += width) {
          out.push(word.slice(i, i + width));
        }
        continue;
      }

      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= width) {
        current = candidate;
      } else {
        if (current) out.push(current);
        current = word;
      }
    }

    if (current) out.push(current);
  }

  return out.length > 0 ? out : [""];
}

function padRightVisible(styled: string, targetWidth: number): string {
  const visible = stripAnsi(styled).length;
  if (visible >= targetWidth) return styled;
  return `${styled}${" ".repeat(targetWidth - visible)}`;
}

/** Render a width-safe boxed panel whose lines never exceed `caps.columns`. */
export function renderBox(
  title: string,
  lines: string[],
  caps: TerminalCapabilities,
  borderColor?: (s: string) => string,
): string {
  const palette = createPalette(caps.isColor);
  const sym = getSymbols(caps.isUnicode);
  const paintBorder = borderColor ?? palette.ocean;

  const boxWidth = Math.min(caps.columns, 76);
  const innerWidth = Math.max(16, boxWidth - 4); // `│ ` + inner + ` │`

  const topLabel = title ? ` ${title} ` : "";
  const clippedLabel =
    topLabel.length > innerWidth ? topLabel.slice(0, innerWidth) : topLabel;
  const remainingTop = Math.max(0, boxWidth - 2 - clippedLabel.length);
  const leftRule = Math.min(2, remainingTop);
  const rightRule = Math.max(0, remainingTop - leftRule);

  const topBorder =
    paintBorder(sym.tl + sym.h.repeat(leftRule)) +
    palette.bold(palette.sky(clippedLabel)) +
    paintBorder(sym.h.repeat(rightRule) + sym.tr);

  const bodyRows: string[] = [];
  for (const line of lines) {
    const visibleLen = stripAnsi(line).length;
    if (visibleLen <= innerWidth) {
      bodyRows.push(
        `${paintBorder(sym.v)} ${padRightVisible(line, innerWidth)} ${paintBorder(sym.v)}`,
      );
    } else {
      // Wrap plain text when exceeding inner width to guarantee 0 horizontal overflow
      const wrapped = wrapPlainText(stripAnsi(line), innerWidth);
      for (const segment of wrapped) {
        bodyRows.push(
          `${paintBorder(sym.v)} ${padRightVisible(segment, innerWidth)} ${paintBorder(sym.v)}`,
        );
      }
    }
  }

  const bottomBorder = paintBorder(sym.bl + sym.h.repeat(boxWidth - 2) + sym.br);
  return [topBorder, ...bodyRows, bottomBorder].join("\n");
}

/** Render the branded Island Router welcome banner (wide Unicode or narrow ASCII). */
export function renderBanner(
  caps: TerminalCapabilities,
  version: string,
): string {
  const p = createPalette(caps.isColor);

  if (caps.isUnicode && caps.columns >= 80) {
    const art = [
      p.sky("   ___     __                __   ___             __"),
      p.sky("  |_ _|___| | __ _ _ __   __| |  | _ \\___ _  _ __| |_ ___ _ _"),
      p.ocean("   | |(_-<| |/ _` | ' \\ / _` |  |   / _ \\ || / _|  _/ -_) '_|"),
      p.ocean("  |___/__/|_|\\__,_|_||_|\\__,_|  |_|_\\___/\\_,_\\__|\\__\\___|_|"),
      "",
      `${p.coral("◆")} ${p.bold("One-Step Guided Installer")}  ${p.muted(`v${version}`)}`,
      p.muted("Zero-clone setup for island-axi, MCP clients & optional Grafana"),
    ];
    return renderBox("island-router-mcp", art, caps, p.ocean);
  }

  const compactLines = [
    p.bold(p.sky(`ISLAND ROUTER SETUP v${version}`)),
    p.muted("Guided installer for AXI CLI, MCP & Grafana"),
  ];
  return renderBox("island-router-mcp", compactLines, caps, p.ocean);
}

/** Render an explicit `Step X of Y` stage header that respects terminal width. */
export function renderStepHeader(
  step: number,
  total: number,
  title: string,
  caps: TerminalCapabilities,
): string {
  const p = createPalette(caps.isColor);
  const sym = getSymbols(caps.isUnicode);
  const badgeText = ` Step ${step} of ${total} `;
  const styledBadge = p.badge(badgeText);
  const plainHeader = `${badgeText} ${title}`;

  if (plainHeader.length <= caps.columns) {
    const dividerLen = Math.min(caps.columns, 76);
    const divider = p.muted(sym.divider.repeat(dividerLen));
    return `\n${styledBadge} ${p.bold(p.sky(title))}\n${divider}`;
  }

  const wrappedTitle = wrapPlainText(title, caps.columns)
    .map((line) => p.bold(p.sky(line)))
    .join("\n");
  return `\n${styledBadge}\n${wrappedTitle}`;
}

export function formatElapsed(elapsedMs: number): string {
  if (elapsedMs < 1000) {
    return `${Math.max(0, Math.round(elapsedMs))}ms`;
  }
  return `${(elapsedMs / 1000).toFixed(1)}s`;
}

export function renderStatusLine(
  state: "pass" | "warn" | "fail" | "info",
  message: string,
  caps: TerminalCapabilities,
  elapsedMs?: number,
): string {
  const p = createPalette(caps.isColor);
  const sym = getSymbols(caps.isUnicode);
  const timing = elapsedMs !== undefined ? ` ${p.muted(`(${formatElapsed(elapsedMs)})`)}` : "";

  let icon: string;
  switch (state) {
    case "pass":
      icon = p.emerald(sym.pass);
      break;
    case "warn":
      icon = p.amber(sym.warn);
      break;
    case "fail":
      icon = p.crimson(sym.fail);
      break;
    case "info":
      icon = p.sky(sym.info);
      break;
  }

  const raw = `${icon} ${message}${timing}`;
  if (stripAnsi(raw).length <= caps.columns) {
    return raw;
  }

  const prefix = `${stripAnsi(icon)} `;
  const suffix = elapsedMs !== undefined ? ` (${formatElapsed(elapsedMs)})` : "";
  const wrapped = wrapPlainText(`${message}${suffix}`, Math.max(12, caps.columns - prefix.length));
  return wrapped
    .map((line, idx) => (idx === 0 ? `${icon} ${line}` : `${" ".repeat(prefix.length)}${line}`))
    .join("\n");
}

/** Render the final colourful completion summary card (`REQ-007`). */
export function renderSummaryCard(
  summary: InstallSummary,
  caps: TerminalCapabilities,
): string {
  const p = createPalette(caps.isColor);
  const sym = getSymbols(caps.isUnicode);
  const lines: string[] = [];

  lines.push(`${p.bold(p.sky("Config Root:"))} ${summary.configRoot}`);

  if (summary.router) {
    const r = summary.router;
    const statusBadge =
      r.verified === undefined
        ? p.muted("- Saved earlier (not re-checked this run)")
        : r.verified
          ? p.emerald(`${sym.pass} Verified`)
          : p.amber(`${sym.warn} Saved (unverified)`);
    lines.push("");
    lines.push(`${p.bold(p.sky("Island Router:"))} ${r.id} (${r.host}:${r.port})`);
    const details = [
      `User: ${r.username}`,
      `Auth: ${r.authMethod}`,
      r.passwordStore ? `Password: ${r.passwordStore}` : null,
      r.firmware ? `FW: ${r.firmware}` : null,
      r.hostname ? `Host: ${r.hostname}` : null,
    ].filter(Boolean);
    lines.push(`  ${statusBadge}  ${p.muted(details.join(" | "))}`);
  }

  if (summary.aiClients.length > 0) {
    lines.push("");
    lines.push(p.bold(p.sky("AI Hosts:")));
    for (const client of summary.aiClients) {
      if (client.status === "configured") {
        lines.push(`  ${p.emerald(sym.pass)} ${client.name}: ${client.configPath}`);
        if (client.backupPath) {
          lines.push(`    ${p.muted(`Backup: ${client.backupPath}`)}`);
        }
      } else if (client.status === "malformed") {
        lines.push(`  ${p.amber(sym.warn)} ${client.name}: left untouched (malformed JSON)`);
      } else if (client.status === "manual") {
        lines.push(`  ${p.amber(sym.warn)} ${client.name}: finish the manual step shown above`);
      } else {
        lines.push(`  ${p.muted("-")} ${client.name}: skipped`);
      }
    }
  }

  if (summary.axiHooks) {
    lines.push("");
    const icon = summary.axiHooks.configured ? p.emerald(sym.pass) : p.muted("-");
    lines.push(`${p.bold(p.sky("AXI Hooks:"))} ${icon} ${summary.axiHooks.detail}`);
  }

  if (summary.grafana) {
    const g = summary.grafana;
    lines.push("");
    lines.push(p.bold(p.sky("Grafana Observability:")));
    if (g.mode === "skipped") {
      lines.push(`  ${p.muted("-")} Skipped (opt-in)`);
    } else if (g.mode === "local-running") {
      const url = g.url ?? "http://localhost:3000";
      if (g.healthy === false) {
        lines.push(`  ${p.amber(sym.warn)} Started at ${url}; health checks still pending`);
        lines.push(
          `    ${p.muted(`Check: docker compose ps${g.observabilityDir ? ` (in ${g.observabilityDir})` : ""}`)}`,
        );
      } else {
        lines.push(`  ${p.emerald(sym.pass)} Running at ${url}`);
      }
      const passwordFile = g.observabilityDir ? path.join(g.observabilityDir, ".env") : ".env";
      lines.push(`    ${p.muted(`User: ${g.username ?? "admin"} (password in ${passwordFile})`)}`);
      if (g.observabilityDir) {
        lines.push(`    ${p.muted(`Stack: ${g.observabilityDir}`)}`);
      }
    } else if (g.mode === "local-scaffolded") {
      const reason =
        g.scaffoldReason === "compose-failed" ? "docker compose up failed" : "Docker not running";
      lines.push(`  ${p.amber(sym.warn)} Scaffolded (${reason})`);
      if (g.observabilityDir) {
        lines.push(`    ${p.muted(`Files: ${g.observabilityDir}`)}`);
      }
      if (g.dockerNote) {
        lines.push(`    ${p.amber(g.dockerNote)}`);
      }
    } else if (g.mode === "existing") {
      lines.push(`  ${p.emerald(sym.pass)} Connected to existing receiver`);
      if (g.url) {
        lines.push(`    ${p.muted(`Grafana: ${g.url}`)}`);
      }
    }

    if (g.mode !== "skipped") {
      if (g.syslogConfigured && g.syslogTarget) {
        lines.push(`  ${p.emerald(sym.pass)} Router syslog -> ${g.syslogTarget}`);
      } else if (g.syslogTarget) {
        const why = g.syslogConfigured === null ? "push failed or not confirmed; check the router" : "not pushed to router";
        lines.push(`  ${p.muted("-")} Syslog target: ${g.syslogTarget} (${why})`);
      }
      if (g.includeTrafficEtl) {
        lines.push(`  ${p.emerald(sym.pass)} Dashboard: syslog + show history traffic ETL`);
      }
      if (g.customTopics && g.customTopics.length > 0) {
        lines.push(`  ${p.emerald(sym.pass)} Custom panels: ${g.customTopics.join(", ")}`);
      }
    }
  }

  if (summary.nextCommands.length > 0) {
    lines.push("");
    lines.push(p.bold(p.coral("Next Commands:")));
    for (const cmd of summary.nextCommands) {
      lines.push(`  ${p.coral(sym.arrow)} ${cmd}`);
    }
  }

  return renderBox("Setup Complete", lines, caps, p.emerald);
}
