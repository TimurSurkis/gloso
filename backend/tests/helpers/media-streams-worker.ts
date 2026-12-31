import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Router } from 'express';
import { Pool } from 'pg';
import { readConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { createMediaStreamsAdmission } from '../../src/http/twilio-media-admission.js';
import { attachLocalTwilioMediaStreams } from '../../src/http/twilio-media-streams.js';
import { AesGcmAuditCodec } from '../../src/infrastructure/audit-codec.js';
import { AuditBudgetStore } from '../../src/infrastructure/database/audit-budget.js';
import { PgCallAdmissionRepository } from '../../src/infrastructure/database/call-admission-repository.js';
import { PgCallLifecycleRepository } from '../../src/infrastructure/database/call-lifecycle-repository.js';
import { PgTwilioVoiceRepository } from '../../src/infrastructure/database/twilio-voice-repository.js';
import { KeyringSnapshot } from '../../src/infrastructure/keyring.js';
import { TwilioVoiceApi, twilioVoiceProfile } from '../../src/infrastructure/twilio-voice-api.js';
import { ApplyAiFacts } from '../../src/modules/calls/application/apply-ai-facts.js';
import { ReconcileCallLifecycle } from '../../src/modules/calls/application/reconcile-call-lifecycle.js';
import { fixtureAdmit } from './admission-fixtures.js';
import { temporaryPostgresPort } from './temporary-postgres.js';

const database = process.env['TEST_DATABASE_NAME'];
const host = process.env['TEST_DATABASE_SOCKET'];
if (!process.send || !database || !/^gloso_test_[a-f0-9]{32}$/.test(database) || !host?.startsWith('/')) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const config = readConfig(process.env);
const voice = config.twilioVoice!;
const keys = KeyringSnapshot.parse(process.env['TEST_KEYRING']!);
const pg = { host, database, port: temporaryPostgresPort, user: 'gloso_test', connectionTimeoutMillis: 2000 };
const pool = new Pool(pg);
const budget = new AuditBudgetStore(new Pool(pg));
const reserve = () => budget.reserve(keys.writerId('audit'), 3);
const apply = new ApplyAiFacts(new PgCallLifecycleRepository(pool, new AesGcmAuditCodec(keys), twilioVoiceProfile));
const repository = new PgTwilioVoiceRepository(pool, keys);
const admit = fixtureAdmit(pool, new PgCallAdmissionRepository(pool, keys));
const api = new TwilioVoiceApi(voice.TWILIO_ACCOUNT_SID, voice.TWILIO_AUTH_TOKEN, (url, options) => {
  const provider = new URL(process.env['TEST_TWILIO_ORIGIN']!);
  const target = new URL(String(url));
  return fetch(new URL(target.pathname + target.search, provider), options);
});
const recovery = new ReconcileCallLifecycle(
  { list: (after, limit) => repository.listMediaStreams(after, limit) },
  { inspect: (binding) => api.inspectMediaStream(binding) }, apply, reserve);
const dependencies = { config: voice, api, repository, admit, apply, reserve };
const isReady = () => true;
const router = Router();
const server = createServer(createApp({ config, isReady, reportInternalError: () => {},
  twilioVoice: dependencies, twilioMediaStreams: router }));
const media = attachLocalTwilioMediaStreams(server, {
  config: voice, admit: createMediaStreamsAdmission(dependencies, isReady),
  recognize: async () => 'Tak.', synthesize: async () => Buffer.from([1]),
  onContactReady: async () => {},
  async onReady(context, startedAt, stream) {
    const { tenantId, callId, callSid, streamSid } = context;
    const binding = await repository.bindMediaStream(context, callSid, streamSid, stream);
    if (binding === null) throw new Error('TEST_STREAM_NOT_BOUND');
    const result = await apply.execute({ tenantId, callId }, { type: 'CONNECTED', startedAt }, await reserve(), binding);
    if (result.status !== 'APPLIED') throw new Error('TEST_CALL_NOT_CONNECTED');
  },
  async onUnconfirmedEnd({ tenantId, callId }) {
    await apply.execute({ tenantId, callId }, { type: 'END_UNCONFIRMED' }, await reserve());
  },
  async onStreamStopped({ tenantId, callId }, endedAt) {
    await apply.execute({ tenantId, callId }, { type: 'ENDED', presence: 'UNKNOWN', endedAt }, await reserve());
  },
});
router.use(media.router);
process.on('message', (message) => {
  if (message === 'reconcile') {
    void recovery.runOnce().then(() => process.send?.('reconciled'), () => process.send?.('reconciliation-failed'));
  }
});
process.on('disconnect', () => process.exit(0));
server.listen(0, '127.0.0.1', () => process.send!((server.address() as AddressInfo).port));
