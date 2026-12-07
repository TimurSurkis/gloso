import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createTwilioVoiceProbe, sipProbePath, streamProbePath, toolsBindingHeader, toolsBindingProbePath, toolsFinishProbePath,
  voiceProbePath } from '../../scripts/twilio-voice-probe-app.js';
import { createVoiceExperiment, withStreamObservation } from '../../scripts/twilio-voice-experiment.js';
import { withAdmissionFixture } from '../helpers/admission-fixtures.js';

const publicOrigin = 'https://probe.example';
const config = { publicUrl: `${publicOrigin}${voiceProbePath}`, authToken: '0'.repeat(32),
  accountSid: `AC${'1'.repeat(32)}`, calledNumber: '+15005550001', callerNumber: '+15005550002',
  agentId: 'agent_fixture', apiKey: 'fixture' };
const vendorTwiml = '<Response><Connect><Stream url="wss://api.elevenlabs.io/fixture">'
  + '<Parameter name="agent_id" value="a&amp;b"/></Stream></Connect></Response>';

it.each(['paused', 'stream', 'sip', 'sip-proxy', 'sip-finish', 'sip-tools', 'sip-tool-finish', 'sip-tool-unknown',
  'sip-recovery'] as const)(
  'uses actual PostgreSQL admission before connecting a signed call (%s)', async (mode) => {
  const paused = mode === 'paused';
  await withAdmissionFixture(async ({ makeTenant, admit, sessions, gate }) => {
    const tenantId = await makeTenant({ admissionPaused: paused });
    const report = vi.fn();
    const callSid = `CA${'2'.repeat(32)}`;
    const manualFinish = mode === 'sip-finish';
    const recoverSip = mode === 'sip-recovery';
    const toolsFinish = mode === 'sip-tool-finish' || mode === 'sip-tool-unknown';
    const verifyTools = mode === 'sip-tools' || toolsFinish;
    const toolsProbeToken = 'a'.repeat(64);
    const probeConfig = verifyTools ? { ...config, toolsProbeToken, toolsFinish } : config;
    const childSid = `CA${'3'.repeat(32)}`;
    let recoveryMetadata: Record<string, unknown> | undefined;
    let finishedAt: number | undefined;
    const providerFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).startsWith('https://api.dublin.ie1.twilio.com/')) {
        if (init?.method === 'POST') {
          expect(manualFinish || toolsFinish).toBe(true);
          expect(String(url)).toBe(`https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${config.accountSid}/Calls/${callSid}.json`);
          expect(init.body).toBeInstanceOf(URLSearchParams);
          expect((init.body as URLSearchParams).get('Twiml')).toBe(
            '<Response><Say language="pl-PL">Dziękujemy za połączenie testowe.</Say><Hangup/></Response>',
          );
          if (mode === 'sip-tool-unknown') throw new Error('test timeout');
          return Response.json({ status: 'in-progress' });
        }
        const sid = String(url).match(/\/(CA[a-f0-9]{32})\.json$/)?.[1];
        if (recoverSip && recoveryMetadata) {
          expect(sid).toBe(childSid);
          return Response.json({ sid, account_sid: config.accountSid, parent_call_sid: callSid, ...recoveryMetadata });
        }
        if (toolsFinish && finishedAt !== undefined) {
          expect([callSid, childSid]).toContain(sid);
          const parent = sid === callSid;
          return Response.json({ sid, account_sid: config.accountSid, parent_call_sid: parent ? null : callSid,
            status: 'completed', duration: parent ? '25' : '11',
            start_time: new Date(finishedAt - (parent ? 21_000 : 11_000)).toUTCString(),
            end_time: new Date(finishedAt + (parent ? 4_000 : 0)).toUTCString() });
        }
        return Response.json({ sid,
          account_sid: config.accountSid, direction: 'inbound', status: 'ringing', date_created: new Date().toISOString(),
          from: config.callerNumber, to: config.calledNumber });
      }
      expect(String(url)).toBe('https://api.elevenlabs.io/v1/convai/twilio/register-call');
      expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });
      expect(JSON.parse(String(init?.body))).toMatchObject({
        from_number: '+12025550101', to_number: config.calledNumber, agent_id: config.agentId,
      });
      return Response.json(vendorTwiml);
    });
    const sipMode = mode === 'sip' || mode === 'sip-proxy' || manualFinish || verifyTools || recoverSip;
    const proxyHost = mode === 'sip-proxy' ? 'sip-test.example.org' : undefined;
    const sip = { number: '+15005550004', username: 'test-sip', password: 'fixture&"<+!', manualFinish, recoverSip,
      ...(proxyHost ? { proxyHost, proxyPort: 443 } : {}) };
    const experiment = createVoiceExperiment(sipMode ? { ...probeConfig, sip } : probeConfig, tenantId, admit, report, providerFetch);
    const server = createTwilioVoiceProbe(probeConfig, report, experiment).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const toolsUrl = `${origin}${toolsFinish ? toolsFinishProbePath : toolsBindingProbePath}`;
      const toolsMethod = toolsFinish ? 'POST' : 'GET';
      const unknownCorrelation = 'b'.repeat(64);
      const authorization = `Bearer ${toolsProbeToken}`;
      const checkBinding = (correlation: string, auth = authorization) =>
        fetch(toolsUrl, { method: toolsMethod, headers: { authorization: auth, [toolsBindingHeader]: correlation } });
      expect((await checkBinding(unknownCorrelation)).status).toBe(verifyTools ? 403 : 404);
      const post = (path: string, fields: Record<string, string>, sign = true) => {
        const mac = createHmac('sha1', config.authToken).update(`${publicOrigin}${path}`);
        for (const name of Object.keys(fields).sort()) mac.update(name).update(fields[name]!);
        const headers = sign ? { 'x-twilio-signature': mac.digest('base64') } : undefined;
        return fetch(`${origin}${path}`, { method: 'POST', body: new URLSearchParams(fields), ...(headers ? { headers } : {}) });
      };
      const inbound = { AccountSid: config.accountSid, CallSid: callSid,
        From: config.callerNumber, To: config.calledNumber, Direction: 'inbound' };
      expect((await post(voiceProbePath, inbound, false)).status).toBe(403);
      expect(providerFetch).not.toHaveBeenCalled();
      expect((await post(voiceProbePath, { ...inbound, From: '+15005550003' })).status).toBe(200);
      expect(providerFetch).not.toHaveBeenCalled();

      const first = await post(voiceProbePath, inbound);
      expect(first.status).toBe(200);
      const xml = await first.text();
      expect(await sessions(tenantId)).toHaveLength(1);
      if (paused) {
        expect(xml).not.toContain('<Stream');
        expect(report).toHaveBeenCalledWith('ADMISSION_ADMIN_PAUSED');
        expect(providerFetch).toHaveBeenCalledOnce();
        return;
      }

      if (sipMode) {
        expect(xml).toContain('<Pause length="8"/><Dial callerId="+12025550101"');
        expect(xml).toContain('timeLimit="180" record="do-not-record"');
        expect(xml).toContain(`statusCallback="${publicOrigin}${sipProbePath}"`);
        expect(xml).toContain('password="fixture&amp;&quot;&lt;+!"');
        const targetHost = proxyHost ?? 'sip.rtc.elevenlabs.io';
        const targetPort = sip.proxyPort ?? 5061;
        expect(xml).toContain(`sip:${sip.number}@${targetHost}:${targetPort};transport=tls;secure=true;region=ie1`);
        const correlation = xml.match(/\?x-gloso-probe-correlation=([0-9a-f]{64})<\/Sip>/)?.[1];
        if (verifyTools) {
          expect(correlation).toBeDefined();
          expect(correlation).not.toBe(toolsProbeToken);
        } else {
          expect(xml).not.toContain('x-gloso-probe-correlation');
        }
        expect(await (await post(voiceProbePath, inbound)).text()).not.toContain('<Sip');
        expect(providerFetch).toHaveBeenCalledOnce();
        const start = Date.now() + 10_000;
        const progress = { AccountSid: config.accountSid, ParentCallSid: callSid, CallSid: childSid,
          CallbackSource: 'call-progress-events' };
        const completed = { ...progress, CallStatus: 'completed', SequenceNumber: '2', CallDuration: '11',
          Timestamp: new Date(start + 11_000).toUTCString() };
        const answered = { ...progress, CallStatus: 'in-progress', SequenceNumber: '1',
          Timestamp: new Date(start).toUTCString() };
        expect((await post(sipProbePath, completed, false)).status).toBe(403);
        expect((await post(sipProbePath, { ...completed, ParentCallSid: `CA${'4'.repeat(32)}` })).status).toBe(403);
        if (recoverSip) {
          await experiment.reconcileSipCall?.();
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_NOT_AVAILABLE');
          expect(providerFetch).toHaveBeenCalledOnce();
          expect((await post(sipProbePath, answered)).status).toBe(204);
          recoveryMetadata = { status: 'in-progress' };
          await experiment.reconcileSipCall?.();
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_ACTIVE');
          expect(report).not.toHaveBeenCalledWith('SIP_RECOVERY_ENDED');

          expect((await post(sipProbePath, completed)).status).toBe(204);
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_TERMINAL_IGNORED');
          recoveryMetadata = { status: 'completed', parent_call_sid: `CA${'4'.repeat(32)}`, duration: '11' };
          await experiment.reconcileSipCall?.();
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_UNAVAILABLE');
          expect(report).not.toHaveBeenCalledWith('SIP_RECOVERY_ENDED');

          recoveryMetadata = { status: 'completed', end_time: completed.Timestamp, duration: null };
          await experiment.reconcileSipCall?.();
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_ENDED');
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_DURATION_UNAVAILABLE');
          recoveryMetadata.duration = '11';
          await experiment.reconcileSipCall?.();
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_CALL_SECONDS_11');
          expect(report).toHaveBeenCalledWith('SIP_RECOVERY_ANSWER_TO_END_SECONDS_11');
          expect(report).not.toHaveBeenCalledWith('SIP_TERMINAL_COMPLETED');
          expect(providerFetch.mock.calls.every(([, init]) => init?.method === undefined)).toBe(true);
          expect((await sessions(tenantId))[0]).toMatchObject({ ai_state: 'ADMITTED', charged_minutes: null });
          expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });
          return;
        }
        if (manualFinish) {
          expect((await post(sipProbePath, answered, false)).status).toBe(403);
          await experiment.finishSipCall?.();
          expect(providerFetch).toHaveBeenCalledOnce();
          expect((await post(sipProbePath, answered)).status).toBe(204);
          await Promise.all([experiment.finishSipCall?.(), experiment.finishSipCall?.()]);
          expect(providerFetch).toHaveBeenCalledTimes(2);
          expect(report).toHaveBeenCalledWith('SIP_FINISH_ACCEPTED');
          expect(report).not.toHaveBeenCalledWith('SIP_TERMINAL_COMPLETED');
        } else if (verifyTools && correlation) {
          expect((await post(sipProbePath, answered, false)).status).toBe(403);
          expect((await checkBinding(correlation)).status).toBe(403);
          expect(report).toHaveBeenCalledWith('TOOLS_BINDING_INACTIVE');
          expect((await post(sipProbePath, answered)).status).toBe(204);

          expect((await checkBinding(correlation, `Bearer ${unknownCorrelation}`)).status).toBe(403);
          expect((await checkBinding(unknownCorrelation)).status).toBe(403);
          expect((await fetch(toolsUrl, { method: toolsMethod, headers: { authorization } })).status).toBe(403);
          expect((await fetch(`${toolsUrl}?correlation=${correlation}`, { method: toolsMethod, headers: { authorization } })).status).toBe(404);
          expect((await checkBinding(`${correlation}, ${correlation}`)).status).toBe(403);
          expect(report).not.toHaveBeenCalledWith('TOOLS_BINDING_VERIFIED');
          if (toolsFinish) {
            expect((await fetch(toolsUrl, { headers: { authorization, [toolsBindingHeader]: correlation } })).status).toBe(404);
            expect((await fetch(`${origin}${toolsBindingProbePath}`, { headers: { authorization, [toolsBindingHeader]: correlation } })).status).toBe(404);
            expect(providerFetch).toHaveBeenCalledOnce();
            const finishWithBody = () => fetch(toolsUrl, {
              method: 'POST',
              headers: { authorization, [toolsBindingHeader]: correlation, 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'finish' }),
            });
            const responses = await Promise.all([finishWithBody(), finishWithBody()]);
            expect(responses.map((response) => response.status)).toEqual([202, 202]);
            expect(await Promise.all(responses.map((response) => response.json()))).toEqual(expect.arrayContaining([
              { status: mode === 'sip-tool-unknown' ? 'OUTCOME_UNKNOWN' : 'ACCEPTED' }, { status: 'ALREADY_REQUESTED' },
            ]));
            expect(providerFetch).toHaveBeenCalledTimes(2);
            expect(report).not.toHaveBeenCalledWith('SIP_TERMINAL_COMPLETED');
            finishedAt = Date.parse(completed.Timestamp);
          } else {
            expect((await fetch(`${origin}${toolsFinishProbePath}`, { method: 'POST',
              headers: { authorization, [toolsBindingHeader]: correlation } })).status).toBe(404);
            const verified = await checkBinding(correlation);
            expect(verified.headers.get('cache-control')).toBe('no-store');
            expect(verified.status).toBe(200);
            expect(await verified.json()).toEqual({ status: 'VERIFIED' });
            expect(providerFetch).toHaveBeenCalledOnce();
          }
          expect(report).toHaveBeenCalledWith('TOOLS_BINDING_VERIFIED');
        } else {
          expect((await post(sipProbePath, completed)).status).toBe(204);
          expect((await post(sipProbePath, { ...answered, CallSid: `CA${'5'.repeat(32)}` })).status).toBe(403);
          expect((await post(sipProbePath, answered)).status).toBe(204);
        }
        expect((await post(sipProbePath, completed)).status).toBe(204);
        if (correlation) {
          expect((await checkBinding(correlation)).status).toBe(403);
          if (toolsFinish) {
            await vi.waitFor(() => {
              expect(report).toHaveBeenCalledWith('SIP_METADATA_CHILD_SECONDS_11');
              expect(report).toHaveBeenCalledWith('SIP_METADATA_PARENT_SECONDS_25');
              expect(report).toHaveBeenCalledWith('SIP_METADATA_BEFORE_ANSWER_SECONDS_10');
              expect(report).toHaveBeenCalledWith('SIP_METADATA_AFTER_CHILD_END_SECONDS_4');
              expect(report).toHaveBeenCalledWith('SIP_METADATA_CHILD_END_VS_CALLBACK_SECONDS_0');
            });
            expect(providerFetch).toHaveBeenCalledTimes(4);
          } else expect(providerFetch).toHaveBeenCalledOnce();
          expect(JSON.stringify(report.mock.calls)).not.toContain(correlation);
          expect(JSON.stringify(report.mock.calls)).not.toContain(toolsProbeToken);
        }
        expect((await post(sipProbePath, { ...completed, CallDuration: '12' })).status).toBe(403);
        expect(report.mock.calls.filter(([code]) => code === 'SIP_CALL_SECONDS_11')).toHaveLength(1);
        expect(report).toHaveBeenCalledWith('SIP_ANSWER_TO_END_SECONDS_11');
        expect((await sessions(tenantId))[0]).toMatchObject({ ai_state: 'ADMITTED', charged_minutes: null,
          provider_call_ref: null, provider_ai_ref: null });
        expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });
        return;
      }

      expect(xml).toContain('<Pause length="8"/><Connect><Stream');
      expect(xml).toContain(`statusCallback="${publicOrigin}${streamProbePath}"`);
      expect(xml).toContain('value="a&amp;b"');
      expect(await (await post(voiceProbePath, inbound)).text()).not.toContain('<Stream');
      expect(providerFetch).toHaveBeenCalledTimes(2);
      const start = Date.now();
      const stream = { AccountSid: config.accountSid, CallSid: callSid, StreamName: 'gloso-test',
        StreamSid: `MZ${'3'.repeat(32)}` };
      const stopped = { ...stream, StreamEvent: 'stream-stopped', Timestamp: new Date(start + 5_000).toISOString() };
      expect((await post(streamProbePath, stopped, false)).status).toBe(403);
      expect((await post(streamProbePath, { ...stopped, CallSid: `CA${'4'.repeat(32)}` })).status).toBe(403);
      expect((await post(streamProbePath, stopped)).status).toBe(204);
      expect((await post(streamProbePath, { ...stream, StreamEvent: 'stream-started',
        Timestamp: new Date(start).toISOString() })).status).toBe(204);
      expect((await post(streamProbePath, stopped)).status).toBe(204);
      expect(report.mock.calls.filter(([code]) => code === 'STREAM_SECONDS_5')).toHaveLength(1);
      expect((await sessions(tenantId))[0]).toMatchObject({ ai_state: 'ADMITTED', charged_minutes: null,
        provider_call_ref: null, provider_ai_ref: null });
      expect(await gate(tenantId)).toMatchObject({ state: 'BUSY' });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

it('rejects unexpected instructions, stream URLs, and XML doctypes', () => {
  for (const xml of [vendorTwiml.replace('</Response>', '<Dial/></Response>'),
    vendorTwiml.replace('api.elevenlabs.io', 'unrelated.example'), `<!DOCTYPE Response>${vendorTwiml}`]) {
    expect(() => withStreamObservation(xml, `${publicOrigin}${streamProbePath}`)).toThrow();
  }
});
