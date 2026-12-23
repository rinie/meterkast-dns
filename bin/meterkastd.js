#!/usr/bin/env node
import { createRegistry, upsertRecord, recordsAsObject } from "../src/core/registry.js";
import { readPlaylist, flattenDeviceReadings, flattenRemotes } from "../src/core/playlist.js";
import { loadDisplayFields } from "../src/core/display-fields.js";
import { createServer } from "../src/core/server.js";
import { runPollingAdapter } from "../src/core/run-polling-adapter.js";
import { resolveSecretEnv } from "../src/core/secrets.js";
import dirigeraAdapter, { fetchDirigeraDevices, unclaimedDirigeraDevices } from "../src/adapters/dirigera-adapter.js";
import ecowittAdapter from "../src/adapters/ecowitt-adapter.js";
import smartbridgeAdapter, { fetchSmartbridgeDevices, unclaimedSmartbridgeDevices } from "../src/adapters/smartbridge-adapter.js";
import mdnsAdapter, { discoverMdnsViaProxies, unclaimedMdnsCandidates } from "../src/adapters/mdns-adapter.js";
import dnsAdapter, { scanSubnet, unclaimedDnsCandidates, detectLocalCidr } from "../src/adapters/dns-adapter.js";
import { parseProxyHosts, discoverBleViaProxies, unclaimedProxyBleDevices } from "../src/adapters/proxy-adapter.js";
import matterAdapter from "../src/adapters/matter-adapter.js";
import bleGattProxyAdapter from "../src/adapters/ble-gatt-proxy-adapter.js";
import rf433Adapter, { discoverRf, unclaimedRfButtons } from "../src/adapters/rf433-adapter.js";
import { buildAliasIndex } from "../src/core/identity-resolver.js";
import { listWindowsUsbDevices, unclaimedWindowsUsbDevices } from "../src/adapters/usb-windows-adapter.js";
import {
  listWindowsPairedBluetoothDevices,
  unclaimedPairedBluetoothDevices,
  listWindowsNearbyBluetoothDevices,
  unclaimedNearbyBluetoothDevices,
} from "../src/adapters/bluetooth-windows-adapter.js";
import { log } from "../src/core/log.js";

const playlistPath =
  process.env.METERKAST_PLAYLIST ?? new URL("../device-playlist.toml", import.meta.url);
const displayFieldsDir =
  process.env.METERKAST_DISPLAY_FIELDS_DIR ?? new URL("../display-fields/", import.meta.url);
// A small, disposable, gitignored blacklist for the Serial Ports screen
// (src/adapters/serial-windows-adapter.js) -- deliberately its own file,
// not a device-playlist.toml top-level array like bleIgnore, since that
// file's hand-annotated content would get stripped/reformatted by a
// programmatic write (see README.md), and this ignore list is expected to
// be toggled far more casually than the rare "Add to playlist" click.
const serialIgnorePath =
  process.env.METERKAST_SERIAL_IGNORE ?? new URL("../serial-ignore.toml", import.meta.url);

const registry = createRegistry();
const displayFields = await loadDisplayFields(displayFieldsDir);

const playlist = await readPlaylist(playlistPath).catch((error) => {
  if (error.code === "ENOENT") {
    log(
      "warn",
      `No device-playlist.toml found at ${playlistPath} -- starting empty. ` +
        "Copy device-playlist.example.toml to device-playlist.toml to get started.",
    );
  } else {
    throw error;
  }
  return {};
});
// bleIgnore: address prefixes (or full addresses) to drop from every BLE
// discovery source below -- reserved alongside `devices`, not a device
// record itself, same reasoning that already carves `devices` out of
// flatEntries. Lives entirely in the playlist by design (see
// ble-ignore.js) -- the ESP32 proxy keeps reporting these devices, they
// just never surface as "unclaimed" candidates here.
const { devices, remotes, bleIgnore = [], ...flatEntries } = playlist;
for (const [name, record] of Object.entries(flatEntries)) {
  upsertRecord(registry, name, record);
}
for (const [name, record] of Object.entries(flattenDeviceReadings(devices))) {
  upsertRecord(registry, name, record);
}
for (const [name, record] of Object.entries(flattenRemotes(remotes))) {
  upsertRecord(registry, name, record);
}

// Built once, from the full registry (every transport, not just
// ble-gatt) -- a rotated MAC shared across transports (unlikely but real,
// e.g. a device reconfigured from "bluetooth" to "ble-gatt") still
// resolves as one shared identity either way. No hot-reload (see
// identity-resolver.js / IMPLEMENTATION.md): a playlist edit needs a
// daemon restart to be picked up, same as every other startup-time value
// here.
const aliasIndex = buildAliasIndex(recordsAsObject(registry));

// A single daemon-level proxyUrl (mdnsAdapter's own option, not a
// per-device choice -- see mdns-adapter.js) so already-claimed mdns
// entries resolve through the proxy too, not just discovery below. Only
// the first configured proxy host is used for this -- multiple proxies
// only matters for *discovery* (browsing everything every board sees),
// not for resolving one already-known name, where one answer is enough.
const proxyUrls = parseProxyHosts(process.env.METERKAST_PROXY_HOSTS);
if (proxyUrls.length > 0) {
  log("info", `mDNS proxy resolution enabled via ${proxyUrls[0]} (this machine's own local mDNS is firewall-blocked -- see IMPLEMENTATION.md)`);
}

// pulsetape boards (433 MHz). Their own setting, not METERKAST_PROXY_HOSTS:
// they serve /scan/rf only, so BLE/mDNS discovery would get a 404 from them.
const rfBoardUrls = parseProxyHosts(process.env.METERKAST_RF_HOSTS);

const pollingAdapters = [
  ["dirigera", "Dirigera", dirigeraAdapter, {}],
  ["ecowitt", "Ecowitt", ecowittAdapter, {}],
  ["smartbridge", "Smartbridge", smartbridgeAdapter, {}],
  ["mdns", "mDNS", mdnsAdapter, proxyUrls.length > 0 ? { proxyUrl: proxyUrls[0] } : {}],
  ["dns", "DNS", dnsAdapter, {}],
  ["matter", "Matter", matterAdapter, {}],
  ["ble-gatt", "BLE GATT", bleGattProxyAdapter, { aliasIndex }],
  ["rf433", "RF 433", rf433Adapter, { boardUrls: rfBoardUrls }],
];
for (const [transport, label, adapterFn, options] of pollingAdapters) {
  runPollingAdapter(registry, transport, adapterFn, options).catch((error) => {
    log("error", `${label} adapter stopped: ${error.message}`);
  });
}

// GET /discover/:transport's real work -- server.js stays
// transport-agnostic (it only knows a discovery function exists or it
// doesn't), the actual hub hostname/bearer token/cloud credentials are
// resolved here, the same place each polling adapter above resolves them.
// Dirigera/Smartbridge are wired up because they already fetch their full
// inventory in one bulk call, so "who's unclaimed" costs nothing extra.
// DNS is wired up too, needing a `cidr` -- unlike a hub's own inventory
// call, there's no *universal* default for "which subnet". Three-tier
// fallback, most-specific wins: (1) the request's own `cidr` query param
// (a one-off scan of a different subnet), (2) METERKAST_DNS_CIDR in .env
// (real, instance-specific config the user set explicitly -- same
// reasoning DIRIGERA_HOSTNAME already follows, not a secret but shouldn't
// be hardcoded into a committed file), (3) detectLocalCidr's own
// auto-detection from this machine's real network interfaces, preferring
// a non-VPN one. Explicit always wins over guessed -- (2) overrides (3)
// outright rather than merging them, and the source that actually won is
// logged at startup and surfaced through GET /discover/dns/default-cidr
// (see server.js), so an auto-detected default is never a silent guess.
// Only a genuine absence on all three levels throws (surfaced as a 502 by
// handleDiscover). USB and Bluetooth are wired up too, both Windows-native
// via Get-PnpDevice (Bluetooth's nearby-scan additionally uses a one-shot
// WinRT async call) -- no native Node addon, matching this machine's own
// real constraint (no build toolchain installed; see IMPLEMENTATION.md).
// mDNS discovery (browsing for arbitrary LAN devices, not resolving an
// already-configured hostname) previously had no path at all on this
// machine (its own local mDNS is firewall-blocked outright, not just
// slow) -- unblocked now via a real meterkast-proxy board, same
// METERKAST_PROXY_HOSTS config bluetooth-proxy below reuses. No
// METERKAST_PROXY_HOSTS configured means both stay unavailable (a clear
// thrown error, not a silent empty result), same as DNS discovery with no
// CIDR.
const autoDetectedCidr = detectLocalCidr();
const dnsDefaultCidr = process.env.METERKAST_DNS_CIDR ?? autoDetectedCidr?.cidr;
const dnsDefaultCidrSource = process.env.METERKAST_DNS_CIDR
  ? "METERKAST_DNS_CIDR"
  : autoDetectedCidr
    ? `auto-detected from "${autoDetectedCidr.interfaceName}"`
    : undefined;
if (dnsDefaultCidr) {
  log("info", `DNS discovery default subnet: ${dnsDefaultCidr} (${dnsDefaultCidrSource})`);
}
const discover = {
  dirigera: async () => {
    const hostname = process.env.DIRIGERA_HOSTNAME;
    if (!hostname) throw new Error("DIRIGERA_HOSTNAME is not set");
    const bearerToken = resolveSecretEnv("DIRIGERA_BEARER_TOKEN");
    const devices = await fetchDirigeraDevices(hostname, bearerToken);
    return unclaimedDirigeraDevices(devices, recordsAsObject(registry));
  },
  smartbridge: async () => {
    const email = resolveSecretEnv("SMARTBRIDGE_EMAIL");
    const mac = resolveSecretEnv("SMARTBRIDGE_MAC");
    const passwordHash = resolveSecretEnv("SMARTBRIDGE_PASSWORD_HASH");
    const devices = await fetchSmartbridgeDevices({ hostname: "trustsmartcloud2.com", email, mac, passwordHash });
    return unclaimedSmartbridgeDevices(devices, recordsAsObject(registry));
  },
  dns: async (query) => {
    const cidr = query.get("cidr") || dnsDefaultCidr;
    if (!cidr) {
      throw new Error(
        'DNS discovery needs a "cidr" query param, e.g. ?cidr=192.168.1.0/24 -- or set METERKAST_DNS_CIDR in .env as a default',
      );
    }
    const scanResults = await scanSubnet(cidr);
    return unclaimedDnsCandidates(scanResults, recordsAsObject(registry));
  },
  // Windows-native (Get-PnpDevice, no node-gyp/native binding) -- see
  // usb-windows-adapter.js. Throws its own clear "Windows-only" error on
  // any other OS, surfaced as a 502 the same as any other discovery
  // failure.
  usb: async () => {
    const pnpDevices = await listWindowsUsbDevices();
    return unclaimedWindowsUsbDevices(pnpDevices, recordsAsObject(registry));
  },
  // Two separate discover keys for one transport (both candidates carry
  // transport: "bluetooth") -- deliberately not folded into one "scan
  // everything" call: paired devices come back in ~2s via Get-PnpDevice,
  // nearby unpaired ones take a real ~30s WinRT discovery window (see
  // bluetooth-windows-adapter.js) that Windows itself runs, not something
  // this code controls the duration of. A single combined endpoint would
  // force the fast path to always pay the slow path's cost.
  "bluetooth-paired": async () => {
    const pnpDevices = await listWindowsPairedBluetoothDevices();
    return unclaimedPairedBluetoothDevices(pnpDevices, recordsAsObject(registry), bleIgnore);
  },
  "bluetooth-nearby": async () => {
    const rawDevices = await listWindowsNearbyBluetoothDevices();
    return unclaimedNearbyBluetoothDevices(rawDevices, recordsAsObject(registry), bleIgnore);
  },
  // The other half of the "mDNS via proxy is a setting, not a transport"
  // design (see mdns-adapter.js) -- this is the browse-for-unclaimed
  // side, previously parked because this machine's own local mDNS is
  // firewall-blocked outright (see IMPLEMENTATION.md). A real proxy board
  // (see the separate meterkast-proxy repo) unblocks it: every configured
  // proxy is queried in parallel, so a household with boards covering
  // different areas sees candidates from all of them, not just one.
  mdns: async () => {
    if (proxyUrls.length === 0) {
      throw new Error("mDNS discovery needs METERKAST_PROXY_HOSTS set in .env -- no local browse fallback (see README.md)");
    }
    const proxyEntries = await discoverMdnsViaProxies(proxyUrls);
    return unclaimedMdnsCandidates(proxyEntries, recordsAsObject(registry));
  },
  // A third bluetooth discover key alongside bluetooth-paired/nearby
  // (all three candidates carry transport: "bluetooth") -- real MAC
  // addresses from the proxy's own NimBLE scan, same as the Windows-native
  // paths, unlike WebBluetooth's deliberately opaque device.id.
  // ?minRssi= (e.g. ?minRssi=-67 for "NEAR or closer") is forwarded
  // straight through to each proxy's own /scan/ble -- the board itself
  // does the filtering (see meterkast-proxy's ble_scanner.h), this side
  // just passes the floor along. Omitted query param -> undefined ->
  // discoverBleViaProxies sends no query string at all, same unfiltered
  // behavior as before this existed.
  "bluetooth-proxy": async (query) => {
    if (proxyUrls.length === 0) {
      throw new Error("Proxy BLE discovery needs METERKAST_PROXY_HOSTS set in .env (see README.md)");
    }
    const minRssi = query.get("minRssi");
    const rawByProxy = await discoverBleViaProxies(proxyUrls, minRssi === null ? undefined : Number(minRssi));
    return unclaimedProxyBleDevices(rawByProxy, recordsAsObject(registry), bleIgnore);
  },
  rf433: async () => {
    if (rfBoardUrls.length === 0) {
      throw new Error("433 MHz discovery needs METERKAST_RF_HOSTS set in .env, e.g. pulsetape.local (see README.md)");
    }
    return unclaimedRfButtons(await discoverRf(rfBoardUrls), recordsAsObject(registry));
  },
};

const server = createServer(registry, displayFields, { playlistPath, discover, dnsDefaultCidr, dnsDefaultCidrSource, serialIgnorePath });
const port = Number(process.env.PORT ?? 8420);
server.listen(port, () => {
  log("info", `meterkast-dns listening on http://localhost:${port}`);
});
