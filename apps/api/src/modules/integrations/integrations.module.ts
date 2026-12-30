import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SecretsModule } from '../secrets/secrets.module.js';
import { TeamsModule } from '../teams/teams.module.js';
import { DomainChallenges } from './challenges.js';
import { CloudProviders } from './cloud-providers.js';
import { CloudflareApi } from './cloudflare.js';
import { DnsRecords } from './dns-records.js';
import { TeamIntegration } from './entities.js';
import { IntegrationsController } from './integrations.controller.js';
import { IntegrationsService } from './integrations.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([TeamIntegration]),
    TeamsModule,
    SecretsModule,
  ],
  controllers: [IntegrationsController],
  providers: [
    IntegrationsService,
    CloudflareApi,
    DnsRecords,
    CloudProviders,
    DomainChallenges,
  ],
  // The providers and the team's token for each: for creating and removing servers (M23).
  exports: [
    CloudflareApi,
    DnsRecords,
    CloudProviders,
    IntegrationsService,
    DomainChallenges,
  ],
})
export class IntegrationsModule {}
