/**
 * A node's mesh address never changes unless it asks, and reserved
 * addresses belong to one userid only.
 *
 * Incident (ops P1): on 2026-10-11 userid 72a4A7aw… — registered as
 * nv4090-wsl at 10.86.42.79 — re-registered as "Ivy" with replace=true and
 * no requested IP. The register path fell through to nextFree() and moved it
 * to 10.86.1.13. On 11-28 its daemon applied the new address on a restart,
 * and 4090.beagle.chat was down ~26 h because a proxy still pointed at
 * .42.79. These tests pin the rules that stop that happening again.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Peer } from "@decentnetwork/peer";
import { RegistryStore } from "../src/store.js";
import { IpAllocator } from "../src/allocator.js";
import { RegistryServer } from "../src/server.js";
import { ReservationStore } from "../src/reservations.js";
import { buildStatus } from "../src/status.js";
import type { RegisterRequest, RegistryRecord, RegistryResponse } from "../src/types.js";

const IVY = "72a4A7awIvyIvyIvyIvyIvyIvyIvyIvyIvyIvyIvyIv"; // shape only
const OTHER = "OtherNodeOtherNodeOtherNodeOtherNodeOtherNo";
const THIRD = "ThirdNodeThirdNodeThirdNodeThirdNodeThirdNo";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dora-sticky-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// ── in-memory Carrier ─────────────────────────────────────────────────
type PacketHandler = (pkt: { pubkey: string; id: number; data: Uint8Array }) => void;
function fakeNet() {
  const handlers = new Map<string, PacketHandler>();
  const peer = (self: string): Peer =>
    ({
      onFriendRequest: () => undefined,
      acceptFriendRequest: async () => undefined,
      sendFriendRequest: async () => undefined,
      friends: () => [],
      sendText: async () => undefined,
      onCustomPacket: (h: PacketHandler) => handlers.set(self, h),
      sendCustomPacket: async (to: string, id: number, data: Uint8Array) => {
        const h = handlers.get(to);
        if (!h) throw new Error(`${to} offline`);
        setTimeout(() => h({ pubkey: self, id, data }), 0);
      },
    }) as unknown as Peer;
  return { peer };
}

function makeRegistry(
  name: string,
  range: [string, string],
  opts: { net?: ReturnType<typeof fakeNet>; userid?: string; siblings?: string[] } = {}
) {
  const store = new RegistryStore(join(dir, `${name}-roster.yaml`));
  const reservations = new ReservationStore(join(dir, `${name}-reservations.yaml`));
  const allocator = new IpAllocator(store, { rangeStart: range[0], rangeEnd: range[1], reservations });
  const net = opts.net ?? fakeNet();
  const server = new RegistryServer({
    peer: net.peer(opts.userid ?? name),
    store,
    allocator,
    reservations,
    siblings: (opts.siblings ?? []).map((userid) => ({ userid })),
  });
  return { store, reservations, allocator, server };
}

const reg = (
  server: RegistryServer,
  r: Partial<RegisterRequest> & { userid: string; name: string }
): RegistryResponse => server.handleRegister(r.userid, { op: "register", ...r });

const ipOf = (res: RegistryResponse): string => {
  if (res.op !== "register-ok") throw new Error(`expected register-ok, got ${JSON.stringify(res)}`);
  return res.record.virtualIp;
};

const rec = (userid: string, name: string, virtualIp: string): RegistryRecord => ({
  userid,
  name,
  virtualIp,
  registeredAt: new Date().toISOString(),
});

// ── 1. sticky by userid ───────────────────────────────────────────────
describe("sticky addresses", () => {
  it("regression 2026-10-11: rename with replace=true keeps the address", () => {
    const { server, store } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    // nv4090-wsl had 10.86.42.79; plenty of free addresses below it.
    expect(ipOf(reg(server, { userid: IVY, name: "nv4090-wsl", requestedIp: "10.86.42.79" }))).toBe(
      "10.86.42.79"
    );
    // The exact request that moved it: new name, replace, no requested IP.
    const res = reg(server, { userid: IVY, name: "Ivy", replace: true });
    expect(ipOf(res)).toBe("10.86.42.79");
    expect(store.get(IVY)).toMatchObject({ name: "Ivy", virtualIp: "10.86.42.79" });
    // The daemon restart that applied the change on 11-28: still the same.
    expect(ipOf(reg(server, { userid: IVY, name: "Ivy", replace: true }))).toBe("10.86.42.79");
    // And nextFree never offered it to anyone in between.
    expect(ipOf(reg(server, { userid: OTHER, name: "other" }))).toBe("10.86.1.10");
  });

  it("an allocated (not requested) address is sticky across renames too", () => {
    const { server } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reg(server, { userid: OTHER, name: "first" });
    const ip = ipOf(reg(server, { userid: IVY, name: "a" }));
    expect(ip).toBe("10.86.1.11");
    // Free the slot below it — the old code would now hand back .1.10.
    server.handleRegister(OTHER, { op: "register", userid: OTHER, name: "first", release: true });
    expect(ipOf(reg(server, { userid: IVY, name: "b", replace: true }))).toBe(ip);
  });

  it("a rename without replace is still refused", () => {
    const { server } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reg(server, { userid: IVY, name: "a" });
    const res = reg(server, { userid: IVY, name: "b" });
    expect(res.op).toBe("register-err");
  });

  it("the node can ask for a different address", () => {
    const { server } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reg(server, { userid: IVY, name: "a" });
    expect(ipOf(reg(server, { userid: IVY, name: "a", requestedIp: "10.86.5.5", replace: true }))).toBe(
      "10.86.5.5"
    );
  });

  it("release=true is the only way to get a fresh address without asking for one", () => {
    const { server } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    expect(ipOf(reg(server, { userid: IVY, name: "a", requestedIp: "10.86.9.9" }))).toBe("10.86.9.9");
    const res = reg(server, { userid: IVY, name: "a", release: true });
    expect(ipOf(res)).toBe("10.86.1.10");
  });

  it("re-asserting its own address with a rename is accepted (not 'held'/'out of range')", () => {
    const { server } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reg(server, { userid: IVY, name: "a", requestedIp: "10.86.42.79" });
    const res = reg(server, { userid: IVY, name: "Ivy", requestedIp: "10.86.42.79", replace: true });
    expect(ipOf(res)).toBe("10.86.42.79");
  });

  it("a node known here only as a sibling's replica keeps that address", () => {
    const { server, store } = makeRegistry("tokyo", ["10.86.192.10", "10.86.254.254"]);
    store.putReplicatedBatch([rec(IVY, "nv4090-wsl", "10.86.42.79")], "dora-mac");
    const res = reg(server, { userid: IVY, name: "Ivy", replace: true });
    expect(ipOf(res)).toBe("10.86.42.79");
  });

  it("rejects a malformed requested IP instead of throwing", () => {
    const { server } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    const res = reg(server, { userid: IVY, name: "a", requestedIp: "10.86.999.1" });
    expect(res.op).toBe("register-err");
  });
});

// ── 2. allocator: own address, reservations ───────────────────────────
describe("IpAllocator with owners and reservations", () => {
  it("acceptRequested accepts an address held by the same userid", () => {
    const { store, allocator } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    store.put(rec(IVY, "Ivy", "10.86.1.13"));
    expect(allocator.acceptRequested("10.86.1.13", IVY)).toBe(true);
    expect(allocator.acceptRequested("10.86.1.13", OTHER)).toBe(false);
    expect(allocator.acceptRequested("10.86.1.13")).toBe(false); // no caller → taken
  });

  it("nextFree skips reserved addresses", () => {
    const { reservations, allocator } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reservations.add({ userid: IVY, ip: "10.86.1.10" });
    reservations.add({ userid: OTHER, ip: "10.86.1.11" });
    expect(allocator.nextFree()).toBe("10.86.1.12");
  });

  it("a reserved address is accepted only for its userid — even out of band", () => {
    const { reservations, allocator } = makeRegistry("tokyo", ["10.86.192.10", "10.86.254.254"]);
    reservations.add({ userid: IVY, ip: "10.86.1.13" });
    expect(allocator.acceptRequested("10.86.1.13", IVY)).toBe(true);
    expect(allocator.acceptRequested("10.86.1.13", OTHER)).toBe(false);
    reservations.add({ userid: THIRD, ip: "10.86.200.1" });
    expect(allocator.acceptRequested("10.86.200.1", OTHER)).toBe(false);
  });
});

// ── 3. reservations at register time ──────────────────────────────────
describe("reservations", () => {
  it("another userid asking for a reserved address is refused with a clear reason", () => {
    const { server, reservations } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reservations.add({ userid: IVY, ip: "10.86.1.13", name: "gpu-59/Ivy", reason: "4090.beagle.chat upstream" });
    const res = reg(server, { userid: OTHER, name: "x", requestedIp: "10.86.1.13" });
    expect(res.op).toBe("register-err");
    const reason = (res as { reason: string }).reason;
    expect(reason).toMatch(/reserved for gpu-59\/Ivy/);
    expect(reason).toMatch(/4090\.beagle\.chat/);
    // Must not look like a range rejection, or the client would walk on.
    expect(reason).not.toMatch(/out of range/i);
  });

  it("the reserved userid always gets its address", () => {
    const { server, reservations } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reservations.add({ userid: IVY, ip: "10.86.1.13" });
    expect(ipOf(reg(server, { userid: IVY, name: "Ivy" }))).toBe("10.86.1.13");
    // Asking for something else, or releasing, doesn't override the pin.
    expect(ipOf(reg(server, { userid: IVY, name: "Ivy", requestedIp: "10.86.2.2", replace: true }))).toBe(
      "10.86.1.13"
    );
    expect(ipOf(reg(server, { userid: IVY, name: "Ivy", release: true }))).toBe("10.86.1.13");
  });

  it("a reservation moves a registered node onto its address at the next register", () => {
    const { server, reservations } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    reg(server, { userid: IVY, name: "Ivy", requestedIp: "10.86.42.79" });
    reservations.add({ userid: IVY, ip: "10.86.1.13" });
    // Same name, no replace — the move is the operator's, not the node's.
    expect(ipOf(reg(server, { userid: IVY, name: "Ivy" }))).toBe("10.86.1.13");
  });

  it("a stale owned record on the reserved address is moved off it (CONFLICT resolved)", () => {
    const { server, store, reservations } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    store.put(rec(OTHER, "squatter", "10.86.1.13"));
    reservations.add({ userid: IVY, ip: "10.86.1.13" });
    expect(server.reservationConflicts()).toHaveLength(1);

    expect(ipOf(reg(server, { userid: IVY, name: "Ivy" }))).toBe("10.86.1.13");
    expect(store.get(OTHER)!.virtualIp).toBe("10.86.1.10");
    expect(store.findIpConflicts()).toHaveLength(0);
    expect(server.reservationConflicts()).toHaveLength(0);
  });

  it("a stale replica on the reserved address is dropped", () => {
    const { server, store, reservations } = makeRegistry("tokyo", ["10.86.192.10", "10.86.254.254"]);
    store.putReplicatedBatch([rec(OTHER, "squatter", "10.86.1.13")], "dora-mac");
    reservations.add({ userid: IVY, ip: "10.86.1.13" });
    expect(ipOf(reg(server, { userid: IVY, name: "Ivy" }))).toBe("10.86.1.13");
    expect(store.get(OTHER)).toBeNull();
  });

  it("a node sitting on someone else's reserved address moves when it re-registers", () => {
    const { server, store, reservations } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    store.put(rec(OTHER, "squatter", "10.86.1.13"));
    reservations.add({ userid: IVY, ip: "10.86.1.13" });
    const ip = ipOf(reg(server, { userid: OTHER, name: "squatter" }));
    expect(ip).not.toBe("10.86.1.13");
    expect(ip).toBe("10.86.1.10");
  });

  it("a running server picks up `dora reserve` edits from another process", () => {
    const { server, store } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    // The CLI is a separate process with its own ReservationStore.
    const cli = new ReservationStore(join(dir, "mac-reservations.yaml"));
    cli.add({ userid: IVY, ip: "10.86.1.10" });
    // Make sure the mtime differs from the server's last read.
    const f = join(dir, "mac-reservations.yaml");
    const t = new Date(Date.now() + 2000);
    utimesSync(f, t, t);
    expect(ipOf(reg(server, { userid: OTHER, name: "x" }))).toBe("10.86.1.11");
    expect(store.get(OTHER)!.virtualIp).toBe("10.86.1.11");
  });
});

// ── 4. the reservation store ──────────────────────────────────────────
describe("ReservationStore", () => {
  it("persists, refuses duplicates, removes by userid or ip", () => {
    const file = join(dir, "reservations.yaml");
    const a = new ReservationStore(file);
    a.add({ userid: IVY, ip: "10.86.1.13", name: "gpu-59/Ivy", reason: "proxy upstream" });
    expect(() => a.add({ userid: OTHER, ip: "10.86.1.13" })).toThrow(/already reserved/);
    expect(() => a.add({ userid: IVY, ip: "10.86.1.14" })).toThrow(/already has a reservation/);
    expect(() => a.add({ userid: OTHER, ip: "10.86.1.300" })).toThrow(/invalid/);

    const b = new ReservationStore(file);
    expect(b.listLocal()).toEqual([
      expect.objectContaining({ userid: IVY, ip: "10.86.1.13", name: "gpu-59/Ivy", reason: "proxy upstream" }),
    ]);
    b.add({ userid: OTHER, ip: "10.86.1.14" });
    expect(b.remove("10.86.1.13")?.userid).toBe(IVY);
    expect(b.remove(OTHER)?.ip).toBe("10.86.1.14");
    expect(b.remove(OTHER)).toBeNull();
  });

  it("skips malformed and duplicate entries in a hand-edited file and says so", () => {
    const file = join(dir, "reservations.yaml");
    writeFileSync(
      file,
      [
        "reservations:",
        `  - { userid: ${IVY}, ip: 10.86.1.13 }`,
        `  - { userid: ${OTHER}, ip: 10.86.1.13 }`,
        `  - { userid: ${THIRD}, ip: not-an-ip }`,
        "",
      ].join("\n")
    );
    const s = new ReservationStore(file);
    expect(s.effective().map((r) => r.userid)).toEqual([IVY]);
    expect(s.problems).toHaveLength(2);
  });

  it("local reservations win over a sibling's clashing ones", () => {
    const s = new ReservationStore(join(dir, "reservations.yaml"));
    s.add({ userid: IVY, ip: "10.86.1.13" });
    s.mergeReplicated("sibA", [
      { userid: OTHER, ip: "10.86.1.13" }, // same ip, other userid
      { userid: IVY, ip: "10.86.1.99" }, // same userid, other ip
      { userid: THIRD, ip: "10.86.70.1" }, // fine
    ]);
    expect(s.forIp("10.86.1.13")!.userid).toBe(IVY);
    expect(s.forUserid(IVY)!.ip).toBe("10.86.1.13");
    expect(s.forIp("10.86.70.1")!.replicatedFrom).toBe("sibA");
    expect(s.clashes().map((c) => c.why).sort()).toEqual(["same-ip", "same-userid"]);
  });

  it("a sibling's snapshot replaces its previous one; stale sets expire", () => {
    const file = join(dir, "reservations.yaml");
    const s = new ReservationStore(file);
    s.mergeReplicated("sibA", [{ userid: IVY, ip: "10.86.1.13" }]);
    // Survives a restart (replica file).
    expect(new ReservationStore(file).forIp("10.86.1.13")?.userid).toBe(IVY);
    s.mergeReplicated("sibA", []);
    expect(s.forIp("10.86.1.13")).toBeNull();

    s.mergeReplicated("sibA", [{ userid: IVY, ip: "10.86.1.13" }]);
    expect(s.pruneStaleReplicas(24 * 3600_000)).toBe(0);
    expect(s.pruneStaleReplicas(24 * 3600_000, Date.now() + 25 * 3600_000)).toBe(1);
    expect(s.forIp("10.86.1.13")).toBeNull();
  });

  it("the replicated copies never leak into the operator's reservations.yaml", () => {
    const file = join(dir, "reservations.yaml");
    const s = new ReservationStore(file);
    s.add({ userid: IVY, ip: "10.86.1.13" });
    s.mergeReplicated("sibA", [{ userid: OTHER, ip: "10.86.70.1" }]);
    s.add({ userid: THIRD, ip: "10.86.1.14" });
    expect(readFileSync(file, "utf-8")).not.toContain(OTHER);
  });
});

// ── 5. replication between registries ────────────────────────────────
describe("reservation replication", () => {
  it("a sibling learns, honours (outside its band) and forgets a reservation", async () => {
    const net = fakeNet();
    const mac = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"], { net, userid: "dora-mac" });
    const tokyo = makeRegistry("tokyo", ["10.86.192.10", "10.86.254.254"], {
      net,
      userid: "dora-tokyo",
      siblings: ["dora-mac"],
    });
    mac.server.start();
    tokyo.server.start();
    try {
      mac.reservations.add({ userid: IVY, ip: "10.86.1.13", name: "gpu-59/Ivy", reason: "proxy" });
      // Enough local pins to need more than one page.
      for (let i = 0; i < 6; i++) {
        mac.reservations.add({ userid: `svc${i}`.padEnd(44, "x"), ip: `10.86.2.${i + 1}` });
      }
      await tokyo.server.syncNow();

      expect(tokyo.reservations.effective()).toHaveLength(7);
      expect(tokyo.reservations.forIp("10.86.1.13")).toMatchObject({
        userid: IVY,
        name: "gpu-59/Ivy",
        replicatedFrom: "dora-mac",
      });
      // Tokyo refuses the address to anyone else…
      const refused = reg(tokyo.server, { userid: OTHER, name: "x", requestedIp: "10.86.1.13" });
      expect((refused as { reason: string }).reason).toMatch(/reserved/);
      // …and gives it to Ivy even though it's in dora-mac's band.
      expect(ipOf(reg(tokyo.server, { userid: IVY, name: "Ivy" }))).toBe("10.86.1.13");
      // Tokyo doesn't re-publish what it replicated.
      const page = await new Promise<RegistryResponse>((resolve) => {
        // Ask tokyo directly from a third peer.
        const probe = net.peer("probe");
        probe.onCustomPacket((pkt) =>
          resolve(JSON.parse(Buffer.from(pkt.data).toString("utf-8").slice(5)))
        );
        void probe.sendCustomPacket(
          "dora-tokyo",
          162,
          Buffer.from('DORA:{"op":"reservations","offset":0}', "utf-8")
        );
      });
      expect(page).toMatchObject({ op: "reservations-ok", total: 0 });

      // Removing it at the origin propagates on the next round.
      mac.reservations.remove(IVY);
      await tokyo.server.syncNow();
      expect(tokyo.reservations.forIp("10.86.1.13")).toBeNull();
      expect(tokyo.reservations.effective()).toHaveLength(6);
    } finally {
      mac.server.stop();
      tokyo.server.stop();
    }
  });

  it("a replicated roster record squatting on a reserved address is refused", async () => {
    const net = fakeNet();
    const mac = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"], { net, userid: "dora-mac" });
    const tokyo = makeRegistry("tokyo", ["10.86.192.10", "10.86.254.254"], {
      net,
      userid: "dora-tokyo",
      siblings: ["dora-mac"],
    });
    mac.server.start();
    tokyo.server.start();
    try {
      mac.store.put(rec(OTHER, "squatter", "10.86.1.13"));
      mac.store.put(rec(THIRD, "fine", "10.86.1.20"));
      tokyo.reservations.add({ userid: IVY, ip: "10.86.1.13" });
      await tokyo.server.syncNow();
      expect(tokyo.store.get(THIRD)?.virtualIp).toBe("10.86.1.20");
      expect(tokyo.store.get(OTHER)).toBeNull();
    } finally {
      mac.server.stop();
      tokyo.server.stop();
    }
  });
});

// ── 6. status ─────────────────────────────────────────────────────────
describe("status: reservations section", () => {
  it("reports held / unused / elsewhere / conflict", () => {
    const { store, allocator, reservations } = makeRegistry("mac", ["10.86.1.10", "10.86.63.254"]);
    store.put(rec(IVY, "Ivy", "10.86.1.13"));
    store.put(rec(OTHER, "moved-away", "10.86.42.79"));
    store.put(rec("squatter".padEnd(44, "s"), "squatter", "10.86.1.30"));
    reservations.add({ userid: IVY, ip: "10.86.1.13", name: "gpu-59/Ivy" });
    reservations.add({ userid: OTHER, ip: "10.86.1.20" });
    reservations.add({ userid: THIRD, ip: "10.86.1.30" });
    reservations.add({ userid: "nobody".padEnd(44, "n"), ip: "10.86.1.40" });
    const st = buildStatus({
      store,
      allocator,
      availability: null,
      userid: "dora-mac",
      address: "addr",
      startedAt: Date.now(),
      reservations,
    });
    const by = Object.fromEntries(st.reservations.map((r) => [r.ip, r]));
    expect(by["10.86.1.13"]!.state).toBe("held");
    expect(by["10.86.1.20"]).toMatchObject({ state: "elsewhere", currentIp: "10.86.42.79" });
    expect(by["10.86.1.30"]).toMatchObject({ state: "conflict", holderName: "squatter" });
    expect(by["10.86.1.40"]!.state).toBe("unused");
    expect(st.reservationIssues).toEqual([]);
  });
});
