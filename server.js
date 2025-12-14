// src/server.js
require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const mongoSanitize = require('express-mongo-sanitize');
const { logger, httpLogger } = require('./utils/logger');
const { headers } = require('./utils/security');

// Import configurations
const { healthCheck: dbHealthCheck } = require('./config/database');
const { healthCheck: redisHealthCheck } = require('./config/redis');

// Create Express app
const app = express();
const PORT = process.env.PORT || 3000;

// ==========================================
// SECURITY MIDDLEWARE
// ==========================================

// Helmet - Security headers
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://app.midtrans.com", "https://app.sandbox.midtrans.com"],
            imgSrc: ["'self'", "data:", "https:"],
            connectSrc: ["'self'", "https://api.midtrans.com", "https://api.sandbox.midtrans.com"],
            frameSrc: ["'self'", "https://app.midtrans.com", "https://app.sandbox.midtrans.com"]
        }
    },
    crossOriginEmbedderPolicy: false
}));

// CORS
const corsOptions = {
    origin: (origin, callback) => {
        const allowedOrigins = [
            process.env.FRONTEND_URL,
            'http://localhost:5173',
            'http://localhost:3000'
        ];
        
        // Allow requests with no origin (mobile apps, Postman, etc.)
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true,
    optionsSuccessStatus: 200
};
app.use(cors(corsOptions));

// ==========================================
// GENERAL MIDDLEWARE
// ==========================================

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Compression
app.use(compression());

// Sanitize data
app.use(mongoSanitize());

// HTTP request logging
app.use(httpLogger);

// Trust proxy (for Nginx)
app.set('trust proxy', 1);

// ==========================================
// HEALTH CHECK
// ==========================================

app.get('/api/health', async (req, res) => {
    try {
        const [dbHealth, redisHealth] = await Promise.all([
            dbHealthCheck(),
            redisHealthCheck()
        ]);

        const isHealthy = dbHealth.status === 'healthy' && redisHealth.status === 'healthy';

        res.status(isHealthy ? 200 : 503).json({
            status: isHealthy ? 'healthy' : 'unhealthy',
            timestamp: new Date().toISOString(),
            services: {
                database: dbHealth,
                redis: redisHealth
            },
            uptime: process.uptime(),
            memory: process.memoryUsage()
        });
    } catch (error) {
        logger.error('Health check error:', error);
        res.status(503).json({
            status: 'unhealthy',
            error: error.message
        });
    }
});

// ==========================================
// API ROUTES
// ==========================================

// Import routes
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const transactionRoutes = require('./routes/transactionRoutes');
const cashbackRoutes = require('./routes/cashbackRoutes');
const merchantRoutes = require('./routes/merchantRoutes');
const walletRoutes = require('./routes/walletRoutes');
const webhookRoutes = require('./routes/webhookRoutes');
const adminRoutes = require('./routes/adminRoutes');

// Mount routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/cashback', cashbackRoutes);
app.use('/api/merchants', merchantRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/admin', adminRoutes);

// ==========================================
// ROOT ROUTE
// ==========================================

app.get('/', (req, res) => {
    res.json({
        name: process.env.APP_NAME || 'PayCash',
        version: '1.0.0',
        status: 'running',
        environment: process.env.NODE_ENV,
        timestamp: new Date().toISOString()
    });
});

// ==========================================
// 404 HANDLER
// ==========================================

app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Route not found',
        path: req.path,
        method: req.method
    });
});

// ==========================================
// ERROR HANDLER
// ==========================================

app.use((err, req, res, next) => {
    logger.error('Unhandled error:', {
        error: err.message,
        stack: err.stack,
        path: req.path,
        method: req.method
    });

    // Handle specific error types
    if (err.name === 'ValidationError') {
        return res.status(400).json({
            success: false,
            error: 'Validation error',
            details: err.message
        });
    }

    if (err.name === 'UnauthorizedError') {
        return res.status(401).json({
            success: false,
            error: 'Unauthorized',
            message: err.message
        });
    }

    // Default error response
    const statusCode = err.statusCode || 500;
    const message = process.env.NODE_ENV === 'production' 
        ? 'Internal server error' 
        : err.message;

    res.status(statusCode).json({
        success: false,
        error: message,
        ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
    });
});

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

const gracefulShutdown = async (signal) => {
    logger.info(`${signal} received, starting graceful shutdown`);
    
    server.close(async () => {
        logger.info('HTTP server closed');
        
        try {
            // Close database connections
            const { pool } = require('./config/database');
            await pool.end();
            logger.info('Database connections closed');
            
            // Close Redis connection
            const { client } = require('./config/redis');
            await client.quit();
            logger.info('Redis connection closed');
            
            logger.info('Graceful shutdown completed');
            process.exit(0);
        } catch (error) {
            logger.error('Error during shutdown:', error);
            process.exit(1);
        }
    });

    // Force shutdown after 30 seconds
    setTimeout(() => {
        logger.error('Forced shutdown after timeout');
        process.exit(1);
    }, 30000);
};

// Handle shutdown signals
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception:', error);
    gracefulShutdown('uncaughtException');
});

process.on('unhandledRejection', (reason, promise) => {
    logger.error('Unhandled Rejection:', { reason, promise });
});

// ==========================================
// START SERVER
// ==========================================

const server = app.listen(PORT, () => {
    logger.info(`
    ╔═══════════════════════════════════════════════════════╗
    ║                                                       ║
    ║   ${process.env.APP_NAME || 'PayCash'} API Server                        ║
    ║                                                       ║
    ║   Environment: ${process.env.NODE_ENV?.toUpperCase() || 'DEVELOPMENT'}                             ║
    ║   Port: ${PORT}                                         ║
    ║   URL: http://localhost:${PORT}                        ║
    ║                                                       ║
    ║   Status: READY ✓                                    ║
    ║                                                       ║
    ╚═══════════════════════════════════════════════════════╝
    `);
});

module.exports = app;
