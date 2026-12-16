import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { startFakeStripe, FakeStripeServer } from './helpers/fakeStripe';

const stripeModulePath = require.resolve('stripe');
const RealStripe = require(stripeModulePath);

const User = require('../src/models/User.model').default;
const artistProfileModule = require('../src/models/ArtistProfile.model');
const ArtistProfile = artistProfileModule.default;
const { ArtistStatus } = artistProfileModule;
const serviceModule = require('../src/models/Service.model');
const Service = serviceModule.default;
const { ServiceCategory } = serviceModule;
const Booking = require('../src/models/Booking.model').default;
const { UserRole } = require('../src/config/roles');

const STRIPE_KEY = 'sk_test_fake_local_key';
const WEBHOOK_SECRET = 'whsec_fake_local_secret';
const JWT_SECRET = 'booking-flow-test-jwt-secret';
const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'CorrectPass123!';
const LOCATION = { address: '1 Main St', city: 'Austin', state: 'TX', zipCode: '73301' };

let mongo: MongoMemoryReplSet;
let fake: FakeStripeServer;
let stripe: any;
let appModule: any;

let artistA: any;
let artistB: any;
let artistC: any;
let artistD: any;
let admin: any;
let artistAAccountId = '';
let client1: any;
let client2: any;
let serviceA: any;
let serviceInactive: any;
let serviceB: any;
let serviceC: any;
let serviceD: any;
let clientToken = '';
let client2Token = '';
let artistAToken = '';
let artistBToken = '';
let artistDToken = '';
let adminToken = '';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startReplSet(): Promise<MongoMemoryReplSet> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            return await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
}

async function request(
    method: string,
    urlPath: string,
    token: string | null,
    body?: unknown,
    extraHeaders: Record<string, string> = {}
) {
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(BASE + urlPath, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = text;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        /* keep text */
    }
    return { status: res.status, data };
}

async function login(email: string): Promise<string> {
    const r = await request('POST', '/api/auth/login', null, { email, password: PASSWORD });
    assert.equal(r.status, 200, `login ${email} failed: ${JSON.stringify(r.data)}`);
    return r.data.token;
}

async function sendWebhook(paymentIntent: any, secret = WEBHOOK_SECRET) {
    const event = {
        id: 'evt_test_' + randomBytes(6).toString('hex'),
        object: 'event',
        api_version: '2024-06-20',
        created: Math.floor(Date.now() / 1000),
        data: { object: paymentIntent },
        livemode: false,
        pending_webhooks: 1,
        request: { id: null, idempotency_key: null },
        type: 'payment_intent.succeeded',
    };
    const payload = JSON.stringify(event);
    const sig = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const res = await fetch(BASE + '/api/webhooks/stripe', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': sig },
        body: payload,
    });
    return { status: res.status, data: await res.text() };
}

async function getBooking(token: string, id: string) {
    const r = await request('GET', '/api/bookings/my-bookings', token);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.data.find((x: any) => x._id === id);
}

async function payCard(paymentIntentId: string) {
    const pi = await stripe.paymentIntents.confirm(paymentIntentId, { payment_method: 'pm_card_visa' });
    assert.equal(pi.status, 'succeeded', `stripe status: ${pi.status}`);
    return pi;
}

async function refundsFor(paymentIntentId: string): Promise<any[]> {
    const list = await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 10 });
    return list.data;
}

async function chargeFor(paymentIntentId: string) {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge.id;
    return stripe.charges.retrieve(chargeId);
}

function bookingBody(overrides: Record<string, unknown> = {}) {
    return {
        artistId: String(artistA._id),
        serviceId: String(serviceA._id),
        location: LOCATION,
        bookingTime: bookingSlot(300),
        notes: 'test booking',
        ...overrides,
    };
}

function bookingSlot(hoursFromNow: number) {
    return new Date(baseTime + hoursFromNow * 3600 * 1000).toISOString();
}

let baseTime = 0;

describe('Backend API', () => {
    before(async () => {
        baseTime = Date.now();
        mongo = await startReplSet();
        fake = await startFakeStripe();

        // Redirect every Stripe client in the app to the local fake Stripe server.
        const fakePort = fake.port;
        function FakeHostStripe(key: string, config?: Record<string, unknown>) {
            return new RealStripe(key, { ...(config || {}), host: '127.0.0.1', port: fakePort, protocol: 'http' });
        }
        require.cache[stripeModulePath]!.exports = FakeHostStripe;
        stripe = new RealStripe(STRIPE_KEY, { host: '127.0.0.1', port: fakePort, protocol: 'http' });

        process.env.MONGODB_URI = mongo.getUri();
        process.env.JWT_SECRET = JWT_SECRET;
        process.env.PORT = String(PORT);
        process.env.STRIPE_SECRET_KEY = STRIPE_KEY;
        process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
        process.env.STRIPE_CONNECT_RETURN_URL = 'https://app.test/artist/connect/return';
        process.env.STRIPE_CONNECT_REFRESH_URL = 'https://app.test/artist/connect/refresh';

        appModule = require('../src/index');

        for (let i = 0; i < 80; i++) {
            if (mongoose.connection.readyState === 1) {
                try {
                    const r = await fetch(BASE + '/');
                    if (r.status === 200) break;
                } catch {
                    /* not ready yet */
                }
            }
            await sleep(250);
        }
        assert.equal(mongoose.connection.readyState, 1, 'test database did not connect');

        await Promise.all([User.init(), ArtistProfile.init(), Service.init(), Booking.init()]);

        const mkUser = (name: string, role: string, isActive = true) => new User({
            email: `${name}@test.local`,
            passwordHash: PASSWORD,
            role,
            firstName: name,
            lastName: 'Tester',
            userName: name,
            phoneNumber: '+10000000000',
            isActive,
        }).save();

        client1 = await mkUser('client1', UserRole.CLIENT);
        client2 = await mkUser('client2', UserRole.CLIENT);
        artistA = await mkUser('artista', UserRole.ARTIST);
        artistB = await mkUser('artistb', UserRole.ARTIST);
        artistC = await mkUser('artistc', UserRole.ARTIST);
        artistD = await mkUser('artistd', UserRole.ARTIST);
        admin = await mkUser('admin1', UserRole.ADMIN);
        await mkUser('disabled1', UserRole.CLIENT, false);

        artistAAccountId = fake.createAccount(true).id;
        await new ArtistProfile({
            user: artistA._id,
            status: ArtistStatus.APPROVED,
            experienceYears: 3,
            stripeAccountId: artistAAccountId,
        }).save();
        await new ArtistProfile({ user: artistB._id, status: ArtistStatus.APPROVED, experienceYears: 2 }).save();
        await new ArtistProfile({ user: artistC._id, status: ArtistStatus.PENDING, experienceYears: 1 }).save();
        await new ArtistProfile({ user: artistD._id, status: ArtistStatus.APPROVED, experienceYears: 4 }).save();

        const mkService = (artist: any, name: string, isActive: boolean) => Service.create({
            artist: artist._id,
            category: ServiceCategory.NAIL,
            name,
            description: 'test service',
            price: 5000,
            duration: 60,
            isActive,
        });
        serviceA = await mkService(artistA, 'Gel Manicure', true);
        serviceInactive = await mkService(artistA, 'Old Service', false);
        serviceB = await mkService(artistB, 'Other Artist Service', true);
        serviceC = await mkService(artistC, 'Pending Artist Service', true);
        serviceD = await mkService(artistD, 'Connect Service', true);

        clientToken = await login('client1@test.local');
        client2Token = await login('client2@test.local');
        artistAToken = await login('artista@test.local');
        artistBToken = await login('artistb@test.local');
        artistDToken = await login('artistd@test.local');
        adminToken = await login('admin1@test.local');
    });

    after(async () => {
        try {
            if (appModule && appModule.io) {
                await new Promise<void>((resolve) => appModule.io.close(() => resolve()));
            }
        } catch {
            /* ignore */
        }
        try {
            if (appModule && appModule.httpServer && appModule.httpServer.listening) {
                await new Promise<void>((resolve) => appModule.httpServer.close(() => resolve()));
            }
        } catch {
            /* ignore */
        }
        try {
            await mongoose.disconnect();
        } catch {
            /* ignore */
        }
        if (mongo) await mongo.stop().catch(() => undefined);
        if (fake) await fake.close().catch(() => undefined);
    });

    describe('auth error rules', () => {
        it('returns the same neutral error for an unknown email and a wrong password', async () => {
            const unknown = await request('POST', '/api/auth/login', null, { email: 'nobody@test.local', password: PASSWORD });
            const wrong = await request('POST', '/api/auth/login', null, { email: 'client1@test.local', password: 'wrong-password' });
            assert.equal(unknown.status, 401);
            assert.equal(wrong.status, 401);
            assert.equal(unknown.data.message, 'Invalid credentials.');
            assert.equal(wrong.data.message, 'Invalid credentials.');
        });

        it('does not reveal artist approval before the password is correct', async () => {
            const wrong = await request('POST', '/api/auth/login', null, { email: 'artistc@test.local', password: 'wrong-password' });
            assert.equal(wrong.status, 401);
            assert.equal(wrong.data.message, 'Invalid credentials.');

            const right = await request('POST', '/api/auth/login', null, { email: 'artistc@test.local', password: PASSWORD });
            assert.equal(right.status, 401);
            assert.equal(right.data.message, 'Artist account is not yet approved.');
        });

        it('reveals a deactivated account only after the password is correct', async () => {
            const wrong = await request('POST', '/api/auth/login', null, { email: 'disabled1@test.local', password: 'wrong-password' });
            assert.equal(wrong.status, 401);
            assert.equal(wrong.data.message, 'Invalid credentials.');

            const right = await request('POST', '/api/auth/login', null, { email: 'disabled1@test.local', password: PASSWORD });
            assert.equal(right.status, 401);
            assert.equal(right.data.message, 'User account is deactivated.');
        });

        it('returns a token for valid credentials', async () => {
            const r = await request('POST', '/api/auth/login', null, { email: 'client1@test.local', password: PASSWORD });
            assert.equal(r.status, 200);
            assert.equal(typeof r.data.token, 'string');
            assert.ok(r.data.token.length > 0);
        });

        it('returns one neutral error when email or userName already exists', async () => {
            const dupEmail = await request('POST', '/api/auth/register/client', null, {
                email: 'client1@test.local',
                password: PASSWORD,
                firstName: 'A',
                lastName: 'B',
                phoneNumber: '1',
            });
            const dupUserName = await request('POST', '/api/auth/register/artist', null, {
                email: 'newartist@test.local',
                password: PASSWORD,
                firstName: 'N',
                lastName: 'A',
                phoneNumber: '1',
                userName: 'artistc',
                experienceYears: 2,
            });
            assert.equal(dupEmail.status, 409);
            assert.equal(dupUserName.status, 409);
            assert.equal(dupEmail.data.message, dupUserName.data.message);
            assert.doesNotMatch(dupEmail.data.message, /email|userName/i);
        });
    });

    describe('createBooking validation, overlap and atomics', () => {
        it('rejects bad input with 400 or 404', async () => {
            const past = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(-1) }));
            assert.equal(past.status, 400);
            assert.match(past.data.message, /future/i);

            const inactive = await request('POST', '/api/bookings', clientToken, bookingBody({ serviceId: String(serviceInactive._id) }));
            assert.equal(inactive.status, 400);
            assert.match(inactive.data.message, /not active/i);

            const wrongArtist = await request('POST', '/api/bookings', clientToken, bookingBody({ serviceId: String(serviceB._id) }));
            assert.equal(wrongArtist.status, 400);
            assert.match(wrongArtist.data.message, /belong/i);

            const pendingArtist = await request('POST', '/api/bookings', clientToken, bookingBody({
                artistId: String(artistC._id),
                serviceId: String(serviceC._id),
            }));
            assert.equal(pendingArtist.status, 400);
            assert.match(pendingArtist.data.message, /not approved/i);

            const nonArtist = await request('POST', '/api/bookings', clientToken, bookingBody({ artistId: String(client1._id) }));
            assert.equal(nonArtist.status, 404);

            const badArtist = await request('POST', '/api/bookings', clientToken, bookingBody({ artistId: 'not-an-id' }));
            assert.equal(badArtist.status, 400);

            const badService = await request('POST', '/api/bookings', clientToken, bookingBody({ serviceId: 'not-an-id' }));
            assert.equal(badService.status, 400);
            assert.match(badService.data.message, /invalid service/i);
        });

        it('rejects an overlapping time with 409 and creates no PaymentIntent', async () => {
            const slot = bookingSlot(72);
            const overlapSlot = new Date(new Date(slot).getTime() + 30 * 60000).toISOString();

            const first = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: slot }));
            assert.equal(first.status, 201, JSON.stringify(first.data));

            const before = fake.stats.paymentIntentsCreated;
            const second = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: overlapSlot }));
            assert.equal(second.status, 409, JSON.stringify(second.data));
            assert.equal(fake.stats.paymentIntentsCreated, before, 'overlap must be rejected before Stripe is called');
        });

        it('3 simultaneous requests for the same slot create exactly one booking', async () => {
            const slot = bookingSlot(100);
            const results = await Promise.all([1, 2, 3].map(() =>
                request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: slot }))
            ));
            const statuses = results.map((r) => r.status).sort();
            assert.deepEqual(statuses, [201, 409, 409], 'statuses: ' + JSON.stringify(results.map((r) => ({
                status: r.status,
                message: r.data && r.data.message,
            }))));

            const count = await Booking.countDocuments({
                artist: artistA._id,
                status: { $in: ['Pending', 'Confirmed'] },
                bookingTime: new Date(slot),
            });
            assert.equal(count, 1, 'expected exactly one active booking for the slot');
        });

        it('2 simultaneous overlapping requests (t and t+30m) create one booking', async () => {
            const slotA = bookingSlot(120);
            const slotB = new Date(new Date(slotA).getTime() + 30 * 60000).toISOString();
            const results = await Promise.all([
                request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: slotA })),
                request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: slotB })),
            ]);
            assert.deepEqual(results.map((r) => r.status).sort(), [201, 409],
                JSON.stringify(results.map((r) => ({ status: r.status, message: r.data && r.data.message }))));

            const count = await Booking.countDocuments({
                artist: artistA._id,
                status: { $in: ['Pending', 'Confirmed'] },
                bookingTime: { $gte: new Date(slotA), $lt: new Date(new Date(slotA).getTime() + 2 * 3600 * 1000) },
            });
            assert.equal(count, 1);
        });

        it('2 simultaneous non-overlapping requests both succeed', async () => {
            const slotA = bookingSlot(140);
            const slotB = new Date(new Date(slotA).getTime() + 2 * 3600 * 1000).toISOString();
            const results = await Promise.all([
                request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: slotA })),
                request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: slotB })),
            ]);
            assert.deepEqual(results.map((r) => r.status), [201, 201],
                JSON.stringify(results.map((r) => ({ status: r.status, message: r.data && r.data.message }))));
        });
    });

    describe('refund flows', () => {
        let paidBooking: any;
        let pi1: any;

        it('blocks confirm before payment and marks the deposit Paid after a signed webhook', async () => {
            const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(160) }));
            assert.equal(created.status, 201, JSON.stringify(created.data));
            paidBooking = created.data.booking;
            assert.equal(paidBooking.status, 'Pending');
            assert.equal(paidBooking.depositStatus, 'Pending');
            assert.equal(paidBooking.depositAmount, 1000);
            assert.ok(String(created.data.paymentIntentClientSecret).length > 0);

            const earlyConfirm = await request('PUT', `/api/bookings/${paidBooking._id}/status`, artistAToken, { status: 'Confirmed' });
            assert.equal(earlyConfirm.status, 400);
            assert.match(earlyConfirm.data.message, /deposit must be paid/i);

            pi1 = await payCard(paidBooking.stripePaymentIntentId);

            const badSignature = await sendWebhook(pi1, 'whsec_wrong_secret');
            assert.equal(badSignature.status, 400);

            const good = await sendWebhook(pi1);
            assert.equal(good.status, 200, good.data);

            const booking = await getBooking(clientToken, paidBooking._id);
            assert.equal(booking.depositStatus, 'Paid');
        });

        it('enforces ownership and transitions, then cancel refunds the paid deposit once', async () => {
            const wrongArtist = await request('PUT', `/api/bookings/${paidBooking._id}/status`, artistBToken, { status: 'Confirmed' });
            assert.equal(wrongArtist.status, 403);

            const wrongClient = await request('PUT', `/api/bookings/${paidBooking._id}/cancel`, client2Token);
            assert.equal(wrongClient.status, 403);

            const otherList = await request('GET', '/api/bookings/my-bookings', client2Token);
            assert.equal(otherList.status, 200);
            assert.ok(!otherList.data.data.some((x: any) => x._id === paidBooking._id), 'booking leaked to another client');

            const confirmed = await request('PUT', `/api/bookings/${paidBooking._id}/status`, artistAToken, { status: 'Confirmed' });
            assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
            assert.equal(confirmed.data.data.status, 'Confirmed');

            const repeat = await request('PUT', `/api/bookings/${paidBooking._id}/status`, artistAToken, { status: 'Confirmed' });
            assert.equal(repeat.status, 400);

            const cancelled = await request('PUT', `/api/bookings/${paidBooking._id}/cancel`, clientToken);
            assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
            assert.equal(cancelled.data.data.status, 'Cancelled');
            assert.equal(cancelled.data.data.depositStatus, 'Refunded');

            const refunds = await refundsFor(paidBooking.stripePaymentIntentId);
            assert.equal(refunds.length, 1);
            assert.equal(refunds[0].amount, paidBooking.depositAmount);

            const charge = await chargeFor(paidBooking.stripePaymentIntentId);
            assert.equal(charge.refunded, true);
            assert.equal(charge.amount_refunded, paidBooking.depositAmount);

            const cancelAgain = await request('PUT', `/api/bookings/${paidBooking._id}/cancel`, clientToken);
            assert.equal(cancelAgain.status, 400);
        });

        it('refunds a late payment on a cancelled booking once, even when the webhook repeats', async () => {
            const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(180) }));
            assert.equal(created.status, 201, JSON.stringify(created.data));
            const booking = created.data.booking;

            const cancelled = await request('PUT', `/api/bookings/${booking._id}/cancel`, clientToken);
            assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
            assert.equal(cancelled.data.data.status, 'Cancelled');
            assert.equal(cancelled.data.data.depositStatus, 'Pending');
            assert.equal((await refundsFor(booking.stripePaymentIntentId)).length, 0);

            const pi = await payCard(booking.stripePaymentIntentId);

            const first = await sendWebhook(pi);
            assert.equal(first.status, 200, first.data);

            const afterWebhook = await getBooking(clientToken, booking._id);
            assert.equal(afterWebhook.status, 'Cancelled');
            assert.equal(afterWebhook.depositStatus, 'Refunded');

            const refunds = await refundsFor(booking.stripePaymentIntentId);
            assert.equal(refunds.length, 1);
            assert.equal(refunds[0].amount, booking.depositAmount);
            const charge = await chargeFor(booking.stripePaymentIntentId);
            assert.equal(charge.refunded, true);

            const repeated = await sendWebhook(pi);
            assert.equal(repeated.status, 200, repeated.data);
            assert.equal((await refundsFor(booking.stripePaymentIntentId)).length, 1, 'repeated webhook must not refund twice');
        });

        it('keeps a paid booking uncancelled when the Stripe refund fails, and a retry succeeds', async () => {
            const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(200) }));
            assert.equal(created.status, 201, JSON.stringify(created.data));
            const booking = created.data.booking;

            const pi = await payCard(booking.stripePaymentIntentId);
            const webhook = await sendWebhook(pi);
            assert.equal(webhook.status, 200, webhook.data);

            const confirmed = await request('PUT', `/api/bookings/${booking._id}/status`, artistAToken, { status: 'Confirmed' });
            assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));

            fake.failNextRefunds(1);
            const failed = await request('PUT', `/api/bookings/${booking._id}/cancel`, clientToken);
            assert.equal(failed.status, 502, JSON.stringify(failed.data));
            assert.match(failed.data.message, /could not refund/i);

            const unchanged = await getBooking(clientToken, booking._id);
            assert.equal(unchanged.status, 'Confirmed');
            assert.equal(unchanged.depositStatus, 'Paid');
            assert.equal((await refundsFor(booking.stripePaymentIntentId)).length, 0);

            const retried = await request('PUT', `/api/bookings/${booking._id}/cancel`, clientToken);
            assert.equal(retried.status, 200, JSON.stringify(retried.data));
            assert.equal(retried.data.data.status, 'Cancelled');
            assert.equal(retried.data.data.depositStatus, 'Refunded');
            assert.equal((await refundsFor(booking.stripePaymentIntentId)).length, 1);
        });
    });

    describe('Stripe Connect onboarding', () => {
        it('lets an approved artist connect a payout account and gates payouts until Stripe enables them', async () => {
            const before = await request('GET', '/api/artists/connect/status', artistDToken);
            assert.equal(before.status, 200, JSON.stringify(before.data));
            assert.equal(before.data.connected, false);

            const clientTry = await request('POST', '/api/artists/connect/onboard', clientToken);
            assert.equal(clientTry.status, 403);

            const onboard = await request('POST', '/api/artists/connect/onboard', artistDToken);
            assert.equal(onboard.status, 200, JSON.stringify(onboard.data));
            assert.match(String(onboard.data.url), /^https:\/\/connect\.stripe\.test\//);

            const profile = await ArtistProfile.findOne({ user: artistD._id });
            assert.match(String(profile.stripeAccountId), /^acct_fake_/);

            // A second call reuses the same account and only makes a new link.
            const again = await request('POST', '/api/artists/connect/onboard', artistDToken);
            assert.equal(again.status, 200, JSON.stringify(again.data));
            const profileAgain = await ArtistProfile.findOne({ user: artistD._id });
            assert.equal(profileAgain.stripeAccountId, profile.stripeAccountId);

            const status = await request('GET', '/api/artists/connect/status', artistDToken);
            assert.equal(status.status, 200, JSON.stringify(status.data));
            assert.equal(status.data.connected, true);
            assert.equal(status.data.payoutsEnabled, false);

            // Complete a booking before Stripe enables payouts. The payout must stay Pending.
            const created = await request('POST', '/api/bookings', clientToken, bookingBody({
                artistId: String(artistD._id),
                serviceId: String(serviceD._id),
                bookingTime: bookingSlot(380),
            }));
            assert.equal(created.status, 201, JSON.stringify(created.data));
            const booking = created.data.booking;

            const pi = await payCard(booking.stripePaymentIntentId);
            assert.equal((await sendWebhook(pi)).status, 200);
            const confirmed = await request('PUT', `/api/bookings/${booking._id}/status`, artistDToken, { status: 'Confirmed' });
            assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));

            const completed = await request('PUT', `/api/bookings/${booking._id}/status`, artistDToken, { status: 'Completed' });
            assert.equal(completed.status, 200, JSON.stringify(completed.data));
            assert.equal(completed.data.data.payoutStatus, 'Pending');
            assert.match(String(completed.data.data.payoutError), /not ready|connect/i);

            // The account exists but Stripe has not enabled payouts yet. A retry is a 400, not a 502.
            const notReady = await request('POST', `/api/admin/bookings/${booking._id}/payout`, adminToken);
            assert.equal(notReady.status, 400, JSON.stringify(notReady.data));
            assert.match(notReady.data.message, /not ready/i);

            // Stripe enables payouts after the artist finishes onboarding.
            fake.enablePayouts(profile.stripeAccountId);

            const after = await request('GET', '/api/artists/connect/status', artistDToken);
            assert.equal(after.status, 200, JSON.stringify(after.data));
            assert.equal(after.data.payoutsEnabled, true);

            const payout = await request('POST', `/api/admin/bookings/${booking._id}/payout`, adminToken);
            assert.equal(payout.status, 200, JSON.stringify(payout.data));
            assert.equal(payout.data.data.payoutStatus, 'Paid');

            const transfer = fake.stats.transfers.find((t) => t.metadata && t.metadata.bookingId === booking._id);
            assert.ok(transfer, 'no transfer was sent to the artist');
            assert.equal(transfer.destination, profile.stripeAccountId);
        });
    });

    describe('balance charge and artist payout', () => {
        it('charges the remaining 80% at completion and transfers the total to the artist', async () => {
            const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(320) }));
            assert.equal(created.status, 201, JSON.stringify(created.data));
            const booking = created.data.booking;
            assert.equal(booking.balanceAmount, 4000);
            assert.equal(booking.platformFee, 1000);

            const depositPi = await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId);
            assert.match(String(depositPi.customer), /^cus_/);
            assert.equal(depositPi.setup_future_usage, 'off_session');

            const pi = await payCard(booking.stripePaymentIntentId);
            assert.equal((await sendWebhook(pi)).status, 200);

            const confirmed = await request('PUT', `/api/bookings/${booking._id}/status`, artistAToken, { status: 'Confirmed' });
            assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));

            const completed = await request('PUT', `/api/bookings/${booking._id}/status`, artistAToken, { status: 'Completed' });
            assert.equal(completed.status, 200, JSON.stringify(completed.data));
            assert.equal(completed.data.data.status, 'Completed');
            assert.equal(completed.data.data.balanceStatus, 'Paid');
            assert.equal(completed.data.data.payoutStatus, 'Paid');
            assert.match(String(completed.data.data.payoutTransferId), /^tr_/);

            const balancePi = await stripe.paymentIntents.retrieve(completed.data.data.balancePaymentIntentId);
            assert.equal(balancePi.amount, 4000);
            assert.equal(balancePi.status, 'succeeded');

            const transfer = fake.stats.transfers.find((t) => t.metadata && t.metadata.bookingId === booking._id);
            assert.ok(transfer, 'no transfer was sent to the artist');
            assert.equal(transfer.amount, 4000);
            assert.equal(transfer.destination, artistAAccountId);

            const cancelPaid = await request('PUT', `/api/bookings/${booking._id}/cancel`, clientToken);
            assert.equal(cancelPaid.status, 400);
            assert.match(cancelPaid.data.message, /cannot be cancelled/i);

            // A booking paid in full cannot be cancelled even if its status is still Confirmed.
            await Booking.updateOne({ _id: booking._id }, { $set: { status: 'Confirmed' } });
            const cancelPaidConfirmed = await request('PUT', `/api/bookings/${booking._id}/cancel`, clientToken);
            assert.equal(cancelPaidConfirmed.status, 400);
            assert.match(cancelPaidConfirmed.data.message, /paid in full/i);
        });

        it('uses PLATFORM_COMMISSION_PERCENT for the stored fee and the artist transfer', async () => {
            const previous = process.env.PLATFORM_COMMISSION_PERCENT;
            process.env.PLATFORM_COMMISSION_PERCENT = '10';
            try {
                const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(400) }));
                assert.equal(created.status, 201, JSON.stringify(created.data));
                const booking = created.data.booking;
                assert.equal(booking.platformFee, 500);

                const pi = await payCard(booking.stripePaymentIntentId);
                assert.equal((await sendWebhook(pi)).status, 200);
                const confirmed = await request('PUT', `/api/bookings/${booking._id}/status`, artistAToken, { status: 'Confirmed' });
                assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));

                const completed = await request('PUT', `/api/bookings/${booking._id}/status`, artistAToken, { status: 'Completed' });
                assert.equal(completed.status, 200, JSON.stringify(completed.data));
                assert.equal(completed.data.data.platformFee, 500);

                const transfer = fake.stats.transfers.find((t) => t.metadata && t.metadata.bookingId === booking._id);
                assert.ok(transfer, 'no transfer was sent to the artist');
                assert.equal(transfer.amount, 4500);
            } finally {
                if (previous === undefined) delete process.env.PLATFORM_COMMISSION_PERCENT;
                else process.env.PLATFORM_COMMISSION_PERCENT = previous;
            }
        });

        it('uses the default commission when PLATFORM_COMMISSION_PERCENT is empty or blank', async () => {
            const previous = process.env.PLATFORM_COMMISSION_PERCENT;
            try {
                for (const [index, value] of ['', '   '].entries()) {
                    process.env.PLATFORM_COMMISSION_PERCENT = value;
                    const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(420 + index * 20) }));
                    assert.equal(created.status, 201, JSON.stringify(created.data));
                    assert.equal(created.data.booking.platformFee, 1000);
                }
            } finally {
                if (previous === undefined) delete process.env.PLATFORM_COMMISSION_PERCENT;
                else process.env.PLATFORM_COMMISSION_PERCENT = previous;
            }
        });

        it('keeps the booking Confirmed when the off-session charge fails, then the client pays the balance', async () => {
            const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(340) }));
            assert.equal(created.status, 201, JSON.stringify(created.data));
            const booking = created.data.booking;

            const pi = await payCard(booking.stripePaymentIntentId);
            assert.equal((await sendWebhook(pi)).status, 200);
            const confirmed = await request('PUT', `/api/bookings/${booking._id}/status`, artistAToken, { status: 'Confirmed' });
            assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));

            fake.failNextOffSessionCharges(1);
            const failed = await request('PUT', `/api/bookings/${booking._id}/status`, artistAToken, { status: 'Completed' });
            assert.equal(failed.status, 402, JSON.stringify(failed.data));
            assert.match(failed.data.message, /declined/i);

            let current = await getBooking(clientToken, booking._id);
            assert.equal(current.status, 'Confirmed');
            assert.equal(current.balanceStatus, 'Pending');

            const pay = await request('POST', `/api/bookings/${booking._id}/pay-balance`, clientToken);
            assert.equal(pay.status, 200, JSON.stringify(pay.data));
            assert.ok(String(pay.data.paymentIntentClientSecret).length > 0);

            const balancePiId = String(pay.data.paymentIntentClientSecret).split('_secret_')[0];
            const balancePi = await stripe.paymentIntents.confirm(balancePiId, { payment_method: 'pm_card_visa' });
            assert.equal(balancePi.status, 'succeeded');
            assert.equal((await sendWebhook(balancePi)).status, 200);

            current = await getBooking(clientToken, booking._id);
            assert.equal(current.status, 'Completed');
            assert.equal(current.balanceStatus, 'Paid');
            assert.equal(current.payoutStatus, 'Paid');
        });

        it('leaves the payout pending without a connected account and lets an admin pay it', async () => {
            const created = await request('POST', '/api/bookings', clientToken, bookingBody({
                artistId: String(artistB._id),
                serviceId: String(serviceB._id),
                bookingTime: bookingSlot(360),
            }));
            assert.equal(created.status, 201, JSON.stringify(created.data));
            const booking = created.data.booking;

            const pi = await payCard(booking.stripePaymentIntentId);
            assert.equal((await sendWebhook(pi)).status, 200);
            const confirmed = await request('PUT', `/api/bookings/${booking._id}/status`, artistBToken, { status: 'Confirmed' });
            assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));

            const completed = await request('PUT', `/api/bookings/${booking._id}/status`, artistBToken, { status: 'Completed' });
            assert.equal(completed.status, 200, JSON.stringify(completed.data));
            assert.equal(completed.data.data.balanceStatus, 'Paid');
            assert.equal(completed.data.data.payoutStatus, 'Pending');

            const pending = await request('GET', '/api/admin/payouts/pending', adminToken);
            assert.equal(pending.status, 200, JSON.stringify(pending.data));
            assert.ok(pending.data.data.some((x: any) => x._id === booking._id), 'pending payout is not listed');

            const onboard = await request('POST', '/api/artists/connect/onboard', artistBToken);
            assert.equal(onboard.status, 200, JSON.stringify(onboard.data));
            const profileB = await ArtistProfile.findOne({ user: artistB._id });
            fake.enablePayouts(profileB.stripeAccountId);

            const payout = await request('POST', `/api/admin/bookings/${booking._id}/payout`, adminToken);
            assert.equal(payout.status, 200, JSON.stringify(payout.data));
            assert.equal(payout.data.data.payoutStatus, 'Paid');

            const transfer = fake.stats.transfers.find((t) => t.metadata && t.metadata.bookingId === booking._id);
            assert.ok(transfer, 'no transfer was sent to the artist');
            assert.equal(transfer.destination, profileB.stripeAccountId);
            assert.equal(transfer.amount, 4000);
        });
    });

    describe('booking idempotency', () => {
        it('returns the same booking when a client retries with the same Idempotency-Key', async () => {
            const key = 'retry-' + randomBytes(4).toString('hex');
            const before = fake.stats.paymentIntentsCreated;

            const first = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(460) }), {
                'Idempotency-Key': key,
            });
            assert.equal(first.status, 201, JSON.stringify(first.data));

            const retry = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(460) }), {
                'Idempotency-Key': key,
            });
            assert.equal(retry.status, 200, JSON.stringify(retry.data));
            assert.equal(retry.data.booking._id, first.data.booking._id);
            assert.equal(retry.data.paymentIntentClientSecret, first.data.paymentIntentClientSecret);
            assert.equal(fake.stats.paymentIntentsCreated - before, 1, 'a retry must not create a second deposit payment');
            assert.equal(await Booking.countDocuments({ client: client1._id, idempotencyKey: key }), 1);
        });

        it('creates one booking and one deposit payment when two requests with the same key arrive together', async () => {
            const key = 'race-' + randomBytes(4).toString('hex');
            const beforeCreated = fake.stats.paymentIntentsCreated;
            const beforeCancels = fake.stats.cancels;

            const [a, b] = await Promise.all([
                request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(480) }), { 'Idempotency-Key': key }),
                request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(480) }), { 'Idempotency-Key': key }),
            ]);

            assert.deepEqual([a.status, b.status].sort((x, y) => x - y), [200, 201], JSON.stringify([a.data, b.data]));
            assert.equal(a.data.booking._id, b.data.booking._id);
            assert.equal(a.data.paymentIntentClientSecret, b.data.paymentIntentClientSecret);
            assert.equal(await Booking.countDocuments({ client: client1._id, idempotencyKey: key }), 1);

            const created = fake.stats.paymentIntentsCreated - beforeCreated;
            const cancelled = fake.stats.cancels - beforeCancels;
            assert.equal(created - cancelled, 1, 'exactly one deposit payment must stay open');
        });
    });

    describe('cancel race', () => {
        it('cancel and payment webhook at the same moment never leave Cancelled + Paid with no refund', async () => {
            for (let i = 0; i < 3; i++) {
                const created = await request('POST', '/api/bookings', clientToken, bookingBody({ bookingTime: bookingSlot(220 + i * 24) }));
                assert.equal(created.status, 201, JSON.stringify(created.data));
                const booking = created.data.booking;

                // The card payment succeeds in Stripe, but the webhook has not run yet.
                const pi = await payCard(booking.stripePaymentIntentId);

                // Start the cancel request and the payment webhook together.
                const [cancel, webhook] = await Promise.all([
                    request('PUT', `/api/bookings/${booking._id}/cancel`, clientToken),
                    sendWebhook(pi),
                ]);
                assert.equal(cancel.status, 200, `cancel: ${JSON.stringify(cancel.data)}`);
                assert.equal(webhook.status, 200, `webhook: ${webhook.data}`);

                const finalBooking = await getBooking(clientToken, booking._id);
                assert.equal(finalBooking.status, 'Cancelled');
                assert.equal(finalBooking.depositStatus, 'Refunded', 'a cancelled booking must not stay Paid');

                const refunds = await refundsFor(booking.stripePaymentIntentId);
                assert.equal(refunds.length, 1, `expected 1 refund, got ${refunds.length}`);
                assert.equal(refunds[0].amount, booking.depositAmount);

                const charge = await chargeFor(booking.stripePaymentIntentId);
                assert.equal(charge.refunded, true);
                assert.equal(charge.amount_refunded, booking.depositAmount);
            }
        });
    });
});
