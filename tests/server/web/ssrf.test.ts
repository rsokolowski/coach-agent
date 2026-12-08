import { describe, it, expect } from 'vitest';
import { isBlockedAddress, assertPublicUrl, SsrfError } from '@/server/web/ssrf';

describe('isBlockedAddress', () => {
  const blocked = [
    '127.0.0.1', // loopback
    '127.5.6.7',
    '0.0.0.0', // "this network"
    '0.1.2.3',
    '10.0.0.1', // RFC1918
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '192.168.50.10', // a typical home-LAN IP
    '169.254.169.254', // link-local / cloud metadata
    '192.0.0.1', // 192.0.0.0/24 IETF protocol assignments
    '100.64.0.1', // CGNAT
    '100.127.255.255',
    '255.255.255.255', // broadcast
    '224.0.0.1', // multicast
    '::1', // IPv6 loopback
    '::', // unspecified
    '0:0:0:0:0:0:0:1', // fully-expanded loopback
    'fe80::1', // link-local
    'febf::1', // top of fe80::/10
    'fc00::1', // ULA
    'fd12:3456::1', // ULA
    '::ffff:127.0.0.1', // IPv4-mapped loopback (decimal form)
    '::ffff:10.0.0.1', // IPv4-mapped private
    '::ffff:192.168.1.1',
    '::ffff:7f00:1', // IPv4-mapped loopback in HEX form (URL-normalized) — must still block
    '::ffff:a9fe:a9fe', // IPv4-mapped 169.254.169.254 (metadata) in hex form
    '::ffff:c0a8:101', // IPv4-mapped 192.168.1.1 in hex form
    'not-an-ip', // unparseable → block (conservative)
  ];
  const allowed = [
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '172.15.255.255', // just below 172.16/12
    '172.32.0.1', // just above
    '100.63.255.255', // just below CGNAT
    '100.128.0.0', // just above
    '11.0.0.1',
    '169.253.0.1', // not 169.254
    '169.255.0.1',
    '2606:4700:4700::1111', // Cloudflare DNS
    '2001:4860:4860::8888', // Google DNS
    '2001:ffff::1', // public address that merely contains an ffff group (not v4-mapped)
  ];

  for (const ip of blocked) {
    it(`blocks ${ip}`, () => {
      expect(isBlockedAddress(ip)).toBe(true);
    });
  }
  for (const ip of allowed) {
    it(`allows ${ip}`, () => {
      expect(isBlockedAddress(ip)).toBe(false);
    });
  }
});

describe('assertPublicUrl', () => {
  const allowLookup = async () => ['93.184.216.34'];

  it('rejects non-http(s) protocols', async () => {
    await expect(assertPublicUrl('file:///etc/passwd', { lookup: allowLookup })).rejects.toThrow(
      SsrfError,
    );
    await expect(assertPublicUrl('gopher://x/', { lookup: allowLookup })).rejects.toThrow(SsrfError);
  });

  it('rejects literal internal IPv4 hosts without any DNS lookup', async () => {
    const lookup = async () => {
      throw new Error('lookup should not be called for a literal IP');
    };
    await expect(assertPublicUrl('http://127.0.0.1/', { lookup })).rejects.toThrow(SsrfError);
    await expect(assertPublicUrl('http://169.254.169.254/latest/meta-data/', { lookup })).rejects.toThrow(
      SsrfError,
    );
    await expect(assertPublicUrl('http://10.0.0.5:8989/', { lookup })).rejects.toThrow(SsrfError);
    await expect(assertPublicUrl('http://192.168.50.10/', { lookup })).rejects.toThrow(SsrfError);
  });

  it('rejects literal internal IPv6 hosts', async () => {
    await expect(assertPublicUrl('http://[::1]/', { lookup: allowLookup })).rejects.toThrow(SsrfError);
  });

  it('rejects IPv4-mapped IPv6 loopback/metadata even when URL-normalized to hex form', async () => {
    const lookup = async () => {
      throw new Error('lookup should not be called for a literal IP');
    };
    // new URL('http://[::ffff:127.0.0.1]/').hostname normalizes to '[::ffff:7f00:1]'.
    await expect(assertPublicUrl('http://[::ffff:127.0.0.1]/', { lookup })).rejects.toThrow(SsrfError);
    await expect(
      assertPublicUrl('http://[::ffff:169.254.169.254]/latest/', { lookup }),
    ).rejects.toThrow(SsrfError);
  });

  it('allows a public host that resolves to a public IP', async () => {
    await expect(
      assertPublicUrl('https://example.com/page', { lookup: async () => ['93.184.216.34'] }),
    ).resolves.toBeUndefined();
  });

  it('rejects a public hostname that resolves to a private IP (DNS rebinding)', async () => {
    await expect(
      assertPublicUrl('https://rebind.attacker.test/', { lookup: async () => ['127.0.0.1'] }),
    ).rejects.toThrow(SsrfError);
  });

  it('rejects when ANY resolved address is internal', async () => {
    await expect(
      assertPublicUrl('https://multi.attacker.test/', {
        lookup: async () => ['8.8.8.8', '192.168.1.1'],
      }),
    ).rejects.toThrow(SsrfError);
  });

  it('rejects an unparseable URL', async () => {
    await expect(assertPublicUrl('http://', { lookup: allowLookup })).rejects.toThrow(SsrfError);
  });
});
