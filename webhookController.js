// src/controllers/webhookController.js
const { query, transaction } = require('../config/database');
const { logger, logTransaction } = require('../utils/logger');
const midtransService = require('../services/payments/midtransService');
const cashbackService = require('../services/cashbackService');

class WebhookController {
    /**
     * Handle Midtrans webhook notification
     */
    async handleMidtransWebhook(req, res) {
        try {
            const notification = req.body;

            logger.info('Midtrans webhook received:', {
                order_id: notification.order_id,
                transaction_status: notification.transaction_status
            });

            // Log webhook to database
            await query(`
                INSERT INTO webhook_logs (
                    event_type,
                    payload,
                    signature,
                    ip_address
                ) VALUES ($1, $2, $3, $4)
            `, [
                'midtrans_notification',
                JSON.stringify(notification),
                notification.signature_key,
                req.ip
            ]);

            // Process notification
            const result = await midtransService.processNotification(notification);

            if (!result.success) {
                logger.error('Failed to process Midtrans notification:', result.error);
                return res.status(400).json({
                    success: false,
                    error: result.error
                });
            }

            // Get transaction from database
            const txResult = await query(`
                SELECT * FROM transactions
                WHERE transaction_number = $1
            `, [result.order_id]);

            if (txResult.rows.length === 0) {
                logger.error('Transaction not found:', result.order_id);
                return res.status(404).json({
                    success: false,
                    error: 'Transaction not found'
                });
            }

            const tx = txResult.rows[0];

            // Update transaction based on status
            await this.updateTransactionStatus(
                tx.id,
                result.status,
                result,
                notification
            );

            // If transaction is successful, process cashback
            if (result.status === 'success' && tx.status !== 'success') {
                try {
                    await cashbackService.processPendingCashback(tx.id);
                } catch (error) {
                    logger.error('Failed to process cashback:', error);
                    // Don't fail the webhook - cashback can be processed later
                }
            }

            logTransaction('webhook_processed', {
                orderId: result.order_id,
                status: result.status,
                gatewayStatus: result.midtrans_status
            });

            // Respond to Midtrans
            res.status(200).json({
                success: true,
                message: 'Notification received'
            });

        } catch (error) {
            logger.error('Midtrans webhook error:', error);
            res.status(500).json({
                success: false,
                error: 'Internal server error'
            });
        }
    }

    /**
     * Update transaction status based on webhook
     */
    async updateTransactionStatus(transactionId, status, gatewayResponse, notification) {
        return await transaction(async (client) => {
            const updates = {
                status,
                gateway_response: JSON.stringify(gatewayResponse),
                updated_at: new Date()
            };

            // Add timestamps based on status
            if (status === 'success') {
                updates.paid_at = gatewayResponse.transaction_time || new Date();
                updates.settled_at = gatewayResponse.settlement_time || new Date();

                // Update user total transactions
                await client.query(`
                    UPDATE users
                    SET total_transactions = total_transactions + $1
                    WHERE id = (SELECT user_id FROM transactions WHERE id = $2)
                `, [
                    parseFloat((await client.query('SELECT total_amount FROM transactions WHERE id = $1', [transactionId])).rows[0].total_amount),
                    transactionId
                ]);
            }

            // Build update query
            const setClause = Object.keys(updates)
                .map((key, index) => `${key} = $${index + 2}`)
                .join(', ');

            const values = [transactionId, ...Object.values(updates)];

            await client.query(`
                UPDATE transactions
                SET ${setClause}
                WHERE id = $1
            `, values);

            // Update webhook log
            await client.query(`
                UPDATE webhook_logs
                SET 
                    signature_verified = TRUE,
                    response_status = 200,
                    response_body = 'OK',
                    processed_at = NOW()
                WHERE payload->>'order_id' = (
                    SELECT transaction_number FROM transactions WHERE id = $1
                )
                AND processed_at IS NULL
                ORDER BY created_at DESC
                LIMIT 1
            `, [transactionId]);

            logTransaction('transaction_status_updated', {
                transactionId,
                oldStatus: (await client.query('SELECT status FROM transactions WHERE id = $1', [transactionId])).rows[0]?.status,
                newStatus: status
            });
        });
    }

    /**
     * Handle Xendit webhook (placeholder for future implementation)
     */
    async handleXenditWebhook(req, res) {
        try {
            const notification = req.body;

            logger.info('Xendit webhook received:', notification);

            // Log webhook
            await query(`
                INSERT INTO webhook_logs (
                    event_type,
                    payload,
                    ip_address
                ) VALUES ($1, $2, $3)
            `, [
                'xendit_notification',
                JSON.stringify(notification),
                req.ip
            ]);

            // TODO: Implement Xendit webhook processing

            res.status(200).json({
                success: true,
                message: 'Notification received'
            });

        } catch (error) {
            logger.error('Xendit webhook error:', error);
            res.status(500).json({
                success: false,
                error: 'Internal server error'
            });
        }
    }

    /**
     * Verify webhook signature (for manual verification)
     */
    async verifyWebhookSignature(req, res) {
        try {
            const { provider, payload, signature } = req.body;

            let isValid = false;

            switch (provider) {
                case 'midtrans':
                    isValid = midtransService.verifyNotificationSignature(payload);
                    break;
                // Add other providers here
                default:
                    return res.status(400).json({
                        success: false,
                        error: 'Unknown provider'
                    });
            }

            res.json({
                success: true,
                isValid
            });

        } catch (error) {
            logger.error('Verify webhook signature error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to verify signature'
            });
        }
    }

    /**
     * Retry failed webhook
     */
    async retryWebhook(req, res) {
        try {
            const { webhookId } = req.params;

            const result = await query(`
                SELECT * FROM webhook_logs
                WHERE id = $1
            `, [webhookId]);

            if (result.rows.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Webhook log not found'
                });
            }

            const webhook = result.rows[0];
            const payload = webhook.payload;

            // Reprocess based on event type
            if (webhook.event_type === 'midtrans_notification') {
                await this.handleMidtransWebhook({
                    body: payload,
                    ip: webhook.ip_address
                }, res);
            } else {
                return res.status(400).json({
                    success: false,
                    error: 'Unsupported webhook type for retry'
                });
            }

        } catch (error) {
            logger.error('Retry webhook error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to retry webhook'
            });
        }
    }

    /**
     * Get webhook logs (admin only)
     */
    async getWebhookLogs(req, res) {
        try {
            const { page = 1, limit = 20, event_type } = req.query;
            const offset = (page - 1) * limit;

            let whereClause = '';
            let params = [limit, offset];

            if (event_type) {
                whereClause = 'WHERE event_type = $3';
                params.push(event_type);
            }

            const result = await query(`
                SELECT 
                    id,
                    event_type,
                    signature_verified,
                    response_status,
                    ip_address,
                    processed_at,
                    created_at
                FROM webhook_logs
                ${whereClause}
                ORDER BY created_at DESC
                LIMIT $1 OFFSET $2
            `, params);

            const countResult = await query(`
                SELECT COUNT(*) as total
                FROM webhook_logs
                ${whereClause}
            `, event_type ? [event_type] : []);

            res.json({
                success: true,
                data: result.rows,
                pagination: {
                    page: parseInt(page),
                    limit: parseInt(limit),
                    total: parseInt(countResult.rows[0].total),
                    totalPages: Math.ceil(countResult.rows[0].total / limit)
                }
            });

        } catch (error) {
            logger.error('Get webhook logs error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get webhook logs'
            });
        }
    }
}

module.exports = new WebhookController();
