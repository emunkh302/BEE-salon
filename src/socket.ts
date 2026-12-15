import { Server, Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import User from './models/User.model';

const initializeSocket = (io: Server) => {
    // Only logged-in users can connect.
    // The client sends the JWT in the handshake: io(url, { auth: { token: jwt } })
    io.use(async (socket, next) => {
        const rawToken = socket.handshake.auth?.token;
        const token = typeof rawToken === 'string' ? rawToken.replace(/^Bearer /, '') : undefined;

        if (!token) {
            next(new Error('Not authorized, no token.'));
            return;
        }
        try {
            const secret = process.env.JWT_SECRET;
            if (!secret) throw new Error('JWT secret is not defined.');
            const decoded = jwt.verify(token, secret) as { id: string };

            const user = await User.findById(decoded.id).select('_id isActive');
            if (!user) {
                next(new Error('Not authorized, user not found.'));
                return;
            }
            if (!user.isActive) {
                next(new Error('User account is deactivated.'));
                return;
            }

            socket.data.userId = String(user._id);
            next();
        } catch (error) {
            console.error('Socket authentication failed:', error);
            next(new Error('Not authorized, token failed.'));
        }
    });

    // This function will run every time a new client connects
    io.on('connection', (socket: Socket) => {
        console.log(`🔌 New client connected: ${socket.id}`);

        // A user can only join their own room. The room ID comes from the logged-in user.
        socket.on('joinRoom', () => {
            const userId: string = socket.data.userId;
            socket.join(userId);
            console.log(`User ${socket.id} joined room: ${userId}`);
        });

        // Handle client disconnection
        socket.on('disconnect', () => {
            console.log(`Client disconnected: ${socket.id}`);
        });
    });
};

export default initializeSocket;
