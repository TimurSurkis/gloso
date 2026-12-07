// Inspect the documented registration response with a fictional caller number.
// Never execute the returned TwiML or print its URLs, parameters or raw body.
const safeErrorCodes = new Set([
  'invalid_api_key', 'missing_api_key', 'api_key_expired', 'unauthorized',
  'missing_permissions', 'insufficient_permissions', 'workspace_access_denied', 'forbidden',
  'agent_not_found', 'phone_number_not_found', 'feature_not_available', 'subscription_required',
]);

const agentId = process.env.ELEVENLABS_AGENT_ID ?? '';
const apiKey = process.env.ELEVENLABS_API_KEY ?? '';
const mode = process.argv[2];
const checkAgent = mode === '--check-agent';
const destination = mode === '--use-test-number' ? process.env.TWILIO_VOICE_NUMBER ?? '' : '+12025550102';
const probe = checkAgent ? 'ELEVENLABS_AGENT_CHECK' : 'ELEVENLABS_REGISTER_PROBE';
if (process.env.NODE_ENV === 'production' || !/^agent_[a-zA-Z0-9]+$/.test(agentId)
  || !apiKey || /\s/.test(apiKey) || !/^\+[1-9]\d{1,14}$/.test(destination)
  || (mode !== undefined && !checkAgent && mode !== '--use-test-number')) {
  process.stderr.write(`${probe}_INVALID_CONFIG\n`);
  process.exit(1);
}

try {
  const path = checkAgent ? `/agents/${agentId}` : '/twilio/register-call';
  const response = await fetch(`https://api.elevenlabs.io/v1/convai${path}`, {
    headers: { 'Content-Type': 'application/json', 'xi-api-key': apiKey },
    ...(checkAgent ? { method: 'GET' } : { method: 'POST', body: JSON.stringify({
      agent_id: agentId, direction: 'inbound', from_number: '+12025550101', to_number: destination,
    }) }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as {
      detail?: { code?: unknown; status?: unknown; type?: unknown };
    } | null;
    const detail = body?.detail;
    const code = [detail?.code, detail?.status, detail?.type]
      .find((value): value is string => typeof value === 'string' && safeErrorCodes.has(value));
    process.stderr.write(`${probe}_HTTP_${response.status} ${code ?? 'UNKNOWN_ERROR_CODE'}\n`);
    process.exitCode = 1;
  } else if (checkAgent) {
    await response.body?.cancel();
    process.stdout.write(`${probe}_HTTP_${response.status}\n`);
  } else {
    const body: unknown = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : await response.text();
    const tags = typeof body === 'string' && /<Response(?:\s[^>]*)?>[\s\S]*<\/Response>/.test(body)
      ? ['Connect', 'Stream', 'Dial', 'Sip', 'Redirect'].filter((tag) => new RegExp(`<${tag}(?=[\\s/>])`).test(body))
      : [];
    process.stdout.write(`ELEVENLABS_REGISTER_PROBE_HTTP_${response.status} ${tags.join(',') || 'TWIML_SHAPE_UNRECOGNIZED'}\n`);
  }
} catch {
  process.stderr.write(`${probe}_UNAVAILABLE\n`);
  process.exitCode = 1;
}
