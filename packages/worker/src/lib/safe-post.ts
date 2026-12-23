import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

/**
 * POST to a URL chosen by a customer, without letting them reach our own network.
 * The address is checked when connecting, so a domain that later points somewhere private is
 * refused too. Redirects are not followed.
 */

const TIMEOUT_MS = 10_000;

// Two lists, because a combined one also applies the ::ffff: rule to every IPv4 address
const blockedV4 = new net.BlockList();
const blockedV6 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) {
  blockedV6.addSubnet(address, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
  return net.isIPv6(address) ? blockedV6.check(address, 'ipv6') : blockedV4.check(address, 'ipv4');
}

const allowPrivate = () => process.env.WEBHOOK_ALLOW_PRIVATE === 'true';
const refusal = () => new Error('Private network addresses are not allowed');

const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '');
    if (!allowPrivate() && addresses.some(({ address }) => isPrivateAddress(address))) return callback(refusal(), '');
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

/** Resolves with the HTTP status. Rejects if no response arrives. */
export async function safePost(url: string, body: string, headers: Record<string, string>): Promise<number> {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' && !allowPrivate()) throw new Error('Webhook URLs must use https');

  // Literal addresses skip the lookup
  const literal = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && !allowPrivate() && isPrivateAddress(literal)) throw refusal();

  return new Promise((resolve, reject) => {
    const request = (protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body).toString() },
        lookup: publicLookup,
        agent: false,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (response) => {
        resolve(response.statusCode!);
        response.on('error', () => {});
        response.destroy(); // The body is not needed
      }
    );
    request.on('error', (error) => reject(error.name === 'AbortError' || error.name === 'TimeoutError' ? new Error('Timed out') : error));
    request.end(body);
  });
}
