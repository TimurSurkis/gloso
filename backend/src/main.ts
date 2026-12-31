import { ConfigurationError, mediaStreamsEnabled, readConfig } from './config.js';
import { Router } from 'express';
import { Client, Pool } from 'pg';
import { createSafeLog } from './infrastructure/safe-log.js';
import { createApp } from './http/app.js';
import { createHttpServer } from './http/server.js';
import { StartupCoordinator } from './shared/application/startup.js';
import { databaseStartupChecks } from './infrastructure/database/startup-checks.js';
import { readBackendDatabaseConfig } from './infrastructure/database/local-config.js';
import { readLocalKeyring } from './infrastructure/keyring.js';
import { verifyKeyConfiguration } from './infrastructure/database/verify-keys.js';
import { cleanupExpiredData } from './infrastructure/database/retention.js';
import { AuditError } from './modules/audit/domain/audit.js';
import { MaintenanceLoop } from './shared/application/maintenance.js';
import { BackgroundScanLoop } from './shared/application/background-scan.js';
import { readLocalAdminFixtures, LocalFixtureAssignmentVerifier } from './infrastructure/local-admin.js';
import { CreateTenant } from './modules/tenants/application/create-tenant.js';
import { ReadTenant } from './modules/tenants/application/tenant-view.js';
import { ManagePilot } from './modules/access/application/manage-pilot.js';
import { PgTenantCreationRepository } from './infrastructure/database/tenant-creation-repository.js';
import { PgTenantViewRepository } from './infrastructure/database/tenant-view-repository.js';
import { PgPilotAdministrationRepository } from './infrastructure/database/pilot-administration-repository.js';
import { WarsawPilotCalendar } from './infrastructure/warsaw-pilot.js';
import type { AdminActions } from './http/admin-routes.js';
import { MutateTenant } from './modules/tenants/application/mutate-tenant.js';
import { PgTenantMutationRepository } from './infrastructure/database/tenant-mutation-repository.js';
import { ReadAdminRecords } from './shared/application/admin-records.js';
import { PgAdminRecordsRepository } from './infrastructure/database/admin-records-repository.js';
import { HmacAdminCursor } from './infrastructure/admin-cursor.js';
import { AesGcmAuditCodec } from './infrastructure/audit-codec.js';
import { ReadTenantStatus } from './modules/access/application/tenant-status.js';
import { PgTenantStatusRepository } from './infrastructure/database/tenant-status-repository.js';
import { NoDispatchAdapterLocalReadiness } from './infrastructure/local-readiness.js';
import { PolishHolidayCalendar } from './infrastructure/polish-holidays.js';
import { PgBookingRecoveryRepository } from './infrastructure/database/booking-recovery-repository.js';
import { CheckRecovery, ResolveRecovery } from './modules/bookings/application/recover-booking.js';
import { ReconcileRecovery } from './modules/bookings/application/reconcile-recovery.js';
import { HttpCalendarPort } from './infrastructure/http-calendar-port.js';
import { GoogleCalendarPort, googleStagingProfile } from './infrastructure/google-calendar-port.js';
import { UnconfiguredCalendarPort } from './infrastructure/unconfigured-calendar-port.js';
import { AuditBudgetStore } from './infrastructure/database/audit-budget.js';
import { createTools, type RelayToolsDependencies, type ToolsDependencies } from './http/tools-routes.js';
import { PgCallOperationRepository } from './infrastructure/database/call-operation-repository.js';
import { ClaimOperation, AuthorizeOperation, FinalizeOperation } from './modules/calls/application/manage-operation.js';
import { DispatchBooking } from './modules/bookings/application/dispatch-booking.js';
import { DispatchRelay } from './modules/relay/application/dispatch-relay.js';
import { HmacSlotToken } from './infrastructure/slot-token.js';
import { HmacRelayToken } from './infrastructure/relay-token.js';
import { HttpSmsPort } from './infrastructure/http-sms-port.js';
import { stagingSmsTimeoutFetch, TwilioSmsPort } from './infrastructure/twilio-sms-port.js';
import { UnavailableSmsPort } from './infrastructure/unavailable-sms-port.js';
import { PgCallContextResolver, localMockTransportVerifier } from './infrastructure/pg-call-context-resolver.js';
import { PgTechnicalAlertRepository } from './infrastructure/database/technical-alert-repository.js';
import { DispatchTechnicalAlerts } from './modules/notifications/application/dispatch-technical-alerts.js';
import { TelegramTechnicalAlertPort } from './infrastructure/telegram-technical-alert-port.js';
import { scanPilotAlerts } from './infrastructure/database/pilot-alerts.js';
import { PgCallLifecycleRepository } from './infrastructure/database/call-lifecycle-repository.js';
import { ApplyAiFacts } from './modules/calls/application/apply-ai-facts.js';
import { ReconcileCallLifecycle } from './modules/calls/application/reconcile-call-lifecycle.js';
import type { CallLifecycleBinding } from './modules/calls/domain/lifecycle.js';
import { RecoverUnboundVoice } from './modules/calls/application/recover-unbound-voice.js';
import { HttpMockCallLifecyclePort } from './infrastructure/mock-call-lifecycle-port.js';
import { PgCallAdmissionRepository } from './infrastructure/database/call-admission-repository.js';
import { AdmitCall } from './modules/calls/application/admit-call.js';
import type { MockCallEventsDependencies } from './http/mock-call-event-routes.js';
import { TwilioVoiceApi, twilioVoiceProfile } from './infrastructure/twilio-voice-api.js';
import { PgTwilioVoiceRepository } from './infrastructure/database/twilio-voice-repository.js';
import { twilioToolTransportVerifier } from './http/twilio-voice-routes.js';
import type { TwilioVoiceDependencies } from './http/twilio-voice-routes.js';
import { attachLocalTwilioMediaStreams, type MediaStreamsDependencies,
  type MediaStreamTrustedContext } from './http/twilio-media-streams.js';
import { createMediaStreamsAdmission } from './http/twilio-media-admission.js';
import { generateLocalIntent, makeLocalContactSpeech } from './infrastructure/local-voice-engines.js';
import type { CallLocalVoiceActionUseCases } from './infrastructure/call-local-voice-action-port.js';

const log = createSafeLog((line) => process.stderr.write(`${line}\n`));

try {
  const config = readConfig(process.env);
  const databaseConfig = readBackendDatabaseConfig(process.env);
  const keys = readLocalKeyring(process.env, config.adminTokens);
  if (keys !== undefined && databaseConfig === undefined) throw new ConfigurationError('CONFIGURATION_INVALID');
  if (config.twilioVoice !== undefined && (keys === undefined || databaseConfig === undefined))
    throw new ConfigurationError('CONFIGURATION_INVALID');
  const fixtures = readLocalAdminFixtures(process.env, config, keys !== undefined && databaseConfig !== undefined);
  if (config.mockCallEventsToken !== undefined && fixtures === undefined) throw new ConfigurationError('CONFIGURATION_INVALID');
  // Dedicated process only: pg otherwise consults PG* for omitted/falsy fields.
  if (databaseConfig !== undefined) {
    for (const key of Object.keys(process.env)) if (key.startsWith('PG')) delete process.env[key];
  }
  const database = databaseConfig === undefined ? undefined : new Client(databaseConfig);
  const adminPool = databaseConfig === undefined || (fixtures === undefined && config.twilioVoice === undefined) ? undefined
    : new Pool({ ...databaseConfig, max: 4, application_name: fixtures === undefined ? 'gloso_twilio_voice' : 'gloso_local_admin' });
  const voiceBudgetPool = databaseConfig !== undefined && config.twilioVoice !== undefined
    ? new Pool({ ...databaseConfig, max: 2, application_name: 'gloso_voice_budget' }) : undefined;
  // The composition deliberately shares one pool across long-lived repositories.
  adminPool?.setMaxListeners(16);
  const startup = new StartupCoordinator();
  let admin: AdminActions | undefined;
  let tools: ToolsDependencies | RelayToolsDependencies | undefined;
  let mockCallEvents: MockCallEventsDependencies | undefined;
  let twilioVoice: TwilioVoiceDependencies | undefined;
  let mediaStreams: MediaStreamsDependencies | undefined;
  let voiceActionUseCases: CallLocalVoiceActionUseCases | undefined;
  let attachedMediaStreams: ReturnType<typeof attachLocalTwilioMediaStreams> | undefined;
  const mediaStreamsRouter = mediaStreamsEnabled(config.twilioVoice) ? Router() : undefined;
  let reconciler: ReconcileRecovery | undefined;
  let alertLoop: BackgroundScanLoop | undefined;
  let callRecoveryLoop: BackgroundScanLoop | undefined;
  let mediaRecoveryLoop: BackgroundScanLoop | undefined;
  if (config.twilioVoice !== undefined && keys !== undefined && adminPool !== undefined && voiceBudgetPool !== undefined) {
    const voice = config.twilioVoice;
    const codec = new AesGcmAuditCodec(keys);
    const holidays = new PolishHolidayCalendar();
    const api = new TwilioVoiceApi(voice.TWILIO_ACCOUNT_SID, voice.TWILIO_AUTH_TOKEN);
    const repository = new PgTwilioVoiceRepository(adminPool, keys);
    const lifecycle = new PgCallLifecycleRepository(adminPool, codec, twilioVoiceProfile);
    const apply = new ApplyAiFacts(lifecycle);
    const budget = new AuditBudgetStore(voiceBudgetPool);
    const reserve = () => budget.reserve(keys.writerId('audit'), 3);
    const admit = new AdmitCall(new PgTenantStatusRepository(adminPool), new PgCallAdmissionRepository(adminPool, keys), {
      checkAdmission: async () => ({ status: startup.isReady() ? 'READY' : 'UNAVAILABLE' }),
    }, holidays);
    twilioVoice = { config: voice, api, repository, admit, apply, reserve };
    const speech = mediaStreamsRouter === undefined ? undefined : await makeLocalContactSpeech({
      whisperSmallPort: Number(process.env['VOICE_WHISPER_SMALL_PORT'] ?? '8179'),
      piperBinary: process.env['VOICE_PIPER_BIN'] ?? '',
      piperModel: process.env['VOICE_PIPER_REPLY_MODEL'] ?? '',
    }).catch((error: unknown) => {
      if (voice.voiceRuntime !== 'sip') throw error;
      log('MEDIA_STREAMS_UNAVAILABLE');
      return undefined;
    });
    if (speech !== undefined) {
      const localModelPort = Number(process.env['VOICE_LOCAL_MODEL_PORT'] ?? '8080');
      async function recordMediaFact({ tenantId, callId }: MediaStreamTrustedContext, evidence: unknown,
        binding?: CallLifecycleBinding) {
        const { status } = await apply.execute({ tenantId, callId }, evidence, await reserve(), binding);
        if (status !== 'APPLIED' && status !== 'REPLAY') throw new Error('MEDIA_CALL_FACT_NOT_APPLIED');
      }
      mediaStreams = {
        config: voice,
        admit: createMediaStreamsAdmission(twilioVoice, () => startup.isReady()),
        ...speech,
        structuredModel: { request: (messages, signal, canSelectSlot) =>
          generateLocalIntent(localModelPort, messages, signal, canSelectSlot) },
        actionUseCases: {
          availability: (call, body, serviceName) => voiceActionUseCases?.availability(call, body, serviceName)
            ?? Promise.resolve({ status: 503, body: { status: 'PENDING_VERIFICATION' } }),
          book: (call, body) => voiceActionUseCases?.book(call, body)
            ?? Promise.resolve({ status: 503, body: { status: 'PENDING_VERIFICATION' } }),
          relay: (call, body) => voiceActionUseCases?.relay(call, body)
            ?? Promise.resolve({ status: 503, body: { status: 'PENDING_VERIFICATION' } }),
        },
        async onContactReady() {
          return;
        },
        async onReady(context, startedAt, stream) {
          const binding = await repository.bindMediaStream(context, context.callSid, context.streamSid, stream);
          if (binding === null) throw new Error('MEDIA_CALL_BINDING_NOT_APPLIED');
          await recordMediaFact(context, { type: 'CONNECTED', startedAt }, binding);
        },
        onUnconfirmedEnd: (context) => recordMediaFact(context, { type: 'END_UNCONFIRMED' }),
        onStreamStopped: (context, endedAt) => recordMediaFact(context, { type: 'ENDED', presence: 'UNKNOWN', endedAt }),
      };
    }
    if (config.twilioSms !== undefined) {
      const sms = new TwilioSmsPort(voice.TWILIO_ACCOUNT_SID, config.twilioSms);
      const operations = new PgCallOperationRepository(adminPool, keys, codec);
      const relayDispatch = (port: TwilioSmsPort) => new DispatchRelay(
        new ClaimOperation(operations), new AuthorizeOperation(operations),
        new FinalizeOperation(operations), port);
      const resolver = new PgCallContextResolver(adminPool, twilioToolTransportVerifier(voice.ELEVENLABS_TOOLS_TOKEN, repository));
      const permitProvider = () => budget.reserve(keys.writerId('audit'), 1);
      const relayTools: RelayToolsDependencies = { pool: adminPool, resolver, dispatchRelay: relayDispatch(sms), relayToken: new HmacRelayToken(keys),
        stagingRelayReplay: config.stagingRelayReplay === true,
        ...(config.stagingRelayTimeout ? { stagingRelayTimeout: relayDispatch(
          new TwilioSmsPort(voice.TWILIO_ACCOUNT_SID, config.twilioSms, stagingSmsTimeoutFetch)) } : {}),
        permitProvider,
        isReady: () => startup.isReady(), reportInternalError: () => log('INTERNAL_ERROR') };
      tools = relayTools;
      if (config.stagingCalendar !== undefined) {
        const calendar = new GoogleCalendarPort(new Map([[googleStagingProfile, config.stagingCalendar]]));
        const recoveryRepository = new PgBookingRecoveryRepository(adminPool, codec);
        const recoveryCheck = new CheckRecovery(recoveryRepository, calendar);
        const recoveryResolve = new ResolveRecovery(recoveryRepository);
        reconciler = new ReconcileRecovery(recoveryCheck, recoveryResolve, recoveryRepository, permitProvider);
        const dispatchBooking = new DispatchBooking(new ClaimOperation(operations), new AuthorizeOperation(operations),
          new FinalizeOperation(operations), calendar, reconciler, { sms });
        tools = { ...relayTools, dispatchBooking, slotToken: new HmacSlotToken(keys), calendar, holidays };
      }
    }
    if (mediaStreams !== undefined && tools !== undefined) {
      const handlers = createTools(tools);
      voiceActionUseCases = handlers;
    }
    const callRecovery = new ReconcileCallLifecycle(lifecycle, api, apply, reserve);
    const mediaRecovery = new ReconcileCallLifecycle(
      { list: (after, limit) => repository.listMediaStreams(after, limit) },
      { inspect: (binding) => api.inspectMediaStream(binding) }, apply, reserve);
    const unboundRecovery = new RecoverUnboundVoice(repository, api, apply, reserve);
    mediaRecoveryLoop = new BackgroundScanLoop(() => mediaRecovery.runOnce(), () => log('CALL_RECONCILIATION_FAILED'));
    callRecoveryLoop = new BackgroundScanLoop(async () => {
      if (voice.voiceRuntime === 'sip') await unboundRecovery.runOnce();
      await callRecovery.runOnce();
    }, () => log('CALL_RECONCILIATION_FAILED'));
  }
  if (adminPool !== undefined && fixtures !== undefined && keys !== undefined) {
    const verifier = new LocalFixtureAssignmentVerifier(config, fixtures);
    const create = new CreateTenant(new PgTenantCreationRepository(adminPool), verifier, fixtures.profiles);
    const mutate = new MutateTenant(new PgTenantMutationRepository(adminPool), verifier, fixtures.profiles);
    const read = new ReadTenant(new PgTenantViewRepository(adminPool));
    const pilot = new ManagePilot(new PgPilotAdministrationRepository(adminPool, new WarsawPilotCalendar()));
    const records = new ReadAdminRecords(new PgAdminRecordsRepository(adminPool, new AesGcmAuditCodec(keys), new HmacAdminCursor(keys)));
    const tenantStatus = new PgTenantStatusRepository(adminPool);
    const holidays = new PolishHolidayCalendar();
    const status = new ReadTenantStatus(tenantStatus, new NoDispatchAdapterLocalReadiness(config), holidays);
    const codec = new AesGcmAuditCodec(keys);
    const calendar = config.mockProviderUrl === undefined ? new UnconfiguredCalendarPort()
      : new HttpCalendarPort(config.mockProviderUrl);
    const recoveryRepository = new PgBookingRecoveryRepository(adminPool, codec);
    const recoveryCheck = new CheckRecovery(recoveryRepository, calendar);
    const recoveryResolve = new ResolveRecovery(recoveryRepository);
    const budget = new AuditBudgetStore(adminPool);
    const permitProvider = () => budget.reserve(keys.writerId('audit'), 1);
    reconciler = new ReconcileRecovery(recoveryCheck, recoveryResolve, recoveryRepository, permitProvider);
    if (config.mockProviderUrl !== undefined) {
      const lifecycle = new PgCallLifecycleRepository(adminPool, codec);
      const apply = new ApplyAiFacts(lifecycle);
      const reserve = () => budget.reserve(keys.writerId('audit'), 3);
      const callRecovery = new ReconcileCallLifecycle(lifecycle, new HttpMockCallLifecyclePort(config.mockProviderUrl),
        apply, reserve);
      callRecoveryLoop = new BackgroundScanLoop(() => callRecovery.runOnce(), () => log('CALL_RECONCILIATION_FAILED'));
      if (config.mockCallEventsToken !== undefined) {
        const admission = new PgCallAdmissionRepository(adminPool, keys);
        const admit = new AdmitCall(tenantStatus, admission, {
          checkAdmission: async () => ({ status: startup.isReady() ? 'READY' : 'UNAVAILABLE' }),
        }, holidays);
        mockCallEvents = { admit, apply, reserve, resolve: (callId, binding) => lifecycle.resolveBoundCall(callId, binding) };
      }
    }
    // HTTP Tools (Option A / R-05): trusted context only; production-live
    // transport stays blocked on V-02; local-mock verifier is non-production.
    // PgCallOperationRepository shares codec + keyring; provider HTTP outside SQL.
    const operations = new PgCallOperationRepository(adminPool, keys, codec);
    const claimOperation = new ClaimOperation(operations);
    const authorizeOperation = new AuthorizeOperation(operations);
    const finalizeOperation = new FinalizeOperation(operations);
    const sms = config.mockProviderUrl === undefined ? new UnavailableSmsPort() : new HttpSmsPort(config.mockProviderUrl);
    const dispatchBooking = new DispatchBooking(claimOperation, authorizeOperation, finalizeOperation, calendar,
      reconciler, { sms });
    const dispatchRelay = new DispatchRelay(claimOperation, authorizeOperation, finalizeOperation, sms);
    // reconciler built above before dispatch; recreate dispatch order safety:
    const resolver = new PgCallContextResolver(adminPool,
      localMockTransportVerifier(process.env['TOOLS_MOCK_TOKEN'] ?? ''));
    tools = { pool: adminPool, resolver, dispatchBooking, dispatchRelay,
      slotToken: new HmacSlotToken(keys), relayToken: new HmacRelayToken(keys),
      calendar, holidays,
      permitProvider, isReady: () => startup.isReady(), reportInternalError: () => log('INTERNAL_ERROR') };
    admin = { create: (header, body) => create.execute(header, body), read: (id) => read.execute(id),
      status: (id) => status.execute(id),
      activate: (id, body) => pilot.activate(id, body), setPaused: (id, body) => pilot.setPaused(id, body),
      patch: (id, body) => mutate.patch(id, body), replaceServices: (id, body) => mutate.replaceServices(id, body),
      replaceSchedule: (id, body) => mutate.replaceSchedule(id, body),
      operations: (id, query) => records.execute('operations', id, query), audits: (id, query) => records.execute('audits', id, query),
      recoveryCheck: (id, body) => recoveryCheck.execute(id, body),
      recoveryResolve: async (id, body) => recoveryResolve.execute(id, body, await budget.reserve(keys.writerId('audit'), 1)) };
    // Recovery also runs without a Telegram target; new alerts then stay READY.
    const alerts = new PgTechnicalAlertRepository(adminPool);
    const dispatcher = config.telegram === undefined ? undefined : new DispatchTechnicalAlerts(alerts,
      new TelegramTechnicalAlertPort(config.telegram.apiUrl, config.telegram.botToken, config.telegram.chatId));
    alertLoop = new BackgroundScanLoop(async () => {
      await alerts.recoverAbandoned();
      await dispatcher?.runOnce();
    }, () => log('ALERT_DISPATCH_FAILED'));
  }
  const server = createHttpServer(createApp({
    config,
    isReady: () => startup.isReady(),
    reportInternalError: () => log('INTERNAL_ERROR'),
    ...(admin === undefined ? {} : { admin }),
    ...(tools === undefined ? {} : { tools }),
    ...(mockCallEvents === undefined ? {} : { mockCallEvents }),
    ...(twilioVoice === undefined ? {} : { twilioVoice }),
    ...(mediaStreamsRouter === undefined ? {} : { twilioMediaStreams: mediaStreamsRouter }),
  }));
  if (mediaStreams !== undefined && mediaStreamsRouter !== undefined) {
    attachedMediaStreams = attachLocalTwilioMediaStreams(server, mediaStreams);
    mediaStreamsRouter.use(attachedMediaStreams.router);
  }
  // DB/key preparation is real and opt-in; missing keys leave readiness false.
  // Ordinary DATABASE_URL is never read. Migrations are never run at startup.
  server.listen(config.port, config.host, () => log('SERVER_STARTED'));

  let stopping = false;
  let maintenance: MaintenanceLoop | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    attachedMediaStreams?.close();
    startup.stop();
    maintenance?.stop();
    alertLoop?.stop();
    callRecoveryLoop?.stop();
    mediaRecoveryLoop?.stop();
    const deadline = setTimeout(() => {
      server.closeAllConnections();
    }, 5_000);
    deadline.unref();
    const closingDatabase = Promise.allSettled([database?.end(), adminPool?.end(), voiceBudgetPool?.end()]).then((results) => {
      if (results.some((result) => result.status === 'rejected')) { log('DATABASE_UNAVAILABLE'); process.exitCode = 1; }
    });
    server.close(() => {
      void Promise.resolve(closingDatabase).finally(() => {
        clearTimeout(deadline);
        log('SERVER_STOPPED');
      });
    });
  };
  server.on('error', () => {
    log('INTERNAL_ERROR');
    process.exitCode = 1;
    stop();
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  adminPool?.on('error', () => { log('DATABASE_UNAVAILABLE'); process.exitCode = 1; stop(); });
  voiceBudgetPool?.on('error', () => { log('DATABASE_UNAVAILABLE'); process.exitCode = 1; stop(); });
  if (database !== undefined) {
    database.on('error', () => { log('DATABASE_UNAVAILABLE'); process.exitCode = 1; stop(); });
    const checks = databaseStartupChecks(database);
    void database.connect().then(() => startup.prepareDatabase(checks)).then(async () => {
      if (!startup.isDatabasePrepared()) return;
      log('DATABASE_PREPARED');
      if (keys !== undefined) await startup.initialize(checks, () => verifyKeyConfiguration(database, keys));
      if (stopping) return;
      maintenance = new MaintenanceLoop(async () => {
        await cleanupExpiredData(database);
        if (adminPool !== undefined) await scanPilotAlerts(adminPool);
      }, () => {
        log('MAINTENANCE_FAILED'); process.exitCode = 1; stop();
      });
      maintenance.start();
      // One read-only restart pass over unexpired unfinished operations; no
      // periodic re-polling, never a second insert. Safe when nothing is set.
      await reconciler?.restartPass();
      if (startup.isReady()) {
        log('SERVER_READY');
        // Recover abandoned authorizations and deliver READY alerts off the readiness path.
        alertLoop?.start();
        callRecoveryLoop?.start();
        mediaRecoveryLoop?.start();
      }
    }).catch(() => {
      if (stopping) return;
      log('STARTUP_FAILED'); process.exitCode = 1; stop();
    });
  }
  process.on('unhandledRejection', () => {
    log('INTERNAL_ERROR');
    process.exitCode = 1;
    stop();
  });
  process.on('uncaughtException', () => {
    log('INTERNAL_ERROR');
    process.exitCode = 1;
    stop();
  });
} catch (error: unknown) {
  log(error instanceof ConfigurationError ? error.code : error instanceof AuditError ? 'KEY_CONFIGURATION_INVALID' : 'INTERNAL_ERROR');
  process.exitCode = 1;
}
