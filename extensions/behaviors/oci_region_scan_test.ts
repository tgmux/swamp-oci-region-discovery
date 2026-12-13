/**
 * Unit tests for @dodgy-cloud/oci-region-scan. OCI is replaced by a fake
 * connection passed through `_oci`; no network calls are made.
 *
 * Addresses come from the documentation ranges (RFC 5737, RFC 3849); OCIDs
 * are made up.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import {
  behavior,
  type Connection,
  type OciApi,
  PROBE_QUERY,
  type SearchItem,
} from "./oci_region_scan.ts";

const TENANCY = "ocid1.tenancy.oc1..aaaatest";

type Handler = (arg: unknown, signal: AbortSignal) => unknown;

interface Call {
  region: string;
  method: string;
  arg: unknown;
}

/**
 * Fake OCI. Handlers are keyed `<region>:<method>`, with `*` as a region
 * wildcard; a call with no handler fails the test.
 */
class FakeOci implements Connection {
  tenancyId = TENANCY;
  region: string | null = null;
  opened: string[] = [];
  closed: string[] = [];
  calls: Call[] = [];

  constructor(private handlers: Record<string, Handler>) {}

  callsTo(method: string, region?: string): Call[] {
    return this.calls.filter((c) =>
      c.method === method && (region === undefined || c.region === region)
    );
  }

  api(region: string, signal: AbortSignal): OciApi {
    this.opened.push(region);
    const call = async (method: string, arg: unknown) => {
      // Recorded even when refused, so a test sees every call the scan tried
      // to make; like the real connection, none starts once aborted.
      this.calls.push({ region, method, arg });
      if (signal.aborted) throw signal.reason;
      const handler = this.handlers[`${region}:${method}`] ??
        this.handlers[`*:${method}`];
      if (!handler) throw new Error(`Unexpected call: ${region} ${method}`);
      return await handler(arg, signal);
    };
    return {
      listRegions: () => call("listRegions", null) as never,
      listRegionSubscriptions: (t) =>
        call("listRegionSubscriptions", t) as never,
      searchResources: (query, page) =>
        call("searchResources", { query, page }) as never,
      getPublicIp: (id) => call("getPublicIp", id) as never,
      getPrivateIp: (id) => call("getPrivateIp", id) as never,
      getIpv6: (id) => call("getIpv6", id) as never,
      close: () => {
        this.closed.push(region);
      },
    };
  }
}

/** A call that never answers, rejecting only when its signal aborts. */
function hang(_arg: unknown, signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

/** An OCI-style service error. */
function ociError(statusCode: number, serviceCode: string, message: string) {
  return Object.assign(new Error(message), { statusCode, serviceCode });
}

function found(...items: SearchItem[]) {
  return () => ({ items });
}

/**
 * Baseline tenancy: home us-ashburn-1, also subscribed to us-phoenix-1,
 * eu-frankfurt-1 not subscribed, every subscribed region empty. Tests
 * override what they need.
 */
function tenancy(overrides: Record<string, Handler> = {}): FakeOci {
  return new FakeOci({
    "us-ashburn-1:listRegions": () => [
      { key: "PHX", name: "us-phoenix-1" },
      { key: "FRA", name: "eu-frankfurt-1" },
      { key: "IAD", name: "us-ashburn-1" },
    ],
    "us-ashburn-1:listRegionSubscriptions": () => [
      {
        regionKey: "IAD",
        regionName: "us-ashburn-1",
        status: "READY",
        isHomeRegion: true,
      },
      {
        regionKey: "PHX",
        regionName: "us-phoenix-1",
        status: "READY",
        isHomeRegion: false,
      },
    ],
    "*:searchResources": found(),
    ...overrides,
  });
}

interface RunOptions {
  globalArgs?: Record<string, unknown>;
  timeoutSeconds?: number;
  signal?: AbortSignal;
  /** Records from earlier runs, keyed by instance name. */
  stored?: Record<string, Record<string, unknown>>;
}

function setup(fake: FakeOci, options: RunOptions = {}) {
  const test = createModelTestContext({
    globalArgs: {
      homeRegion: "us-ashburn-1",
      label: "test",
      skipRegions: [],
      ...options.globalArgs,
    },
    methodName: "scan",
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.stored ? { storedResources: options.stored } : {}),
  });
  const run = () =>
    behavior.methods.scan.execute(
      {
        concurrency: 6,
        // Bypasses the schema's minimum so timeout tests finish quickly.
        regionTimeoutSeconds: options.timeoutSeconds ?? 30,
        _oci: fake,
      },
      test.context as never,
    );
  const written = (name: string) =>
    test.getWrittenResources().find((r) => r.name === name)?.data as
      | Record<string, unknown>
      | undefined;
  return { ...test, run, written };
}

const VNIC = "ocid1.vnic.oc1.iad.vnic1";

Deno.test("finds active regions and records every public address", async () => {
  const fake = tenancy({
    "us-ashburn-1:searchResources": (arg) => {
      const { page } = arg as { page?: string };
      return page === undefined
        ? {
          items: [
            { resourceType: "Vcn", identifier: "ocid1.vcn.oc1.iad.v1" },
            { resourceType: "Vnic", identifier: VNIC },
            {
              resourceType: "PublicIp",
              identifier: "ocid1.publicip.oc1.iad.eph",
              availabilityDomain: "Uocm:US-ASHBURN-AD-1",
            },
          ],
          nextPage: "page-2",
        }
        : {
          items: [
            {
              resourceType: "PublicIp",
              identifier: "ocid1.publicip.oc1.iad.nat",
            },
            {
              resourceType: "PublicIp",
              identifier: "ocid1.publicip.oc1.iad.idle",
            },
            { resourceType: "Ipv6", identifier: "ocid1.ipv6.oc1.iad.v6" },
            {
              resourceType: "Vnic",
              identifier: "ocid1.vnic.oc1.iad.gone",
              lifecycleState: "TERMINATED",
            },
          ],
        };
    },
    "us-ashburn-1:getPublicIp": (id) =>
      ({
        "ocid1.publicip.oc1.iad.eph": {
          id,
          ipAddress: "203.0.113.10",
          lifetime: "EPHEMERAL",
          scope: "AVAILABILITY_DOMAIN",
          lifecycleState: "ASSIGNED",
          assignedEntityType: "PRIVATE_IP",
          assignedEntityId: "ocid1.privateip.oc1.iad.p1",
          privateIpId: "ocid1.privateip.oc1.iad.p1",
          availabilityDomain: "Uocm:US-ASHBURN-AD-1",
          compartmentId: "ocid1.compartment.oc1..c1",
        },
        "ocid1.publicip.oc1.iad.nat": {
          id,
          ipAddress: "198.51.100.5",
          lifetime: "EPHEMERAL",
          scope: "REGION",
          lifecycleState: "ASSIGNED",
          assignedEntityType: "NAT_GATEWAY",
          assignedEntityId: "ocid1.natgateway.oc1.iad.n1",
        },
        "ocid1.publicip.oc1.iad.idle": {
          id,
          ipAddress: "198.51.100.9",
          lifetime: "RESERVED",
          scope: "REGION",
          lifecycleState: "AVAILABLE",
          displayName: "spare",
        },
      } as Record<string, unknown>)[id as string],
    "us-ashburn-1:getPrivateIp": () => ({
      ipAddress: "10.0.0.10",
      vnicId: VNIC,
      subnetId: "ocid1.subnet.oc1.iad.s1",
      availabilityDomain: "Uocm:US-ASHBURN-AD-1",
    }),
    "us-ashburn-1:getIpv6": (id) => ({
      id,
      ipAddress: "2001:db8::1",
      lifecycleState: "AVAILABLE",
      vnicId: VNIC,
      subnetId: "ocid1.subnet.oc1.iad.s1",
    }),
  });
  const t = setup(fake);
  await t.run();

  // Every page was read, with the probe query.
  const searches = fake.callsTo("searchResources", "us-ashburn-1");
  assertEquals(searches.map((c) => c.arg), [
    { query: PROBE_QUERY, page: undefined },
    { query: PROBE_QUERY, page: "page-2" },
  ]);

  const summary = t.written("summary")!;
  assertEquals(summary.tenancyId, TENANCY);
  assertEquals(summary.tenancyHomeRegion, "us-ashburn-1");
  assertEquals(summary.enabledRegions, ["us-ashburn-1", "us-phoenix-1"]);
  assertEquals(summary.disabledRegions, ["eu-frankfurt-1"]);
  assertEquals(summary.activeRegions, ["us-ashburn-1"]);
  assertEquals(summary.complete, true);

  const iad = t.written("region-us-ashburn-1")!;
  assertEquals(iad.regionKey, "IAD");
  assertEquals(iad.isHomeRegion, true);
  assertEquals(iad.vcns, 1);
  assertEquals(iad.vnics, 1); // the terminated one doesn't count
  assertEquals(iad.publicIps, 3);
  assertEquals(iad.publicVnics, 1);
  assertEquals(iad.ipv6Addresses, 1);
  assertEquals(iad.active, true);

  const phx = t.written("region-us-phoenix-1")!;
  assertEquals(phx.active, false);
  assertEquals(phx.vcns, 0);

  const fra = t.written("region-eu-frankfurt-1")!;
  assertEquals(fra.subscriptionStatus, "NOT_SUBSCRIBED");
  assertEquals(fra.enabled, false);
  assertEquals(fra.vcns, null);
  assertEquals(fake.opened.includes("eu-frankfurt-1"), false);

  const ips = t.written("public-ips")!;
  assertEquals(ips.regions, ["us-ashburn-1", "us-phoenix-1"]);
  assertEquals(ips.ipv4Count, 3);
  assertEquals(ips.ipv6Count, 1);
  const byAddress = Object.fromEntries(
    (ips.addresses as Record<string, unknown>[]).map((a) => [a.address, a]),
  );
  assertEquals(byAddress["203.0.113.10"].privateIp, "10.0.0.10");
  assertEquals(byAddress["203.0.113.10"].vnicId, VNIC);
  assertEquals(byAddress["203.0.113.10"].lifetime, "EPHEMERAL");
  assertEquals(byAddress["198.51.100.5"].assignedEntityType, "NAT_GATEWAY");
  assertEquals(byAddress["198.51.100.5"].vnicId, null);
  assertEquals(byAddress["198.51.100.9"].assignedEntityType, null);
  assertEquals(byAddress["198.51.100.9"].displayName, "spare");
  assertEquals(byAddress["2001:db8::1"].family, "ipv6");
  assertEquals(ips.unresolved, []);

  // Every client opened was closed.
  assertEquals(fake.closed.sort(), fake.opened.sort());
});

Deno.test("a VCN alone, or a reserved IP alone, makes a region active", async () => {
  const fake = tenancy({
    "us-ashburn-1:searchResources": found({
      resourceType: "Vcn",
      identifier: "ocid1.vcn.oc1.iad.v1",
    }),
    "us-phoenix-1:searchResources": found({
      resourceType: "PublicIp",
      identifier: "ocid1.publicip.oc1.phx.r1",
    }),
    "us-phoenix-1:getPublicIp": (id) => ({
      id,
      ipAddress: "198.51.100.20",
      lifetime: "RESERVED",
      lifecycleState: "AVAILABLE",
    }),
  });
  const t = setup(fake);
  await t.run();
  assertEquals(t.written("summary")!.activeRegions, [
    "us-ashburn-1",
    "us-phoenix-1",
  ]);
});

Deno.test("skipRegions leaves a region unprobed and warns about unknown names", async () => {
  const fake = tenancy();
  const t = setup(fake, {
    globalArgs: { skipRegions: [" US-Phoenix-1 ", "us-phoneix-1"] },
  });
  await t.run();
  assertEquals(fake.callsTo("searchResources", "us-phoenix-1"), []);
  const phx = t.written("region-us-phoenix-1")!;
  assertEquals(phx.skipped, true);
  assertEquals(phx.vcns, null);
  assertEquals(t.written("summary")!.skippedRegions, ["us-phoenix-1"]);
  assert(
    t.getLogs().some((l) =>
      l.level === "warning" && JSON.stringify(l).includes("us-phoneix-1")
    ),
  );
});

Deno.test("a failing region is recorded and the rest of the scan carries on", async () => {
  const fake = tenancy({
    "us-phoenix-1:searchResources": () => {
      throw ociError(
        401,
        "NotAuthenticated",
        "The required information to complete authentication was not provided.",
      );
    },
    "us-ashburn-1:searchResources": found({
      resourceType: "Vnic",
      identifier: VNIC,
    }),
  });
  const t = setup(fake);
  await t.run();
  const phx = t.written("region-us-phoenix-1")!;
  assertEquals(phx.active, null);
  assertEquals(phx.vnics, null);
  assertStringIncludes(phx.error as string, "401 NotAuthenticated");
  const summary = t.written("summary")!;
  assertEquals(summary.complete, false);
  assertEquals(summary.activeRegions, ["us-ashburn-1"]);
  assertEquals(
    (summary.erroredRegions as { region: string }[]).map((e) => e.region),
    ["us-phoenix-1"],
  );
  // The errored region's addresses are unknown, so it isn't claimed.
  assertEquals(t.written("public-ips")!.regions, ["us-ashburn-1"]);
});

Deno.test("a region that never answers times out and is recorded", async () => {
  const fake = tenancy({ "us-phoenix-1:searchResources": hang });
  const t = setup(fake, { timeoutSeconds: 0.05 });
  await t.run();
  assertStringIncludes(
    t.written("region-us-phoenix-1")!.error as string,
    "Timed out",
  );
  assertEquals(fake.closed.includes("us-phoenix-1"), true);
});

Deno.test("a failing address lookup keeps the region's activity, without its addresses", async () => {
  const fake = tenancy({
    "us-ashburn-1:searchResources": found(
      { resourceType: "Vnic", identifier: VNIC },
      { resourceType: "PublicIp", identifier: "ocid1.publicip.oc1.iad.x" },
    ),
    "us-ashburn-1:getPublicIp": () => {
      throw ociError(429, "TooManyRequests", "slow down");
    },
  });
  const t = setup(fake);
  await t.run();
  const iad = t.written("region-us-ashburn-1")!;
  assertEquals(iad.active, true);
  assertEquals(iad.vnics, 1);
  assertEquals(iad.publicIps, 1);
  assertEquals(iad.publicVnics, null);
  assertEquals(iad.error, null);
  assertStringIncludes(iad.addressError as string, "TooManyRequests");
  const summary = t.written("summary")!;
  assertEquals(summary.activeRegions, ["us-ashburn-1"]);
  assertEquals(summary.complete, true);
  const ips = t.written("public-ips")!;
  assertEquals(ips.regions, ["us-phoenix-1"]);
  assertEquals(ips.complete, false);
  assertEquals(
    (ips.erroredRegions as { region: string }[]).map((e) => e.region),
    ["us-ashburn-1"],
  );
});

Deno.test("address lookups that run out of time keep the region active", async () => {
  const fake = tenancy({
    "us-ashburn-1:searchResources": found({
      resourceType: "PublicIp",
      identifier: "ocid1.publicip.oc1.iad.x",
    }),
    "us-ashburn-1:getPublicIp": hang,
  });
  const t = setup(fake, { timeoutSeconds: 0.05 });
  await t.run();
  const iad = t.written("region-us-ashburn-1")!;
  assertEquals(iad.active, true);
  assertStringIncludes(iad.addressError as string, "timed out");
});

Deno.test("gone addresses are dropped; unreadable IPv6 and private IPs are reported", async () => {
  const fake = tenancy({
    "us-ashburn-1:searchResources": found(
      { resourceType: "PublicIp", identifier: "ocid1.publicip.oc1.iad.dead" },
      { resourceType: "PublicIp", identifier: "ocid1.publicip.oc1.iad.ok" },
      { resourceType: "Ipv6", identifier: "ocid1.ipv6.oc1.iad.gone" },
    ),
    "us-ashburn-1:getPublicIp": (id) =>
      id === "ocid1.publicip.oc1.iad.dead"
        ? { id, ipAddress: "203.0.113.40", lifecycleState: "TERMINATED" }
        : {
          id,
          ipAddress: "203.0.113.41",
          lifecycleState: "ASSIGNED",
          assignedEntityType: "PRIVATE_IP",
          assignedEntityId: "ocid1.privateip.oc1.iad.lb",
        },
    "us-ashburn-1:getPrivateIp": () => {
      throw ociError(404, "NotAuthorizedOrNotFound", "not found");
    },
    "us-ashburn-1:getIpv6": () => {
      throw ociError(404, "NotAuthorizedOrNotFound", "not found");
    },
  });
  const t = setup(fake);
  await t.run();
  const ips = t.written("public-ips")!;
  assertEquals(
    (ips.addresses as { address: string }[]).map((a) => a.address),
    ["203.0.113.41"],
  );
  assertEquals(
    (ips.unresolved as { resourceType: string; identifier: string }[]).map((
      u,
    ) => [u.resourceType, u.identifier]),
    [
      ["Ipv6", "ocid1.ipv6.oc1.iad.gone"],
      ["PrivateIp", "ocid1.privateip.oc1.iad.lb"],
    ],
  );
  assertEquals(ips.complete, true);
});

Deno.test("subscriptions without a ready home region are refused", async () => {
  for (const subs of [[], [{ regionName: "us-ashburn-1", status: "READY" }]]) {
    const fake = tenancy({
      "us-ashburn-1:listRegionSubscriptions": () => subs,
    });
    const t = setup(fake);
    await assertRejects(() => t.run(), Error, "no ready home region");
    assertEquals(t.getWrittenResources(), []);
  }
});

Deno.test("cancelling while unsubscribed regions are queued starts no more work", async () => {
  const controller = new AbortController();
  const fake = tenancy({
    "us-ashburn-1:listRegions": () =>
      ["a", "b", "c", "d", "e", "f", "g", "us-ashburn-1", "us-phoenix-1"]
        .map((name) => ({ name })),
    "*:searchResources": (arg, signal) => {
      controller.abort(new Error("cancelled by user"));
      return hang(arg, signal);
    },
  });
  const t = setup(fake, { signal: controller.signal });
  await assertRejects(() => t.run(), Error, "cancelled by user");
  // Only the region that triggered the abort was searched.
  assertEquals(fake.callsTo("searchResources").length, 1);
});

Deno.test("an address that can't be read any more is reported as unresolved", async () => {
  const fake = tenancy({
    "us-ashburn-1:searchResources": found(
      { resourceType: "PublicIp", identifier: "ocid1.publicip.oc1.iad.gone" },
      { resourceType: "PublicIp", identifier: "ocid1.publicip.oc1.iad.ok" },
    ),
    "us-ashburn-1:getPublicIp": (id) => {
      if (id === "ocid1.publicip.oc1.iad.gone") {
        throw ociError(404, "NotAuthorizedOrNotFound", "not found");
      }
      return {
        id,
        ipAddress: "203.0.113.30",
        lifetime: "RESERVED",
        assignedEntityType: "PRIVATE_IP",
        assignedEntityId: "ocid1.privateip.oc1.iad.p9",
      };
    },
    // The private IP went away too: the address stays, without its VNIC.
    "us-ashburn-1:getPrivateIp": () => {
      throw ociError(404, "NotAuthorizedOrNotFound", "not found");
    },
  });
  const t = setup(fake);
  await t.run();
  const ips = t.written("public-ips")!;
  assertEquals(
    (ips.addresses as { address: string; vnicId: string | null }[]).map((
      a,
    ) => [a.address, a.vnicId]),
    [["203.0.113.30", null]],
  );
  assertEquals(
    (ips.unresolved as { identifier: string }[]).map((u) => u.identifier),
    ["ocid1.privateip.oc1.iad.p9", "ocid1.publicip.oc1.iad.gone"],
  );
  assertEquals(t.written("summary")!.complete, true);
});

Deno.test("a private IP shared by several public IPs is looked up once", async () => {
  const fake = tenancy({
    "us-ashburn-1:searchResources": found(
      { resourceType: "PublicIp", identifier: "a" },
      { resourceType: "PublicIp", identifier: "b" },
    ),
    // Not realistic for one private IP, but exercises the cache.
    "us-ashburn-1:getPublicIp": (id) => ({
      id,
      ipAddress: id === "a" ? "203.0.113.1" : "203.0.113.2",
      privateIpId: "ocid1.privateip.oc1.iad.shared",
      assignedEntityType: "PRIVATE_IP",
    }),
    "us-ashburn-1:getPrivateIp": () => ({
      ipAddress: "10.0.0.1",
      vnicId: VNIC,
    }),
  });
  const t = setup(fake);
  await t.run();
  assertEquals(fake.callsTo("getPrivateIp").length, 1);
});

Deno.test("throws without writing when every probed region fails", async () => {
  const fake = tenancy({
    "*:searchResources": () => {
      throw ociError(404, "NotAuthorizedOrNotFound", "no access");
    },
  });
  const t = setup(fake);
  await assertRejects(() => t.run(), Error, "Every probed region failed");
  assertEquals(t.getWrittenResources(), []);
});

Deno.test("a tenancy-level failure throws a clear error without writing", async () => {
  const fake = tenancy({
    "us-ashburn-1:listRegionSubscriptions": () => {
      throw ociError(401, "NotAuthenticated", "bad key");
    },
  });
  const t = setup(fake);
  await assertRejects(
    () => t.run(),
    Error,
    "Tenancy-level call in us-ashburn-1 failed",
  );
  assertEquals(t.getWrittenResources(), []);
  assertEquals(fake.closed, ["us-ashburn-1"]);
});

Deno.test("an unreachable home region times out instead of hanging", async () => {
  const fake = tenancy({ "us-ashburn-1:listRegions": hang });
  const t = setup(fake, { timeoutSeconds: 0.05 });
  await assertRejects(() => t.run(), Error, "timed out");
});

Deno.test("cancelling the run stops it instead of recording region errors", async () => {
  const controller = new AbortController();
  const fake = tenancy({
    "*:searchResources": (arg, signal) => {
      controller.abort(new Error("cancelled by user"));
      return hang(arg, signal);
    },
  });
  const t = setup(fake, { signal: controller.signal });
  await assertRejects(() => t.run(), Error, "cancelled by user");
  assertEquals(t.getWrittenResources(), []);
});

Deno.test("an errored region that was active last time stays on the list", async () => {
  const fake = tenancy({
    "us-phoenix-1:searchResources": () => {
      throw ociError(500, "InternalServerError", "oops");
    },
  });
  const t = setup(fake, {
    stored: {
      "region-us-phoenix-1": { lastKnownActive: true, error: null },
    },
  });
  await t.run();
  const summary = t.written("summary")!;
  assertEquals(summary.activeRegions, ["us-phoenix-1"]);
  assertEquals(summary.assumedActiveRegions, ["us-phoenix-1"]);
  assertEquals(t.written("region-us-phoenix-1")!.lastKnownActive, true);
});

Deno.test("a successful probe resets lastKnownActive to what it saw", async () => {
  const fake = tenancy();
  const t = setup(fake, {
    stored: { "region-us-phoenix-1": { lastKnownActive: true } },
  });
  await t.run();
  assertEquals(t.written("region-us-phoenix-1")!.lastKnownActive, false);
  assertEquals(t.written("summary")!.activeRegions, []);
});

Deno.test("a skipped region carries its last known state forward", async () => {
  const fake = tenancy();
  const t = setup(fake, {
    globalArgs: { skipRegions: ["us-phoenix-1"] },
    stored: { "region-us-phoenix-1": { lastKnownActive: true } },
  });
  await t.run();
  const phx = t.written("region-us-phoenix-1")!;
  assertEquals(phx.lastKnownActive, true);
  // Skipped regions never count as active.
  assertEquals(t.written("summary")!.activeRegions, []);
});

Deno.test("skipping every subscribed region writes an empty, complete result", async () => {
  const fake = tenancy();
  const t = setup(fake, {
    globalArgs: { skipRegions: ["us-ashburn-1", "us-phoenix-1"] },
  });
  await t.run();
  const summary = t.written("summary")!;
  assertEquals(summary.activeRegions, []);
  assertEquals(summary.complete, true);
  assertEquals(t.written("public-ips")!.regions, []);
});

Deno.test("a subscription still in progress is not probed", async () => {
  const fake = tenancy({
    "us-ashburn-1:listRegionSubscriptions": () => [
      { regionName: "us-ashburn-1", status: "READY", isHomeRegion: true },
      { regionName: "eu-frankfurt-1", status: "IN_PROGRESS" },
    ],
  });
  const t = setup(fake);
  await t.run();
  const fra = t.written("region-eu-frankfurt-1")!;
  assertEquals(fra.subscriptionStatus, "IN_PROGRESS");
  assertEquals(fra.enabled, false);
  assertEquals(t.written("summary")!.disabledRegions, [
    "eu-frankfurt-1",
    "us-phoenix-1",
  ]);
});

Deno.test("homeRegion is normalised, and required when nothing supplies it", async () => {
  const fake = tenancy();
  const t = setup(fake, { globalArgs: { homeRegion: " US-Ashburn-1 " } });
  await t.run();
  assertEquals(t.written("summary")!.homeRegion, "us-ashburn-1");

  const none = setup(tenancy(), { globalArgs: { homeRegion: undefined } });
  await assertRejects(() => none.run(), Error, "Set homeRegion");

  // The config file profile's region is the default.
  const fromConfig = tenancy();
  fromConfig.region = "us-ashburn-1";
  const c = setup(fromConfig, { globalArgs: { homeRegion: undefined } });
  await c.run();
  assertEquals(c.written("summary")!.homeRegion, "us-ashburn-1");
});

Deno.test("unreadable history is reported, not silently ignored", async () => {
  const fake = tenancy({
    "us-phoenix-1:searchResources": () => {
      throw ociError(500, "InternalServerError", "oops");
    },
  });
  const t = setup(fake);
  (t.context as { readResource: unknown }).readResource = () => {
    throw new Error("datastore offline");
  };
  await t.run();
  assert(
    t.getLogs().some((l) =>
      l.level === "warning" && JSON.stringify(l).includes("datastore offline")
    ),
  );
  assertEquals(t.written("summary")!.activeRegions, []);
});

Deno.test("incomplete key arguments are an error, not a fallback", async () => {
  for (
    const globalArgs of [
      { tenancyId: TENANCY },
      {
        tenancyId: TENANCY,
        userId: "ocid1.user.oc1..u",
        fingerprint: "aa:bb",
        privateKey: "",
      },
      {
        tenancyId: TENANCY,
        userId: "ocid1.user.oc1..u",
        fingerprint: "aa:bb",
        privateKey: "-----BEGIN PRIVATE KEY-----",
        profile: "OTHER",
      },
    ]
  ) {
    const test = createModelTestContext({
      globalArgs: {
        homeRegion: "us-ashburn-1",
        skipRegions: [],
        ...globalArgs,
      },
      methodName: "scan",
    });
    await assertRejects(
      () =>
        behavior.methods.scan.execute(
          { concurrency: 1, regionTimeoutSeconds: 5 },
          test.context as never,
        ),
      Error,
      undefined,
      JSON.stringify(globalArgs),
    );
  }
});

Deno.test("a missing config file is a clear error", async () => {
  const test = createModelTestContext({
    globalArgs: {
      configFile: "/nonexistent/oci/config",
      skipRegions: [],
    },
    methodName: "scan",
  });
  await assertRejects(
    () =>
      behavior.methods.scan.execute(
        { concurrency: 1, regionTimeoutSeconds: 5 },
        test.context as never,
      ),
    Error,
    "Could not read the OCI config file /nonexistent/oci/config",
  );
});
