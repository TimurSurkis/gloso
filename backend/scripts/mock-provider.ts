import { createMockProviderServer } from '../src/infrastructure/mock-provider-server.js';

// Local-only mock provider control plane. Not part of production.
const port = Number(process.env.MOCK_PROVIDER_PORT ?? '4100');
const host = '127.0.0.1';
const server = createMockProviderServer();
server.listen(port, host, () => { process.stderr.write(`MOCK_PROVIDER_STARTED ${host}:${port}\n`); });
