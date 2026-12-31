// @ts-check
import { assertValidPublicSessionSecret, loadCloudConfig } from '../../cloud-config.mjs';
import { createPublicAdminHandler } from '../../public-admin.mjs';
import { createFlatBoardRouteIndex, parsePublicPort, resolveServerNetworkConfig } from '../../public-host.mjs';
import { redactHeadersAndSecrets } from '../../public-proxy-policy.mjs';
import { createPublicWsRegistry } from '../../public-ws-upgrade.mjs';
import { createRateLimiter } from '../../rate-limit.mjs';
import {
  enforceZeroTrustRoute,
  redactOutboundPayload,
  TRUST_DOMAINS,
} from '../../security-gateway.mjs';
import { defineDomain } from '../service-container.mjs';

export const securityPublicDomain = defineDomain({
  id: 'security-public',
  serverServices: {
    rateLimiter: {
      create: ctx => ctx.injectedServices?.rateLimiter ?? createRateLimiter(ctx.options?.rateLimits),
    },
    flatBoardRoutes: {
      create: () => createFlatBoardRouteIndex(),
    },
    wsRegistry: {
      create: ctx => ctx.injectedServices?.wsRegistry ?? createPublicWsRegistry(),
      onProjectUnload: (registry, meta) => {
        if (meta?.slug) registry?.disconnectProject?.(meta.slug);
      },
      dispose: registry => {
        registry?.closeAll?.();
      },
    },
  },
});

export {
  assertValidPublicSessionSecret,
  createPublicAdminHandler,
  enforceZeroTrustRoute,
  loadCloudConfig,
  parsePublicPort,
  redactHeadersAndSecrets,
  redactOutboundPayload,
  resolveServerNetworkConfig,
  TRUST_DOMAINS,
};
