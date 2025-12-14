// src/services/cashbackService.js
const { query, transaction } = require('../config/database');
const { logger, logTransaction } = require('../utils/logger');
const moment = require('moment-timezone');

class CashbackService {
    /**
     * Calculate cashback for a transaction
     */
    async calculateCashback(transactionData) {
        const { amount, userId, gatewayCode, merchantId } = transactionData;

        try {
            // Get all active cashback programs that apply
            const programs = await this.getApplicablePrograms({
                amount,
                userId,
                gatewayCode,
                merchantId
            });

            if (programs.length === 0) {
                return {
                    cashbackAmount: 0,
                    programs: []
                };
            }

            // Sort by priority (highest first)
            programs.sort((a, b) => b.priority - a.priority);

            // Take the best program (highest priority)
            const bestProgram = programs[0];
            
            // Calculate cashback based on program type
            let cashbackAmount = 0;
            let calculationDetails = {};

            switch (bestProgram.type) {
                case 'percentage':
                    cashbackAmount = this.calculatePercentageCashback(
                        amount,
                        bestProgram
                    );
                    calculationDetails = {
                        type: 'percentage',
                        percentage: bestProgram.cashback_percentage,
                        maxCashback: bestProgram.max_cashback
                    };
                    break;

                case 'fixed':
                    cashbackAmount = parseFloat(bestProgram.cashback_fixed);
                    calculationDetails = {
                        type: 'fixed',
                        fixedAmount: bestProgram.cashback_fixed
                    };
                    break;

                case 'tiered':
                    const tierResult = await this.calculateTieredCashback(
                        amount,
                        bestProgram.id
                    );
                    cashbackAmount = tierResult.cashbackAmount;
                    calculationDetails = {
                        type: 'tiered',
                        ...tierResult.details
                    };
                    break;

                default:
                    logger.warn(`Unknown cashback type: ${bestProgram.type}`);
                    return {
                        cashbackAmount: 0,
                        programs: []
                    };
            }

            return {
                cashbackAmount: Math.round(cashbackAmount * 100) / 100, // Round to 2 decimal
                program: bestProgram,
                calculationDetails
            };

        } catch (error) {
            logger.error('Cashback calculation error:', error);
            return {
                cashbackAmount: 0,
                programs: [],
                error: error.message
            };
        }
    }

    /**
     * Get applicable cashback programs
     */
    async getApplicablePrograms({ amount, userId, gatewayCode, merchantId }) {
        const now = new Date();

        const result = await query(`
            SELECT 
                cp.*,
                COUNT(ct.id) as user_usage_count
            FROM cashback_programs cp
            LEFT JOIN cashback_transactions ct 
                ON ct.program_id = cp.id 
                AND ct.user_id = $1
                AND ct.status = 'credited'
            WHERE 
                cp.is_active = TRUE
                AND cp.start_date <= $2
                AND cp.end_date >= $2
                AND (cp.min_transaction IS NULL OR cp.min_transaction <= $3)
                AND (cp.max_transaction IS NULL OR cp.max_transaction >= $3)
                AND (
                    cp.applicable_gateways IS NULL 
                    OR cp.applicable_gateways @> $4::jsonb
                )
                AND (
                    cp.applicable_merchants IS NULL 
                    OR cp.applicable_merchants @> $5::jsonb
                )
                AND (
                    cp.max_usage_total IS NULL 
                    OR cp.current_usage_count < cp.max_usage_total
                )
            GROUP BY cp.id
            HAVING (
                cp.max_usage_per_user IS NULL 
                OR COUNT(ct.id) < cp.max_usage_per_user
            )
            ORDER BY cp.priority DESC, cp.created_at DESC
        `, [
            userId,
            now,
            amount,
            JSON.stringify([gatewayCode]),
            JSON.stringify([merchantId])
        ]);

        return result.rows;
    }

    /**
     * Calculate percentage-based cashback
     */
    calculatePercentageCashback(amount, program) {
        let cashback = amount * parseFloat(program.cashback_percentage);
        
        // Apply max cashback limit if exists
        if (program.max_cashback) {
            cashback = Math.min(cashback, parseFloat(program.max_cashback));
        }

        return cashback;
    }

    /**
     * Calculate tiered cashback
     */
    async calculateTieredCashback(amount, programId) {
        const result = await query(`
            SELECT *
            FROM cashback_tiers
            WHERE program_id = $1
                AND min_amount <= $2
                AND (max_amount IS NULL OR max_amount >= $2)
            ORDER BY tier_order ASC
            LIMIT 1
        `, [programId, amount]);

        if (result.rows.length === 0) {
            return {
                cashbackAmount: 0,
                details: { error: 'No applicable tier found' }
            };
        }

        const tier = result.rows[0];
        let cashback = 0;

        if (tier.cashback_percentage) {
            cashback = amount * parseFloat(tier.cashback_percentage);
        } else if (tier.cashback_fixed) {
            cashback = parseFloat(tier.cashback_fixed);
        }

        return {
            cashbackAmount: cashback,
            details: {
                tier: tier.tier_order,
                minAmount: tier.min_amount,
                maxAmount: tier.max_amount,
                cashbackPercentage: tier.cashback_percentage,
                cashbackFixed: tier.cashback_fixed
            }
        };
    }

    /**
     * Credit cashback to user
     */
    async creditCashback(transactionId, userId, programId, amount, calculationDetails) {
        return await transaction(async (client) => {
            // Calculate expiry date
            const expiryDays = parseInt(process.env.CASHBACK_EXPIRY_DAYS || '90');
            const expiresAt = moment().add(expiryDays, 'days').toDate();

            // Create cashback transaction
            const cashbackResult = await client.query(`
                INSERT INTO cashback_transactions (
                    transaction_id,
                    user_id,
                    program_id,
                    amount,
                    status,
                    calculation_details,
                    expires_at,
                    credited_at
                ) VALUES ($1, $2, $3, $4, 'credited', $5, $6, NOW())
                RETURNING *
            `, [
                transactionId,
                userId,
                programId,
                amount,
                JSON.stringify(calculationDetails),
                expiresAt
            ]);

            // Update user cashback balance
            await client.query(`
                UPDATE users
                SET 
                    cashback_balance = cashback_balance + $1,
                    total_cashback_earned = total_cashback_earned + $1,
                    updated_at = NOW()
                WHERE id = $2
            `, [amount, userId]);

            // Create wallet transaction
            await client.query(`
                INSERT INTO wallet_transactions (
                    user_id,
                    transaction_id,
                    type,
                    category,
                    amount,
                    balance_before,
                    balance_after,
                    description
                ) VALUES (
                    $1,
                    $2,
                    'credit',
                    'cashback',
                    $3,
                    (SELECT cashback_balance - $3 FROM users WHERE id = $1),
                    (SELECT cashback_balance FROM users WHERE id = $1),
                    'Cashback from transaction'
                )
            `, [userId, transactionId, amount]);

            // Increment program usage count
            await client.query(`
                UPDATE cashback_programs
                SET current_usage_count = current_usage_count + 1
                WHERE id = $1
            `, [programId]);

            // Log transaction
            logTransaction('cashback_credited', {
                transactionId,
                userId,
                programId,
                amount,
                expiresAt
            });

            return cashbackResult.rows[0];
        });
    }

    /**
     * Process pending cashback (called after transaction success)
     */
    async processPendingCashback(transactionId) {
        try {
            // Get transaction details
            const txResult = await query(`
                SELECT 
                    t.*,
                    pg.code as gateway_code
                FROM transactions t
                LEFT JOIN payment_gateways pg ON pg.id = t.gateway_id
                WHERE t.id = $1
            `, [transactionId]);

            if (txResult.rows.length === 0) {
                throw new Error('Transaction not found');
            }

            const tx = txResult.rows[0];

            // Check if cashback already processed
            const existingCashback = await query(`
                SELECT id FROM cashback_transactions
                WHERE transaction_id = $1
            `, [transactionId]);

            if (existingCashback.rows.length > 0) {
                logger.warn(`Cashback already processed for transaction ${transactionId}`);
                return null;
            }

            // Calculate cashback
            const cashbackResult = await this.calculateCashback({
                amount: parseFloat(tx.amount),
                userId: tx.user_id,
                gatewayCode: tx.gateway_code,
                merchantId: tx.merchant_id
            });

            if (cashbackResult.cashbackAmount > 0) {
                // Credit cashback
                return await this.creditCashback(
                    transactionId,
                    tx.user_id,
                    cashbackResult.program.id,
                    cashbackResult.cashbackAmount,
                    cashbackResult.calculationDetails
                );
            }

            return null;

        } catch (error) {
            logger.error('Process pending cashback error:', error);
            throw error;
        }
    }

    /**
     * Get user cashback history
     */
    async getUserCashbackHistory(userId, { page = 1, limit = 20 }) {
        const offset = (page - 1) * limit;

        const result = await query(`
            SELECT 
                ct.*,
                t.transaction_number,
                t.amount as transaction_amount,
                cp.name as program_name,
                cp.code as program_code
            FROM cashback_transactions ct
            LEFT JOIN transactions t ON t.id = ct.transaction_id
            LEFT JOIN cashback_programs cp ON cp.id = ct.program_id
            WHERE ct.user_id = $1
            ORDER BY ct.created_at DESC
            LIMIT $2 OFFSET $3
        `, [userId, limit, offset]);

        const countResult = await query(`
            SELECT COUNT(*) as total
            FROM cashback_transactions
            WHERE user_id = $1
        `, [userId]);

        return {
            data: result.rows,
            pagination: {
                page,
                limit,
                total: parseInt(countResult.rows[0].total),
                totalPages: Math.ceil(countResult.rows[0].total / limit)
            }
        };
    }

    /**
     * Expire old cashback
     */
    async expireOldCashback() {
        const now = new Date();

        return await transaction(async (client) => {
            // Find expired cashback
            const expiredResult = await client.query(`
                SELECT ct.*, u.cashback_balance
                FROM cashback_transactions ct
                JOIN users u ON u.id = ct.user_id
                WHERE ct.status = 'credited'
                    AND ct.expires_at < $1
            `, [now]);

            const expired = expiredResult.rows;

            for (const cashback of expired) {
                // Update status to expired
                await client.query(`
                    UPDATE cashback_transactions
                    SET status = 'expired', updated_at = NOW()
                    WHERE id = $1
                `, [cashback.id]);

                // Deduct from user balance
                await client.query(`
                    UPDATE users
                    SET cashback_balance = cashback_balance - $1
                    WHERE id = $2
                `, [cashback.amount, cashback.user_id]);

                // Create wallet transaction
                await client.query(`
                    INSERT INTO wallet_transactions (
                        user_id,
                        type,
                        category,
                        amount,
                        balance_before,
                        balance_after,
                        description
                    ) VALUES ($1, 'debit', 'cashback', $2, $3, $3 - $2, 'Cashback expired')
                `, [cashback.user_id, cashback.amount, cashback.cashback_balance]);

                logger.info(`Expired cashback ${cashback.id} for user ${cashback.user_id}`);
            }

            return {
                expiredCount: expired.length,
                totalAmount: expired.reduce((sum, cb) => sum + parseFloat(cb.amount), 0)
            };
        });
    }
}

module.exports = new CashbackService();
