import mongoose, { Schema, Document } from 'mongoose';
export enum BookingStatus {
    PENDING = 'Pending',
    CONFIRMED = 'Confirmed',
    COMPLETED = 'Completed',
    CANCELLED = 'Cancelled',
}

// New enum to track the status of the deposit payment
export enum DepositStatus {
    PENDING = 'Pending',   // Awaiting payment from client
    PAID = 'Paid',         // Deposit has been successfully paid
    REFUNDED = 'Refunded', // Deposit has been refunded
}

// Tracks the remaining 80% of the price, charged when the artist completes the booking.
export enum BalanceStatus {
    PENDING = 'Pending',
    PAID = 'Paid',
    REFUNDED = 'Refunded',
}

// Tracks the transfer of the booking total to the artist's connected Stripe account.
export enum PayoutStatus {
    PENDING = 'Pending',
    PAID = 'Paid',
    FAILED = 'Failed',
}

interface ILocation {
    address: string; city: string; state: string; zipCode: string; lat?: number; lng?: number;
}

export interface IBooking extends Document {
    client: mongoose.Types.ObjectId;
    artist: mongoose.Types.ObjectId;
    service: mongoose.Types.ObjectId;
    location: ILocation;
    bookingTime: Date;
    status: BookingStatus;
    depositAmount: number;
    totalAmount: number;
    notes?: string;
    idempotencyKey?: string; // Client key that makes a booking retry return the same booking
    depositStatus: DepositStatus;
    stripePaymentIntentId?: string; // To store the ID from Stripe
    balanceAmount?: number; // totalAmount - depositAmount
    platformFee?: number; // The platform's share of totalAmount
    balanceStatus: BalanceStatus;
    balancePaymentIntentId?: string;
    paymentMethodId?: string; // Card saved from the deposit payment, used for the balance
    payoutStatus: PayoutStatus;
    payoutTransferId?: string;
    payoutError?: string; // Why the payout is still Pending or Failed
    createdAt: Date;
    updatedAt: Date;
}

const BookingSchema: Schema<IBooking> = new Schema({
    client: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    artist: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    service: { type: Schema.Types.ObjectId, ref: 'Service', required: true },
    location: {
        address: { type: String, required: true, trim: true },
        city: { type: String, required: true, trim: true },
        state: { type: String, required: true, trim: true },
        zipCode: { type: String, required: true, trim: true },
        lat: { type: Number },
        lng: { type: Number },
    },
    bookingTime: { type: Date, required: true },
    status: { type: String, enum: Object.values(BookingStatus), default: BookingStatus.PENDING },
    depositAmount: { type: Number, required: true, min: 0 },
    totalAmount: { type: Number, required: true, min: 0 },
    notes: { type: String, trim: true },
    idempotencyKey: { type: String, trim: true },
    depositStatus: {
        type: String,
        enum: Object.values(DepositStatus),
        default: DepositStatus.PENDING
    },
    stripePaymentIntentId: {
        type: String,
    },
    balanceAmount: { type: Number, min: 0 },
    platformFee: { type: Number, min: 0 },
    balanceStatus: {
        type: String,
        enum: Object.values(BalanceStatus),
        default: BalanceStatus.PENDING
    },
    balancePaymentIntentId: {
        type: String,
    },
    paymentMethodId: {
        type: String,
    },
    payoutStatus: {
        type: String,
        enum: Object.values(PayoutStatus),
        default: PayoutStatus.PENDING
    },
    payoutTransferId: {
        type: String,
    },
    payoutError: {
        type: String,
    }
}, { timestamps: true });

BookingSchema.index({ artist: 1, bookingTime: -1 });
BookingSchema.index({ client: 1, bookingTime: -1 });
// One booking per client and idempotency key. Bookings without a key are not indexed.
BookingSchema.index(
    { client: 1, idempotencyKey: 1 },
    { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

const Booking = mongoose.model<IBooking>('Booking', BookingSchema);
export default Booking;
