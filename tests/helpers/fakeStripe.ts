import http from 'http';
import { randomBytes } from 'crypto';

export interface FakeStripeStats {
    paymentIntentsCreated: number;
    customersCreated: number;
    accountsCreated: number;
    accountLinksCreated: number;
    cancels: number;
    refundCalls: number;
    transfers: any[];
}

export interface FakeStripeServer {
    port: number;
    stats: FakeStripeStats;
    // Make the next count refund calls fail, to test the app's refund error path.
    failNextRefunds(count: number): void;
    // Make the next count off-session charges fail with a declined card.
    failNextOffSessionCharges(count: number): void;
    // Create a connected account directly, for test setup.
    createAccount(payoutsEnabled?: boolean): any;
    // Mark a connected account as fully onboarded, like Stripe does after review.
    enablePayouts(accountId: string): any;
    close(): Promise<void>;
}

// A small local HTTP server that answers the Stripe API calls used by the app.
// It keeps customers, payment intents, charges, refunds and transfers in memory,
// and it respects the Idempotency-Key header like Stripe does.
export function startFakeStripe(): Promise<FakeStripeServer> {
    let piSeq = 0;
    let chSeq = 0;
    let reSeq = 0;
    let cusSeq = 0;
    let acSeq = 0;
    let trSeq = 0;
    let refundFailuresLeft = 0;
    let offSessionFailuresLeft = 0;
    const intents = new Map<string, any>();
    const charges = new Map<string, any>();
    const refunds: any[] = [];
    const refundByKey = new Map<string, any>();
    const customers = new Map<string, any>();
    const accounts = new Map<string, any>();
    const transfers: any[] = [];
    const transferByKey = new Map<string, any>();
    const stats: FakeStripeStats = {
        paymentIntentsCreated: 0,
        customersCreated: 0,
        accountsCreated: 0,
        accountLinksCreated: 0,
        cancels: 0,
        refundCalls: 0,
        transfers,
    };

    const send = (res: http.ServerResponse, status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    const fail = (res: http.ServerResponse, status: number, message: string) =>
        send(res, status, { error: { type: 'invalid_request_error', message } });
    const failCard = (res: http.ServerResponse, message: string) =>
        send(res, 402, { error: { type: 'card_error', code: 'card_declined', message } });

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

    const enableAccount = (account: any) => {
        account.payouts_enabled = true;
        account.charges_enabled = true;
        account.details_submitted = true;
        account.requirements = { currently_due: [], past_due: [], disabled_reason: null };
        return account;
    };

    const makeAccount = (overrides: Record<string, any> = {}) => {
        const id = 'acct_fake_' + (++acSeq);
        const account = {
            id,
            object: 'account',
            type: 'express',
            email: null,
            charges_enabled: false,
            payouts_enabled: false,
            details_submitted: false,
            requirements: {
                currently_due: ['external_account'],
                past_due: [],
                disabled_reason: 'requirements.past_due',
            },
            metadata: {},
            ...overrides,
        };
        accounts.set(id, account);
        return account;
    };

    const succeed = (pi: any, paymentMethod: string) => {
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
        pi.payment_method = paymentMethod;
        return pi;
    };

    const handle = (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const p = url.pathname;
        const body = parseBody(raw, req.headers['content-type']);
        let m: RegExpMatchArray | null;

        if (!req.headers.authorization || !req.headers.authorization.startsWith('Bearer ')) {
            return fail(res, 401, 'No API key provided.');
        }

        if (req.method === 'POST' && p === '/v1/customers') {
            const id = 'cus_fake_' + (++cusSeq);
            stats.customersCreated++;
            const customer = {
                id,
                object: 'customer',
                email: body.email || null,
                name: body.name || null,
                metadata: parseMetadata(body),
            };
            customers.set(id, customer);
            return send(res, 200, customer);
        }

        if (req.method === 'POST' && p === '/v1/accounts') {
            stats.accountsCreated++;
            const account = makeAccount({
                type: body.type || 'express',
                email: body.email || null,
                metadata: parseMetadata(body),
            });
            return send(res, 200, account);
        }

        if (req.method === 'GET' && (m = p.match(/^\/v1\/accounts\/([^/]+)$/))) {
            const account = accounts.get(m[1]);
            return account ? send(res, 200, account) : fail(res, 404, 'No such account: ' + m[1]);
        }

        if (req.method === 'POST' && p === '/v1/account_links') {
            const account = accounts.get(body.account);
            if (!account) return fail(res, 404, 'No such account: ' + body.account);
            stats.accountLinksCreated++;
            return send(res, 200, {
                object: 'account_link',
                url: 'https://connect.stripe.test/setup/' + account.id + '/' + randomBytes(4).toString('hex'),
                expires_at: Math.floor(Date.now() / 1000) + 300,
            });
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
                customer: body.customer || null,
                setup_future_usage: body.setup_future_usage || null,
                payment_method: body.payment_method || null,
            };
            intents.set(id, pi);

            // Off-session charge: create and confirm in one call.
            if (body.confirm === 'true' && body.payment_method) {
                if (offSessionFailuresLeft > 0) {
                    offSessionFailuresLeft--;
                    return failCard(res, 'Your card was declined.');
                }
                return send(res, 200, succeed(pi, String(body.payment_method)));
            }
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
            return send(res, 200, succeed(pi, String(body.payment_method)));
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

        if (req.method === 'POST' && p === '/v1/transfers') {
            const key = req.headers['idempotency-key'];
            if (typeof key === 'string' && transferByKey.has(key)) {
                return send(res, 200, transferByKey.get(key));
            }
            const transfer = {
                id: 'tr_fake_' + (++trSeq),
                object: 'transfer',
                amount: Number(body.amount),
                currency: body.currency || 'usd',
                destination: body.destination,
                transfer_group: body.transfer_group || null,
                metadata: parseMetadata(body),
            };
            transfers.push(transfer);
            if (typeof key === 'string') transferByKey.set(key, transfer);
            return send(res, 200, transfer);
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
                failNextOffSessionCharges(count: number) {
                    offSessionFailuresLeft = count;
                },
                createAccount(payoutsEnabled = false) {
                    const account = makeAccount();
                    return payoutsEnabled ? enableAccount(account) : account;
                },
                enablePayouts(accountId: string) {
                    const account = accounts.get(accountId);
                    if (!account) throw new Error('No such account: ' + accountId);
                    return enableAccount(account);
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
