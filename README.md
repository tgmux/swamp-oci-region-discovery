# @dodgy-cloud/oci-region-scan

A swamp behavior that works out which Oracle Cloud (OCI) regions a tenancy
actually has things in, so region-by-region inventory doesn't depend on someone
remembering (or forgetting) where resources were deployed. It is the OCI
counterpart of
[`@dodgy-cloud/aws-region-scan`](https://github.com/tgmux/swamp-aws-region-discovery).

`scan` lists every region in the realm (`ListRegions`) and the tenancy's
subscriptions (`ListRegionSubscriptions`). A region the tenancy is subscribed
to, with the subscription ready, is **enabled**. In each enabled region one
Resource Search query, covering every compartment at once, counts:

- VCNs
- VNICs, and how many of them carry a public IPv4 address
- public IPs (ephemeral and reserved, assigned or not)
- IPv6 addresses

A region with any VCN, VNIC or public IP is **active**. The same pass looks up
every public IP and IPv6 address the search found (see `publicIps` below). OCI
has no default VCN, so any VCN counts. VNICs are the strongest signal: compute
instances, OKE nodes, DB systems, Functions and other services that sit in a
subnet all create them. Services that live outside a VCN (Object Storage
buckets, for example) are not detected.

## Usage

Create one behavior per tenancy. With an API signing key from a vault:

```sh
swamp behavior create @dodgy-cloud/oci-region-scan region-scan-prod \
  --global-arg tenancyId=ocid1.tenancy.oc1..aaaa... \
  --global-arg userId=ocid1.user.oc1..aaaa... \
  --global-arg fingerprint=12:34:...:ef \
  --global-arg 'privateKey=${{ vault.get(oci, PROD_OCI_PRIVATE_KEY) }}' \
  --global-arg homeRegion=us-ashburn-1 \
  --global-arg label=prod
swamp behavior run region-scan-prod scan
```

Leave the key arguments out to use a profile from the OCI config file
(`~/.oci/config`, profile `DEFAULT`, unless `configFile` and `profile` say
otherwise); `homeRegion` then defaults to the profile's region.

To leave regions out of the scan, list them in the definition. A skipped region
is never probed, is reported in `skippedRegions`, and never counts as active:

```yaml
globalArguments:
  skipRegions:
    - me-jeddah-1
```

Drive a per-region workflow step from the result:

```yaml
forEach:
  item: region
  in: ${{ data.latest("region-scan-prod", "summary").attributes.activeRegions }}
```

## Global arguments

| Argument                             | Description                                                                                                                                                                                                 |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenancyId`, `userId`, `fingerprint` | API key authentication. Set all of them and `privateKey`, or none.                                                                                                                                          |
| `privateKey`, `passphrase`           | The PEM private key and its passphrase, if any (sensitive; use `vault.get`). A key stored on one line with literal `\n` is accepted. A blank value is an error, never a silent fallback to the config file. |
| `configFile`, `profile`              | Config file authentication, used when no key argument is set. Default `~/.oci/config`, profile `DEFAULT`. Setting these alongside key arguments is an error.                                                |
| `homeRegion`                         | Region for the tenancy-level calls; any subscribed region works. Defaults to the config file profile's region; required with key arguments, or with a profile that has none.                                |
| `label`                              | Free-form label stored with the results, e.g. a profile name.                                                                                                                                               |
| `skipRegions`                        | Regions never to probe, e.g. ones unreachable from where swamp runs. Default `[]`.                                                                                                                          |

`scan` takes two arguments:

- `concurrency` (default 6): how many regions to probe at once.
- `regionTimeoutSeconds` (default 60): time limit for one region's search, for
  its address lookups (a separate allowance), and for each tenancy-level call. A
  search that runs out leaves the region errored; lookups that run out leave
  only its addresses unread; a tenancy-level call that runs out fails the scan.

## Output

- `summary` — `tenancyId`, `label`, `homeRegion` (where the tenancy-level calls
  went), `tenancyHomeRegion`, `enabledRegions`, `disabledRegions` (not
  subscribed, or subscription still in progress), `activeRegions`,
  `skippedRegions`, `erroredRegions`, `assumedActiveRegions`, `complete`,
  `scannedAt`. Apart from `tenancyId` (AWS: `accountId`) and the added
  `tenancyHomeRegion`, the fields match the AWS behavior's, so a workflow driven
  by `activeRegions` works with both.
- `region` (one per region, named `region-<region>`) — `regionKey` (e.g. `IAD`),
  `subscriptionStatus` (`READY`, `IN_PROGRESS` or `NOT_SUBSCRIBED`),
  `isHomeRegion`; enabled, skipped and active flags; `lastKnownActive`; the
  counts above; any error; and `addressError` when the region's addresses
  couldn't be looked up. Counts are `null` when the region was not probed (not
  subscribed, skipped) or its probe errored, so unknown never reads as empty;
  `active` is `false` for a region that was not probed, `null` for one that
  errored.
- `publicIps` (one per tenancy, named `public-ips`) — every public IPv4 address
  (ephemeral and reserved, including reserved IPs assigned to nothing) and every
  IPv6 address in the regions scanned. Each entry has the region, `family`,
  `addressId` (the address object's OCID), `lifetime` (`EPHEMERAL` or
  `RESERVED`), `scope`, what it is assigned to (`assignedEntityType` such as
  `PRIVATE_IP` or `NAT_GATEWAY`, `assignedEntityId`), the private IP, VNIC and
  subnet behind it, availability domain, compartment, display name and BYOIP
  pool. `regions` lists exactly the regions the addresses cover; skipped and
  errored regions are not included, and neither are regions whose lookups
  failed, which are listed in `erroredRegions`. `complete` is true when every
  probed region's addresses were read. `unresolved` lists public IPs, IPv6
  addresses and private IPs the scan found but that came back not found when
  looked up: deleted since, or not readable with these credentials (OCI answers
  both with 404). An address whose private IP is unresolved is still listed,
  without its private IP, VNIC and subnet. Every IPv6 address is listed, whether
  or not it is routable from the internet.

```sh
swamp data query 'behavior("region-scan-prod") && name == "public-ips"' --select content
```

### Errors

A region that errors (not authorized there, throttled, unreachable) is recorded
in `erroredRegions`, `complete` is false, and the scan carries on. If the region
was active at its last successful probe it stays in `activeRegions` (and is
listed in `assumedActiveRegions`), so an inventory driven by `activeRegions`
still visits it rather than silently dropping it. A region that has never been
probed successfully is left out.

Address lookups don't decide activity. If they fail (other than not found) after
the region's search succeeded, the region keeps its counts and `active` flag,
gets an `addressError`, and is left out of `publicIps.regions`.

Throttling and server errors are retried up to five times with a short backoff,
and not at all once a call is cancelled or timed out. The OCI SDK prints a line
to stderr for each retry and each error it won't retry (`Request failed …`,
`Request cannot be retried …`); those are its own, not the scan's.

The method fails, without writing anything, if every probed region errors, if
the tenancy-level calls fail, or if the subscription list has no ready home
region (every tenancy has one; without it every region would look unused).

## Things to know

- **Search sees what the credentials can inspect.** Resource Search returns only
  resources the user may at least `inspect`, and says nothing about the rest.
  Run the scan with a user or group that can inspect the whole tenancy, or
  regions may look emptier than they are.
- **Search is eventually consistent.** A resource created in the last few
  minutes may not be counted yet, and one just deleted may still be (the scan
  ignores results in a `TERMINATED`, `TERMINATING` or `DELETED` state).
- **Load balancer addresses.** Ephemeral public IPs of load balancers belong to
  the service, not to the tenancy, and do not appear in search. Reserved public
  IPs assigned to a load balancer do.

## Permissions

Read-only. A policy along these lines covers it:

```
Allow group RegionScanners to inspect all-resources in tenancy
Allow group RegionScanners to read virtual-network-family in tenancy
```

`inspect` lets Search return every resource and covers `ListRegions` and
`ListRegionSubscriptions`; `read virtual-network-family` covers `GetPublicIp`,
`GetPrivateIp` and `GetIpv6`.

## Development

Unit tests replace OCI with a fake connection, so they need no credentials or
network; `sdk_test.ts` drives the real OCI SDK against a stubbed `fetch`. The
SDK reads the home directory when it loads, hence `--allow-sys`, and one test
writes a temporary config file:

```sh
deno test --allow-env --allow-read --allow-sys --allow-write extensions/behaviors/
```

## License

MIT — see [LICENSE](LICENSE).
