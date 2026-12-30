// The DNS record of an instance's host name, in the team's Cloudflare zone:
// added before its first deploy, deleted with it. Deleted are the records
// Zillsh added, marked by their comment, and those of the host name that point
// to the server. A failure is logged and never fails the run.
import { Injectable } from '@nestjs/common';
import { lookup } from 'node:dns/promises';
import { isIP, isIPv4 } from 'node:net';
import { DataSource } from 'typeorm';
import { loadConfig } from '../../config/config.js';
import { isPrivateAddress } from '../monitoring/targets.js';
import { SecretBox } from '../secrets/secret-box.js';
import {
  CloudflareError,
  type CloudflareOptions,
  createRecord,
  deleteRecord,
  listRecords,
  listZones,
  NO_ANSWER,
  zoneId,
  zoneOf,
} from './cloudflare.js';
import { TeamIntegration } from './entities.js';

type Log = (line: string) => unknown;

export const recordComment = (instanceId: string) =>
  `Zillsh instance ${instanceId}`;

const why = (error: unknown) =>
  error instanceof CloudflareError ? error.message : NO_ANSWER;

export interface DnsServer {
  host: string | null;
  thisServer: boolean;
}

/** This server's public addresses, for a server whose own aren't known. */
export interface Defaults {
  ipv4: string;
  ipv6: string;
}

const resolveAll = async (host: string) =>
  (await lookup(host, { all: true })).map((a) => a.address);

/** One spelling per address: Cloudflare may write an IPv6 one another way. */
const canonical = (ip: string) =>
  isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip;

/**
 * The public addresses a server's records point to: those of its host, or
 * the defaults for this server and for a host without a public address.
 */
export async function serverAddresses(
  { host, thisServer }: DnsServer,
  { ipv4, ipv6 }: Defaults,
  resolve: (host: string) => Promise<string[]> = resolveAll,
): Promise<string[]> {
  let found: string[] = [];
  if (!thisServer && host)
    found = (
      isIP(host) ? [host] : await resolve(host).catch((): string[] => [])
    ).filter((a) => !isPrivateAddress(a));
  if (!found.length) return [ipv4, ipv6];
  // This server, added by its IPv4 address: its IPv6 one goes with it.
  return found.length === 1 && found[0] === ipv4 ? [ipv4, ipv6] : found;
}

/**
 * Adds an A record of `name` for each IPv4 address (AAAA only for a server
 * without one: the proxy serves IPv6 visitors), unless the name has an address
 * record pointing anywhere else.
 */
export async function addRecord(
  {
    name,
    targets,
    instanceId,
  }: { name: string; targets: string[]; instanceId: string },
  token: string,
  options: CloudflareOptions,
  log: Log,
): Promise<void> {
  const zone = zoneOf(name, await listZones(token, options));
  const id = zone && (await zoneId(zone, token, options));
  if (!id) return;
  const existing = (
    await listRecords(id, { 'name.exact': name }, token, options)
  ).filter((r) => r.name === name && ['A', 'AAAA', 'CNAME'].includes(r.type));
  const wanted = new Set(targets.map(canonical));
  if (existing.some((r) => !wanted.has(canonical(r.content)))) {
    const values = existing.map((r) => `${r.type} ${r.content}`).join(', ');
    await log(
      `Zillsh: ${name} already has a DNS record (${values}): left as it is.`,
    );
    return;
  }
  const have = new Set(existing.map((r) => canonical(r.content)));
  const ipv4 = targets.filter((t) => isIPv4(t));
  const added = ipv4.length ? ipv4 : targets;
  for (const content of added.filter((t) => !have.has(canonical(t)))) {
    const type = isIPv4(content) ? 'A' : 'AAAA';
    await createRecord(
      id,
      {
        type,
        name,
        content,
        // Behind Cloudflare's proxy: the zone's SSL mode must be Full or stricter.
        proxied: true,
        ttl: 1,
        comment: recordComment(instanceId),
      },
      token,
      options,
    );
    await log(
      `Zillsh: added the DNS record ${name} ${type} ${content} in Cloudflare.`,
    );
  }
}

/**
 * Deletes the records addRecord made for the instance, in every zone, and any
 * address record of its host name that points to its server, whoever made it.
 */
export async function removeRecords(
  {
    name,
    targets,
    instanceId,
  }: { name: string; targets: string[]; instanceId: string },
  token: string,
  options: CloudflareOptions,
  log: Log,
): Promise<void> {
  const comment = recordComment(instanceId);
  const zones = await listZones(token, options);
  const own = zoneOf(name, zones);
  for (const zone of zones) {
    const id = await zoneId(zone, token, options);
    if (!id) continue;
    const found = new Map(
      (await listRecords(id, { 'comment.exact': comment }, token, options))
        .filter((r) => r.comment === comment)
        .map((r) => [r.id, r]),
    );
    if (zone === own)
      for (const r of await listRecords(
        id,
        { 'name.exact': name },
        token,
        options,
      )) {
        if (r.name !== name || !['A', 'AAAA', 'CNAME'].includes(r.type))
          continue;
        if (targets.map(canonical).includes(canonical(r.content)))
          found.set(r.id, r);
        else if (!found.has(r.id))
          await log(
            `Zillsh: the DNS record ${name} ${r.type} ${r.content} points elsewhere: kept.`,
          );
      }
    for (const record of found.values()) {
      await deleteRecord(id, record.id, token, options);
      await log(`Zillsh: deleted the DNS record ${record.name} in Cloudflare.`);
    }
  }
}

type Instance = { name: string; server: DnsServer; instanceId: string };

@Injectable()
export class DnsRecords {
  private readonly config = loadConfig();
  private readonly options: CloudflareOptions = {
    baseUrl: this.config.cloudflareApiUrl,
  };

  constructor(
    private readonly dataSource: DataSource,
    private readonly secrets: SecretBox,
  ) {}

  async add(teamId: string, instance: Instance, log: Log): Promise<void> {
    await this.run(teamId, instance, addRecord, log, (error) =>
      log(
        `Zillsh: the DNS record of ${instance.name} was not added (${why(error)}).`,
      ),
    );
  }

  async remove(teamId: string, instance: Instance, log: Log): Promise<void> {
    await this.run(teamId, instance, removeRecords, log, (error) =>
      log(`Zillsh: its DNS records were not deleted (${why(error)}).`),
    );
  }

  private async run(
    teamId: string,
    { server, ...record }: Instance,
    change: typeof addRecord,
    log: Log,
    failed: (error: unknown) => unknown,
  ): Promise<void> {
    const token = await this.token(teamId);
    if (!token) return;
    const targets = await serverAddresses(server, this.config.dnsDefaults);
    await change({ ...record, targets }, token, this.options, log).catch(
      failed,
    );
  }

  private async token(teamId: string): Promise<string | null> {
    const integration = await this.dataSource.manager.findOneBy(
      TeamIntegration,
      { teamId, kind: 'cloudflare' },
    );
    return integration && this.secrets.decrypt(integration.token);
  }
}
