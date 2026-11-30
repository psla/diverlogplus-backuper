import { Bonjour, type Service } from "bonjour-service";
import { MDNS_SERVICE_PROTOCOL, MDNS_SERVICE_TYPE } from "../protocol/constants.js";

export interface DiscoveredServer {
  name: string;
  host: string;
  addresses: string[];
  port: number;
  fqdn: string;
}

export interface AdvertisedServiceHandle {
  stop(): Promise<void>;
}

function pickBestAddress(service: Service): string {
  const addrs = service.addresses ?? [];
  const ipv4 = addrs.find((addr) => /^\d+\.\d+\.\d+\.\d+$/.test(addr) && !addr.startsWith("127."));
  if (ipv4) {
    return ipv4;
  }
  const anyIpv4 = addrs.find((addr) => /^\d+\.\d+\.\d+\.\d+$/.test(addr));
  if (anyIpv4) {
    return anyIpv4;
  }
  if (addrs.length > 0 && addrs[0]) {
    return addrs[0];
  }
  return service.host;
}

/**
 * Discovers DiverLog+ Wi-Fi Sync servers advertising `_diverlog._tcp.` on the LAN.
 */
export async function discoverServers(timeoutMs = 5_000): Promise<DiscoveredServer[]> {
  return new Promise<DiscoveredServer[]>((resolve) => {
    const bonjour = new Bonjour();
    const found = new Map<string, DiscoveredServer>();

    const browser = bonjour.find({
      type: MDNS_SERVICE_TYPE,
      protocol: MDNS_SERVICE_PROTOCOL,
    });

    browser.on("up", (service: Service) => {
      const host = pickBestAddress(service);
      const key = `${host}:${service.port}`;
      found.set(key, {
        name: service.name,
        host,
        addresses: service.addresses ?? [],
        port: service.port,
        fqdn: service.fqdn,
      });
    });

    const timer = setTimeout(() => {
      try {
        browser.stop();
      } catch {
        // ignore stop errors
      }
      bonjour.destroy();
      resolve(Array.from(found.values()));
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * Advertises a DiverLog+ Wi-Fi Sync server (`_diverlog._tcp.`) over mDNS.
 */
export function advertiseServer(name: string, port: number): AdvertisedServiceHandle {
  const bonjour = new Bonjour();
  const service = bonjour.publish({
    name,
    type: MDNS_SERVICE_TYPE,
    protocol: MDNS_SERVICE_PROTOCOL,
    port,
  });

  return {
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => {
        try {
          service.stop?.(() => {
            bonjour.destroy();
            resolve();
          });
          // Fallback if callback is never invoked
          const t = setTimeout(() => {
            bonjour.destroy();
            resolve();
          }, 500);
          t.unref?.();
        } catch {
          bonjour.destroy();
          resolve();
        }
      });
    },
  };
}
