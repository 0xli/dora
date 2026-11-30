/**
 * Registry status — what this dora knows about the network, as data.
 *
 * The federation was operated blind: which registries were answering, how
 * much of a band was spoken for, whether two identities were fighting over
 * an address — all of it had to be reconstructed by hand from ssh + YAML.
 * That is why an overlap went unnoticed until nodes collided. This assembles
 * the same picture in one place so it can be read at a glance and served
 * over HTTP.
 */

import type { RegistryStore, IpConflict } from "./store.js";
import type { IpAllocator } from "./allocator.js";
import type { AvailabilityLog, SiblingAvailability } from "./availability.js";
import type { RegistryRecord } from "./types.js";
import type { ReservationStore } from "./reservations.js";

/** One reservation as the status page shows it.
 *  - held: the reserved node is on its address
 *  - unused: nobody is on it yet (the node hasn't registered here)
 *  - elsewhere: the reserved node is registered at a different address and
 *    moves onto its reservation at its next register
 *  - conflict: another identity holds the reserved address */
export interface ReservationStatus {
  userid: string;
  ip: string;
  name?: string;
  reason?: string;
  origin: "local" | "replica";
  replicatedFrom?: string;
  state: "held" | "unused" | "elsewhere" | "conflict";
  holderName?: string;
  holderUserid?: string;
  currentIp?: string;
}

export interface RegistryStatus {
  self: {
    userid: string;
    address: string;
    name?: string;
    segment: string;
    capacity: number;
    /** Records we are authoritative for AND that fall inside our band. */
    used: number;
    usedPct: number;
    /** Held with an owned flag but outside our band — legacy of the old
     *  whole-/16 default. Not vouched for, not replicated out. */
    outOfBand: number;
    replicasHeld: number;
    startedAt: string;
    uptimeMs: number;
  };
  siblings: Array<
    SiblingAvailability & {
      uptimeRatio: number | null;
      /** Records in the roster that came from this sibling. */
      recordsFrom: number;
    }
  >;
  /** Every record this registry can answer for, own or replicated. */
  records: Array<
    Pick<RegistryRecord, "userid" | "name" | "virtualIp" | "registeredAt" | "lastSeenAt"> & {
      origin: "self" | "replica" | "out-of-band";
      replicatedFrom?: string;
    }
  >;
  conflicts: IpConflict[];
  /** Reserved addresses in force here, local and replicated. */
  reservations: ReservationStatus[];
  /** Reservations ignored because they clash with an earlier one, and
   *  malformed entries skipped in reservations.yaml. */
  reservationIssues: string[];
  /** Coverage per /16 band, so it is obvious at a glance whether a band
   *  would still resolve if its owner went down. */
  coverage: Array<{ band: string; records: number; fromSelf: boolean }>;
  generatedAt: string;
}

const BANDS: Array<{ name: string; lo: number; hi: number }> = [
  { name: "10.86.1-63 (dora-mac)", lo: 1, hi: 63 },
  { name: "10.86.64-127 (dora-beagle)", lo: 64, hi: 127 },
  { name: "10.86.128-191 (dora-sh)", lo: 128, hi: 191 },
  { name: "10.86.192-254 (dora-tokyo)", lo: 192, hi: 254 },
];

const thirdOctet = (ip: string): number => Number(ip.split(".")[2] ?? -1);

export function buildStatus(opts: {
  store: RegistryStore;
  allocator: IpAllocator;
  availability: AvailabilityLog | null;
  userid: string;
  address: string;
  name?: string;
  startedAt: number;
  siblingNames?: Map<string, string>;
  reservations?: ReservationStore | null;
}): RegistryStatus {
  const { store, allocator, availability } = opts;
  const all = store.list();
  const owned = all.filter((r) => !r.replicatedFrom);
  const inBand = owned.filter((r) => allocator.ownsIp(r.virtualIp));
  const capacity = allocator.capacity();

  const recordsFrom = new Map<string, number>();
  for (const r of all) {
    if (!r.replicatedFrom) continue;
    recordsFrom.set(r.replicatedFrom, (recordsFrom.get(r.replicatedFrom) ?? 0) + 1);
  }

  return {
    self: {
      userid: opts.userid,
      address: opts.address,
      name: opts.name,
      segment: allocator.segment(),
      capacity,
      used: inBand.length,
      usedPct: capacity > 0 ? (inBand.length / capacity) * 100 : 0,
      outOfBand: owned.length - inBand.length,
      replicasHeld: all.length - owned.length,
      startedAt: new Date(opts.startedAt).toISOString(),
      uptimeMs: Date.now() - opts.startedAt,
    },
    siblings: (availability?.list() ?? []).map((s) => ({
      ...s,
      name: s.name ?? opts.siblingNames?.get(s.userid),
      uptimeRatio: availability?.uptimeRatio(s.userid) ?? null,
      recordsFrom: recordsFrom.get(s.userid) ?? 0,
    })),
    records: all
      .map((r) => ({
        userid: r.userid,
        name: r.name,
        virtualIp: r.virtualIp,
        registeredAt: r.registeredAt,
        lastSeenAt: r.lastSeenAt,
        origin: r.replicatedFrom
          ? ("replica" as const)
          : allocator.ownsIp(r.virtualIp)
            ? ("self" as const)
            : ("out-of-band" as const),
        replicatedFrom: r.replicatedFrom,
      }))
      .sort((a, b) => thirdOctet(a.virtualIp) - thirdOctet(b.virtualIp)),
    conflicts: store.findIpConflicts(),
    reservations: reservationStatus(store, opts.reservations ?? null),
    reservationIssues: reservationIssues(opts.reservations ?? null),
    coverage: BANDS.map((b) => {
      const records = all.filter((r) => {
        const o = thirdOctet(r.virtualIp);
        return o >= b.lo && o <= b.hi;
      }).length;
      return { band: b.name, records, fromSelf: allocator.ownsIp(`10.86.${b.lo}.10`) };
    }),
    generatedAt: new Date().toISOString(),
  };
}

function reservationStatus(store: RegistryStore, res: ReservationStore | null): ReservationStatus[] {
  if (!res) return [];
  res.reloadIfChanged();
  return res
    .effective()
    .map((r) => {
      const holder = store.findByIp(r.ip);
      const mine = store.get(r.userid);
      let state: ReservationStatus["state"];
      if (holder && holder.userid !== r.userid) state = "conflict";
      else if (holder) state = "held";
      else if (mine) state = "elsewhere";
      else state = "unused";
      return {
        userid: r.userid,
        ip: r.ip,
        name: r.name,
        reason: r.reason,
        origin: r.replicatedFrom ? ("replica" as const) : ("local" as const),
        replicatedFrom: r.replicatedFrom,
        state,
        holderName: holder?.name,
        holderUserid: holder?.userid,
        currentIp: mine?.virtualIp,
      };
    })
    .sort((a, b) => thirdOctet(a.ip) - thirdOctet(b.ip));
}

function reservationIssues(res: ReservationStore | null): string[] {
  if (!res) return [];
  return [
    ...res.problems,
    ...res.clashes().map(
      (c) =>
        `ignored ${c.shadowed.ip} → ${c.shadowed.name ?? c.shadowed.userid.slice(0, 12)}` +
        `${c.shadowed.replicatedFrom ? ` (from ${c.shadowed.replicatedFrom.slice(0, 12)})` : ""}: ` +
        `${c.why === "same-ip" ? "address" : "userid"} already reserved (${c.kept.ip} → ` +
        `${c.kept.name ?? c.kept.userid.slice(0, 12)})`
    ),
  ];
}
