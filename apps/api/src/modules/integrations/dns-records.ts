// The DNS record of an instance's host name, in the team's Cloudflare zone:
// added before its first deploy, deleted with it. Deleted are the records
// Zillsh added, marked by their comment, and those of the host name that point
// to the server. A failure is logged and never fails the run.
import { Injectable } from '@nestjs/common';
import { isIPv4, isIPv6 } from 'node:net';
import { DataSource } from 'typeorm';
import { loadConfig } from '../../config/config.js';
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

/** Adds `name`, pointing to the server, unless the name already has an address record. */
export async function addRecord(
  {
    name,
    target,
    instanceId,
  }: Record<'name' | 'target' | 'instanceId', string>,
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
  if (existing.length) {
    const values = existing.map((r) => `${r.type} ${r.content}`).join(', ');
    await log(
      `Zillsh: ${name} already has a DNS record (${values}): left as it is.`,
    );
    return;
  }
  const type = isIPv4(target) ? 'A' : isIPv6(target) ? 'AAAA' : 'CNAME';
  await createRecord(
    id,
    {
      type,
      name,
      content: target,
      // DNS only: works whatever the zone's SSL mode and the name's depth.
      proxied: false,
      ttl: 1,
      comment: recordComment(instanceId),
    },
    token,
    options,
  );
  await log(
    `Zillsh: added the DNS record ${name} ${type} ${target} in Cloudflare.`,
  );
}

/**
 * Deletes the records addRecord made for the instance, in every zone, and any
 * address record of its host name that points to its server, whoever made it.
 */
export async function removeRecords(
  {
    name,
    target,
    instanceId,
  }: Record<'name' | 'instanceId', string> & {
    target: string | null;
  },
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
        if (r.content === target) found.set(r.id, r);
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

@Injectable()
export class DnsRecords {
  private readonly options: CloudflareOptions = {
    baseUrl: loadConfig().cloudflareApiUrl,
  };

  constructor(
    private readonly dataSource: DataSource,
    private readonly secrets: SecretBox,
  ) {}

  async add(
    teamId: string,
    record: Record<'name' | 'target' | 'instanceId', string>,
    log: Log,
  ): Promise<void> {
    const token = await this.token(teamId);
    if (!token) return;
    await addRecord(record, token, this.options, log).catch((error: unknown) =>
      log(
        `Zillsh: the DNS record of ${record.name} was not added (${why(error)}).`,
      ),
    );
  }

  async remove(
    teamId: string,
    record: Parameters<typeof removeRecords>[0],
    log: Log,
  ): Promise<void> {
    const token = await this.token(teamId);
    if (!token) return;
    await removeRecords(record, token, this.options, log).catch(
      (error: unknown) =>
        log(`Zillsh: its DNS records were not deleted (${why(error)}).`),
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
