/**
 * Discovers which OCI regions a tenancy actually uses.
 *
 * Lists every region in the realm with Identity `ListRegions` and the
 * tenancy's subscriptions with `ListRegionSubscriptions`. In each subscribed
 * region one Resource Search query, covering every compartment, counts VCNs,
 * VNICs, public IPs and IPv6 addresses. A region with any VCN, VNIC or public
 * IP is "active". The resulting `summary.activeRegions` list is meant to drive
 * per-region inventory workflows, so nobody has to remember where things were
 * deployed.
 *
 * The same pass looks up every public IP and IPv6 address the search found
 * and records them in one `publicIps` record per tenancy, with what each one
 * is assigned to.
 *
 * Read-only: calls only Identity ListRegions and ListRegionSubscriptions,
 * Resource Search SearchResources, and Networking GetPublicIp, GetPrivateIp
 * and GetIpv6.
 *
 * @module
 */
import { z } from "npm:zod@4";
import process from "node:process";
import * as common from "npm:oci-common@2.149.0";
import * as identity from "npm:oci-identity@2.149.0";
import * as resourcesearch from "npm:oci-resourcesearch@2.149.0";
import * as core from "npm:oci-core@2.149.0";

const GlobalArgsSchema = z.object({
  tenancyId: z.string().optional().describe(
    "Tenancy OCID for API key authentication. Set it with userId, fingerprint and privateKey, or leave all four out to use the OCI config file.",
  ),
  userId: z.string().optional().describe(
    "User OCID the API key belongs to.",
  ),
  fingerprint: z.string().optional().describe(
    "Fingerprint of the API signing key.",
  ),
  privateKey: z.string().meta({ sensitive: true }).optional().describe(
    "API signing private key (PEM). Wire with a vault.get(...) expression.",
  ),
  passphrase: z.string().meta({ sensitive: true }).optional().describe(
    "Passphrase of the private key, if it has one.",
  ),
  configFile: z.string().optional().describe(
    "OCI config file used when no key arguments are set. Default ~/.oci/config.",
  ),
  profile: z.string().optional().describe(
    "Profile in the config file. Default DEFAULT.",
  ),
  homeRegion: z.string().optional().describe(
    "Region for the tenancy-level calls (ListRegions, ListRegionSubscriptions); any subscribed region works. Defaults to the config file profile's region; required with key arguments, or with a profile that has none.",
  ),
  label: z.string().optional().describe(
    "Free-form tenancy label recorded with the results, e.g. the profile name.",
  ),
  skipRegions: z.array(z.string()).default([]).describe(
    "Region names never to probe, e.g. ones whose endpoints are unreachable from where swamp runs. They are reported as skipped and never count as active.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const ScanArgsSchema = z.object({
  concurrency: z.number().int().min(1).max(20).default(6).describe(
    "How many regions to probe at once.",
  ),
  regionTimeoutSeconds: z.number().int().min(5).max(600).default(60).describe(
    "Time limit in seconds for probing one region (the search and every address lookup) and for each tenancy-level call. A region that runs out is recorded as errored; a tenancy-level call that does fails the scan.",
  ),
});

type ScanArgs = z.infer<typeof ScanArgsSchema>;

const RegionSchema = z.object({
  region: z.string(),
  regionKey: z.string().nullable(),
  subscriptionStatus: z.string().describe(
    "READY, IN_PROGRESS, or NOT_SUBSCRIBED.",
  ),
  isHomeRegion: z.boolean(),
  enabled: z.boolean().describe("Subscribed and ready."),
  skipped: z.boolean(),
  active: z.boolean().nullable().describe(
    "Whether the region has network resources; null when the probe errored, false when it was not probed (not subscribed, or skipped).",
  ),
  lastKnownActive: z.boolean().nullable().describe(
    "active from the most recent successful probe of this region (this one if it succeeded); null if it has never been probed successfully.",
  ),
  vcns: z.number().nullable(),
  vnics: z.number().nullable(),
  publicVnics: z.number().nullable().describe(
    "VNICs carrying at least one public IPv4 address; null when the addresses couldn't be read.",
  ),
  publicIps: z.number().nullable().describe(
    "Public IPv4 addresses, ephemeral and reserved, assigned or not.",
  ),
  ipv6Addresses: z.number().nullable(),
  error: z.string().nullable(),
  addressError: z.string().nullable().describe(
    "Why the region's addresses could not be looked up. The counts and active flag still stand; publicVnics is null and the region is left out of publicIps.",
  ),
  scannedAt: z.string(),
});

type RegionResult = z.infer<typeof RegionSchema>;

const PublicAddressSchema = z.object({
  region: z.string(),
  address: z.string(),
  family: z.enum(["ipv4", "ipv6"]),
  addressId: z.string().describe("OCID of the public IP or IPv6 object."),
  lifetime: z.string().nullable().describe("EPHEMERAL or RESERVED."),
  scope: z.string().nullable().describe(
    "REGION or AVAILABILITY_DOMAIN (IPv4 only).",
  ),
  assignedEntityType: z.string().nullable().describe(
    "PRIVATE_IP or NAT_GATEWAY for IPv4; null for an unassigned reserved IP or an IPv6 address.",
  ),
  assignedEntityId: z.string().nullable(),
  privateIp: z.string().nullable(),
  privateIpId: z.string().nullable(),
  vnicId: z.string().nullable(),
  subnetId: z.string().nullable(),
  availabilityDomain: z.string().nullable(),
  compartmentId: z.string().nullable(),
  displayName: z.string().nullable(),
  publicIpPoolId: z.string().nullable().describe(
    "Set for addresses from a BYOIP pool.",
  ),
});

type PublicAddress = z.infer<typeof PublicAddressSchema>;

const UnresolvedSchema = z.object({
  region: z.string(),
  resourceType: z.string(),
  identifier: z.string(),
  error: z.string(),
});

type Unresolved = z.infer<typeof UnresolvedSchema>;

const PublicIpsSchema = z.object({
  tenancyId: z.string(),
  label: z.string().nullable(),
  regions: z.array(z.string()).describe(
    "Regions whose addresses were all read; addresses cover exactly these.",
  ),
  erroredRegions: z.array(z.object({ region: z.string(), error: z.string() }))
    .describe(
      "Regions probed successfully whose addresses could not be read.",
    ),
  complete: z.boolean().describe(
    "True when the addresses of every probed region were read.",
  ),
  ipv4Count: z.number(),
  ipv6Count: z.number(),
  addresses: z.array(PublicAddressSchema),
  unresolved: z.array(UnresolvedSchema).describe(
    "Public IPs and IPv6 addresses the search found, and private IPs they are assigned to, that came back not found when looked up: deleted since, or not readable with these credentials.",
  ),
  scannedAt: z.string(),
});

const SummarySchema = z.object({
  tenancyId: z.string(),
  label: z.string().nullable(),
  homeRegion: z.string().describe("Region the tenancy-level calls went to."),
  tenancyHomeRegion: z.string().nullable().describe(
    "The tenancy's home region, from its subscriptions.",
  ),
  enabledRegions: z.array(z.string()).describe(
    "Regions the tenancy is subscribed to and that are ready.",
  ),
  disabledRegions: z.array(z.string()).describe(
    "Regions not subscribed, or whose subscription is still in progress.",
  ),
  activeRegions: z.array(z.string()).describe(
    "Regions to inventory: active now, or errored this run but active at their last successful probe.",
  ),
  skippedRegions: z.array(z.string()),
  erroredRegions: z.array(z.object({ region: z.string(), error: z.string() })),
  assumedActiveRegions: z.array(z.string()).describe(
    "The errored regions included in activeRegions because they were active at their last successful probe.",
  ),
  complete: z.boolean().describe(
    "True when every probed region was read successfully this run.",
  ),
  scannedAt: z.string(),
});

/** A Resource Search hit, as far as the scan cares. */
export interface SearchItem {
  resourceType: string;
  identifier: string;
  compartmentId?: string;
  displayName?: string;
  availabilityDomain?: string;
  lifecycleState?: string;
}

/** A public IP object (core GetPublicIp). */
export interface PublicIpInfo {
  id?: string;
  ipAddress?: string;
  lifetime?: string;
  scope?: string;
  lifecycleState?: string;
  assignedEntityType?: string;
  assignedEntityId?: string;
  privateIpId?: string;
  availabilityDomain?: string;
  compartmentId?: string;
  displayName?: string;
  publicIpPoolId?: string;
}

/** A private IP object (core GetPrivateIp). */
export interface PrivateIpInfo {
  ipAddress?: string;
  vnicId?: string;
  subnetId?: string;
  availabilityDomain?: string;
}

/** An IPv6 object (core GetIpv6). */
export interface Ipv6Info {
  id?: string;
  ipAddress?: string;
  lifetime?: string;
  lifecycleState?: string;
  vnicId?: string;
  subnetId?: string;
  compartmentId?: string;
  displayName?: string;
}

/** The OCI calls the scan makes in one region. */
export interface OciApi {
  listRegions(): Promise<{ key?: string; name?: string }[]>;
  listRegionSubscriptions(tenancyId: string): Promise<
    {
      regionKey?: string;
      regionName?: string;
      status?: string;
      isHomeRegion?: boolean;
    }[]
  >;
  searchResources(
    query: string,
    page?: string,
  ): Promise<{ items: SearchItem[]; nextPage?: string }>;
  getPublicIp(id: string): Promise<PublicIpInfo>;
  getPrivateIp(id: string): Promise<PrivateIpInfo>;
  getIpv6(id: string): Promise<Ipv6Info>;
  /** Release the clients' connections. */
  close(): void;
}

/** Authenticated access to a tenancy. Tests pass a fake through `_oci`. */
export interface Connection {
  tenancyId: string;
  /** Region of the config file profile, when authenticating from one. */
  region: string | null;
  /** The API in `region`; every call stops when `signal` aborts. */
  api(region: string, signal: AbortSignal): OciApi;
}

const KEY_ARGS = [
  "tenancyId",
  "userId",
  "fingerprint",
  "privateKey",
  "passphrase",
] as const;

/**
 * API key auth when any key argument is set, otherwise the config file. A key
 * argument that is set but blank (for example a vault value that resolved to
 * "") is an error, never a silent fallback to whatever config file the host
 * has.
 */
function authFrom(g: GlobalArgs): {
  provider: common.AuthenticationDetailsProvider;
  tenancyId: string;
  region: string | null;
} {
  const explicit = KEY_ARGS.some((k) => g[k] !== undefined);
  if (!explicit) {
    let provider: common.ConfigFileAuthenticationDetailsProvider;
    try {
      provider = configFileProvider(g);
    } catch (e) {
      throw new Error(
        `Could not read the OCI config file ${
          g.configFile ?? "~/.oci/config"
        } (profile ${
          g.profile ?? "DEFAULT"
        }); set the key arguments instead or fix the file: ${errorText(e)}`,
      );
    }
    let region: string | null = null;
    try {
      region = provider.getRegion()?.regionId ?? null;
    } catch {
      // No region in the profile: homeRegion must be set.
    }
    return { provider, tenancyId: provider.getTenantId(), region };
  }
  if (g.configFile !== undefined || g.profile !== undefined) {
    throw new Error(
      "Set either the key arguments (tenancyId, userId, fingerprint, privateKey) or configFile/profile, not both.",
    );
  }
  const { tenancyId, userId, fingerprint, privateKey, passphrase } = g;
  if (
    !tenancyId?.trim() || !userId?.trim() || !fingerprint?.trim() ||
    !privateKey?.trim() || (passphrase !== undefined && !passphrase.trim())
  ) {
    throw new Error(
      "Key arguments are incomplete: set tenancyId, userId, fingerprint and privateKey to non-empty values (passphrase optional, but not empty), or set none of them to use the OCI config file.",
    );
  }
  // A key pasted into a single-line secret often arrives with literal \n.
  const pem = privateKey.includes("\n")
    ? privateKey
    : privateKey.replaceAll("\\n", "\n");
  return {
    provider: new common.SimpleAuthenticationDetailsProvider(
      tenancyId.trim(),
      userId.trim(),
      fingerprint.trim(),
      pem,
      passphrase ?? null,
    ),
    tenancyId: tenancyId.trim(),
    region: null,
  };
}

/**
 * The config file provider. The SDK refuses a profile without a region unless
 * OCI_REGION is set, so homeRegion is lent to it for the construction, which
 * is synchronous: nothing else can see the variable meanwhile.
 */
function configFileProvider(
  g: GlobalArgs,
): common.ConfigFileAuthenticationDetailsProvider {
  const build = () =>
    new common.ConfigFileAuthenticationDetailsProvider(g.configFile, g.profile);
  const region = g.homeRegion?.trim().toLowerCase();
  if (!region || process.env.OCI_REGION !== undefined) return build();
  process.env.OCI_REGION = region;
  try {
    return build();
  } finally {
    delete process.env.OCI_REGION;
  }
}

/** Attempts per call, the first included, for throttling and server errors. */
const RETRY_ATTEMPTS = 6;

/** Longest wait between attempts, in seconds. */
const MAX_RETRY_DELAY = 8;

/**
 * The SDK's retry rules (429, 5xx, 409 IncorrectState, network errors) with a
 * short backoff that gives up at once when `signal` aborts. Without it the
 * SDK keeps retrying an abandoned call for about a minute and a half, and
 * doesn't retry the networking GETs at all.
 */
function retryConfiguration(signal: AbortSignal): common.RetryConfiguration {
  const defaults = common.OciSdkDefaultRetryConfiguration;
  return {
    retryCondition: (e) => !signal.aborted && defaults.retryCondition(e),
    terminationStrategy: {
      shouldTerminate: (c) =>
        signal.aborted || c.attemptCount >= RETRY_ATTEMPTS - 1,
    },
    delayStrategy: {
      delay: (c) =>
        Math.min(2 ** c.attemptCount, MAX_RETRY_DELAY) + Math.random(),
    },
    backupBinaryBody: false,
  };
}

/**
 * Start `start` unless `signal` has aborted, and settle with it or reject as
 * soon as `signal` aborts, whichever comes first.
 */
function abortable<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const p = start();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** The real SDK, authenticated from the behavior's arguments. */
export function sdkConnection(g: GlobalArgs): Connection {
  const auth = authFrom(g);
  const params = { authenticationDetailsProvider: auth.provider };
  return {
    tenancyId: auth.tenancyId,
    region: auth.region,
    api(region, signal) {
      // The signal also goes to fetch, so an abandoned call is cancelled,
      // and to the retry rules, so it isn't retried either.
      const config = {
        httpOptions: { signal },
        retryConfiguration: retryConfiguration(signal),
      };
      let idc: identity.IdentityClient | undefined;
      let rsc: resourcesearch.ResourceSearchClient | undefined;
      let vnc: core.VirtualNetworkClient | undefined;
      const id = () => {
        if (!idc) {
          idc = new identity.IdentityClient(params, config);
          idc.regionId = region;
        }
        return idc;
      };
      const rs = () => {
        if (!rsc) {
          rsc = new resourcesearch.ResourceSearchClient(params, config);
          rsc.regionId = region;
        }
        return rsc;
      };
      const vn = () => {
        if (!vnc) {
          vnc = new core.VirtualNetworkClient(params, config);
          vnc.regionId = region;
        }
        return vnc;
      };
      const run = <T>(p: () => Promise<T>) => abortable(p, signal);
      return {
        listRegions: () => run(async () => (await id().listRegions({})).items),
        listRegionSubscriptions: (tenancyId) =>
          run(async () =>
            (await id().listRegionSubscriptions({ tenancyId })).items
          ),
        searchResources: (query, page) =>
          run(async () => {
            const res = await rs().searchResources({
              searchDetails: {
                type: "Structured",
                query,
                matchingContextType: resourcesearch.models.SearchDetails
                  .MatchingContextType.None,
              },
              limit: SEARCH_PAGE_SIZE,
              page,
            });
            return {
              items: res.resourceSummaryCollection.items ?? [],
              nextPage: res.opcNextPage,
            };
          }),
        getPublicIp: (publicIpId) =>
          run(async () => (await vn().getPublicIp({ publicIpId })).publicIp),
        getPrivateIp: (privateIpId) =>
          run(async () => (await vn().getPrivateIp({ privateIpId })).privateIp),
        getIpv6: (ipv6Id) =>
          run(async () => (await vn().getIpv6({ ipv6Id })).ipv6),
        close: () => {
          idc?.close();
          rsc?.close();
          vnc?.close();
        },
      };
    },
  };
}

/** Largest page Resource Search returns. */
export const SEARCH_PAGE_SIZE = 1000;

/** Address lookups in flight per region. */
const LOOKUP_CONCURRENCY = 8;

/** The structured query a region probe runs. */
export const PROBE_QUERY = "query vcn, vnic, publicip, ipv6 resources";

/** Search keeps deleted resources for a while; they don't count. */
const GONE_STATES = new Set(["TERMINATED", "TERMINATING", "DELETED"]);

function isLive(item: { lifecycleState?: string }): boolean {
  return !GONE_STATES.has((item.lifecycleState ?? "").toUpperCase());
}

function errorText(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as {
      statusCode?: number;
      serviceCode?: string;
      name?: string;
      message?: string;
    };
    if (err.serviceCode) {
      return `${err.statusCode ?? ""} ${err.serviceCode}: ${err.message ?? ""}`
        .trim();
    }
    if (err.message) return err.message;
  }
  return String(e);
}

/** Not found: deleted since indexing, or (OCI says the same) not readable. */
function isNotFound(e: unknown): boolean {
  return !!e && typeof e === "object" &&
    (e as { statusCode?: number }).statusCode === 404;
}

/** Every page of a structured search. */
async function searchAll(api: OciApi, query: string): Promise<SearchItem[]> {
  const items: SearchItem[] = [];
  let page: string | undefined;
  do {
    const res = await api.searchResources(query, page);
    items.push(...res.items);
    page = res.nextPage;
  } while (page);
  return items;
}

/**
 * Run `fn` over `items` with at most `limit` in flight. Once one call fails no
 * new item is started, and the first failure is what rejects.
 */
async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (!failed && next < items.length) {
        const i = next++;
        try {
          results[i] = await fn(items[i]);
        } catch (e) {
          failed = true;
          throw e;
        }
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/**
 * Look up every public IP and IPv6 address the search found. A lookup that
 * comes back not found is recorded as unresolved; any other failure fails the
 * region.
 */
async function resolveAddresses(
  api: OciApi,
  region: string,
  items: SearchItem[],
): Promise<{ addresses: PublicAddress[]; unresolved: Unresolved[] }> {
  const unresolved: Unresolved[] = [];
  const privateIps = new Map<string, Promise<PrivateIpInfo | null>>();
  const privateIp = (id: string) => {
    let p = privateIps.get(id);
    if (!p) {
      p = api.getPrivateIp(id).catch((e) => {
        if (!isNotFound(e)) throw e;
        // The address stays, without what it is attached to.
        unresolved.push({
          region,
          resourceType: "PrivateIp",
          identifier: id,
          error: errorText(e),
        });
        return null;
      });
      privateIps.set(id, p);
    }
    return p;
  };
  const lookups = items.filter((i) => {
    const t = i.resourceType.toLowerCase();
    return t === "publicip" || t === "ipv6";
  });
  const found = await mapPool(
    lookups,
    LOOKUP_CONCURRENCY,
    async (item): Promise<PublicAddress | null> => {
      const v6 = item.resourceType.toLowerCase() === "ipv6";
      try {
        if (v6) {
          const a = await api.getIpv6(item.identifier);
          if (!a.ipAddress || !isLive(a)) return null;
          return {
            region,
            address: a.ipAddress,
            family: "ipv6",
            addressId: a.id ?? item.identifier,
            lifetime: a.lifetime ?? null,
            scope: null,
            assignedEntityType: null,
            assignedEntityId: null,
            privateIp: null,
            privateIpId: null,
            vnicId: a.vnicId ?? null,
            subnetId: a.subnetId ?? null,
            availabilityDomain: item.availabilityDomain ?? null,
            compartmentId: a.compartmentId ?? item.compartmentId ?? null,
            displayName: a.displayName || null,
            publicIpPoolId: null,
          };
        }
        const p = await api.getPublicIp(item.identifier);
        if (!p.ipAddress || !isLive(p)) return null;
        const privateIpId = p.privateIpId ??
          (p.assignedEntityType === "PRIVATE_IP"
            ? p.assignedEntityId
            : undefined);
        const priv = privateIpId ? await privateIp(privateIpId) : null;
        return {
          region,
          address: p.ipAddress,
          family: "ipv4",
          addressId: p.id ?? item.identifier,
          lifetime: p.lifetime ?? null,
          scope: p.scope ?? null,
          assignedEntityType: p.assignedEntityType ?? null,
          assignedEntityId: p.assignedEntityId ?? null,
          privateIp: priv?.ipAddress ?? null,
          privateIpId: privateIpId ?? null,
          vnicId: priv?.vnicId ?? null,
          subnetId: priv?.subnetId ?? null,
          availabilityDomain: p.availabilityDomain ??
            priv?.availabilityDomain ?? null,
          compartmentId: p.compartmentId ?? item.compartmentId ?? null,
          displayName: p.displayName || null,
          publicIpPoolId: p.publicIpPoolId ?? null,
        };
      } catch (e) {
        if (!isNotFound(e)) throw e;
        unresolved.push({
          region,
          resourceType: item.resourceType,
          identifier: item.identifier,
          error: errorText(e),
        });
        return null;
      }
    },
  );
  const addresses = found.filter((a): a is PublicAddress => a !== null)
    .sort((a, b) =>
      a.family.localeCompare(b.family) || a.address.localeCompare(b.address)
    );
  unresolved.sort((a, b) => a.identifier.localeCompare(b.identifier));
  return { addresses, unresolved };
}

/** Behavior type that finds the regions an OCI tenancy has resources in. */
export const behavior = {
  type: "@dodgy-cloud/oci-region-scan",
  version: "2026.12.13.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    summary: {
      description:
        "Tenancy-level result: subscribed regions and the active ones to inventory",
      schema: SummarySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    region: {
      description: "Per-region activity counts",
      schema: RegionSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    publicIps: {
      description:
        "Every public IPv4 address (ephemeral and reserved, assigned or not) and IPv6 address in the tenancy, with what each is assigned to",
      schema: PublicIpsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    scan: {
      description:
        "List the tenancy's regions and mark the ones that have network resources",
      arguments: ScanArgsSchema,
      execute: async (
        // `_oci` is for tests only; it is not part of the arguments schema.
        args: ScanArgs & { _oci?: Connection },
        context: {
          globalArgs: GlobalArgs;
          signal?: AbortSignal;
          logger?: {
            info: (msg: string, props?: Record<string, unknown>) => void;
            warning: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<{ name: string }>;
          readResource?: (
            instanceName: string,
          ) => Promise<Record<string, unknown> | null>;
        },
      ) => {
        const g = context.globalArgs;
        const oci = args._oci ?? sdkConnection(g);
        const tenancyId = oci.tenancyId;
        const homeRegion = (g.homeRegion ?? oci.region ?? "").trim()
          .toLowerCase();
        if (!homeRegion) {
          throw new Error(
            "Set homeRegion: the key arguments carry no region, and neither does the config file profile.",
          );
        }
        const signal = context.signal;
        const timeoutSeconds = args.regionTimeoutSeconds ?? 60;
        /**
         * The API in `region` under its own time limit. `close` also aborts
         * anything still running, so abandoned work doesn't carry on.
         */
        const open = (region: string) => {
          const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
          const done = new AbortController();
          const api = oci.api(
            region,
            AbortSignal.any([
              timeout,
              done.signal,
              ...(signal ? [signal] : []),
            ]),
          );
          return {
            api,
            timeout,
            close: () => {
              done.abort();
              api.close();
            },
          };
        };

        context.logger?.info(
          "Scanning regions for {label} via {homeRegion}",
          { label: g.label ?? "(unlabelled tenancy)", homeRegion },
        );

        // Tenancy-level calls: failures here mean bad credentials or an
        // unreachable region, so throw. Each is bounded by the same timeout
        // as a region probe so a dead endpoint can't hang the run.
        let all: { key?: string; name?: string }[];
        let subs: Awaited<ReturnType<OciApi["listRegionSubscriptions"]>>;
        {
          const b = open(homeRegion);
          try {
            [all, subs] = await Promise.all([
              b.api.listRegions(),
              b.api.listRegionSubscriptions(tenancyId),
            ]);
          } catch (e) {
            if (signal?.aborted) throw e;
            const why = b.timeout.aborted
              ? `timed out after ${timeoutSeconds}s`
              : errorText(e);
            throw new Error(
              `Tenancy-level call in ${homeRegion} failed (check the credentials and that ${homeRegion} is reachable): ${why}`,
            );
          } finally {
            b.close();
          }
        }

        const byName = new Map<
          string,
          { name: string; key: string | null; status: string; home: boolean }
        >();
        for (const r of all) {
          if (!r.name) continue;
          byName.set(r.name, {
            name: r.name,
            key: r.key ?? null,
            status: "NOT_SUBSCRIBED",
            home: false,
          });
        }
        for (const s of subs) {
          if (!s.regionName) continue;
          const prev = byName.get(s.regionName);
          byName.set(s.regionName, {
            name: s.regionName,
            key: prev?.key ?? s.regionKey ?? null,
            status: s.status ?? "UNKNOWN",
            home: s.isHomeRegion === true,
          });
        }
        const regions = [...byName.values()].sort((a, b) =>
          a.name.localeCompare(b.name)
        );
        const tenancyHomeRegion = regions.find((r) => r.home)?.name ?? null;
        // Every tenancy is subscribed to its home region. An answer without
        // one would make every region look unused, so don't report it.
        if (!regions.some((r) => r.home && r.status === "READY")) {
          throw new Error(
            `ListRegionSubscriptions returned no ready home region (got ${
              JSON.stringify(subs)
            }); refusing to report every region as unsubscribed.`,
          );
        }

        const skip = new Set(
          (g.skipRegions ?? []).map((r) => r.trim().toLowerCase()).filter(
            Boolean,
          ),
        );
        for (const name of skip) {
          if (!byName.has(name)) {
            context.logger?.warning(
              "skipRegions lists {region}, which is not a region in this realm; check the spelling",
              { region: name },
            );
          }
        }

        context.logger?.info(
          "Tenancy {tenancyId}: subscribed to {enabled} of {total} regions",
          {
            tenancyId,
            enabled: regions.filter((r) => r.status === "READY").length,
            total: regions.length,
          },
        );

        // Addresses per region whose lookups all succeeded.
        const addressesByRegion = new Map<string, PublicAddress[]>();
        const unresolved: Unresolved[] = [];

        /**
         * active from the region's most recent successful probe, read from its
         * previous record; null when there is none.
         */
        const lastKnownActive = async (
          region: string,
        ): Promise<boolean | null> => {
          let prev: Record<string, unknown> | null = null;
          try {
            prev = await context.readResource?.(`region-${region}`) ?? null;
          } catch (e) {
            // Without history an errored region can't be kept on the list;
            // say so rather than dropping it silently.
            context.logger?.warning(
              "Could not read the previous record for {region}; treating it as never probed: {error}",
              { region, error: errorText(e) },
            );
            return null;
          }
          if (!prev) return null;
          return typeof prev.lastKnownActive === "boolean"
            ? prev.lastKnownActive
            : null;
        };

        const results: RegionResult[] = await mapPool(
          regions,
          args.concurrency ?? 6,
          async (r) => {
            // A cancelled run starts no more regions.
            signal?.throwIfAborted();
            const enabled = r.status === "READY";
            const base = {
              region: r.name,
              regionKey: r.key,
              subscriptionStatus: r.status,
              isHomeRegion: r.home,
              enabled,
              // Only an enabled region can be skipped; a disabled one stays disabled.
              skipped: enabled && skip.has(r.name),
              // Unprobed regions' counts are unknown rather than zero.
              active: false as boolean | null,
              lastKnownActive: null as boolean | null,
              vcns: null as number | null,
              vnics: null as number | null,
              publicVnics: null as number | null,
              publicIps: null as number | null,
              ipv6Addresses: null as number | null,
              error: null as string | null,
              addressError: null as string | null,
              scannedAt: new Date().toISOString(),
            };
            if (!base.enabled || base.skipped) {
              return {
                ...base,
                lastKnownActive: await lastKnownActive(r.name),
              };
            }
            // The search decides whether the region is active.
            let items: SearchItem[];
            const probe = open(r.name);
            try {
              items = (await searchAll(probe.api, PROBE_QUERY)).filter(isLive);
            } catch (e) {
              // A cancelled run stops here; it must not look like a region error.
              if (signal?.aborted) throw e;
              // A region that is denied or can't be reached shouldn't sink the
              // whole scan; record it and keep going.
              const error = probe.timeout.aborted
                ? `Timed out after ${timeoutSeconds}s (regional endpoint unreachable?)`
                : errorText(e);
              context.logger?.warning("Region {region} failed: {error}", {
                region: r.name,
                error,
              });
              // Unknown, not empty: counts stay null and active is null.
              return {
                ...base,
                active: null,
                lastKnownActive: await lastKnownActive(r.name),
                error,
              };
            } finally {
              probe.close();
            }
            const count = (type: string) =>
              items.filter((i) => i.resourceType.toLowerCase() === type).length;
            const vcns = count("vcn");
            const vnics = count("vnic");
            const publicIps = count("publicip");
            const active = vcns > 0 || vnics > 0 || publicIps > 0;
            const probed = {
              ...base,
              active,
              lastKnownActive: active,
              vcns,
              vnics,
              publicIps,
              ipv6Addresses: count("ipv6"),
            };

            // The address lookups, under their own time limit. Failing them
            // leaves the region's activity as the search found it.
            const lookups = open(r.name);
            try {
              const resolved = await resolveAddresses(
                lookups.api,
                r.name,
                items,
              );
              addressesByRegion.set(r.name, resolved.addresses);
              unresolved.push(...resolved.unresolved);
              return {
                ...probed,
                publicVnics: new Set(
                  resolved.addresses
                    .filter((a) => a.family === "ipv4" && a.vnicId)
                    .map((a) => a.vnicId),
                ).size,
              };
            } catch (e) {
              if (signal?.aborted) throw e;
              const addressError = lookups.timeout.aborted
                ? `Address lookups timed out after ${timeoutSeconds}s`
                : errorText(e);
              context.logger?.warning(
                "Could not read the addresses in {region}: {error}",
                { region: r.name, error: addressError },
              );
              return { ...probed, addressError };
            } finally {
              lookups.close();
            }
          },
        );

        const enabled = results.filter((r) => r.enabled);
        const skipped = enabled.filter((r) => r.skipped);
        const probed = enabled.filter((r) => !r.skipped);
        const errored = probed.filter((r) => r.error !== null);
        if (probed.length > 0 && errored.length === probed.length) {
          throw new Error(
            `Every probed region failed; first error: ${errored[0].error}`,
          );
        }

        const handles = [];
        for (const r of results) {
          handles.push(
            await context.writeResource("region", `region-${r.region}`, r),
          );
        }
        // A region that errored this run but was active at its last good
        // probe stays on the list, so inventory still visits it instead of
        // silently dropping it.
        const assumedActive = errored.filter((r) => r.lastKnownActive === true)
          .map((r) => r.region);
        for (const region of assumedActive) {
          context.logger?.warning(
            "Region {region} errored but was active at its last successful probe; keeping it in activeRegions",
            { region },
          );
        }
        const activeRegions = results
          .filter((r) => r.active === true || assumedActive.includes(r.region))
          .map((r) => r.region);
        handles.push(
          await context.writeResource("summary", "summary", {
            tenancyId,
            label: g.label ?? null,
            homeRegion,
            tenancyHomeRegion,
            enabledRegions: enabled.map((r) => r.region),
            disabledRegions: results.filter((r) => !r.enabled).map((r) =>
              r.region
            ),
            activeRegions,
            skippedRegions: skipped.map((r) => r.region),
            erroredRegions: errored.map((r) => ({
              region: r.region,
              error: r.error as string,
            })),
            assumedActiveRegions: assumedActive,
            complete: errored.length === 0,
            scannedAt: new Date().toISOString(),
          }),
        );

        const scannedRegions = [...addressesByRegion.keys()].sort();
        const addressErrors = results
          .filter((r) => r.addressError !== null)
          .map((r) => ({ region: r.region, error: r.addressError as string }));
        const addresses = scannedRegions.flatMap((r) =>
          addressesByRegion.get(r) ?? []
        );
        if (unresolved.length > 0) {
          context.logger?.warning(
            "{count} addresses found by search could not be read (deleted since, or not readable with these credentials); see publicIps.unresolved",
            { count: unresolved.length },
          );
        }
        handles.push(
          await context.writeResource("publicIps", "public-ips", {
            tenancyId,
            label: g.label ?? null,
            regions: scannedRegions,
            erroredRegions: addressErrors,
            complete: addressErrors.length === 0 && errored.length === 0,
            ipv4Count: addresses.filter((a) => a.family === "ipv4").length,
            ipv6Count: addresses.filter((a) => a.family === "ipv6").length,
            addresses,
            unresolved: unresolved.sort((a, b) =>
              a.region.localeCompare(b.region) ||
              a.identifier.localeCompare(b.identifier)
            ),
            scannedAt: new Date().toISOString(),
          }),
        );

        context.logger?.info(
          "Tenancy {tenancyId}: active in {count} regions: {regions}; {errored} errored, {skipped} skipped",
          {
            tenancyId,
            count: activeRegions.length,
            regions: activeRegions.join(", ") || "(none)",
            errored: errored.length,
            skipped: skipped.length,
          },
        );
        return { dataHandles: handles };
      },
    },
  },
};
