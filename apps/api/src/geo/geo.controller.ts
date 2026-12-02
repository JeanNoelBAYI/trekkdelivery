import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { Can, CurrentPrincipal, Public } from '../identity/decorators';
import { Contract, ValidBody, ValidQuery } from '../openapi/contract';
import {
  AddressListSchema, AddressSchema, CityListSchema, DeliveryAreaListSchema, CitySchema, CreateAddressBody, CreateCityBody, CreateZoneBody,
  ServiceabilityQuery, ServiceabilitySchema, UpdateAddressBody, UpdateZoneBody, ZoneListQuery, ZoneListSchema, ZoneSchema,
} from './geo.contracts';
import { GeoService } from './geo.service';

@Controller('geo')
export class GeoController {
  constructor(private readonly geo: GeoService) {}

  @Get('serviceability') @Public()
  @Contract({
    operationId: 'checkServiceability', tag: 'Geo', summary: 'Do we deliver to this point?',
    description: 'Answers with the delivery zone covering the point. Used before sign-in to show "coming soon" outside zones.',
    query: ServiceabilityQuery, response: { status: 200, schema: ServiceabilitySchema },
  })
  serviceability(@ValidQuery() q: z.infer<typeof ServiceabilityQuery>) {
    return this.geo.serviceability(q.lat, q.lng);
  }

  @Get('areas') @Public()
  @Contract({
    operationId: 'listDeliveryAreas', tag: 'Geo', summary: 'Areas we deliver to',
    description: 'Active delivery zones with a point inside each, for the "where should we deliver?" picker. Zone shapes are not exposed.',
    response: { status: 200, schema: DeliveryAreaListSchema },
  })
  areas() {
    return this.geo.deliveryAreas();
  }
}

@Controller('me/addresses')
export class AddressesController {
  constructor(private readonly geo: GeoService) {}

  @Get() @Can('me.read')
  @Contract({ operationId: 'listAddresses', tag: 'Addresses', summary: 'My saved delivery addresses', response: { status: 200, schema: AddressListSchema } })
  async list(@CurrentPrincipal() p: Principal) {
    return { data: await this.geo.listAddresses(p) };
  }

  @Post() @Can('me.update') @HttpCode(201)
  @Contract({
    operationId: 'createAddress', tag: 'Addresses', summary: 'Save a delivery address',
    description: 'The first address becomes the default. Addresses outside every zone can be saved (serviceable = false).',
    body: CreateAddressBody, response: { status: 201, schema: AddressSchema }, errors: ['ADDRESS_LIMIT'],
  })
  create(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof CreateAddressBody>) {
    return this.geo.createAddress(p, b);
  }

  @Patch(':id') @Can('me.update')
  @Contract({ operationId: 'updateAddress', tag: 'Addresses', summary: 'Edit a saved address', body: UpdateAddressBody, response: { status: 200, schema: AddressSchema } })
  update(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string, @ValidBody() b: z.infer<typeof UpdateAddressBody>) {
    return this.geo.updateAddress(p, id, b);
  }

  @Delete(':id') @Can('me.update') @HttpCode(204)
  @Contract({ operationId: 'deleteAddress', tag: 'Addresses', summary: 'Delete a saved address', response: { status: 204 } })
  async remove(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.geo.deleteAddress(p, id);
  }
}

/** Tenant configuration of where the service operates. */
@Controller('admin')
export class AdminGeoController {
  constructor(private readonly geo: GeoService) {}

  @Get('cities') @Can('config.manage')
  @Contract({ operationId: 'adminListCities', tag: 'Admin: geography', summary: 'Cities the tenant operates in', response: { status: 200, schema: CityListSchema } })
  async cities() {
    return { data: await this.geo.listCities() };
  }

  @Post('cities') @Can('config.manage') @HttpCode(201)
  @Contract({
    operationId: 'adminCreateCity', tag: 'Admin: geography', summary: 'Add a city',
    body: CreateCityBody, response: { status: 201, schema: CitySchema }, errors: ['NAME_TAKEN'],
  })
  createCity(@ValidBody() b: z.infer<typeof CreateCityBody>) {
    return this.geo.createCity(b);
  }

  @Get('zones') @Can('config.manage')
  @Contract({ operationId: 'adminListZones', tag: 'Admin: geography', summary: 'Delivery zones', query: ZoneListQuery, response: { status: 200, schema: ZoneListSchema } })
  async zones(@ValidQuery() q: z.infer<typeof ZoneListQuery>) {
    return { data: await this.geo.listZones(q.cityId) };
  }

  @Post('zones') @Can('config.manage') @HttpCode(201)
  @Contract({
    operationId: 'adminCreateZone', tag: 'Admin: geography', summary: 'Draw a delivery zone',
    body: CreateZoneBody, response: { status: 201, schema: ZoneSchema }, errors: ['ZONE_AREA_INVALID', 'NAME_TAKEN'],
  })
  createZone(@ValidBody() b: z.infer<typeof CreateZoneBody>) {
    return this.geo.createZone(b);
  }

  @Patch('zones/:id') @Can('config.manage')
  @Contract({
    operationId: 'adminUpdateZone', tag: 'Admin: geography', summary: 'Rename, reshape, switch a zone on or off',
    body: UpdateZoneBody, response: { status: 200, schema: ZoneSchema }, errors: ['ZONE_AREA_INVALID', 'NAME_TAKEN'],
  })
  updateZone(@Param('id', new ParseUUIDPipe()) id: string, @ValidBody() b: z.infer<typeof UpdateZoneBody>) {
    return this.geo.updateZone(id, b);
  }
}
