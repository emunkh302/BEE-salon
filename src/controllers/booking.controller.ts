import { Request, Response } from 'express';
import Booking, { BalanceStatus, BookingStatus, DepositStatus, IBooking } from '../models/Booking.model';
import Service, { IService } from '../models/Service.model';
import User from '../models/User.model';
import ArtistProfile, { ArtistStatus } from '../models/ArtistProfile.model';
import { applyArtistPayout, balanceFor, chargeBalance, commissionFor, getOrCreateCustomer } from '../services/payment.service';
import { UserRole } from '../config/roles';
import Stripe from 'stripe';
import mongoose from 'mongoose';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

// Statuses an artist can move a booking to, keyed by the current status.
// Completed and Cancelled are final.
const ARTIST_TRANSITIONS: Partial<Record<BookingStatus, BookingStatus[]>> = {
    [BookingStatus.PENDING]: [BookingStatus.CONFIRMED, BookingStatus.CANCELLED],
    [BookingStatus.CONFIRMED]: [BookingStatus.COMPLETED, BookingStatus.CANCELLED],
};

// Statuses a booking can still be cancelled from (by the client or the artist).
const CANCELLABLE_STATUSES: BookingStatus[] = [BookingStatus.PENDING, BookingStatus.CONFIRMED];

// Thrown inside the booking transaction when the artist already has a booking at this time.
class BookingSlotTakenError extends Error {}

// Returns true if the artist has a Pending or Confirmed booking that overlaps the time slot.
// Bookings have no stored end time, so join the service to get its duration.
const hasOverlappingBooking = async (
    artistId: mongoose.Types.ObjectId,
    start: Date,
    durationMinutes: number,
    session?: mongoose.ClientSession
): Promise<boolean> => {
    const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
    const aggregate = Booking.aggregate([
        {
            $match: {
                artist: artistId,
                status: { $in: [BookingStatus.PENDING, BookingStatus.CONFIRMED] },
                bookingTime: { $lt: end },
            },
        },
        {
            $lookup: {
                from: 'services',
                localField: 'service',
                foreignField: '_id',
                as: 'serviceDoc',
            },
        },
        { $unwind: '$serviceDoc' },
        {
            $match: {
                $expr: {
                    $gt: [
                        { $add: ['$bookingTime', { $multiply: ['$serviceDoc.duration', 60000] }] },
                        start,
                    ],
                },
            },
        },
        { $limit: 1 },
    ]);
    if (session) aggregate.session(session);
    const conflicts = await aggregate;
    return conflicts.length > 0;
};

// Returns the booking that a retried request already created, with its deposit client secret.
const respondWithExistingBooking = async (res: Response, booking: IBooking): Promise<void> => {
    const paymentIntent = booking.stripePaymentIntentId
        ? await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId)
        : undefined;
    res.status(200).json({
        message: 'This booking request was already created.',
        booking,
        paymentIntentClientSecret: paymentIntent?.client_secret ?? undefined
    });
};

export const createBooking = async (req: Request, res: Response): Promise<void> => {
    const { artistId, serviceId, location, bookingTime, notes } = req.body;
    const clientId = req.user!._id;

    const headerKey = req.headers['idempotency-key'];
    const idempotencyKey = (Array.isArray(headerKey) ? headerKey[0] : headerKey)?.trim() || undefined;

    // A retry with the same key returns the original booking and does not create a new payment.
    if (idempotencyKey) {
        const existing = await Booking.findOne({ client: clientId, idempotencyKey });
        if (existing) {
            await respondWithExistingBooking(res, existing);
            return;
        }
    }

    if (!artistId || !serviceId || !location || !bookingTime) {
        res.status(400).json({ message: 'Artist, service, location, and booking time are required.' });
        return;
    }

    const bookingDate = new Date(bookingTime);
    if (isNaN(bookingDate.getTime())) {
        res.status(400).json({ message: 'Booking time is not a valid date.' });
        return;
    }
    if (bookingDate.getTime() <= Date.now()) {
        res.status(400).json({ message: 'Booking time must be in the future.' });
        return;
    }

    if (!mongoose.isValidObjectId(artistId)) {
        res.status(400).json({ message: 'Invalid artist ID.' });
        return;
    }

    // The artist must exist and be an active, approved artist
    const artist = await User.findById(artistId);
    if (!artist || artist.role !== UserRole.ARTIST || !artist.isActive) {
        res.status(404).json({ message: 'Artist not found.' });
        return;
    }
    const artistProfile = await ArtistProfile.findOne({ user: artist._id });
    if (!artistProfile || artistProfile.status !== ArtistStatus.APPROVED) {
        res.status(400).json({ message: 'Artist is not approved.' });
        return;
    }

    if (!mongoose.isValidObjectId(serviceId)) {
        res.status(400).json({ message: 'Invalid service ID.' });
        return;
    }

    const service: IService | null = await Service.findById(serviceId);
    if (!service) {
        res.status(404).json({ message: 'Service not found.' });
        return;
    }

    // The service must belong to the artist given in the request
    if (service.artist.toString() !== String(artistId)) {
        res.status(400).json({ message: 'This service does not belong to the given artist.' });
        return;
    }

    // The artist must still be offering this service
    if (!service.isActive) {
        res.status(400).json({ message: 'This service is not active.' });
        return;
    }

    // Fast check before the payment is created. The same check runs again inside the booking transaction.
    if (await hasOverlappingBooking(artist._id as mongoose.Types.ObjectId, bookingDate, service.duration)) {
        res.status(409).json({ message: 'The artist is already booked at that time.' });
        return;
    }

    const totalAmount = service.price;
    const depositAmount = Math.round(totalAmount * 0.20);
    const balanceAmount = totalAmount - depositAmount;
    const platformFee = commissionFor(totalAmount);

    // The customer and the saved card let the app charge the balance later, off-session.
    const customerId = await getOrCreateCustomer(req.user!);

    // Create a PaymentIntent with Stripe
    const paymentIntent = await stripe.paymentIntents.create({
        amount: depositAmount,
        currency: 'usd',
        customer: customerId,
        setup_future_usage: 'off_session',
        automatic_payment_methods: {
            enabled: true,
            allow_redirects: 'never',
        },
        metadata: {
            serviceId: (service._id as mongoose.Types.ObjectId).toString(),
            clientId: (clientId as mongoose.Types.ObjectId).toString(),
            artistId: artistId.toString(),
        },
    });

    // Check the slot and insert the booking in one transaction.
    // Each transaction first updates the artist profile document, so two requests for the same
    // artist write the same document. MongoDB aborts one with a write conflict and retries it;
    // the retried overlap check then sees the new booking.
    const session = await mongoose.startSession();
    let newBooking: IBooking;
    try {
        newBooking = await session.withTransaction(async () => {
            await ArtistProfile.updateOne(
                { _id: artistProfile._id },
                { $inc: { bookingRevision: 1 } },
                { session }
            );

            if (await hasOverlappingBooking(artist._id as mongoose.Types.ObjectId, bookingDate, service.duration, session)) {
                throw new BookingSlotTakenError();
            }

            const created = await Booking.create([{
                client: clientId,
                artist: artistId,
                service: serviceId,
                location,
                bookingTime: bookingDate,
                depositAmount,
                totalAmount,
                balanceAmount,
                platformFee,
                notes,
                idempotencyKey,
                stripePaymentIntentId: paymentIntent.id,
            }], { session });
            return created[0];
        });
    } catch (error: any) {
        if (error instanceof BookingSlotTakenError || error?.code === 11000) {
            // The slot was taken or a simultaneous retry won. Cancel the unused payment.
            await stripe.paymentIntents.cancel(paymentIntent.id).catch(() => undefined);

            // A retry with the same key must return the booking that won, even if the slot is now taken.
            if (idempotencyKey) {
                const existing = await Booking.findOne({ client: clientId, idempotencyKey });
                if (existing) {
                    await respondWithExistingBooking(res, existing);
                    return;
                }
            }
            if (error instanceof BookingSlotTakenError) {
                res.status(409).json({ message: 'The artist is already booked at that time.' });
                return;
            }
        }
        throw error;
    } finally {
        await session.endSession();
    }

    req.io?.to(artistId.toString()).emit('new_booking_request', {
        message: `You have a new booking request from ${req.user!.firstName}`,
        booking: newBooking
    });

    res.status(201).json({
        message: 'Booking request created. Please complete the deposit payment.',
        booking: newBooking,
        paymentIntentClientSecret: paymentIntent.client_secret
    });
};


// @desc    Get the bookings of the logged-in client or artist
// @route   GET /api/bookings/my-bookings
// @access  Private (Client or Artist)
export const getMyBookings = async (req: Request, res: Response): Promise<void> => {
    const user = req.user!;
    const filter = user.role === UserRole.ARTIST
        ? { artist: user._id }
        : { client: user._id };

    const bookings = await Booking.find(filter)
        .populate('service', 'name category price duration isActive')
        .populate('client', 'firstName lastName profileImage')
        .populate('artist', 'firstName lastName profileImage')
        .sort({ bookingTime: -1 });

    res.status(200).json({
        count: bookings.length,
        data: bookings
    });
};

// @desc    Update the status of a booking (artist only)
// @route   PUT /api/bookings/:id/status
// @access  Private/Artist
// Allowed transitions: Pending -> Confirmed | Cancelled, Confirmed -> Completed | Cancelled
export const updateBookingStatus = async (req: Request, res: Response): Promise<void> => {
    const { status } = req.body;
    const bookingId = req.params.id;

    if (!mongoose.isValidObjectId(bookingId)) {
        res.status(400).json({ message: 'Invalid booking ID.' });
        return;
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
        res.status(404).json({ message: 'Booking not found.' });
        return;
    }

    // Only the artist of this booking can change its status
    if (booking.artist.toString() !== String(req.user!._id)) {
        res.status(403).json({ message: 'You are not authorized to update this booking.' });
        return;
    }

    // The new status must be an allowed next step from the current status
    const nextStatuses = ARTIST_TRANSITIONS[booking.status] || [];
    if (!status || !nextStatuses.includes(status)) {
        res.status(400).json({ message: `Cannot change booking status from '${booking.status}' to '${status}'.` });
        return;
    }

    // Confirm or complete is allowed only after the deposit is paid
    if (
        (status === BookingStatus.CONFIRMED || status === BookingStatus.COMPLETED) &&
        booking.depositStatus !== DepositStatus.PAID
    ) {
        res.status(400).json({ message: 'The deposit must be paid before the booking can be confirmed or completed.' });
        return;
    }

    // Completing the booking charges the remaining balance with the card saved at the deposit.
    if (status === BookingStatus.COMPLETED && booking.balanceStatus !== BalanceStatus.PAID) {
        const balance = balanceFor(booking);
        if (balance > 0) {
            const charge = await chargeBalance(booking, balance);
            if (charge.status === 'failed') {
                res.status(402).json({ message: charge.message || 'The balance payment failed.' });
                return;
            }
            if (charge.status === 'requires_action') {
                booking.balancePaymentIntentId = charge.paymentIntentId;
                await booking.save();
                res.status(402).json({
                    message: 'The balance payment needs the client to finish it.',
                    paymentIntentClientSecret: charge.clientSecret
                });
                return;
            }
            booking.balanceStatus = BalanceStatus.PAID;
            booking.balancePaymentIntentId = charge.paymentIntentId;
        } else {
            booking.balanceStatus = BalanceStatus.PAID;
        }
    }

    // The artist is paid the booking total once the balance is in.
    if (status === BookingStatus.COMPLETED) {
        await applyArtistPayout(booking);
    }

    booking.status = status;
    await booking.save();

    req.io?.to(booking.client.toString()).emit('booking_status_updated', {
        message: `Your booking #${String(booking._id)} is now '${status}'.`,
        booking
    });

    res.status(200).json({
        message: `Booking status updated to '${status}'.`,
        data: booking
    });
};

// @desc    Cancel a booking (client or artist of the booking)
// @route   PUT /api/bookings/:id/cancel
// @access  Private (Client or Artist)
export const cancelBooking = async (req: Request, res: Response): Promise<void> => {
    const bookingId = req.params.id;
    const userId = String(req.user!._id);

    if (!mongoose.isValidObjectId(bookingId)) {
        res.status(400).json({ message: 'Invalid booking ID.' });
        return;
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
        res.status(404).json({ message: 'Booking not found.' });
        return;
    }

    // Only the client or the artist of this booking can cancel it
    const isClient = booking.client.toString() === userId;
    const isArtist = booking.artist.toString() === userId;
    if (!isClient && !isArtist) {
        res.status(403).json({ message: 'You are not authorized to cancel this booking.' });
        return;
    }

    if (!CANCELLABLE_STATUSES.includes(booking.status)) {
        res.status(400).json({ message: `A booking with status '${booking.status}' cannot be cancelled.` });
        return;
    }

    // Cancel an unpaid booking with one atomic update. It does not match if the deposit was
    // paid at the same moment, or if another request cancelled the booking first.
    let cancelled = await Booking.findOneAndUpdate(
        {
            _id: booking._id,
            status: { $in: CANCELLABLE_STATUSES },
            depositStatus: { $ne: DepositStatus.PAID },
            balanceStatus: { $ne: BalanceStatus.PAID }
        },
        { $set: { status: BookingStatus.CANCELLED } },
        { new: true }
    );

    if (!cancelled) {
        // The deposit is paid (or the booking just changed). Refund it first;
        // if the refund fails, the booking stays as it is.
        const current = await Booking.findById(booking._id);
        if (!current || !CANCELLABLE_STATUSES.includes(current.status)) {
            res.status(400).json({ message: 'This booking was already cancelled or completed.' });
            return;
        }
        // A booking paid in full may already be paid out to the artist, so it cannot be cancelled.
        if (current.balanceStatus === BalanceStatus.PAID) {
            res.status(400).json({ message: 'This booking is paid in full and cannot be cancelled.' });
            return;
        }
        if (!current.stripePaymentIntentId) {
            res.status(400).json({ message: 'This booking has no payment to refund.' });
            return;
        }
        try {
            // The idempotency key makes a retry return the same refund instead of paying twice.
            await stripe.refunds.create(
                { payment_intent: current.stripePaymentIntentId },
                { idempotencyKey: `booking-refund-${String(current._id)}` }
            );
        } catch (error) {
            console.error('Stripe refund failed:', error);
            res.status(502).json({ message: 'Could not refund the deposit. The booking was not cancelled.' });
            return;
        }

        cancelled = await Booking.findOneAndUpdate(
            { _id: current._id, status: { $in: CANCELLABLE_STATUSES } },
            { $set: { status: BookingStatus.CANCELLED, depositStatus: DepositStatus.REFUNDED } },
            { new: true }
        );
        if (!cancelled) {
            res.status(409).json({ message: 'The booking changed while it was being cancelled. Please check it and try again.' });
            return;
        }
    }

    const otherPartyId = isClient ? cancelled.artist.toString() : cancelled.client.toString();
    req.io?.to(otherPartyId).emit('booking_cancelled', {
        message: `Booking #${String(cancelled._id)} has been cancelled.`,
        booking: cancelled
    });

    res.status(200).json({
        message: 'Booking cancelled successfully.',
        data: cancelled
    });
};

// @desc    Create or reuse a PaymentIntent for the remaining balance (client only)
// @route   POST /api/bookings/:id/pay-balance
// @access  Private/Client
export const payBalance = async (req: Request, res: Response): Promise<void> => {
    const bookingId = req.params.id;

    if (!mongoose.isValidObjectId(bookingId)) {
        res.status(400).json({ message: 'Invalid booking ID.' });
        return;
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
        res.status(404).json({ message: 'Booking not found.' });
        return;
    }
    if (booking.client.toString() !== String(req.user!._id)) {
        res.status(403).json({ message: 'You are not authorized to pay this booking.' });
        return;
    }
    if (booking.depositStatus !== DepositStatus.PAID) {
        res.status(400).json({ message: 'The deposit must be paid first.' });
        return;
    }
    if (booking.balanceStatus === BalanceStatus.PAID) {
        res.status(400).json({ message: 'The balance is already paid.' });
        return;
    }
    if (booking.status !== BookingStatus.CONFIRMED) {
        res.status(400).json({ message: 'The booking must be confirmed before the balance is paid.' });
        return;
    }

    const balance = balanceFor(booking);
    if (balance <= 0) {
        booking.balanceStatus = BalanceStatus.PAID;
        await booking.save();
        res.status(200).json({ message: 'No balance is due for this booking.', data: booking });
        return;
    }

    // Reuse an open balance PaymentIntent so a retry does not create a second one.
    if (booking.balancePaymentIntentId) {
        const existing = await stripe.paymentIntents.retrieve(booking.balancePaymentIntentId);
        if (existing.status === 'succeeded') {
            booking.balanceStatus = BalanceStatus.PAID;
            await applyArtistPayout(booking);
            booking.status = BookingStatus.COMPLETED;
            await booking.save();
            res.status(200).json({ message: 'The balance is already paid.', data: booking });
            return;
        }
        if (['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(existing.status)) {
            res.status(200).json({
                message: 'Finish the balance payment.',
                paymentIntentClientSecret: existing.client_secret
            });
            return;
        }
    }

    const paymentIntent = await stripe.paymentIntents.create({
        amount: balance,
        currency: 'usd',
        automatic_payment_methods: {
            enabled: true,
            allow_redirects: 'never',
        },
        metadata: {
            bookingId: String(booking._id),
            kind: 'balance',
        },
    });

    booking.balancePaymentIntentId = paymentIntent.id;
    await booking.save();

    res.status(200).json({
        message: 'Pay the balance to complete the booking.',
        paymentIntentClientSecret: paymentIntent.client_secret
    });
};
