import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import ArtistProfile, { ArtistStatus } from '../models/ArtistProfile.model';
import User from '../models/User.model';
import Booking, { BalanceStatus, PayoutStatus } from '../models/Booking.model';
import { applyArtistPayout } from '../services/payment.service';

// @desc    Get all artist profiles with a 'pending' status
// @route   GET /api/admin/artists/pending
// @access  Private/Admin
export const getPendingArtists = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        // Find all artist profiles with status 'pending'
        // We use .populate() to fetch the associated user's details (name, email, etc.)
        const pendingArtists = await ArtistProfile.find({ status: ArtistStatus.PENDING })
            .populate({
                path: 'user',
                model: User,
                select: 'firstName lastName email phoneNumber' // Select which user fields to return
            });

        res.status(200).json({
            count: pendingArtists.length,
            data: pendingArtists
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Approve or reject an artist's application
// @route   PUT /api/admin/artists/:id/status
// @access  Private/Admin
export const updateArtistStatus = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const { status } = req.body; // Expecting { "status": "approved" } or { "status": "rejected" }
        const artistProfileId = req.params.id;

        // Validate the incoming status
        if (!status || ![ArtistStatus.APPROVED, ArtistStatus.REJECTED].includes(status)) {
            res.status(400).json({ message: "Invalid status provided. Must be 'approved' or 'rejected'." });
            return;
        }

        // Find the artist profile by its own _id and update it
        const updatedArtistProfile = await ArtistProfile.findByIdAndUpdate(
            artistProfileId,
            { status: status },
            { new: true, runValidators: true } // Return the updated document
        );

        if (!updatedArtistProfile) {
            res.status(404).json({ message: `Artist profile with ID ${artistProfileId} not found.` });
            return;
        }

        res.status(200).json({
            message: `Artist status successfully updated to '${status}'.`,
            data: updatedArtistProfile
        });

    } catch (error) {
        next(error);
    }
};

// @desc    Send the payout for a completed booking to the artist
// @route   POST /api/admin/bookings/:id/payout
// @access  Private/Admin
export const payBookingPayout = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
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
        if (booking.balanceStatus !== BalanceStatus.PAID) {
            res.status(400).json({ message: 'The balance is not paid yet.' });
            return;
        }
        if (booking.payoutStatus === PayoutStatus.PAID) {
            res.status(400).json({ message: 'This booking is already paid out.' });
            return;
        }

        await applyArtistPayout(booking);
        await booking.save();

        // The artist has not finished onboarding. This is a client-side setup problem, not a Stripe failure.
        if (booking.payoutStatus === PayoutStatus.PENDING) {
            res.status(400).json({
                message: booking.payoutError || 'The artist payout account is not ready.',
                data: booking
            });
            return;
        }
        if (booking.payoutStatus === PayoutStatus.FAILED) {
            res.status(502).json({
                message: booking.payoutError || 'The artist payout failed. Check the connected account and try again.',
                data: booking
            });
            return;
        }

        res.status(200).json({ message: 'Artist payout sent.', data: booking });
    } catch (error) {
        next(error);
    }
};

// @desc    List completed bookings whose payout is still pending or failed
// @route   GET /api/admin/payouts/pending
// @access  Private/Admin
export const getPendingPayouts = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const bookings = await Booking.find({
            balanceStatus: BalanceStatus.PAID,
            payoutStatus: { $in: [PayoutStatus.PENDING, PayoutStatus.FAILED] }
        })
            .populate('artist', 'firstName lastName email')
            .populate('client', 'firstName lastName email')
            .populate('service', 'name price')
            .sort({ bookingTime: -1 });

        res.status(200).json({ count: bookings.length, data: bookings });
    } catch (error) {
        next(error);
    }
};
