/**
 * The committed docs/api/openapi.json must equal what the code generates, and be a valid OpenAPI 3.1 document.
 * After changing a route or contract: UPDATE_OPENAPI=1 pnpm --filter @trekk/api exec vitest run test/openapi.test.ts
 * then regenerate the client: pnpm --filter @trekk/api-client generate
 */
import SwaggerParser from '@apidevtools/swagger-parser';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/bootstrap';
import { Public, TenantOptional } from '../src/identity/decorators';
import { apiSchema, Contract } from '../src/openapi/contract';
import { memoryAdapters, testEnv } from './fakes';

const FILE = join(__dirname, '..', '..', '..', 'docs', 'api', 'openapi.json');

let app: INestApplication;
let doc: Record<string, any>;

beforeAll(async () => {
  app = await createApp(testEnv(), memoryAdapters(), process.env.DEBUG_API ? {} : { logger: false });
  await app.init();
  doc = (await request(app.getHttpServer()).get('/v1/openapi.json').expect(200)).body;
});
afterAll(() => app?.close());

describe('OpenAPI document', () => {
  it('is a valid OpenAPI 3.1 document', async () => {
    await SwaggerParser.validate(structuredClone(doc) as never);
    expect(doc.openapi).toBe('3.1.0');
  });

  it('matches the committed docs/api/openapi.json', () => {
    const generated = `${JSON.stringify(doc, null, 2)}\n`;
    if (process.env.UPDATE_OPENAPI === '1') writeFileSync(FILE, generated);
    expect(existsSync(FILE), 'docs/api/openapi.json missing: run with UPDATE_OPENAPI=1').toBe(true);
    expect(readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n'), 'OpenAPI out of date: run with UPDATE_OPENAPI=1, then regenerate @trekk/api-client').toBe(generated);
  });

  it('documents security, tenancy and errors on every operation', () => {
    const ops = Object.entries(doc.paths as Record<string, Record<string, any>>)
      .flatMap(([path, methods]) => Object.entries(methods).map(([m, op]) => ({ id: `${m.toUpperCase()} ${path}`, op })));
    expect(ops.length).toBeGreaterThanOrEqual(13);
    for (const { id, op } of ops) {
      expect(op.operationId, id).toMatch(/^[a-z][A-Za-z]+$/);
      if (op.security.length) expect(op['x-permission'], `${id} needs x-permission`).toBeTruthy();
      expect(op.responses['4XX'], id).toBeTruthy();
      expect(op['x-error-codes'], id).toContain('VALIDATION_FAILED');
    }
    const login = doc.paths['/auth/login'].post;
    expect(login.security).toEqual([]);
    expect(login.parameters.some((p: any) => p.name === 'X-Tenant')).toBe(true);
    expect(login['x-error-codes']).toContain('MFA_REQUIRED');
    expect(doc.paths['/me'].get['x-permission']).toBe('me.read');
    expect(doc.paths['/auth/sessions/{id}'].delete.parameters[0]).toMatchObject({ name: 'id', in: 'path', required: true });
    expect(doc.components.schemas.TokenResponse.properties.user).toEqual({ $ref: '#/components/schemas/PublicUser' });
  });
});

describe('response contract check (development and test)', () => {
  it('turns a response that contradicts its contract into CONTRACT_VIOLATION', async () => {
    @Controller('liar')
    class Liar {
      @Get() @Public() @TenantOptional()
      @Contract({ operationId: 'liar', tag: 'Probe', summary: 'x', response: { status: 200, schema: apiSchema('LiarResponse', 'response', z.object({ total: z.number() })) } })
      get() { return { total: 'twelve' }; }
    }
    const liarApp = await createApp(testEnv(), memoryAdapters({ extraControllers: [Liar] }), { logger: false });
    await liarApp.init();
    const r = await request(liarApp.getHttpServer()).get('/v1/liar').expect(500);
    expect(r.body.code).toBe('CONTRACT_VIOLATION');
    await liarApp.close();
  });
});
