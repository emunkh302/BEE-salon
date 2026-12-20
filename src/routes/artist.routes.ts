// src/routes/artist.routes.ts
import { Router } from 'express';
import { getConnectStatus, listArtists, startConnectOnboarding } from '../controllers/artist.controller';
import { protect, authorize } from '../middleware/auth.middleware';
import { UserRole } from '../config/roles';

const router = Router();

// A simple async handler wrapper
const asyncHandler = (fn: (req: any, res: any, next: any) => Promise<any>) => 
    (req: any, res: any, next: any) => {
        Promise.resolve(fn(req, res, next)).catch(next);
};

// --- Define Public Artist Routes ---

// Route to get a list of all approved artists.
// Can be filtered with a query param, e.g., /api/artists?category=Nail
router.get('/', asyncHandler(listArtists));

// Stripe Connect onboarding for the logged-in artist.
// POST /api/artists/connect/onboard returns a Stripe URL to open.
router.post('/connect/onboard', protect, authorize(UserRole.ARTIST), asyncHandler(startConnectOnboarding));

// GET /api/artists/connect/status returns the current payout account state.
router.get('/connect/status', protect, authorize(UserRole.ARTIST), asyncHandler(getConnectStatus));


export default router;
