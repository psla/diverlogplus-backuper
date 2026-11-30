# diverlogplus-backuper

A modular **DiverLog+ Wi-Fi Sync** client, server, and CLI for backing up scuba dive logs from your phone over LAN and restoring them in the future.

Runs natively on **Linux** and **Windows** (Node.js 20+, TypeScript, zero native C++ addons).

## Architecture & Design Rationale

### Why not a pure browser-only app (without a server)?

DiverLog+'s Wi-Fi Sync protocol uses:
1. **Raw TCP sockets** with a custom 4-byte little-endian length-prefixed JSON wire protocol.
2. **mDNS / DNS-SD** (`_diverlog._tcp.`) over UDP multicast (`224.0.0.251:5353`) to discover the ephemeral TCP port.

Standard web browsers intentionally sandbox network access and cannot open raw TCP sockets, bind TCP listeners, or participate in mDNS multicast without a local companion server/bridge. A standalone Node.js/TypeScript CLI & library avoids needing any separate server infrastructure while remaining portable across Linux and Windows.

### Computer-to-Phone vs. Phone-to-Phone Sync Emulation

Both "Sync with PC" and "Sync with Mobile" speak the exact same wire protocol; the only difference is which side acts as the TCP server:

| DiverLog+ UI Mode | Phone Role | Peer Role |
| :--- | :--- | :--- |
| **Sync with Mobile → Server** | TCP Server | TCP Client (`diverlog-sync backup` / `restore` / `list`) |
| **Sync with PC** | TCP Client | TCP Server (`diverlog-sync serve`) |
| **Sync with Mobile → Client** | TCP Client | TCP Server (`diverlog-sync serve`) |

**This project supports both roles**, with **Client mode (emulating Phone-to-Phone Client against the Phone in Mobile → Server mode)** as the primary recommended workflow:

1. **Zero phone tapping after starting Server mode:** Once the phone displays its 6-digit passcode, `diverlog-sync backup` and `diverlog-sync restore` run completely hands-free from your terminal or scripts, with incremental sync (skipping unmodified dives) and SHA-256 verification.
2. **Firewall-friendly on Linux:** Outbound TCP connections to the phone work even when your Linux host blocks inbound connections or does not run an Avahi publisher.
3. **Server mode (`diverlog-sync serve`) is also included:** If you prefer initiating sync from the DiverLog+ UI on your phone ("Sync with PC" or "Sync with Mobile → Client"), `diverlog-sync serve` advertises `_diverlog._tcp.` over mDNS, prints a 6-digit passcode, and handles both receiving and sending dives.

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the complete wire protocol specification.

## Installation & Build

Requires **Node.js >= 20**.

```bash
npm ci
npm run build
```

Run tests:

```bash
npm test
```

## CLI Usage

```bash
# Discover DiverLog+ servers on the LAN via mDNS
node dist/cli/index.js discover

# List dives on your phone (Phone: Wi-Fi Sync -> Mobile -> Server)
node dist/cli/index.js list --passcode 123456

# Incremental backup of all dives from phone to ./my-dives
node dist/cli/index.js backup --dir ./my-dives --passcode 123456

# Backup with explicit host and port (skips mDNS)
node dist/cli/index.js backup --dir ./my-dives --host 192.0.2.42 --port 45123 --passcode 123456

# Restore all backed-up dives back to phone (or specific --duid values)
node dist/cli/index.js restore --dir ./my-dives --passcode 123456
node dist/cli/index.js restore --dir ./my-dives --passcode 123456 --duid 4400_88210_20261120091500_101

# Inspect local backup store and verify SHA-256 checksums
node dist/cli/index.js inspect --dir ./my-dives --verify

# Run as a DiverLog+ PC/Mobile Server (Phone: Wi-Fi Sync -> Sync with PC or Mobile -> Client)
node dist/cli/index.js serve --dir ./my-dives
```

## Backup Store Layout

```text
my-dives/
├── manifest.json          # Metadata, timestamps, and SHA-256 checksums for every dive
└── dives/
    ├── <DUID_1>.zip       # Original DiverLog+ archive (<DUID>.zxu + any attached photos)
    └── <DUID_2>.zip
```

## Modular Library Structure

```text
src/
├── protocol/
│   ├── constants.ts       # Command IDs, mDNS service type, 256 KiB chunk size
│   ├── framing.ts         # 4-byte LE frame encoder, streaming decoder, hex codecs
│   └── messages.ts        # Typed JSON envelope builders & parsers
├── discovery/
│   └── mdns.ts            # mDNS discovery & advertisement (_diverlog._tcp.)
├── storage/
│   └── backupStore.ts     # Atomic backup store, manifest, incremental diff, SHA-256 verify
├── client/
│   └── syncClient.ts      # DiveSyncClient (connect, list, backup, restore, disconnect)
├── server/
│   └── syncServer.ts      # DiveSyncServer (PC / Mobile server emulation)
├── cli/
│   └── index.ts           # CLI entrypoint (diverlog-sync)
└── index.ts               # Public programmatic library exports
```

## Disclaimer

This is an unofficial, independent open-source project and is not affiliated with, endorsed by, or sponsored by Pelagic Pressure Systems, Oceanic, or Huish Outdoors. DiverLog+ and Oceanic are trademarks of their respective owners.

## License

MIT — see [LICENSE](LICENSE).
