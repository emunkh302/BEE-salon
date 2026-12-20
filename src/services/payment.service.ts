import Stripe from 'stripe';
import { IBooking, PayoutStatus } from '../models/Booking.model';
import ArtistProfile from '../models/ArtistProfile.model';
import User, { IUser } from '../models/User.model';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export interface BalanceChargeResult {
    status: 'paid' | 'requires_action' | 'failed';
    paymentIntentId?: string;
    clientSecret?: string;
    message?: string;
}

// Creates a Stripe customer for the user once, so the deposit card can be charged later.
export const getOrCreateCustomer = async (user: IUser): Promise<string> => {
    if (user.stripeCustomerId) return user.stripeCustomerId;

    const customer = await stripe.customers.create({
        email: user.email,
        name: `${user.firstName} ${user.lastName}`,
        metadata: { userId: String(user._id) },
    });
    await User.updateOne({ _id: user._id }, { $set: { stripeCustomerId: customer.id } });
    return customer.id;
};

// Charges the remaining balance with the card saved from the deposit payment.
export const chargeBalance = async (booking: IBooking, amount: number): Promise<BalanceChargeResult> => {
    const client = await User.findById(booking.client);
    const customerId = client?.stripeCustomerId;
    let paymentMethodId = booking.paymentMethodId;

    if (!paymentMethodId && booking.stripePaymentIntentId) {
        const deposit = await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId);
        if (typeof deposit.payment_method === 'string') paymentMethodId = deposit.payment_method;
    }

    if (!customerId || !paymentMethodId) {
        return { status: 'failed', message: 'No saved card for the balance. The client must pay the balance.' };
    }

    try {
        const paymentIntent = await stripe.paymentIntents.create({
            amount,
            currency: 'usd',
            customer: customerId,
            payment_method: paymentMethodId,
            off_session: true,
            confirm: true,
            metadata: { bookingId: String(booking._id), kind: 'balance' },
        });

        if (paymentIntent.status === 'succeeded') {
            return { status: 'paid', paymentIntentId: paymentIntent.id };
        }
        if (paymentIntent.status === 'requires_action') {
            return {
                status: 'requires_action',
                paymentIntentId: paymentIntent.id,
                clientSecret: paymentIntent.client_secret ?? undefined,
            };
        }
        return { status: 'failed', message: `Balance payment is '${paymentIntent.status}'. The booking stays Confirmed.` };
    } catch (error: any) {
        console.error('Balance charge failed:', error);
        return {
            status: 'failed',
            message: `Balance payment failed: ${error?.message || 'unknown error'}. The booking stays Confirmed.`,
        };
    }
};

// Creates an Express account for the artist. Stripe hosts the onboarding form.
export const createConnectAccount = async (user: IUser, artistProfileId: string): Promise<string> => {
    const account = await stripe.accounts.create({
        type: 'express',
        email: user.email,
        metadata: {
            userId: String(user._id),
            artistProfileId,
        },
        capabilities: {
            transfers: { requested: true },
        },
    });
    return account.id;
};

// Returns a one-time Stripe URL where the artist enters their payout details.
export const createAccountLink = async (
    accountId: string,
    refreshUrl: string,
    returnUrl: string
): Promise<string> => {
    const link = await stripe.accountLinks.create({
        account: accountId,
        refresh_url: refreshUrl,
        return_url: returnUrl,
        type: 'account_onboarding',
    });
    return link.url;
};

export const retrieveConnectAccount = async (accountId: string): Promise<Stripe.Account> =>
    stripe.accounts.retrieve(accountId);

// The platform keeps a share of each booking. Set PLATFORM_COMMISSION_PERCENT to change it.
const DEFAULT_COMMISSION_PERCENT = 20;

const commissionPercent = (): number => {
    const raw = process.env.PLATFORM_COMMISSION_PERCENT?.trim();
    if (!raw) return DEFAULT_COMMISSION_PERCENT;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : DEFAULT_COMMISSION_PERCENT;
};

export const commissionFor = (totalAmount: number): number =>
    Math.round(totalAmount * (commissionPercent() / 100));

// Sends the booking total minus the platform commission to the artist's connected account.
// The caller saves the booking.
export const applyArtistPayout = async (booking: IBooking): Promise<void> => {
    if (booking.payoutStatus === PayoutStatus.PAID) return;

    // Lock the fee on the booking so a later rate change does not move the money.
    const platformFee = booking.platformFee ?? commissionFor(booking.totalAmount);
    booking.platformFee = platformFee;
    const payoutAmount = booking.totalAmount - platformFee;

    if (payoutAmount <= 0) {
        booking.payoutStatus = PayoutStatus.FAILED;
        booking.payoutError = 'The platform commission leaves no amount to pay the artist.';
        return;
    }

    const artistProfile = await ArtistProfile.findOne({ user: booking.artist });
    if (!artistProfile?.stripeAccountId) {
        booking.payoutStatus = PayoutStatus.PENDING;
        booking.payoutError = 'The artist has not connected a payout account.';
        return;
    }

    try {
        // Stripe is the source of truth for whether the account can receive money.
        const account = await retrieveConnectAccount(artistProfile.stripeAccountId);
        if (!account.payouts_enabled) {
            booking.payoutStatus = PayoutStatus.PENDING;
            booking.payoutError = 'The artist payout account is not ready. Stripe must enable payouts.';
            return;
        }

        const transfer = await stripe.transfers.create({
            amount: payoutAmount,
            currency: 'usd',
            destination: artistProfile.stripeAccountId,
            transfer_group: `booking_${String(booking._id)}`,
            metadata: { bookingId: String(booking._id) },
        }, { idempotencyKey: `booking-payout-${String(booking._id)}` });

        booking.payoutStatus = PayoutStatus.PAID;
        booking.payoutTransferId = transfer.id;
        booking.payoutError = undefined;
    } catch (error: any) {
        console.error('Artist payout failed:', error);
        booking.payoutStatus = PayoutStatus.FAILED;
        booking.payoutError = error?.message || 'The artist payout failed.';
    }
};

// The balance is the total minus the deposit. Old bookings have no stored balanceAmount.
export const balanceFor = (booking: IBooking): number =>
    booking.balanceAmount ?? Math.max(booking.totalAmount - booking.depositAmount, 0);
