#!/usr/bin/env node
import { parseArgs } from "node:util";
import { DiveSyncClient } from "../client/syncClient.js";
import { discoverServers } from "../discovery/mdns.js";
import { DiveSyncServer } from "../server/syncServer.js";
import { BackupStore } from "../storage/backupStore.js";

const VERSION = "0.1.0";

const HELP_TEXT = `diverlog-sync v${VERSION} — DiverLog+ Wi-Fi Sync Backup & Restore CLI

USAGE:
  diverlog-sync <command> [options]

COMMANDS:
  discover              Discover DiverLog+ Wi-Fi Sync servers on the local network (mDNS)
  list                  List dives currently stored on the phone (phone in Mobile -> Server mode)
  backup                Download (receive) dives from the phone into a local backup directory
  restore               Upload (send) backed-up dives from a local directory back to the phone
  serve                 Run as a DiverLog+ Wi-Fi Sync Server (phone connects via Sync with PC or Mobile -> Client)
  inspect               List and optionally verify SHA-256 checksums of locally backed-up dives

COMMON OPTIONS:
  --host <ip>           Remote DiverLog+ server IP/hostname (optional; auto-discovered via mDNS if omitted)
  --port <port>         Remote DiverLog+ server TCP port (optional; auto-discovered via mDNS if omitted)
  --passcode <code>     6-digit Wi-Fi Sync passcode displayed on the server
  --dir <path>          Local backup directory (default: ./diverlog-backups)
  --duid <id>           Filter specific dive DUID(s) (repeatable)
  --force               Re-download dives even if already backed up and unmodified
  --verify              Verify SHA-256 checksums of all backup ZIP files (with 'inspect')
  --name <name>         Advertised device name (default: system hostname)
  --no-mdns             Disable mDNS advertisement (with 'serve')
  --timeout <ms>        Discovery or socket timeout in milliseconds
  --json                Output machine-readable JSON (with 'discover', 'list', 'inspect')
  -h, --help            Show this help message
  -v, --version         Show version

EXAMPLES:
  # 1. Start "Wi-Fi Sync -> Mobile -> Server" on your phone, then back up all dives:
  diverlog-sync backup --dir ./my-dives --passcode 123456

  # 2. Or specify host and port explicitly:
  diverlog-sync backup --dir ./my-dives --host 192.168.1.42 --port 45123 --passcode 123456

  # 3. Restore all backed-up dives back to the phone:
  diverlog-sync restore --dir ./my-dives --passcode 123456

  # 4. Run as a PC/Mobile server so the phone initiates sync from its UI:
  diverlog-sync serve --dir ./my-dives
`;

interface ParsedCliOptions {
  host?: string;
  port?: number;
  passcode?: string;
  dir: string;
  duids: string[];
  force: boolean;
  verify: boolean;
  name?: string;
  noMdns: boolean;
  timeout?: number;
  json: boolean;
  help: boolean;
  version: boolean;
}

export function parseCliArgs(argv: string[]): { command: string | undefined; opts: ParsedCliOptions } {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      passcode: { type: "string" },
      dir: { type: "string", default: "./diverlog-backups" },
      duid: { type: "string", multiple: true },
      force: { type: "boolean", default: false },
      verify: { type: "boolean", default: false },
      name: { type: "string" },
      "no-mdns": { type: "boolean", default: false },
      timeout: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

  const parseOptionalInt = (raw: string | undefined, flag: string): number | undefined => {
    if (raw === undefined) {
      return undefined;
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`Invalid integer for --${flag}: "${raw}"`);
    }
    return n;
  };

  return {
    command: positionals[0],
    opts: {
      host: values.host,
      port: parseOptionalInt(values.port, "port"),
      passcode: values.passcode,
      dir: values.dir ?? "./diverlog-backups",
      duids: values.duid ?? [],
      force: values.force ?? false,
      verify: values.verify ?? false,
      name: values.name,
      noMdns: values["no-mdns"] ?? false,
      timeout: parseOptionalInt(values.timeout, "timeout"),
      json: values.json ?? false,
      help: values.help ?? false,
      version: values.version ?? false,
    },
  };
}

async function resolveEndpoint(opts: ParsedCliOptions): Promise<{ host: string; port: number }> {
  if (opts.host && opts.port) {
    return { host: opts.host, port: opts.port };
  }
  const discoveryTimeout = opts.timeout ?? 5_000;
  process.stderr.write(`Discovering DiverLog+ server via mDNS (${discoveryTimeout}ms)...\n`);
  const servers = await discoverServers(discoveryTimeout);
  if (servers.length === 0) {
    throw new Error(
      "No DiverLog+ servers found via mDNS. Ensure Wi-Fi Sync Server mode is active on the phone, or pass --host and --port explicitly.",
    );
  }
  if (servers.length > 1 && !opts.host) {
    const list = servers.map((s) => `  - ${s.name} (${s.host}:${s.port})`).join("\n");
    throw new Error(
      `Multiple DiverLog+ servers found:\n${list}\nRe-run with --host and --port to select one.`,
    );
  }
  const match = opts.host
    ? servers.find((s) => s.host === opts.host || s.name === opts.host)
    : servers[0];
  if (!match) {
    throw new Error(`Server matching --host "${opts.host}" was not found via mDNS.`);
  }
  process.stderr.write(`Found "${match.name}" at ${match.host}:${match.port}\n`);
  return { host: match.host, port: opts.port ?? match.port };
}

function requirePasscode(opts: ParsedCliOptions): string {
  if (!opts.passcode) {
    throw new Error("Missing required option --passcode <6-digit-code>");
  }
  return opts.passcode;
}

async function runDiscover(opts: ParsedCliOptions): Promise<void> {
  const servers = await discoverServers(opts.timeout ?? 5_000);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(servers, null, 2)}\n`);
    return;
  }
  if (servers.length === 0) {
    process.stdout.write("No DiverLog+ Wi-Fi Sync servers found on the local network.\n");
    return;
  }
  for (const s of servers) {
    process.stdout.write(`${s.name}\t${s.host}:${s.port}\t(${s.fqdn})\n`);
  }
}

async function runList(opts: ParsedCliOptions): Promise<void> {
  const passcode = requirePasscode(opts);
  const { host, port } = await resolveEndpoint(opts);
  const client = new DiveSyncClient({
    host,
    port,
    passcode,
    deviceName: opts.name,
    timeoutMs: opts.timeout,
  });

  const serverName = await client.connect();
  try {
    const dives = await client.listDives();
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(Array.from(dives.values()), null, 2)}\n`);
      return;
    }
    process.stdout.write(`Connected to "${serverName}" (${dives.size} dives):\n`);
    for (const d of dives.values()) {
      process.stdout.write(`  ${d.duid}  ${d.diveDateTime}  ${d.location}  ${d.summary}\n`);
    }
  } finally {
    await client.disconnect();
  }
}

async function runBackup(opts: ParsedCliOptions): Promise<void> {
  const passcode = requirePasscode(opts);
  const { host, port } = await resolveEndpoint(opts);
  const store = new BackupStore(opts.dir);
  const client = new DiveSyncClient({
    host,
    port,
    passcode,
    deviceName: opts.name,
    timeoutMs: opts.timeout,
  });

  const serverName = await client.connect();
  process.stdout.write(`Connected to "${serverName}". Backing up to ${store.rootDir}...\n`);

  try {
    const summary = await client.backupToStore(store, {
      force: opts.force,
      duids: opts.duids,
      onDiveStart: (meta, idx, total) => {
        process.stdout.write(`[${idx}/${total}] Downloading ${meta.duid} (${meta.diveDateTime})...\n`);
      },
      onDiveComplete: (rec) => {
        process.stdout.write(`  Saved ${rec.fileName} (${rec.sizeBytes} bytes, sha256=${rec.sha256.slice(0, 12)}...)\n`);
      },
      onDiveSkipped: (meta) => {
        process.stdout.write(`  Skipped ${meta.duid} (already backed up)\n`);
      },
    });

    process.stdout.write(
      `Backup complete: ${summary.downloaded.length} downloaded, ${summary.skipped.length} skipped, ${summary.failed.length} failed (remote total: ${summary.remoteCount}).\n`,
    );
    if (summary.failed.length > 0) {
      for (const f of summary.failed) {
        process.stderr.write(`  FAILED ${f.duid}: ${f.error}\n`);
      }
      process.exitCode = 1;
    }
  } finally {
    await client.disconnect();
  }
}

async function runRestore(opts: ParsedCliOptions): Promise<void> {
  const passcode = requirePasscode(opts);
  const { host, port } = await resolveEndpoint(opts);
  const store = new BackupStore(opts.dir);
  const client = new DiveSyncClient({
    host,
    port,
    passcode,
    deviceName: opts.name,
    timeoutMs: opts.timeout,
  });

  const serverName = await client.connect();
  process.stdout.write(`Connected to "${serverName}". Restoring from ${store.rootDir}...\n`);

  try {
    const summary = await client.restoreFromStore(store, {
      duids: opts.duids,
      onDiveStart: (rec, idx, total) => {
        process.stdout.write(`[${idx}/${total}] Uploading ${rec.fileName} (${rec.sizeBytes} bytes)...\n`);
      },
      onDiveComplete: (rec) => {
        process.stdout.write(`  Restored ${rec.duid}\n`);
      },
    });

    process.stdout.write(
      `Restore complete: ${summary.uploaded.length} uploaded, ${summary.failed.length} failed.\n`,
    );
    if (summary.failed.length > 0) {
      for (const f of summary.failed) {
        process.stderr.write(`  FAILED ${f.duid}: ${f.error}\n`);
      }
      process.exitCode = 1;
    }
  } finally {
    await client.disconnect();
  }
}

async function runServe(opts: ParsedCliOptions): Promise<void> {
  const store = new BackupStore(opts.dir);
  const server = new DiveSyncServer({
    store,
    host: opts.host,
    port: opts.port,
    passcode: opts.passcode,
    deviceName: opts.name,
    advertiseMdns: !opts.noMdns,
    onLog: (msg) => process.stdout.write(`${msg}\n`),
  });

  const info = await server.start();
  process.stdout.write(
    `Ready! On your phone open DiverLog+ -> Wi-Fi Sync -> Sync with PC (or Mobile -> Client).\n` +
      `  Server Name : ${info.deviceName}\n` +
      `  TCP Port    : ${info.port}\n` +
      `  Passcode    : ${info.passcode}\n` +
      `  Backup Dir  : ${store.rootDir}\n` +
      `Press Ctrl+C to stop.\n`,
  );

  await new Promise<void>((resolve) => {
    const shutdown = async (): Promise<void> => {
      process.stdout.write("\nShutting down server...\n");
      await server.stop();
      resolve();
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  });
}

async function runInspect(opts: ParsedCliOptions): Promise<void> {
  const store = new BackupStore(opts.dir);
  const records = await store.listDives();

  if (opts.verify) {
    const results = await store.verifyAll();
    const failures = results.filter((r) => !r.ok);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ records, verification: results }, null, 2)}\n`);
    } else {
      process.stdout.write(`Verified ${results.length} dive backup(s) in ${store.rootDir}:\n`);
      for (const r of results) {
        process.stdout.write(`  [${r.ok ? "OK" : "FAIL"}] ${r.duid}${r.reason ? ` — ${r.reason}` : ""}\n`);
      }
    }
    if (failures.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
    return;
  }

  process.stdout.write(`Local backup store ${store.rootDir} (${records.length} dive(s)):\n`);
  for (const rec of records) {
    process.stdout.write(
      `  ${rec.duid}  ${rec.metadata.diveDateTime || "unknown-date"}  ${rec.sizeBytes}B  ${rec.metadata.location}\n`,
    );
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { command, opts } = parseCliArgs(argv);

  if (opts.version) {
    process.stdout.write(`diverlog-sync ${VERSION}\n`);
    return;
  }
  if (opts.help || !command) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  switch (command) {
    case "discover":
      await runDiscover(opts);
      break;
    case "list":
      await runList(opts);
      break;
    case "backup":
      await runBackup(opts);
      break;
    case "restore":
      await runRestore(opts);
      break;
    case "serve":
      await runServe(opts);
      break;
    case "inspect":
      await runInspect(opts);
      break;
    default:
      throw new Error(`Unknown command: "${command}". Run with --help for usage.`);
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/cli/index.js") || process.argv[1].endsWith("\\cli\\index.js"));

if (isDirectExecution) {
  main().catch((err: unknown) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
