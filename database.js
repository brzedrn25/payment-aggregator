// src/config/database.js
const { Pool } = require('pg');
const logger = require('../utils/logger');

const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'paycash_db',
    user: process.env.DB_USER || 'paycash_user',
    password: process.env.DB_PASSWORD,
    max: parseInt(process.env.DB_MAX_CONNECTIONS || '20'),
    idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT || '30000'),
    connectionTimeoutMillis: 5000,
    
    // SSL configuration for production
    ssl: process.env.NODE_ENV === 'production' ? {
        rejectUnauthorized: false
    } : false
});

// Test connection
pool.on('connect', () => {
    logger.info('Database connected successfully');
});

pool.on('error', (err) => {
    logger.error('Unexpected database error:', err);
    process.exit(-1);
});

// Helper function for queries with error handling
const query = async (text, params) => {
    const start = Date.now();
    try {
        const res = await pool.query(text, params);
        const duration = Date.now() - start;
        
        logger.debug('Executed query', { 
            query: text, 
            duration, 
            rows: res.rowCount 
        });
        
        return res;
    } catch (error) {
        logger.error('Database query error:', { 
            query: text, 
            error: error.message 
        });
        throw error;
    }
};

// Transaction wrapper
const transaction = async (callback) => {
    const client = await pool.connect();
    
    try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK');
        logger.error('Transaction rolled back:', error);
        throw error;
    } finally {
        client.release();
    }
};

// Helper for building WHERE clauses safely
const buildWhereClause = (filters) => {
    const conditions = [];
    const values = [];
    let paramIndex = 1;

    Object.entries(filters).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
            conditions.push(`${key} = $${paramIndex}`);
            values.push(value);
            paramIndex++;
        }
    });

    return {
        clause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
        values
    };
};

// Pagination helper
const paginate = (page = 1, limit = 10) => {
    const offset = (page - 1) * limit;
    return {
        limit: parseInt(limit),
        offset: parseInt(offset),
        clause: `LIMIT $${1} OFFSET $${2}`
    };
};

// Check database health
const healthCheck = async () => {
    try {
        const result = await query('SELECT NOW()');
        return {
            status: 'healthy',
            timestamp: result.rows[0].now
        };
    } catch (error) {
        return {
            status: 'unhealthy',
            error: error.message
        };
    }
};

module.exports = {
    pool,
    query,
    transaction,
    buildWhereClause,
    paginate,
    healthCheck
};
