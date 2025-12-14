// src/middleware/authMiddleware.js
const { token } = require('../utils/security');
const { query } = require('../config/database');
const { logger, logSecurity } = require('../utils/logger');
const { cache } = require('../config/redis');

/**
 * Authenticate JWT token
 */
const authenticate = async (req, res, next) => {
    try {
        // Get token from header
        const authToken = token.getTokenFromHeader(req);

        if (!authToken) {
            return res.status(401).json({
                success: false,
                error: 'No token provided'
            });
        }

        // Verify token
        let decoded;
        try {
            decoded = token.verify(authToken);
        } catch (error) {
            logSecurity('invalid_token_attempt', {
                ip: req.ip,
                userAgent: req.get('user-agent'),
                error: error.message
            });

            return res.status(401).json({
                success: false,
                error: error.message
            });
        }

        // Check if token is blacklisted (logged out)
        const isBlacklisted = await cache.get(`blacklist:${authToken}`);
        if (isBlacklisted) {
            return res.status(401).json({
                success: false,
                error: 'Token has been revoked'
            });
        }

        // Get user from database
        const result = await query(`
            SELECT 
                id, email, phone, full_name, role, status,
                email_verified, phone_verified, two_factor_enabled,
                balance, cashback_balance, kyc_status
            FROM users
            WHERE id = $1
        `, [decoded.userId]);

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                error: 'User not found'
            });
        }

        const user = result.rows[0];

        // Check if user is active
        if (user.status !== 'active') {
            logSecurity('inactive_user_access_attempt', {
                userId: user.id,
                status: user.status,
                ip: req.ip
            });

            return res.status(403).json({
                success: false,
                error: 'Account is not active',
                status: user.status
            });
        }

        // Attach user to request
        req.user = user;
        req.token = authToken;

        next();

    } catch (error) {
        logger.error('Authentication error:', error);
        return res.status(500).json({
            success: false,
            error: 'Authentication failed'
        });
    }
};

/**
 * Check if user has required role
 */
const authorize = (...allowedRoles) => {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }

        if (!allowedRoles.includes(req.user.role)) {
            logSecurity('unauthorized_access_attempt', {
                userId: req.user.id,
                userRole: req.user.role,
                requiredRoles: allowedRoles,
                path: req.path,
                ip: req.ip
            });

            return res.status(403).json({
                success: false,
                error: 'Insufficient permissions',
                required: allowedRoles,
                current: req.user.role
            });
        }

        next();
    };
};

/**
 * Verify email before allowing access
 */
const requireEmailVerification = (req, res, next) => {
    if (!req.user) {
        return res.status(401).json({
            success: false,
            error: 'Not authenticated'
        });
    }

    if (!req.user.email_verified) {
        return res.status(403).json({
            success: false,
            error: 'Email verification required',
            code: 'EMAIL_NOT_VERIFIED'
        });
    }

    next();
};

/**
 * Require KYC verification
 */
const requireKYC = (req, res, next) => {
    if (!req.user) {
        return res.status(401).json({
            success: false,
            error: 'Not authenticated'
        });
    }

    if (req.user.kyc_status !== 'verified') {
        return res.status(403).json({
            success: false,
            error: 'KYC verification required',
            code: 'KYC_NOT_VERIFIED',
            current_status: req.user.kyc_status
        });
    }

    next();
};

/**
 * Optional authentication (doesn't fail if no token)
 */
const optionalAuth = async (req, res, next) => {
    try {
        const authToken = token.getTokenFromHeader(req);

        if (!authToken) {
            return next();
        }

        const decoded = token.verify(authToken);

        const result = await query(`
            SELECT 
                id, email, phone, full_name, role, status,
                email_verified, phone_verified,
                balance, cashback_balance
            FROM users
            WHERE id = $1 AND status = 'active'
        `, [decoded.userId]);

        if (result.rows.length > 0) {
            req.user = result.rows[0];
            req.token = authToken;
        }

        next();

    } catch (error) {
        // Silently fail for optional auth
        next();
    }
};

/**
 * Check if user owns the resource
 */
const checkOwnership = (resourceUserIdField = 'user_id') => {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }

        // Admins bypass ownership check
        if (req.user.role === 'admin' || req.user.role === 'super_admin') {
            return next();
        }

        const resourceUserId = req.params.userId || req.body[resourceUserIdField] || req.query[resourceUserIdField];

        if (resourceUserId && resourceUserId !== req.user.id) {
            logSecurity('unauthorized_resource_access', {
                userId: req.user.id,
                attemptedResourceUserId: resourceUserId,
                path: req.path,
                ip: req.ip
            });

            return res.status(403).json({
                success: false,
                error: 'Access denied to this resource'
            });
        }

        next();
    };
};

/**
 * Rate limiting per user
 */
const userRateLimit = (maxRequests = 100, windowSeconds = 900) => {
    return async (req, res, next) => {
        if (!req.user) {
            return next();
        }

        const { rateLimit } = require('../config/redis');
        const identifier = `user:${req.user.id}`;

        try {
            const result = await rateLimit.check(identifier, maxRequests, windowSeconds);

            // Add rate limit info to response headers
            res.set({
                'X-RateLimit-Limit': result.limit,
                'X-RateLimit-Remaining': result.remaining,
                'X-RateLimit-Reset': new Date(result.resetAt).toISOString()
            });

            if (!result.allowed) {
                logSecurity('rate_limit_exceeded', {
                    userId: req.user.id,
                    ip: req.ip,
                    path: req.path
                });

                return res.status(429).json({
                    success: false,
                    error: 'Too many requests',
                    retryAfter: result.resetAt
                });
            }

            next();

        } catch (error) {
            logger.error('User rate limit error:', error);
            // Fail open - allow request if rate limiting fails
            next();
        }
    };
};

module.exports = {
    authenticate,
    authorize,
    requireEmailVerification,
    requireKYC,
    optionalAuth,
    checkOwnership,
    userRateLimit
};
