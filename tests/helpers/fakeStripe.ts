import http from 'http';
import { randomBytes } from 'crypto';

export interface FakeStripeStats {
    paymentIntentsCreated: number;
    cancels: number;
    refundCalls: number;
}

export interface FakeStripeServer {
    port: number;
    stats: FakeStripeStats;
    // Make the next count refund calls fail, to test the app's refund error path.
    failNextRefunds(count: number): void;
    close(): Promise<void>;
}

// A small local HTTP server that answers the Stripe API calls used by the app.
// It keeps payment intents, charges and refunds in memory, and it respects the
// Idempotency-Key header on refunds like Stripe does.
export function startFakeStripe(): Promise<FakeStripeServer> {
    let piSeq = 0;
    let chSeq = 0;
    let reSeq = 0;
    let refundFailuresLeft = 0;
    const intents = new Map<string, any>();
    const charges = new Map<string, any>();
    const refunds: any[] = [];
    const refundByKey = new Map<string, any>();
    const stats: FakeStripeStats = { paymentIntentsCreated: 0, cancels: 0, refundCalls: 0 };

    const send = (res: http.ServerResponse, status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    const fail = (res: http.ServerResponse, status: number, message: string) =>
        send(res, status, { error: { type: 'invalid_request_error', message } });

    const parseBody = (raw: string, contentType?: string): Record<string, any> => {
        if (!raw) return {};
        if ((contentType || '').includes('application/json')) return JSON.parse(raw);
        return Object.fromEntries(new URLSearchParams(raw));
    };

    const parseMetadata = (body: Record<string, any>): Record<string, any> => {
        const md: Record<string, any> = {};
        for (const [k, v] of Object.entries(body)) {
            if (k.startsWith('metadata[') && k.endsWith(']')) md[k.slice(9, -1)] = v;
        }
        return md;
    };

    const handle = (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const p = url.pathname;
        const body = parseBody(raw, req.headers['content-type']);
        let m: RegExpMatchArray | null;

        if (!req.headers.authorization || !req.headers.authorization.startsWith('Bearer ')) {
            return fail(res, 401, 'No API key provided.');
        }

        if (req.method === 'POST' && p === '/v1/payment_intents') {
            const id = 'pi_fake_' + (++piSeq);
            stats.paymentIntentsCreated++;
            const pi = {
                id,
                object: 'payment_intent',
                amount: Number(body.amount),
                currency: body.currency || 'usd',
                status: 'requires_payment_method',
                client_secret: id + '_secret_' + randomBytes(4).toString('hex'),
                metadata: parseMetadata(body),
                latest_charge: null,
            };
            intents.set(id, pi);
            return send(res, 200, pi);
        }

        if (req.method === 'GET' && (m = p.match(/^\/v1\/payment_intents\/([^/]+)$/))) {
            const pi = intents.get(m[1]);
            return pi ? send(res, 200, pi) : fail(res, 404, 'No such payment_intent: ' + m[1]);
        }

        if (req.method === 'POST' && (m = p.match(/^\/v1\/payment_intents\/([^/]+)\/confirm$/))) {
            const pi = intents.get(m[1]);
            if (!pi) return fail(res, 404, 'No such payment_intent: ' + m[1]);
            if (pi.status === 'succeeded') return send(res, 200, pi);
            if (pi.status === 'canceled') return fail(res, 400, 'You cannot confirm a canceled PaymentIntent.');
            if (!body.payment_method) return fail(res, 400, 'payment_method is required');
            const ch = {
                id: 'ch_fake_' + (++chSeq),
                object: 'charge',
                amount: pi.amount,
                amount_refunded: 0,
                refunded: false,
                payment_intent: pi.id,
                status: 'succeeded',
            };
            charges.set(ch.id, ch);
            pi.status = 'succeeded';
            pi.latest_charge = ch.id;
            pi.amount_received = pi.amount;
            return send(res, 200, pi);
        }

        if (req.method === 'POST' && (m = p.match(/^\/v1\/payment_intents\/([^/]+)\/cancel$/))) {
            const pi = intents.get(m[1]);
            if (!pi) return fail(res, 404, 'No such payment_intent: ' + m[1]);
            if (pi.status === 'succeeded') return fail(res, 400, 'You cannot cancel a PaymentIntent that has succeeded.');
            if (pi.status === 'canceled') return fail(res, 400, 'You cannot cancel a canceled PaymentIntent.');
            stats.cancels++;
            pi.status = 'canceled';
            return send(res, 200, pi);
        }

        if (req.method === 'GET' && (m = p.match(/^\/v1\/charges\/([^/]+)$/))) {
            const ch = charges.get(m[1]);
            return ch ? send(res, 200, ch) : fail(res, 404, 'No such charge: ' + m[1]);
        }

        if (req.method === 'POST' && p === '/v1/refunds') {
            stats.refundCalls++;
            if (refundFailuresLeft > 0) {
                refundFailuresLeft--;
                return fail(res, 400, 'Simulated refund failure.');
            }
            const key = req.headers['idempotency-key'];
            if (typeof key === 'string' && refundByKey.has(key)) {
                return send(res, 200, refundByKey.get(key));
            }

            const pi = intents.get(body.payment_intent);
            if (!pi) return fail(res, 404, 'No such payment_intent: ' + body.payment_intent);
            if (!pi.latest_charge) return fail(res, 400, 'This PaymentIntent does not have a successful charge.');
            const ch = charges.get(pi.latest_charge);
            const amount = body.amount ? Number(body.amount) : pi.amount - ch.amount_refunded;
            if (amount <= 0) return fail(res, 400, 'Charge has already been fully refunded.');

            const refund = {
                id: 're_fake_' + (++reSeq),
                object: 'refund',
                amount,
                charge: ch.id,
                payment_intent: pi.id,
                status: 'succeeded',
                created: Math.floor(Date.now() / 1000),
            };
            ch.amount_refunded += amount;
            if (ch.amount_refunded >= ch.amount) ch.refunded = true;
            refunds.push(refund);
            if (typeof key === 'string') refundByKey.set(key, refund);
            return send(res, 200, refund);
        }

        if (req.method === 'GET' && p === '/v1/refunds') {
            const piId = url.searchParams.get('payment_intent');
            const data = refunds.filter((r) => !piId || r.payment_intent === piId);
            return send(res, 200, { object: 'list', data, has_more: false, url: '/v1/refunds' });
        }

        return fail(res, 404, 'Unhandled fake Stripe route: ' + req.method + ' ' + p);
    };

    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            try {
                handle(req, res, Buffer.concat(chunks).toString('utf8'));
            } catch (e: any) {
                send(res, 500, { error: { message: e.message, type: 'api_error' } });
            }
        });
    });

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            resolve({
                port,
                stats,
                failNextRefunds(count: number) {
                    refundFailuresLeft = count;
                },
                close: () =>
                    new Promise<void>((done) => {
                        server.close(() => done());
                        server.closeAllConnections?.();
                    }),
            });
        });
    });
}
