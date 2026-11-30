#!/usr/bin/env node

/**
 * dora CLI — boots the dora server (name + IP allocation
 * registry for a Decent Network virtual LAN).
 *
 * Usage:
 *   dora [--data-dir ~/.dora] [--range-start 10.86.1.10] [--udp-port 33446] [--verbose]
 *   dora reserve add <userid> <ip> [--name <label>] [--reason <text>] [--data-dir <dir>]
 *   dora reserve list [--data-dir <dir>]
 *   dora reserve remove <userid|ip> [--data-dir <dir>]
 */

import { resolve } from "path";
import { homedir } from "os";
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from "fs";
import { execSync } from "child_process";
import { Peer } from "@decentnetwork/peer";
import { RegistryStore } from "./store.js";
import { IpAllocator } from "./allocator.js";
import { RegistryServer } from "./server.js";
import { startStatusServer } from "./http-status.js";
import { buildStatus } from "./status.js";
import { ReservationStore, isValidIPv4 } from "./reservations.js";
import yaml from "js-yaml";

/**
 * Scan the OS process table for ANY other node process whose argv
 * mentions the same data-dir. This catches the case the pidfile
 * alone can't: a pre-lock-aware dora binary (anything <0.1.1) is
 * still running and silently competing for the Carrier identity.
 * It doesn't create the pidfile, so the pidfile check looks clean,
 * but two processes are running.
 *
 * Returns an array of PIDs found (excluding our own). Empty list
 * means we're clear to launch.
 *
 * Implementation note: shells out to `ps -ewwo pid,args` (BSD/macOS)
 * or `ps -eo pid,args` (Linux). Both flags work on both systems —
 * `-ww` widens output so we don't truncate the long --data-dir path.
 * If the scan fails for any reason (unusual /proc, missing ps), we
 * skip the check rather than blocking startup; the pidfile path
 * still provides the common-case guarantee.
 */
function findCompetingDoraProcesses(dataDir: string): number[] {
  let out = "";
  try {
    out = execSync("ps -e -o pid=,args= -ww", {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return []; // ps failed — skip, fall through to pidfile-only check
  }
  const pids: number[] = [];
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number.parseInt(m[1], 10);
    const args = m[2];
    if (pid === process.pid) continue;
    // Match dora process by argv: must contain "dora" somewhere
    // (binary path or "cli.js") AND the same data-dir literal.
    // Heuristic but effective — we ship a single CLI script named
    // cli.js / dora; an operator's unrelated script that happens to
    // contain `~/.dora-server-local` in its argv would also match
    // but is exceedingly unlikely.
    if (!/\b(dora|cli\.js)\b/i.test(args)) continue;
    if (!args.includes(dataDir)) continue;
    // Skip shell wrappers that merely *mention* the dora command in their
    // argv — e.g. a `zsh -c '... node dist/cli.js --data-dir <dir>'`
    // launcher (agent background-task wrappers, shell-snapshot sourcing).
    // Only a real `node`/dora invocation is a competing server; a shell
    // interpreter run with -c is not. Without this guard the lock
    // false-positives on its own launcher and the dora can never start.
    const exe = args.split(/\s+/)[0] || "";
    const isShellWrapper =
      /(^|\/)(zsh|bash|sh|dash|ksh|fish)$/.test(exe) && /(^|\s)-c(\s|$)/.test(args);
    if (isShellWrapper || /shell-snapshots|(^|\s)eval(\s|$)/.test(args)) continue;
    pids.push(pid);
  }
  return pids;
}

/**
 * Acquire a single-instance lock for the given data-dir. Two layers:
 *
 *   1. argv scan via `ps`. Catches duplicates even when one of them
 *      is running a pre-lock-aware binary (0.1.0 or earlier).
 *   2. pidfile. Standard liveness probe with stale-cleanup; cheaper
 *      than the scan and the layer that defends against same-binary
 *      duplicate launches.
 *
 * Two dora servers sharing a data-dir share the keypair, so they
 * both register the same Carrier userid. The Carrier network routes
 * friend-traffic to whichever connected last — symptoms on the
 * client side are dora flapping online/offline and roster fetches
 * randomly timing out.
 */
function acquireLock(dataDir: string): { release: () => void } {
  const competing = findCompetingDoraProcesses(dataDir);
  if (competing.length > 0) {
    console.error(
      `dora: another dora process is already running for ${dataDir} (pid ${competing.join(", ")}).`
    );
    console.error(
      `Stop it first (e.g. 'kill ${competing[0]}') or pick a different --data-dir.`
    );
    process.exit(1);
  }

  const lockFile = resolve(dataDir, "dora.pid");
  if (existsSync(lockFile)) {
    const raw = readFileSync(lockFile, "utf-8").trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0); // probe; throws if dead
        // We'd reach this branch only if argv scan missed the
        // process (e.g. its argv was rewritten or ps was unavailable).
        // Be conservative: refuse rather than racing.
        console.error(
          `dora: pidfile still owned by live pid ${pid} for ${dataDir}.`
        );
        process.exit(1);
      } catch {
        // Process not alive — stale pidfile, take over.
        console.warn(`dora: stale lock from pid ${pid}, taking over.`);
      }
    }
  }
  writeFileSync(lockFile, String(process.pid));
  // Best-effort touch so a `chmod`-restricted lockFile doesn't
  // wedge subsequent startups silently.
  closeSync(openSync(lockFile, "r"));
  const release = (): void => {
    try {
      const raw = readFileSync(lockFile, "utf-8").trim();
      if (Number.parseInt(raw, 10) === process.pid) unlinkSync(lockFile);
    } catch {
      // already gone; no-op
    }
  };
  return { release };
}

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/**
 * Pick the default data dir. Prefers ~/.dora (matches the package
 * name), but falls through to ~/.decent-registry if the legacy
 * path exists and ~/.dora doesn't — the project was originally
 * called "decent-registry" before being renamed, and we don't want
 * an upgrade to silently abandon an operator's identity / roster.
 */
function defaultDataDir(): string {
  const modern = resolve(homedir(), ".dora");
  const legacy = resolve(homedir(), ".decent-registry");
  if (!existsSync(modern) && existsSync(legacy)) return legacy;
  return modern;
}

/**
 * One-shot subcommand: pre-friend a userid by directly writing to the
 * dora data dir's friend store, then exit. Used to onboard a peer
 * whose friend-request can't reach dora over Carrier (e.g. the public
 * express relay is returning 500s and DHT onion discovery missed the
 * dora announce — a common failure mode in the wild). After the edit,
 * restart the server and the pre-friended peer's next register call
 * lands instantly.
 *
 * Usage: dora friend-add <userid> [name] [address] [--data-dir <dir>]
 * Idempotent — re-running is a no-op if the userid is already in the
 * store.
 */
function cmdFriendAdd(dataDir: string, positionals: string[]): void {
  const [userid, name, address] = positionals;
  if (!userid) {
    console.error(
      "dora friend-add: missing <userid> (run with --help for usage)"
    );
    process.exit(1);
  }
  // Validate userid shape: base58 of a 32-byte pubkey is ~44 chars.
  // Loose check to catch obvious typos without dragging in a base58
  // decode dep.
  if (userid.length < 40 || userid.length > 50) {
    console.error(
      `dora friend-add: '${userid}' doesn't look like a Carrier userid (expected ~44 base58 chars). Refusing.`
    );
    process.exit(1);
  }
  const friendsFile = resolve(dataDir, "keypair.json.friends.json");
  let friends: Record<string, unknown>[] = [];
  if (existsSync(friendsFile)) {
    try {
      friends = JSON.parse(readFileSync(friendsFile, "utf-8"));
    } catch (err) {
      console.error(
        `dora friend-add: ${friendsFile} is corrupt: ${err instanceof Error ? err.message : err}`
      );
      process.exit(1);
    }
  }
  if (friends.some((f) => f.pubkey === userid || f.userid === userid)) {
    console.log(`dora friend-add: ${userid} already in friend store — no change.`);
    return;
  }
  friends.push({
    pubkey: userid,
    userid,
    address: address ?? undefined,
    name: name ?? "@decentnetwork/peer",
    status: "offline",
    // Marking acceptedAt makes the SDK treat this record as an accepted
    // friend on next start (vs. a pending outbound request).
    acceptedAt: 1_700_000_000_000,
  });
  writeFileSync(friendsFile, JSON.stringify(friends, null, 2));
  console.log(
    `dora friend-add: added ${userid}${name ? ` (${name})` : ""} to ${friendsFile}.`
  );
  console.log(
    `Restart the dora server so the SDK loads the updated friend store.`
  );
}

/** Split argv after the subcommand into positionals and `--key value` options. */
function parseArgs(argv: string[]): { pos: string[]; opts: Record<string, string> } {
  const pos: string[] = [];
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        opts[a.slice(2)] = next;
        i++;
      } else {
        opts[a.slice(2)] = "true";
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, opts };
}

/**
 * `dora reserve add|list|remove` — edit this registry's reserved addresses
 * (`<data-dir>/reservations.yaml`). A running server picks the change up on
 * its next register or sync round; no restart. Siblings learn it on their
 * next sync (every --sync-interval-ms, default 60 s).
 */
function cmdReserve(argv: string[]): void {
  const { pos, opts } = parseArgs(argv);
  const [action, ...rest] = pos;
  const dataDir = resolve(opts["data-dir"] ?? defaultDataDir());
  const file = resolve(dataDir, "reservations.yaml");
  const usage =
    "usage:\n" +
    "  dora reserve add <userid> <ip> [--name <label>] [--reason <text>] [--data-dir <dir>]\n" +
    "  dora reserve list [--data-dir <dir>]\n" +
    "  dora reserve remove <userid|ip> [--data-dir <dir>]";
  if (!action || action === "help" || opts.help) {
    console.log(usage);
    return;
  }
  const store = new ReservationStore(file);
  for (const p of store.problems) console.warn(`dora reserve: ${p}`);

  // The roster, read-only, to say what a reservation will do to the live
  // mapping. Never written from here — the server owns it.
  const roster = (): Array<{ userid: string; name: string; virtualIp: string }> => {
    try {
      const parsed = yaml.load(readFileSync(resolve(dataDir, "roster.yaml"), "utf-8")) as
        | { records?: Array<{ userid: string; name: string; virtualIp: string }> }
        | null;
      return parsed?.records ?? [];
    } catch {
      return [];
    }
  };

  if (action === "list") {
    const local = store.listLocal();
    const replicated = store.effective().filter((r) => r.replicatedFrom);
    if (local.length === 0 && replicated.length === 0) {
      console.log(`no reservations in ${file}`);
      return;
    }
    const recs = roster();
    const row = (r: { userid: string; ip: string; name?: string; reason?: string }, src: string): string => {
      const holder = recs.find((x) => x.virtualIp === r.ip);
      const state = !holder
        ? "unused"
        : holder.userid === r.userid
          ? "held"
          : `CONFLICT: held by ${holder.name} (${holder.userid.slice(0, 12)}...)`;
      return `${r.ip.padEnd(15)}  ${(r.name ?? "-").padEnd(16)}  ${r.userid}  ${src.padEnd(14)}  ${state}${r.reason ? `  — ${r.reason}` : ""}`;
    };
    for (const r of local) console.log(row(r, "local"));
    for (const r of replicated) console.log(row(r, `from ${r.replicatedFrom!.slice(0, 8)}`));
    for (const c of store.clashes()) {
      console.log(`ignored: ${c.shadowed.ip} → ${c.shadowed.userid} (${c.why} clash with ${c.kept.ip} → ${c.kept.userid})`);
    }
    return;
  }

  if (action === "add") {
    const [userid, ip] = rest;
    if (!userid || !ip) {
      console.error(usage);
      process.exit(1);
    }
    if (userid.length < 40 || userid.length > 50) {
      console.error(
        `dora reserve: '${userid}' doesn't look like a Carrier userid (expected ~44 base58 chars). Refusing.`
      );
      process.exit(1);
    }
    if (!isValidIPv4(ip) || !ip.startsWith("10.86.")) {
      console.error(`dora reserve: '${ip}' is not an address in 10.86.0.0/16. Refusing.`);
      process.exit(1);
    }
    let added;
    try {
      added = store.add({ userid, ip, name: opts.name, reason: opts.reason });
    } catch (err) {
      console.error(`dora reserve: ${(err as Error).message}`);
      process.exit(1);
    }
    console.log(`reserved ${added.ip} for ${added.name ?? added.userid} in ${file}`);
    const recs = roster();
    const holder = recs.find((x) => x.virtualIp === ip);
    const mine = recs.find((x) => x.userid === userid);
    if (holder && holder.userid !== userid) {
      console.warn(
        `warning: ${ip} is currently held by ${holder.name} (${holder.userid.slice(0, 12)}...). ` +
        `It will be moved to a free address when ${added.name ?? "the reserved node"} next registers.`
      );
    }
    if (mine && mine.virtualIp !== ip) {
      console.warn(
        `note: ${mine.name} is registered at ${mine.virtualIp}; it moves to ${ip} at its next register. ` +
        `Anything pointing at ${mine.virtualIp} needs updating.`
      );
    }
    return;
  }

  if (action === "remove" || action === "rm") {
    const [key] = rest;
    if (!key) {
      console.error(usage);
      process.exit(1);
    }
    const gone = store.remove(key);
    if (!gone) {
      console.error(`dora reserve: no local reservation for '${key}' in ${file}`);
      process.exit(1);
    }
    console.log(`removed reservation ${gone.ip} → ${gone.name ?? gone.userid}. The node keeps the address it has.`);
    return;
  }

  console.error(`dora reserve: unknown action '${action}'\n${usage}`);
  process.exit(1);
}

async function main(): Promise<void> {
  // Subcommand dispatch: `dora friend-add ...` is a one-shot that
  // edits the friend store and exits without starting the server.
  // Everything else falls through to the server-startup path below.
  const subcommand = process.argv[2];
  if (subcommand === "friend-add") {
    const positionals = process.argv
      .slice(3)
      .filter((a) => !a.startsWith("--") && process.argv[process.argv.indexOf(a) - 1] !== "--data-dir");
    const dataDir = resolve(arg("data-dir", defaultDataDir())!);
    mkdirSync(dataDir, { recursive: true });
    cmdFriendAdd(dataDir, positionals);
    return;
  }
  if (subcommand === "reserve") {
    cmdReserve(process.argv.slice(3));
    return;
  }

  // Default data-dir is ~/.dora (matches the package name). For
  // backward compat: if ~/.dora doesn't exist but the legacy
  // ~/.decent-registry does (we were called "decent-registry"
  // before being renamed to dora), use the legacy path so an
  // upgrading operator keeps their identity, roster, and friend
  // store without manual migration.
  const dataDir = resolve(arg("data-dir", defaultDataDir())!);
  mkdirSync(dataDir, { recursive: true });
  const lock = acquireLock(dataDir);
  const rosterFile = resolve(dataDir, "roster.yaml");
  const keyFile = resolve(dataDir, "keypair.json");

  // A dora's segment IS its authority. Defaulting to the whole /16 meant a
  // dora started without flags silently claimed every other dora's range and
  // handed out IPs inside it — the collision that put nodes in two registries'
  // segments at once. Federated deployments must say what they own.
  if (!arg("range-start") || !arg("range-end")) {
    console.error(
      "dora: --range-start and --range-end are required.\n" +
      "  A registry is authoritative only for the segment it declares; without one it\n" +
      "  would claim the whole 10.86.0.0/16 and collide with every sibling registry.\n" +
      "  Public federation segments:\n" +
      "    dora-beagle  --range-start 10.86.64.10  --range-end 10.86.127.254\n" +
      "    dora-sh      --range-start 10.86.128.10 --range-end 10.86.191.254\n" +
      "    dora-tokyo   --range-start 10.86.192.10 --range-end 10.86.254.254\n" +
      "  A private registry should pick a block no public dora owns (e.g. 10.86.1.10–63.254)\n" +
      "  and keep it non-overlapping."
    );
    process.exit(2);
  }

  const store = new RegistryStore(rosterFile);
  // Reserved addresses (dora reserve add|list|remove). Read by the allocator
  // so nextFree skips them, and by the server for every register.
  const reservations = new ReservationStore(resolve(dataDir, "reservations.yaml"));
  for (const p of reservations.problems) console.warn(`registry reservations: ${p}`);
  const allocator = new IpAllocator(store, {
    rangeStart: arg("range-start"),
    rangeEnd: arg("range-end"),
    reservations,
  });

  // Bootstrap nodes — same default set as decentlan. Operators who want
  // a private registry can edit this list or pass --bootstrap (not
  // wired up yet in v0.1).
  // Ordered with US relays first — must match decentlan's
  // DEFAULT_BOOTSTRAP_NODES order so dora and its clients land on
  // the same TCP relay set. Without this, dora here on a US Mac
  // ended up connected only to 47.100.x (Alibaba Shanghai) and
  // every US client connected to AWS US-East — no shared relay,
  // no path for net_crypto handshake, dora always offline from
  // clients' perspective. Clients in CN/SG can still reach dora
  // via the fallback nodes later in the list.
  // MUST stay in sync with decentlan's DEFAULT_BOOTSTRAP_NODES (config/loader.ts).
  // A thin subset made the dora fail to join Carrier from some hosts (the
  // port-443 node below is the one that punches through restrictive firewalls);
  // a client and its dora landing on different relay sets = dora "offline" from
  // the client's view. Keep all 9, same order.
  const DEFAULT_BOOTSTRAPS = [
    { host: "13.58.208.50", port: 33445, pk: "89vny8MrKdDKs7Uta9RdVmspPjnRMdwMmaiEW27pZ7gh" },
    { host: "18.216.102.47", port: 33445, pk: "G5z8MqiNDFTadFUPfMdYsYtkUDbX5mNCMVHMZtsCnFeb" },
    { host: "18.216.6.197", port: 33445, pk: "H8sqhRrQuJZ6iLtP2wanxt4LzdNrN2NNFnpPdq1uJ9n2" },
    { host: "54.193.141.205", port: 33445, pk: "7TfZWZNV8vnBxxWzJXuvKgX2QyKkLpg2oXx3LQ5tg8LW" },
    { host: "154.64.235.176", port: 33445, pk: "GdNtV2N74fZnLjhH7NhQ18nGdxb1k8jRM9dQaK7WnxmL" },
    { host: "52.74.215.181", port: 33445, pk: "Xv6d34WaUw9bPn7YihzVAFw7D2igbQJZ3jwmzzfYVFV" },
    { host: "47.100.103.201", port: 33445, pk: "CX1XH419p4xJ5SV4KvDxBeKYSRdMJW9QpdWJY8owUxHd" },
    { host: "52.83.171.135", port: 443, pk: "5tuHgK1Q4CYf4K5PutsEPK5E3Z7cbtEBdx7LwmdzqXHL" },
    { host: "52.83.191.228", port: 33445, pk: "3khtxZo89SBScAMaHhTvD68pPHiKxgZT6hTCSZZVgNEm" },
  ];

  // Express nodes deliver friend-requests for a recipient that is
  // offline at the moment the request is sent. The dora server also
  // needs to fetch pending requests from express on startup — without
  // these, a decentlan client's `agentnet friend-request` flow
  // appears to succeed but the dora-side onFriendRequest handler
  // never fires.
  const DEFAULT_EXPRESSES = [
    // lens PRIMARY so dora replies land where every client (incl. old
    // lens-only ones) can pull them; tokyo is the dedicated relay kept as a
    // hot standby. peer >= 0.1.25 pulls from BOTH. See the matching list in
    // decentlan's loader.ts.
    { host: "lens.beagle.chat", port: 443, pk: "ECbs4GxwGzxGerNkmqDJFibEmevu8jAXqAZtikccvD95" },
    { host: "tokyo.fi.chat", port: 8443, pk: "EzpBtoUkjeMQfuLGWwTUbvzCn9rK4J648Ziy21EKxefo" },
  ];

  const peer = await Peer.create({
    keyFile,
    udpPort: (() => {
      const raw = arg("udp-port");
      if (raw === undefined) return undefined;
      const port = Number.parseInt(raw, 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`invalid --udp-port '${raw}' (expected 1..65535)`);
      }
      return port;
    })(),
    compatibilityMode: "legacy",
    bootstrapNodes: DEFAULT_BOOTSTRAPS,
    expressNodes: DEFAULT_EXPRESSES,
  });
  await peer.start();
  console.log(`registry identity: address=${peer.address()} userid=${peer.userid()}`);
  console.log(`registry roster file: ${rosterFile}`);
  console.log(
    `registry reservations: ${reservations.listLocal().length} local, ` +
    `${reservations.effective().length - reservations.listLocal().length} replicated`
  );
  console.log(`registry pool start: ${arg("range-start") ?? "10.86.1.10"} end: ${arg("range-end") ?? "10.86.254.254"}`);

  await peer.joinNetwork();
  await peer.announceSelf(15000).catch((err) => {
    console.warn(`self-announce warning: ${(err as Error).message}`);
  });

  // --peers <userid>[=<address>],... — sibling registries to replicate from,
  // so this dora can answer for their segments too and one dora going down
  // isn't a network-wide resolution outage. Supply the address the first time
  // so the two can friend each other; afterwards the userid alone is enough.
  const siblings = (arg("peers") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      // <userid>[=<address>][#<name>] — the name is only a log label.
      const [head, name] = entry.split("#");
      const [userid, address] = head!.split("=");
      return {
        userid: userid!.trim(),
        address: address?.trim() || undefined,
        name: name?.trim() || undefined,
      };
    })
    .filter((s) => s.userid.length > 0);
  if (siblings.length > 0) {
    console.log(`registry replication: ${siblings.map((s) => s.userid.slice(0, 12)).join(", ")}`);
  }

  const server = new RegistryServer({
    peer,
    store,
    allocator,
    verbose: flag("verbose"),
    siblings,
    // A registry that is usually unreachable still owns a segment nobody else
    // can allocate from, so its downtime is the network's. Keep the record.
    availabilityFile: resolve(dataDir, "sibling-availability.yaml"),
    syncIntervalMs: Number(arg("sync-interval-ms")) || undefined,
    replicaTtlMs: Number(arg("replica-ttl-ms")) || undefined,
    reservations,
    reservationTtlMs: Number(arg("reservation-ttl-ms")) || undefined,
  });
  server.start();

  // Periodic capacity + health line: how much of our segment is spoken for,
  // any ambiguous address, and which siblings are actually answering.
  const reportTimer = setInterval(() => {
    const owned = store.listOwned().length;
    const cap = allocator.capacity();
    console.log(
      `[registry] segment ${allocator.segment()} — ${owned}/${cap} used ` +
      `(${((owned / cap) * 100).toFixed(2)}%), ${store.list().length - owned} replicated`
    );
    for (const c of store.findIpConflicts()) {
      console.log(`[registry] CONFLICT ${c.virtualIp}: ${c.heldByName} vs ${c.claimedByName}`);
    }
    for (const { reservation: r, holder } of server.reservationConflicts()) {
      console.log(`[registry] CONFLICT ${r.ip} reserved for ${r.name ?? r.userid.slice(0, 12)}, held by ${holder.name}`);
    }
    for (const line of server.availabilitySummary()) console.log(`[registry] sibling ${line}`);
  }, 10 * 60_000);
  reportTimer.unref?.();

  // Read-only status UI. The federation was operated blind — which registries
  // answer, how much of a band is spoken for, whether two identities claim one
  // address — all of it needed ssh and hand-parsed YAML, which is why an
  // overlap went unnoticed until nodes collided. Loopback unless --http-host.
  const httpPort = Number(arg("http-port"));
  if (Number.isFinite(httpPort) && httpPort > 0) {
    const startedAt = Date.now();
    const siblingNames = new Map(siblings.filter((s) => s.name).map((s) => [s.userid, s.name!]));
    startStatusServer({
      port: httpPort,
      host: arg("http-host"),
      log: (m) => console.log(`[registry] ${m}`),
      build: () =>
        buildStatus({
          store,
          allocator,
          availability: server.availabilityLog(),
          userid: peer.userid(),
          address: peer.address(),
          name: arg("name"),
          startedAt,
          siblingNames,
          reservations,
        }),
    });
  }

  console.log("registry ready — clients should configure registry.userid in decentlan's config.yaml");

  // Graceful shutdown.
  const stop = async (): Promise<void> => {
    console.log("\nshutting down registry");
    try {
      await peer.stop();
    } finally {
      lock.release();
    }
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Best-effort cleanup on unhandled exit paths (uncaught exception,
  // process.exit elsewhere). The lock-acquire stale check covers
  // crashes that don't reach this handler, so this is just polish.
  process.on("exit", () => lock.release());

  // Hold the process open.
  await new Promise<never>(() => {});
}

main().catch((err) => {
  console.error("registry failed:", err);
  process.exit(1);
});
