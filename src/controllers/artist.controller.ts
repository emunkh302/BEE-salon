import { Request, Response, NextFunction } from 'express';
import ArtistProfile, { ArtistStatus } from '../models/ArtistProfile.model';
import { createAccountLink, createConnectAccount, retrieveConnectAccount } from '../services/payment.service';
import mongoose from 'mongoose';

// @desc    Get all approved artists, with optional filtering
// @route   GET /api/artists
// @access  Public
export const listArtists = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const { category } = req.query; // e.g., ?category=Nail

        // --- Aggregation Pipeline ---
        // This pipeline will find approved artists and enrich their profiles with
        // user details, their services, and an average rating.

        const pipeline: mongoose.PipelineStage[] = [
            // Stage 1: Find only approved artist profiles
            {
                $match: { status: ArtistStatus.APPROVED }
            },
            // Stage 2: Join with the 'users' collection to get the artist's name, email, etc.
            {
                $lookup: {
                    from: 'users',
                    localField: 'user',
                    foreignField: '_id',
                    as: 'userDetails'
                }
            },
            // Stage 3: Deconstruct the userDetails array
            {
                $unwind: '$userDetails'
            },
            // Stage 4: Join with the 'services' collection to get all services by this artist
            {
                $lookup: {
                    from: 'services',
                    localField: 'user', // Match on the user's ID
                    foreignField: 'artist',
                    as: 'services'
                }
            },
            // Stage 5: (Optional but powerful) Join with 'reviews' to calculate average rating
            {
                $lookup: {
                    from: 'reviews',
                    localField: 'user',
                    foreignField: 'artist',
                    as: 'reviews'
                }
            },
            // Stage 6: Reshape the output document
            {
                $project: {
                    _id: '$userDetails._id', // Use the user's ID as the main ID
                    firstName: '$userDetails.firstName',
                    lastName: '$userDetails.lastName',
                    profileImage: '$userDetails.profileImage',
                    bio: '$bio',
                    experienceYears: '$experienceYears',
                    services: '$services', // Include the full list of services
                    averageRating: { $avg: '$reviews.rating' }, // Calculate the average rating
                    reviewCount: { $size: '$reviews' } // Count the number of reviews
                }
            }
        ];

        // --- Optional Filtering Stage ---
        // If a category is provided in the query string, add another match stage
        if (category && typeof category === 'string') {
            pipeline.push({
                $match: {
                    'services.category': category
                }
            });
        }
        
        const artists = await ArtistProfile.aggregate(pipeline);

        res.status(200).json({
            count: artists.length,
            data: artists
        });

    } catch (error) {
        next(error);
    }
};

// @desc    Start Stripe Connect onboarding for the logged-in artist
// @route   POST /api/artists/connect/onboard
// @access  Private/Artist
export const startConnectOnboarding = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const profile = await ArtistProfile.findOne({ user: req.user!._id });
        if (!profile) {
            res.status(404).json({ message: 'Artist profile not found.' });
            return;
        }
        if (profile.status !== ArtistStatus.APPROVED) {
            res.status(400).json({ message: 'Your artist profile must be approved before you can connect a payout account.' });
            return;
        }

        const returnUrl = process.env.STRIPE_CONNECT_RETURN_URL;
        const refreshUrl = process.env.STRIPE_CONNECT_REFRESH_URL;
        if (!returnUrl || !refreshUrl) {
            res.status(500).json({ message: 'Stripe Connect return URLs are not configured on the server.' });
            return;
        }

        // Create the account once. Later calls reuse it and only make a new link.
        if (!profile.stripeAccountId) {
            profile.stripeAccountId = await createConnectAccount(req.user!, String(profile._id));
            await profile.save();
        }

        const url = await createAccountLink(profile.stripeAccountId, refreshUrl, returnUrl);
        res.status(200).json({
            message: 'Open this link to connect your payout account.',
            url
        });
    } catch (error) {
        next(error);
    }
};

// @desc    Get the Stripe Connect status of the logged-in artist
// @route   GET /api/artists/connect/status
// @access  Private/Artist
export const getConnectStatus = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const profile = await ArtistProfile.findOne({ user: req.user!._id });
        if (!profile) {
            res.status(404).json({ message: 'Artist profile not found.' });
            return;
        }

        if (!profile.stripeAccountId) {
            res.status(200).json({
                connected: false,
                payoutsEnabled: false,
                chargesEnabled: false,
                detailsSubmitted: false,
                requirements: []
            });
            return;
        }

        // Read the live account so the artist sees the current Stripe state.
        const account = await retrieveConnectAccount(profile.stripeAccountId);

        res.status(200).json({
            connected: true,
            payoutsEnabled: account.payouts_enabled ?? false,
            chargesEnabled: account.charges_enabled ?? false,
            detailsSubmitted: account.details_submitted ?? false,
            requirements: account.requirements?.currently_due ?? []
        });
    } catch (error) {
        next(error);
    }
};
