import { Request, Response } from 'express';
import Stripe from 'stripe';
import Booking, { BalanceStatus, BookingStatus, DepositStatus } from '../models/Booking.model';
import { applyArtistPayout } from '../services/payment.service';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

// This is the secret for verifying webhook signatures
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

export const stripeWebhookHandler = async (req: Request, res: Response) => {
    // Get the signature from the headers
    const sig = req.headers['stripe-signature'] as string;
    let event: Stripe.Event;

    try {
        // Use the raw request body for verification
        event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch (err: any) {
        console.error(`❌ Webhook signature verification failed.`, err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Handle the event
    switch (event.type) {
        case 'payment_intent.succeeded': {
            const paymentIntent = event.data.object as Stripe.PaymentIntent;
            console.log(`✅ PaymentIntent was successful for: ${paymentIntent.id}`);

            const paymentMethodId = typeof paymentIntent.payment_method === 'string'
                ? paymentIntent.payment_method
                : undefined;

            // Deposit: mark it paid only when the booking is not cancelled.
            // This is one atomic update, so a cancel that runs at the same time is never missed.
            // The card is saved here so the balance can be charged off-session later.
            const depositPaid = await Booking.findOneAndUpdate(
                { stripePaymentIntentId: paymentIntent.id, status: { $ne: BookingStatus.CANCELLED } },
                {
                    $set: {
                        depositStatus: DepositStatus.PAID,
                        ...(paymentMethodId ? { paymentMethodId } : {})
                    }
                },
                { new: true }
            );

            if (depositPaid) {
                req.io?.to(depositPaid.artist.toString()).emit('deposit_paid', {
                    message: `The deposit for booking #${depositPaid._id} has been paid.`
                });
                break;
            }

            // Balance: mark it paid, pay the artist, and complete the booking if it is still Confirmed.
            const balancePaid = await Booking.findOneAndUpdate(
                { balancePaymentIntentId: paymentIntent.id, status: { $ne: BookingStatus.CANCELLED } },
                { $set: { balanceStatus: BalanceStatus.PAID } },
                { new: true }
            );

            if (balancePaid) {
                await applyArtistPayout(balancePaid);
                if (balancePaid.status === BookingStatus.CONFIRMED) {
                    balancePaid.status = BookingStatus.COMPLETED;
                }
                await balancePaid.save();

                req.io?.to(balancePaid.client.toString()).emit('booking_status_updated', {
                    message: `The balance for booking #${balancePaid._id} is paid.`,
                    booking: balancePaid
                });
                break;
            }

            // No open booking for this payment. It may belong to a booking that was cancelled
            // before the payment arrived; refund the payment instead of marking it paid.
            const booking = await Booking.findOne({
                $or: [
                    { stripePaymentIntentId: paymentIntent.id },
                    { balancePaymentIntentId: paymentIntent.id }
                ]
            });

            if (!booking) {
                console.warn(`Webhook received for unknown paymentIntent: ${paymentIntent.id}`);
                break;
            }

            const isBalance = booking.balancePaymentIntentId === paymentIntent.id;
            await stripe.refunds.create(
                { payment_intent: paymentIntent.id },
                {
                    idempotencyKey: isBalance
                        ? `booking-balance-refund-${String(booking._id)}`
                        : `booking-refund-${String(booking._id)}`
                }
            );
            await Booking.updateOne(
                { _id: booking._id },
                { $set: isBalance ? { balanceStatus: BalanceStatus.REFUNDED } : { depositStatus: DepositStatus.REFUNDED } }
            );
            console.log(`↩️ Refunded payment for cancelled booking: ${String(booking._id)}`);
            break;
        }

        // You can handle other event types here if needed
        // case 'payment_intent.payment_failed':
        //    ...
        //    break;

        default:
            console.log(`Unhandled event type ${event.type}`);
    }

    // Return a 200 response to acknowledge receipt of the event
    res.status(200).json({ received: true });
};
