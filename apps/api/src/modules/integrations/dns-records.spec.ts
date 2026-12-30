import { describe, expect, it } from 'vitest';
import {
  addRecord,
  recordComment,
  removeRecords,
  serverAddresses,
} from './dns-records.js';

/** Cloudflare with one zone and the given records; notes the writes. */
function cloudflare(records: object[]) {
  const writes: { method: string; url: string; body?: unknown }[] = [];
  const fetch = ((url: string, init: RequestInit) => {
    if (init.method !== 'GET')
      writes.push({
        method: init.method!,
        url,
        body: init.body && JSON.parse(init.body as string),
      });
    const result = url.includes('/dns_records')
      ? records
      : [{ id: 'z1', name: 'example.com' }];
    return Promise.resolve(Response.json({ success: true, result }));
  }) as typeof globalThis.fetch;
  return { writes, options: { baseUrl: 'http://cf', fetch } };
}

const input = {
  name: 'shop.example.com',
  targets: ['203.0.113.7', '2001:db8::1'],
  instanceId: 'abc',
};
const log = () => {};

describe('DNS records', () => {
  it('adds a record when the name has none', async () => {
    const { writes, options } = cloudflare([]);
    await addRecord(input, 't', options, log);
    expect(writes).toHaveLength(2);
    expect(writes[0].body).toMatchObject({
      type: 'A',
      name: input.name,
      content: input.targets[0],
      proxied: true,
      comment: recordComment('abc'),
    });
    expect(writes[1].body).toMatchObject({ type: 'AAAA' });
  });

  it('leaves an existing record alone', async () => {
    const { writes, options } = cloudflare([
      { id: 'r1', type: 'A', name: input.name, content: '198.51.100.1' },
    ]);
    await addRecord(input, 't', options, log);
    expect(writes).toEqual([]);
  });

  it('deletes its own records and those pointing to the server', async () => {
    const { writes, options } = cloudflare([
      { id: 'mine', name: input.name, comment: recordComment('abc') },
      {
        id: 'byhand',
        type: 'A',
        name: input.name,
        content: input.targets[0],
        comment: null,
      },
      {
        id: 'other',
        type: 'A',
        name: input.name,
        content: '198.51.100.1',
        comment: null,
      },
    ]);
    await removeRecords(input, 't', options, log);
    expect(writes.map((w) => [w.method, w.url])).toEqual([
      ['DELETE', 'http://cf/zones/z1/dns_records/mine'],
      ['DELETE', 'http://cf/zones/z1/dns_records/byhand'],
    ]);
  });

  it('uses the defaults for this server and a host without a public address', async () => {
    const defaults = { ipv4: '194.233.80.171', ipv6: '2407:3640:2068:734::1' };
    const both = [defaults.ipv4, defaults.ipv6];
    const docker = () => Promise.resolve(['172.17.0.1']);
    for (const server of [
      { host: 'host.docker.internal', thisServer: true },
      { host: 'host.docker.internal', thisServer: false },
      { host: defaults.ipv4, thisServer: false },
    ])
      expect(await serverAddresses(server, defaults, docker)).toEqual(both);
    expect(
      await serverAddresses({ host: '8.8.8.8', thisServer: false }, defaults),
    ).toEqual(['8.8.8.8']);
  });
});
