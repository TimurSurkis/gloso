import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { twilioInboundPath } from '../src/http/twilio-voice-routes.js';

const host = '127.0.0.1';

export async function createTwilioFaultListener(port: number, report: (code: string) => void) {
  const reservation = createSocketServer().listen(0, host);
  await once(reservation, 'listening');
  const backendPort = (reservation.address() as AddressInfo).port;
  let fault: 'none' | 'webhook-timeout' | 'database-down' = 'none';
  let held = 0;
  const listener = createServer({ headersTimeout: 5_000, requestTimeout: 10_000, connectionsCheckingInterval: 250 }, (req, res) => {
    const inbound = req.method === 'POST' && req.url === twilioInboundPath;
    if (inbound && fault === 'webhook-timeout') {
      if (held >= 8) { res.writeHead(503, { Connection: 'close' }).end(); return; }
      held++;
      report('TWILIO_LOCAL_WEBHOOK_HELD');
      // Twilio caps call webhooks at 15s. Never forward a held request, even if the fault is cleared later.
      req.resume();
      const deadline = setTimeout(() => res.destroy(), 25_000);
      res.once('close', () => { clearTimeout(deadline); held--; });
      return;
    }

    const upstream = request({ host, port: backendPort, method: req.method, path: req.url, headers: req.headers }, (response) => {
      if (res.destroyed) { response.destroy(); return; }
      if (inbound && fault === 'database-down' && response.statusCode === 503)
        report('TWILIO_LOCAL_DB_CALL_UNAVAILABLE');
      res.writeHead(response.statusCode ?? 503, response.headers);
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.setTimeout(20_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (inbound && fault === 'database-down') report('TWILIO_LOCAL_DB_CALL_UNAVAILABLE');
      res.writeHead(503, { Connection: 'close' }).end();
    });
    req.on('error', () => upstream.destroy());
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  listener.on('clientError', (_error, socket) => socket.destroy());
  try {
    listener.listen(port, host);
    await once(listener, 'listening');
  } finally { await new Promise<void>((complete) => reservation.close(() => complete())); }
  return {
    backendPort,
    setFault(value: typeof fault) { fault = value; },
    async close() {
      await new Promise<void>((complete) => {
        listener.close(() => complete());
        listener.closeAllConnections();
      });
    },
  };
}
