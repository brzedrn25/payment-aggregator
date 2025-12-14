// src/controllers/transactionController.js
const { query, transaction } = require('../config/database');
const { logger, logTransaction } = require('../utils/logger');
const midtransService = require('../services/payments/midtransService');
const cashbackService = require('../services/cashbackService');
const { nanoid } = require('nanoid');
const moment = require('moment-timezone');

class TransactionController {
    /**
     * Create new transaction
     */
    async createTransaction(req, res) {
        try {
            const {
                amount,
                payment_method,
                description = '',
                customer_name,
                customer_email,
                customer_phone,
                metadata = {}
            } = req.body;

            const userId = req.user.id;

            // Generate unique transaction number
            const transactionNumber = `TRX${moment().format('YYYYMMDD')}${nanoid(10).toUpperCase()}`;

            // Get payment gateway details
            const gatewayResult = await query(`
                SELECT * FROM payment_gateways
                WHERE code = $1 AND is_active = TRUE
            `, [payment_method]);

            if (gatewayResult.rows.length === 0) {
                return res.status(400).json({
                    success: false,
                    error: 'Payment method not available'
                });
            }

            const gateway = gatewayResult.rows[0];

            // Validate amount limits
            if (amount < parseFloat(gateway.min_amount)) {
                return res.status(400).json({
                    success: false,
                    error: `Minimum amount for ${gateway.display_name} is Rp ${gateway.min_amount}`
                });
            }

            if (amount > parseFloat(gateway.max_amount)) {
                return res.status(400).json({
                    success: false,
                    error: `Maximum amount for ${gateway.display_name} is Rp ${gateway.max_amount}`
                });
            }

            // Calculate fees
            const feePercentage = parseFloat(gateway.fee_percentage || 0);
            const feeFixed = parseFloat(gateway.fee_fixed || 0);
            const feeAmount = (amount * feePercentage) + feeFixed;
            const totalAmount = amount + feeAmount;

            // Calculate potential cashback
            const cashbackResult = await cashbackService.calculateCashback({
                amount: parseFloat(amount),
                userId,
                gatewayCode: payment_method,
                merchantId: null
            });

            // Set transaction expiry
            const expiryMinutes = parseInt(process.env.TRANSACTION_EXPIRY_MINUTES || '60');
            const expiredAt = moment().add(expiryMinutes, 'minutes').toDate();

            // Create transaction in database
            const txResult = await transaction(async (client) => {
                const result = await client.query(`
                    INSERT INTO transactions (
                        transaction_number,
                        user_id,
                        gateway_id,
                        amount,
                        fee_amount,
                        cashback_amount,
                        total_amount,
                        status,
                        payment_method,
                        description,
                        customer_name,
                        customer_email,
                        customer_phone,
                        metadata,
                        expired_at,
                        ip_address,
                        user_agent
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
                    RETURNING *
                `, [
                    transactionNumber,
                    userId,
                    gateway.id,
                    amount,
                    feeAmount,
                    cashbackResult.cashbackAmount,
                    totalAmount,
                    'pending',
                    payment_method,
                    description,
                    customer_name || req.user.full_name,
                    customer_email || req.user.email,
                    customer_phone || req.user.phone,
                    JSON.stringify(metadata),
                    expiredAt,
                    req.ip,
                    req.get('user-agent')
                ]);

                return result.rows[0];
            });

            // Create payment with gateway
            let paymentDetails = {};
            
            // Determine payment type from gateway code
            const gatewayCode = gateway.code;
            let paymentType = null;
            let bank = null;

            if (gatewayCode.includes('gopay')) {
                paymentType = 'gopay';
            } else if (gatewayCode.includes('shopeepay')) {
                paymentType = 'shopeepay';
            } else if (gatewayCode.includes('ovo')) {
                paymentType = 'ovo';
            } else if (gatewayCode.includes('dana')) {
                paymentType = 'dana';
            } else if (gatewayCode.includes('qris')) {
                paymentType = 'qris';
            } else if (gatewayCode.includes('_va') || gatewayCode.includes('virtual_account')) {
                paymentType = 'bank_transfer';
                bank = gatewayCode.replace('midtrans_', '').replace('_va', '');
            }

            const customerDetails = {
                first_name: (customer_name || req.user.full_name || '').split(' ')[0],
                last_name: (customer_name || req.user.full_name || '').split(' ').slice(1).join(' '),
                email: customer_email || req.user.email,
                phone: customer_phone || req.user.phone
            };

            if (paymentType === 'bank_transfer') {
                // Direct charge for VA
                paymentDetails = await midtransService.createDirectCharge({
                    orderId: transactionNumber,
                    amount: totalAmount,
                    paymentType,
                    bank,
                    customerDetails,
                    itemDetails: [{
                        id: txResult.id,
                        name: description || 'Payment',
                        price: totalAmount,
                        quantity: 1
                    }]
                });
            } else if (paymentType) {
                // Direct charge for e-wallet/qris
                paymentDetails = await midtransService.createDirectCharge({
                    orderId: transactionNumber,
                    amount: totalAmount,
                    paymentType,
                    customerDetails,
                    itemDetails: [{
                        id: txResult.id,
                        name: description || 'Payment',
                        price: totalAmount,
                        quantity: 1
                    }]
                });
            } else {
                // Snap payment (multiple payment options)
                paymentDetails = await midtransService.createTransaction({
                    orderId: transactionNumber,
                    amount: totalAmount,
                    customerDetails,
                    itemDetails: [{
                        id: txResult.id,
                        name: description || 'Payment',
                        price: totalAmount,
                        quantity: 1
                    }]
                });
            }

            if (!paymentDetails.success) {
                // Update transaction status to failed
                await query(`
                    UPDATE transactions
                    SET status = 'failed',
                        payment_details = $1,
                        updated_at = NOW()
                    WHERE id = $2
                `, [JSON.stringify(paymentDetails), txResult.id]);

                return res.status(400).json({
                    success: false,
                    error: 'Failed to create payment',
                    details: paymentDetails.error
                });
            }

            // Update transaction with gateway details
            await query(`
                UPDATE transactions
                SET 
                    gateway_transaction_id = $1,
                    payment_details = $2,
                    status = 'processing',
                    updated_at = NOW()
                WHERE id = $3
            `, [
                paymentDetails.transaction_id || paymentDetails.token,
                JSON.stringify(paymentDetails),
                txResult.id
            ]);

            logTransaction('transaction_created', {
                transactionId: txResult.id,
                transactionNumber,
                userId,
                amount,
                totalAmount,
                paymentMethod: payment_method,
                gatewayTransactionId: paymentDetails.transaction_id
            });

            // Return response
            res.status(201).json({
                success: true,
                data: {
                    transaction_id: txResult.id,
                    transaction_number: transactionNumber,
                    amount,
                    fee_amount: feeAmount,
                    cashback_amount: cashbackResult.cashbackAmount,
                    total_amount: totalAmount,
                    status: 'processing',
                    expired_at: expiredAt,
                    payment: {
                        method: payment_method,
                        gateway: gateway.display_name,
                        token: paymentDetails.token,
                        redirect_url: paymentDetails.redirect_url,
                        deeplink_redirect: paymentDetails.deeplink_redirect,
                        va_numbers: paymentDetails.va_numbers,
                        qr_string: paymentDetails.qr_string,
                        actions: paymentDetails.actions
                    }
                }
            });

        } catch (error) {
            logger.error('Create transaction error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to create transaction'
            });
        }
    }

    /**
     * Get transaction details
     */
    async getTransactionDetails(req, res) {
        try {
            const { transactionId } = req.params;
            const userId = req.user.id;

            const result = await query(`
                SELECT 
                    t.*,
                    pg.code as gateway_code,
                    pg.display_name as gateway_name,
                    ct.amount as cashback_credited,
                    ct.status as cashback_status,
                    ct.expires_at as cashback_expires_at
                FROM transactions t
                LEFT JOIN payment_gateways pg ON pg.id = t.gateway_id
                LEFT JOIN cashback_transactions ct ON ct.transaction_id = t.id
                WHERE t.id = $1 AND (t.user_id = $2 OR $3 = ANY(ARRAY['admin', 'super_admin']))
            `, [transactionId, userId, req.user.role]);

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Transaction not found'
                });
            }

            res.json({
                success: true,
                data: result.rows[0]
            });

        } catch (error) {
            logger.error('Get transaction details error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get transaction details'
            });
        }
    }

    /**
     * Get user transactions with pagination
     */
    async getUserTransactions(req, res) {
        try {
            const userId = req.user.id;
            const {
                page = 1,
                limit = 20,
                status,
                start_date,
                end_date
            } = req.query;

            const offset = (page - 1) * limit;

            // Build WHERE clause
            let whereClause = 'WHERE t.user_id = $1';
            let params = [userId];
            let paramIndex = 2;

            if (status) {
                whereClause += ` AND t.status = $${paramIndex}`;
                params.push(status);
                paramIndex++;
            }

            if (start_date) {
                whereClause += ` AND t.created_at >= $${paramIndex}`;
                params.push(start_date);
                paramIndex++;
            }

            if (end_date) {
                whereClause += ` AND t.created_at <= $${paramIndex}`;
                params.push(end_date);
                paramIndex++;
            }

            // Get transactions
            const result = await query(`
                SELECT 
                    t.id,
                    t.transaction_number,
                    t.amount,
                    t.fee_amount,
                    t.cashback_amount,
                    t.total_amount,
                    t.status,
                    t.payment_method,
                    t.description,
                    t.created_at,
                    t.paid_at,
                    pg.display_name as gateway_name,
                    ct.status as cashback_status
                FROM transactions t
                LEFT JOIN payment_gateways pg ON pg.id = t.gateway_id
                LEFT JOIN cashback_transactions ct ON ct.transaction_id = t.id
                ${whereClause}
                ORDER BY t.created_at DESC
                LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
            `, [...params, limit, offset]);

            // Get total count
            const countResult = await query(`
                SELECT COUNT(*) as total
                FROM transactions t
                ${whereClause}
            `, params);

            const total = parseInt(countResult.rows[0].total);

            res.json({
                success: true,
                data: result.rows,
                pagination: {
                    page: parseInt(page),
                    limit: parseInt(limit),
                    total,
                    totalPages: Math.ceil(total / limit)
                }
            });

        } catch (error) {
            logger.error('Get user transactions error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get transactions'
            });
        }
    }

    /**
     * Check transaction status
     */
    async checkTransactionStatus(req, res) {
        try {
            const { transactionId } = req.params;

            const result = await query(`
                SELECT transaction_number, status, gateway_transaction_id
                FROM transactions
                WHERE id = $1 AND user_id = $2
            `, [transactionId, req.user.id]);

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Transaction not found'
                });
            }

            const tx = result.rows[0];

            // Get status from payment gateway
            if (tx.gateway_transaction_id && tx.status === 'processing') {
                const gatewayStatus = await midtransService.getTransactionStatus(
                    tx.transaction_number
                );

                if (gatewayStatus.success) {
                    res.json({
                        success: true,
                        data: {
                            transaction_id: transactionId,
                            status: gatewayStatus.transaction_status,
                            gateway_status: gatewayStatus
                        }
                    });
                    return;
                }
            }

            res.json({
                success: true,
                data: {
                    transaction_id: transactionId,
                    status: tx.status
                }
            });

        } catch (error) {
            logger.error('Check transaction status error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to check transaction status'
            });
        }
    }

    /**
     * Cancel transaction
     */
    async cancelTransaction(req, res) {
        try {
            const { transactionId } = req.params;
            const { reason } = req.body;

            const result = await query(`
                SELECT * FROM transactions
                WHERE id = $1 AND user_id = $2
            `, [transactionId, req.user.id]);

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Transaction not found'
                });
            }

            const tx = result.rows[0];

            if (tx.status !== 'pending' && tx.status !== 'processing') {
                return res.status(400).json({
                    success: false,
                    error: 'Transaction cannot be cancelled'
                });
            }

            // Cancel at gateway
            if (tx.gateway_transaction_id) {
                await midtransService.cancelTransaction(tx.transaction_number);
            }

            // Update database
            await query(`
                UPDATE transactions
                SET status = 'cancelled',
                    metadata = jsonb_set(
                        COALESCE(metadata, '{}'::jsonb),
                        '{cancel_reason}',
                        $1::jsonb
                    ),
                    updated_at = NOW()
                WHERE id = $2
            `, [JSON.stringify(reason || 'Cancelled by user'), transactionId]);

            logTransaction('transaction_cancelled', {
                transactionId,
                userId: req.user.id,
                reason
            });

            res.json({
                success: true,
                message: 'Transaction cancelled successfully'
            });

        } catch (error) {
            logger.error('Cancel transaction error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to cancel transaction'
            });
        }
    }

    /**
     * Request refund
     */
    async requestRefund(req, res) {
        try {
            const { transactionId } = req.params;
            const { reason, description, amount } = req.body;

            const result = await query(`
                SELECT * FROM transactions
                WHERE id = $1 AND user_id = $2
            `, [transactionId, req.user.id]);

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Transaction not found'
                });
            }

            const tx = result.rows[0];

            if (tx.status !== 'success') {
                return res.status(400).json({
                    success: false,
                    error: 'Only successful transactions can be refunded'
                });
            }

            // Check if already refunded
            const existingRefund = await query(`
                SELECT id FROM refunds
                WHERE transaction_id = $1
            `, [transactionId]);

            if (existingRefund.rows.length > 0) {
                return res.status(400).json({
                    success: false,
                    error: 'Refund request already exists'
                });
            }

            const refundAmount = amount || parseFloat(tx.total_amount);

            // Create refund request
            const refundResult = await query(`
                INSERT INTO refunds (
                    transaction_id,
                    amount,
                    reason,
                    description,
                    requested_by
                ) VALUES ($1, $2, $3, $4, $5)
                RETURNING *
            `, [transactionId, refundAmount, reason, description, req.user.id]);

            logTransaction('refund_requested', {
                transactionId,
                refundId: refundResult.rows[0].id,
                amount: refundAmount,
                reason
            });

            res.status(201).json({
                success: true,
                message: 'Refund request submitted',
                data: refundResult.rows[0]
            });

        } catch (error) {
            logger.error('Request refund error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to request refund'
            });
        }
    }

    /**
     * Get payment methods
     */
    async getPaymentMethods(req, res) {
        try {
            const result = await query(`
                SELECT 
                    code,
                    display_name as name,
                    type,
                    logo_url,
                    min_amount,
                    max_amount,
                    fee_percentage,
                    fee_fixed
                FROM payment_gateways
                WHERE is_active = TRUE
                ORDER BY priority DESC, display_name ASC
            `);

            res.json({
                success: true,
                data: result.rows
            });

        } catch (error) {
            logger.error('Get payment methods error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get payment methods'
            });
        }
    }

    /**
     * Get transaction receipt
     */
    async getTransactionReceipt(req, res) {
        try {
            const { transactionId } = req.params;

            const result = await query(`
                SELECT 
                    t.*,
                    pg.display_name as gateway_name,
                    u.full_name as user_name,
                    u.email as user_email
                FROM transactions t
                LEFT JOIN payment_gateways pg ON pg.id = t.gateway_id
                LEFT JOIN users u ON u.id = t.user_id
                WHERE t.id = $1 AND (t.user_id = $2 OR $3 = ANY(ARRAY['admin', 'super_admin']))
                    AND t.status = 'success'
            `, [transactionId, req.user.id, req.user.role]);

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Transaction not found or not completed'
                });
            }

            res.json({
                success: true,
                data: result.rows[0]
            });

        } catch (error) {
            logger.error('Get transaction receipt error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get receipt'
            });
        }
    }

    /**
     * Download receipt PDF (placeholder - requires PDF generation library)
     */
    async downloadReceipt(req, res) {
        try {
            // TODO: Implement PDF generation
            res.status(501).json({
                success: false,
                error: 'PDF generation not yet implemented'
            });
        } catch (error) {
            logger.error('Download receipt error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to download receipt'
            });
        }
    }

    /**
     * Get transaction statistics
     */
    async getTransactionStats(req, res) {
        try {
            const userId = req.user.id;
            const { period = 'month', start_date, end_date } = req.query;

            let startDate, endDate;

            if (period === 'custom') {
                startDate = start_date;
                endDate = end_date;
            } else {
                endDate = moment().endOf('day').toISOString();
                
                switch (period) {
                    case 'today':
                        startDate = moment().startOf('day').toISOString();
                        break;
                    case 'week':
                        startDate = moment().subtract(7, 'days').startOf('day').toISOString();
                        break;
                    case 'month':
                        startDate = moment().subtract(30, 'days').startOf('day').toISOString();
                        break;
                    case 'year':
                        startDate = moment().subtract(365, 'days').startOf('day').toISOString();
                        break;
                    default:
                        startDate = moment().subtract(30, 'days').startOf('day').toISOString();
                }
            }

            const result = await query(`
                SELECT 
                    COUNT(*) as total_transactions,
                    COUNT(CASE WHEN status = 'success' THEN 1 END) as success_count,
                    COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending_count,
                    COUNT(CASE WHEN status = 'failed' THEN 1 END) as failed_count,
                    COALESCE(SUM(CASE WHEN status = 'success' THEN total_amount ELSE 0 END), 0) as total_amount,
                    COALESCE(SUM(CASE WHEN status = 'success' THEN cashback_amount ELSE 0 END), 0) as total_cashback
                FROM transactions
                WHERE user_id = $1
                    AND created_at >= $2
                    AND created_at <= $3
            `, [userId, startDate, endDate]);

            res.json({
                success: true,
                data: {
                    period: {
                        start: startDate,
                        end: endDate
                    },
                    stats: result.rows[0]
                }
            });

        } catch (error) {
            logger.error('Get transaction stats error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get transaction statistics'
            });
        }
    }
}

module.exports = new TransactionController();
