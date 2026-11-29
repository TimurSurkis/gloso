import { randomBytes } from 'node:crypto';
import { readConfig } from '../../src/config.js';

export const newToken = () => randomBytes(32).toString('hex');

export function testConfig() {
  return readConfig({ NODE_ENV: 'test', PROVIDER_MODE: 'mock', HTTP_PORT: '0', ADMIN_API_TOKEN: newToken() });
}
