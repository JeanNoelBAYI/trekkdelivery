import type { INestApplication } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { CONTRACT_KEY } from '../openapi/contract';
import { CAN_KEY, PUBLIC_KEY } from './decorators';
import { isPermission } from './permissions';

export interface RouteProblem {
  route: string;
  problem: string;
}

/**
 * Every route handler must declare exactly one of @Can(permission) or @Public(), and a @Contract.
 * Runs at boot (the API refuses to start) and in the test suite (CI fails).
 */
export function auditRoutes(app: INestApplication): RouteProblem[] {
  const discovery = app.get(DiscoveryService);
  const scanner = app.get(MetadataScanner);
  const reflector = app.get(Reflector);
  const problems: RouteProblem[] = [];

  for (const wrapper of discovery.getControllers()) {
    const instance = wrapper.instance as object | undefined;
    if (!instance) continue;
    const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
    const cls = instance.constructor;
    for (const name of scanner.getAllMethodNames(proto)) {
      const handler = proto[name] as (...args: unknown[]) => unknown;
      if (reflector.get(PATH_METADATA, handler) === undefined) continue; // not a route
      const route = `${cls.name}.${name}`;
      const isPublic = reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [handler, cls]);
      const can = reflector.getAllAndOverride<string | undefined>(CAN_KEY, [handler, cls]);
      if (isPublic && can) problems.push({ route, problem: 'declares both @Public and @Can' });
      else if (!isPublic && !can) problems.push({ route, problem: 'declares neither @Public nor @Can' });
      else if (can && !isPermission(can)) problems.push({ route, problem: `unknown permission "${can}"` });
      if (!reflector.get(CONTRACT_KEY, handler)) problems.push({ route, problem: 'has no @Contract (needed for validation and the OpenAPI document)' });
    }
  }
  return problems;
}
