/**
 * Reserved addresses — userid → virtual IP pins for nodes whose address
 * other things depend on (service nodes behind a proxy, a GPU box a config
 * points at by IP).
 *
 * Why: a node's mesh address used to be whatever the allocator handed out on
 * its last register. On 2026-10-11 the 4090 re-registered under a new name
 * and got a new address; when its daemon later restarted onto that address a
 * proxy still pointing at the old one took 4090.beagle.chat down for ~26 h.
 * Sticky allocation (server.ts) stops a node's address changing on its own;
 * a reservation goes further: the address is never handed to anyone else,
 * and the reserved userid always gets it back, at every registry that knows
 * the reservation — even one whose band it is outside.
 *
 * Two files in the data dir:
 *  - `reservations.yaml` — the reservations THIS registry vouches for. The
 *    operator edits it with `dora reserve add|list|remove`; the running
 *    server picks changes up by mtime, no restart needed.
 *  - `reservations-replicated.yaml` — copies pulled from sibling registries,
 *    so a registry still honours a sibling's pins while that sibling is down.
 *    Each sibling's set is replaced wholesale on every successful sync (so a
 *    removal propagates), and dropped after a long TTL if the sibling stops
 *    answering.
 */

import { readFileSync, writeFileSync, mkdirSync, statSync } from "fs";
import { dirname } from "path";
import yaml from "js-yaml";

export interface Reservation {
  userid: string;
  ip: string;
  /** Who this is, for humans (e.g. "gpu-59/Ivy"). Not enforced. */
  name?: string;
  /** Why it's pinned (e.g. "4090.beagle.chat proxy upstream"). */
  reason?: string;
  createdAt?: string;
  /** Set on a copy pulled from a sibling registry: that sibling's userid. */
  replicatedFrom?: string;
  replicatedAt?: string;
}

/** Two reservations that can't both hold — same address for two userids, or
 *  two addresses for one userid. The earlier one (local first, then siblings
 *  in the order they were first seen) wins; the other is reported here. */
export interface ReservationClash {
  kept: Reservation;
  shadowed: Reservation;
  why: "same-ip" | "same-userid";
}

interface LocalFile {
  reservations?: Reservation[];
}
interface ReplicaFile {
  replicated?: Reservation[];
}

export function isValidIPv4(ip: unknown): ip is string {
  if (typeof ip !== "string") return false;
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

const clean = (r: Reservation): Reservation => {
  const out: Reservation = { userid: r.userid, ip: r.ip };
  if (r.name) out.name = String(r.name);
  if (r.reason) out.reason = String(r.reason);
  if (r.createdAt) out.createdAt = r.createdAt;
  return out;
};

export class ReservationStore {
  private local: Reservation[] = [];
  /** Sibling userid → that sibling's reservations, in first-seen order. */
  private replicas = new Map<string, Reservation[]>();
  private localMtime = -1;
  private effectiveCache: { list: Reservation[]; clashes: ReservationClash[] } | null = null;
  /** Malformed entries skipped on the last load — surfaced in status. */
  problems: string[] = [];

  constructor(
    private filePath: string,
    private replicaPath: string = filePath.replace(/\.ya?ml$/, "") + "-replicated.yaml"
  ) {
    this.loadLocal();
    this.loadReplicas();
  }

  // ── persistence ──────────────────────────────────────────────────────

  private mtime(): number {
    try {
      return statSync(this.filePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  private loadLocal(): void {
    this.localMtime = this.mtime();
    this.problems = [];
    let content: string;
    try {
      content = readFileSync(this.filePath, "utf-8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.local = [];
        this.effectiveCache = null;
        return;
      }
      throw err;
    }
    const parsed = (yaml.load(content) as LocalFile | null) ?? {};
    const out: Reservation[] = [];
    for (const r of Array.isArray(parsed.reservations) ? parsed.reservations : []) {
      if (!r || typeof r.userid !== "string" || !r.userid || !isValidIPv4(r.ip)) {
        this.problems.push(`skipped malformed reservation: ${JSON.stringify(r)}`);
        continue;
      }
      if (out.some((o) => o.ip === r.ip)) {
        this.problems.push(`skipped duplicate reservation for ${r.ip} (${r.userid.slice(0, 12)})`);
        continue;
      }
      if (out.some((o) => o.userid === r.userid)) {
        this.problems.push(`skipped second reservation for ${r.userid.slice(0, 12)} (${r.ip})`);
        continue;
      }
      out.push(clean(r));
    }
    this.local = out;
    this.effectiveCache = null;
  }

  private loadReplicas(): void {
    let content: string;
    try {
      content = readFileSync(this.replicaPath, "utf-8");
    } catch {
      return;
    }
    const parsed = (yaml.load(content) as ReplicaFile | null) ?? {};
    for (const r of Array.isArray(parsed.replicated) ? parsed.replicated : []) {
      if (!r?.replicatedFrom || !r.userid || !isValidIPv4(r.ip)) continue;
      const list = this.replicas.get(r.replicatedFrom) ?? [];
      list.push(r);
      this.replicas.set(r.replicatedFrom, list);
    }
    this.effectiveCache = null;
  }

  private persistLocal(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const out: LocalFile = { reservations: this.local.map(clean) };
    writeFileSync(this.filePath, yaml.dump(out, { lineWidth: -1 }), "utf-8");
    this.localMtime = this.mtime();
    this.effectiveCache = null;
  }

  private persistReplicas(): void {
    mkdirSync(dirname(this.replicaPath), { recursive: true });
    const out: ReplicaFile = { replicated: [...this.replicas.values()].flat() };
    writeFileSync(this.replicaPath, yaml.dump(out, { lineWidth: -1 }), "utf-8");
    this.effectiveCache = null;
  }

  /** Re-read `reservations.yaml` if the CLI changed it under a running
   *  server. Cheap (one stat); called before every decision that uses it. */
  reloadIfChanged(): boolean {
    if (this.mtime() === this.localMtime) return false;
    this.loadLocal();
    return true;
  }

  // ── queries ──────────────────────────────────────────────────────────

  /** Reservations this registry vouches for (what it sends to siblings). */
  listLocal(): Reservation[] {
    return this.local.map((r) => ({ ...r }));
  }

  /** The reservations actually in force, local first. Clashing entries are
   *  dropped from the list and reported in `clashes()`. */
  effective(): Reservation[] {
    return this.compute().list;
  }

  clashes(): ReservationClash[] {
    return this.compute().clashes;
  }

  private compute(): { list: Reservation[]; clashes: ReservationClash[] } {
    if (this.effectiveCache) return this.effectiveCache;
    const list: Reservation[] = [];
    const clashes: ReservationClash[] = [];
    const byIp = new Map<string, Reservation>();
    const byUser = new Map<string, Reservation>();
    const all = [...this.local, ...[...this.replicas.values()].flat()];
    for (const r of all) {
      const ipHolder = byIp.get(r.ip);
      const userHolder = byUser.get(r.userid);
      if (ipHolder && ipHolder.userid === r.userid) continue; // same pin twice — fine
      if (ipHolder) {
        clashes.push({ kept: ipHolder, shadowed: r, why: "same-ip" });
        continue;
      }
      if (userHolder) {
        clashes.push({ kept: userHolder, shadowed: r, why: "same-userid" });
        continue;
      }
      byIp.set(r.ip, r);
      byUser.set(r.userid, r);
      list.push(r);
    }
    this.effectiveCache = { list, clashes };
    return this.effectiveCache;
  }

  forIp(ip: string): Reservation | null {
    return this.effective().find((r) => r.ip === ip) ?? null;
  }

  forUserid(userid: string): Reservation | null {
    return this.effective().find((r) => r.userid === userid) ?? null;
  }

  // ── local edits (CLI) ────────────────────────────────────────────────

  /** Add a reservation this registry vouches for. Throws on a bad IP or if
   *  the address or the userid is already reserved locally. */
  add(r: { userid: string; ip: string; name?: string; reason?: string }): Reservation {
    this.reloadIfChanged();
    if (!r.userid) throw new Error("userid is required");
    if (!isValidIPv4(r.ip)) throw new Error(`invalid IPv4: ${r.ip}`);
    const ipHolder = this.local.find((o) => o.ip === r.ip);
    if (ipHolder) {
      throw new Error(
        `${r.ip} is already reserved for ${ipHolder.name ?? ipHolder.userid}` +
          (ipHolder.userid === r.userid ? "" : ` (${ipHolder.userid})`)
      );
    }
    const userHolder = this.local.find((o) => o.userid === r.userid);
    if (userHolder) {
      throw new Error(
        `${r.userid} already has a reservation (${userHolder.ip}); remove it first`
      );
    }
    const rec = clean({ ...r, createdAt: new Date().toISOString() });
    this.local.push(rec);
    this.persistLocal();
    return rec;
  }

  /** Remove a local reservation by userid or IP. Returns it, or null. */
  remove(key: string): Reservation | null {
    this.reloadIfChanged();
    const i = this.local.findIndex((r) => r.userid === key || r.ip === key);
    if (i < 0) return null;
    const [gone] = this.local.splice(i, 1);
    this.persistLocal();
    return gone ?? null;
  }

  // ── replication ──────────────────────────────────────────────────────

  /** Replace one sibling's reservations with a full snapshot it just sent.
   *  Wholesale replacement is what makes a removal on the sibling propagate. */
  mergeReplicated(fromUserid: string, list: Reservation[], now = new Date()): number {
    const at = now.toISOString();
    const seen = new Set<string>();
    const next: Reservation[] = [];
    for (const r of list) {
      if (!r || typeof r.userid !== "string" || !r.userid || !isValidIPv4(r.ip)) continue;
      if (seen.has(r.ip) || seen.has(`u:${r.userid}`)) continue;
      seen.add(r.ip);
      seen.add(`u:${r.userid}`);
      next.push({ ...clean(r), replicatedFrom: fromUserid, replicatedAt: at });
    }
    const had = this.replicas.has(fromUserid);
    if (next.length === 0) this.replicas.delete(fromUserid);
    else this.replicas.set(fromUserid, next);
    // Rewritten every round even when unchanged: replicatedAt is the TTL
    // clock and must survive a restart. A handful of entries, once a minute.
    if (had || next.length) this.persistReplicas();
    return next.length;
  }

  /** Drop a sibling's reservations if it hasn't re-asserted them within
   *  `ttlMs`. Long by default (24 h): a pin should outlive a sibling outage. */
  pruneStaleReplicas(ttlMs: number, now: number = Date.now()): number {
    let dropped = 0;
    for (const [from, list] of this.replicas) {
      const at = Math.max(...list.map((r) => (r.replicatedAt ? Date.parse(r.replicatedAt) : 0)));
      if (!Number.isFinite(at) || now - at > ttlMs) {
        this.replicas.delete(from);
        dropped += list.length;
      }
    }
    if (dropped) this.persistReplicas();
    return dropped;
  }
}
