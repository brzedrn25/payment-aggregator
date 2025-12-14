// src/config/redis.js
const redis = require('redis');
const logger = require('../utils/logger');

// Create Redis client
const client = redis.createClient({
    socket: {
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT || '6379'),
        reconnectStrategy: (retries) => {
            if (retries > 10) {
                logger.error('Redis max reconnection attempts reached');
                return new Error('Max reconnection attempts reached');
            }
            return Math.min(retries * 100, 3000);
        }
    },
    password: process.env.REDIS_PASSWORD,
    database: parseInt(process.env.REDIS_DB || '0')
});

// Event handlers
client.on('connect', () => {
    logger.info('Redis client connected');
});

client.on('ready', () => {
    logger.info('Redis client ready');
});

client.on('error', (err) => {
    logger.error('Redis client error:', err);
});

client.on('end', () => {
    logger.warn('Redis client disconnected');
});

// Connect to Redis
(async () => {
    try {
        await client.connect();
    } catch (error) {
        logger.error('Failed to connect to Redis:', error);
        process.exit(1);
    }
})();

// Cache helper functions
const cache = {
    /**
     * Get value from cache
     */
    get: async (key) => {
        try {
            const value = await client.get(key);
            return value ? JSON.parse(value) : null;
        } catch (error) {
            logger.error('Redis GET error:', { key, error: error.message });
            return null;
        }
    },

    /**
     * Set value in cache with optional expiration
     */
    set: async (key, value, expirySeconds = 3600) => {
        try {
            const serialized = JSON.stringify(value);
            await client.setEx(key, expirySeconds, serialized);
            return true;
        } catch (error) {
            logger.error('Redis SET error:', { key, error: error.message });
            return false;
        }
    },

    /**
     * Delete key from cache
     */
    del: async (key) => {
        try {
            await client.del(key);
            return true;
        } catch (error) {
            logger.error('Redis DEL error:', { key, error: error.message });
            return false;
        }
    },

    /**
     * Delete keys matching pattern
     */
    delPattern: async (pattern) => {
        try {
            const keys = await client.keys(pattern);
            if (keys.length > 0) {
                await client.del(keys);
            }
            return keys.length;
        } catch (error) {
            logger.error('Redis DEL pattern error:', { pattern, error: error.message });
            return 0;
        }
    },

    /**
     * Check if key exists
     */
    exists: async (key) => {
        try {
            const result = await client.exists(key);
            return result === 1;
        } catch (error) {
            logger.error('Redis EXISTS error:', { key, error: error.message });
            return false;
        }
    },

    /**
     * Increment value
     */
    incr: async (key, amount = 1) => {
        try {
            const result = await client.incrBy(key, amount);
            return result;
        } catch (error) {
            logger.error('Redis INCR error:', { key, error: error.message });
            throw error;
        }
    },

    /**
     * Set expiration on key
     */
    expire: async (key, seconds) => {
        try {
            await client.expire(key, seconds);
            return true;
        } catch (error) {
            logger.error('Redis EXPIRE error:', { key, error: error.message });
            return false;
        }
    },

    /**
     * Get remaining TTL
     */
    ttl: async (key) => {
        try {
            return await client.ttl(key);
        } catch (error) {
            logger.error('Redis TTL error:', { key, error: error.message });
            return -1;
        }
    },

    /**
     * Hash operations
     */
    hset: async (key, field, value) => {
        try {
            await client.hSet(key, field, JSON.stringify(value));
            return true;
        } catch (error) {
            logger.error('Redis HSET error:', { key, field, error: error.message });
            return false;
        }
    },

    hget: async (key, field) => {
        try {
            const value = await client.hGet(key, field);
            return value ? JSON.parse(value) : null;
        } catch (error) {
            logger.error('Redis HGET error:', { key, field, error: error.message });
            return null;
        }
    },

    hgetall: async (key) => {
        try {
            const data = await client.hGetAll(key);
            const parsed = {};
            for (const [field, value] of Object.entries(data)) {
                parsed[field] = JSON.parse(value);
            }
            return parsed;
        } catch (error) {
            logger.error('Redis HGETALL error:', { key, error: error.message });
            return {};
        }
    },

    /**
     * List operations for queues
     */
    lpush: async (key, ...values) => {
        try {
            const serialized = values.map(v => JSON.stringify(v));
            return await client.lPush(key, serialized);
        } catch (error) {
            logger.error('Redis LPUSH error:', { key, error: error.message });
            throw error;
        }
    },

    rpop: async (key) => {
        try {
            const value = await client.rPop(key);
            return value ? JSON.parse(value) : null;
        } catch (error) {
            logger.error('Redis RPOP error:', { key, error: error.message });
            return null;
        }
    },

    llen: async (key) => {
        try {
            return await client.lLen(key);
        } catch (error) {
            logger.error('Redis LLEN error:', { key, error: error.message });
            return 0;
        }
    }
};

// Rate limiting helper
const rateLimit = {
    /**
     * Check and increment rate limit
     * Returns { allowed: boolean, remaining: number, resetAt: number }
     */
    check: async (identifier, maxRequests = 100, windowSeconds = 900) => {
        const key = `ratelimit:${identifier}`;
        
        try {
            const current = await client.incr(key);
            
            if (current === 1) {
                await client.expire(key, windowSeconds);
            }
            
            const ttl = await client.ttl(key);
            const resetAt = Date.now() + (ttl * 1000);
            
            return {
                allowed: current <= maxRequests,
                current,
                remaining: Math.max(0, maxRequests - current),
                resetAt,
                limit: maxRequests
            };
        } catch (error) {
            logger.error('Rate limit check error:', { identifier, error: error.message });
            // Fail open for rate limiting errors
            return {
                allowed: true,
                current: 0,
                remaining: maxRequests,
                resetAt: Date.now() + (windowSeconds * 1000),
                limit: maxRequests
            };
        }
    },

    /**
     * Reset rate limit for identifier
     */
    reset: async (identifier) => {
        const key = `ratelimit:${identifier}`;
        return await cache.del(key);
    }
};

// Session management
const session = {
    /**
     * Create session
     */
    create: async (userId, sessionData, expirySeconds = 86400) => {
        const sessionId = require('crypto').randomBytes(32).toString('hex');
        const key = `session:${sessionId}`;
        
        await cache.set(key, {
            userId,
            ...sessionData,
            createdAt: new Date().toISOString()
        }, expirySeconds);
        
        return sessionId;
    },

    /**
     * Get session
     */
    get: async (sessionId) => {
        const key = `session:${sessionId}`;
        return await cache.get(key);
    },

    /**
     * Update session
     */
    update: async (sessionId, data) => {
        const key = `session:${sessionId}`;
        const existing = await cache.get(key);
        
        if (!existing) {
            return false;
        }
        
        const ttl = await cache.ttl(key);
        await cache.set(key, { ...existing, ...data }, ttl > 0 ? ttl : 86400);
        return true;
    },

    /**
     * Destroy session
     */
    destroy: async (sessionId) => {
        const key = `session:${sessionId}`;
        return await cache.del(key);
    },

    /**
     * Destroy all sessions for user
     */
    destroyAllForUser: async (userId) => {
        const pattern = `session:*`;
        const keys = await client.keys(pattern);
        
        let deleted = 0;
        for (const key of keys) {
            const session = await cache.get(key);
            if (session && session.userId === userId) {
                await cache.del(key);
                deleted++;
            }
        }
        
        return deleted;
    }
};

// Health check
const healthCheck = async () => {
    try {
        await client.ping();
        return {
            status: 'healthy',
            timestamp: new Date().toISOString()
        };
    } catch (error) {
        return {
            status: 'unhealthy',
            error: error.message
        };
    }
};

module.exports = {
    client,
    cache,
    rateLimit,
    session,
    healthCheck
};
