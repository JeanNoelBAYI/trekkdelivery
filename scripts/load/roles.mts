// Writes the permission list of each role used by the load test (k6 signs its own access tokens).
import { writeFileSync } from 'node:fs';
import { permissionsForRoles } from '../../apps/api/src/identity/permissions';
const out = Object.fromEntries(['customer', 'courier', 'merchant_owner'].map((r) => [r, [...permissionsForRoles([r])]]));
writeFileSync(new URL('./roles.json', import.meta.url), JSON.stringify(out));
console.log('roles.json written');
