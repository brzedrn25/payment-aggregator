// src/utils/security.js
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const CryptoJS = require('crypto-js');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const { logger, logSecurity } = require('./logger');

// Encryption/Decryption using AES
const encryption = {
    /**
     * Encrypt sensitive data
     */
    encrypt: (data) => {
        try {
            const encrypted = CryptoJS.AES.encrypt(
                JSON.stringify(data),
                process.env.ENCRYPTION_KEY
            ).toString();
            return encrypted;
        } catch (error) {
            logger.error('Encryption error:', error);
            throw new Error('Failed to encrypt data');
        }
    },

    /**
     * Decrypt sensitive data
     */
    decrypt: (encryptedData) => {
        try {
            const bytes = CryptoJS.AES.decrypt(
                encryptedData,
                process.env.ENCRYPTION_KEY
            );
            const decrypted = bytes.toString(CryptoJS.enc.Utf8);
            return JSON.parse(decrypted);
        } catch (error) {
            logger.error('Decryption error:', error);
            throw new Error('Failed to decrypt data');
        }
    },

    /**
     * Hash data using SHA256
     */
    hash: (data) => {
        return crypto.createHash('sha256').update(data).digest('hex');
    },

    /**
     * Generate random token
     */
    generateToken: (length = 32) => {
        return crypto.randomBytes(length).toString('hex');
    },

    /**
     * Generate API key
     */
    generateApiKey: () => {
        return 'pk_' + crypto.randomBytes(32).toString('hex');
    },

    /**
     * Generate API secret
     */
    generateApiSecret: () => {
        return 'sk_' + crypto.randomBytes(48).toString('hex');
    },
};

// Password hashing
const password = {
    /**
     * Hash password using bcrypt
     */
    hash: async (plainPassword) => {
        const rounds = parseInt(process.env.BCRYPT_ROUNDS || '12');
        return await bcrypt.hash(plainPassword, rounds);
    },

    /**
     * Compare password with hash
     */
    compare: async (plainPassword, hashedPassword) => {
        return await bcrypt.compare(plainPassword, hashedPassword);
    },

    /**
     * Validate password strength
     */
    validate: (password) => {
        const minLength = 8;
        const hasUpperCase = /[A-Z]/.test(password);
        const hasLowerCase = /[a-z]/.test(password);
        const hasNumbers = /\d/.test(password);
        const hasSpecialChar = /[!@#$%^&*(),.?":{}|<>]/.test(password);

        const errors = [];

        if (password.length < minLength) {
            errors.push(`Password must be at least ${minLength} characters long`);
        }
        if (!hasUpperCase) {
            errors.push('Password must contain at least one uppercase letter');
        }
        if (!hasLowerCase) {
            errors.push('Password must contain at least one lowercase letter');
        }
        if (!hasNumbers) {
            errors.push('Password must contain at least one number');
        }
        if (!hasSpecialChar) {
            errors.push('Password must contain at least one special character');
        }

        return {
            isValid: errors.length === 0,
            errors,
            strength: this.calculateStrength(password)
        };
    },

    /**
     * Calculate password strength
     */
    calculateStrength: (password) => {
        let strength = 0;
        
        if (password.length >= 8) strength++;
        if (password.length >= 12) strength++;
        if (/[a-z]/.test(password)) strength++;
        if (/[A-Z]/.test(password)) strength++;
        if (/\d/.test(password)) strength++;
        if (/[^a-zA-Z\d]/.test(password)) strength++;

        if (strength <= 2) return 'weak';
        if (strength <= 4) return 'medium';
        return 'strong';
    },

    /**
     * Generate random password
     */
    generate: (length = 16) => {
        const charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
        let password = '';
        
        for (let i = 0; i < length; i++) {
            password += charset.charAt(Math.floor(Math.random() * charset.length));
        }
        
        return password;
    }
};

// JWT token management
const token = {
    /**
     * Generate access token
     */
    generateAccessToken: (payload) => {
        return jwt.sign(
            payload,
            process.env.JWT_SECRET,
            {
                expiresIn: process.env.JWT_EXPIRES_IN || '24h',
                issuer: process.env.APP_NAME || 'PayCash',
            }
        );
    },

    /**
     * Generate refresh token
     */
    generateRefreshToken: (payload) => {
        return jwt.sign(
            payload,
            process.env.JWT_SECRET,
            {
                expiresIn: process.env.REFRESH_TOKEN_EXPIRES_IN || '7d',
                issuer: process.env.APP_NAME || 'PayCash',
            }
        );
    },

    /**
     * Verify token
     */
    verify: (token) => {
        try {
            return jwt.verify(token, process.env.JWT_SECRET);
        } catch (error) {
            if (error.name === 'TokenExpiredError') {
                throw new Error('Token expired');
            } else if (error.name === 'JsonWebTokenError') {
                throw new Error('Invalid token');
            }
            throw error;
        }
    },

    /**
     * Decode token without verification
     */
    decode: (token) => {
        return jwt.decode(token);
    },

    /**
     * Get token from request header
     */
    getTokenFromHeader: (req) => {
        const authHeader = req.headers.authorization;
        
        if (!authHeader) {
            return null;
        }

        const parts = authHeader.split(' ');
        
        if (parts.length !== 2 || parts[0] !== 'Bearer') {
            return null;
        }

        return parts[1];
    }
};

// Two-Factor Authentication
const twoFactor = {
    /**
     * Generate 2FA secret
     */
    generateSecret: (email) => {
        return speakeasy.generateSecret({
            name: `${process.env.APP_NAME} (${email})`,
            length: 32,
        });
    },

    /**
     * Generate QR code for 2FA setup
     */
    generateQRCode: async (otpauthUrl) => {
        try {
            return await QRCode.toDataURL(otpauthUrl);
        } catch (error) {
            logger.error('QR code generation error:', error);
            throw new Error('Failed to generate QR code');
        }
    },

    /**
     * Verify 2FA token
     */
    verifyToken: (secret, token) => {
        return speakeasy.totp.verify({
            secret,
            encoding: 'base32',
            token,
            window: 2, // Allow 2 time steps before/after
        });
    },

    /**
     * Generate backup codes
     */
    generateBackupCodes: (count = 10) => {
        const codes = [];
        for (let i = 0; i < count; i++) {
            codes.push(crypto.randomBytes(4).toString('hex').toUpperCase());
        }
        return codes;
    }
};

// API signature verification
const signature = {
    /**
     * Generate signature for API request
     */
    generate: (payload, secret) => {
        const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
        return crypto
            .createHmac('sha256', secret)
            .update(data)
            .digest('hex');
    },

    /**
     * Verify signature
     */
    verify: (payload, signature, secret) => {
        const expectedSignature = this.generate(payload, secret);
        return crypto.timingSafeEqual(
            Buffer.from(signature),
            Buffer.from(expectedSignature)
        );
    },

    /**
     * Verify webhook signature (for payment gateways)
     */
    verifyWebhook: (payload, receivedSignature, secret) => {
        try {
            return this.verify(payload, receivedSignature, secret);
        } catch (error) {
            logger.error('Webhook signature verification error:', error);
            logSecurity('webhook_signature_failed', {
                error: error.message,
                receivedSignature
            });
            return false;
        }
    }
};

// Input sanitization
const sanitize = {
    /**
     * Sanitize string input
     */
    string: (input) => {
        if (typeof input !== 'string') {
            return '';
        }
        // Remove HTML tags and trim
        return input.replace(/<[^>]*>/g, '').trim();
    },

    /**
     * Sanitize email
     */
    email: (email) => {
        if (typeof email !== 'string') {
            return '';
        }
        return email.toLowerCase().trim();
    },

    /**
     * Sanitize phone number
     */
    phone: (phone) => {
        if (typeof phone !== 'string') {
            return '';
        }
        // Remove all non-numeric characters
        let cleaned = phone.replace(/\D/g, '');
        
        // If starts with 0, replace with 62 (Indonesia)
        if (cleaned.startsWith('0')) {
            cleaned = '62' + cleaned.substring(1);
        }
        
        // If doesn't start with 62, add it
        if (!cleaned.startsWith('62')) {
            cleaned = '62' + cleaned;
        }
        
        return cleaned;
    },

    /**
     * Validate and sanitize URL
     */
    url: (url) => {
        try {
            const parsed = new URL(url);
            return parsed.href;
        } catch {
            return null;
        }
    }
};

// Security headers
const headers = {
    /**
     * Get security headers for responses
     */
    getSecurityHeaders: () => {
        return {
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'X-XSS-Protection': '1; mode=block',
            'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
            'Content-Security-Policy': "default-src 'self'",
            'Referrer-Policy': 'strict-origin-when-cross-origin',
        };
    }
};

// Rate limiting helper
const rateLimit = {
    /**
     * Check if request should be rate limited
     */
    check: async (identifier, maxRequests, windowMs) => {
        const redis = require('../config/redis');
        return await redis.rateLimit.check(
            identifier,
            maxRequests,
            Math.floor(windowMs / 1000)
        );
    }
};

module.exports = {
    encryption,
    password,
    token,
    twoFactor,
    signature,
    sanitize,
    headers,
    rateLimit,
};
