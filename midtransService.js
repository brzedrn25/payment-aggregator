// src/services/payments/midtransService.js
const midtransClient = require('midtrans-client');
const { logger, logTransaction } = require('../../utils/logger');
const { signature } = require('../../utils/security');

class MidtransService {
    constructor() {
        // Initialize Snap API client
        this.snap = new midtransClient.Snap({
            isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
            serverKey: process.env.MIDTRANS_SERVER_KEY,
            clientKey: process.env.MIDTRANS_CLIENT_KEY,
        });

        // Initialize Core API client (for transaction status check)
        this.coreApi = new midtransClient.CoreApi({
            isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
            serverKey: process.env.MIDTRANS_SERVER_KEY,
            clientKey: process.env.MIDTRANS_CLIENT_KEY,
        });
    }

    /**
     * Create Snap payment
     */
    async createTransaction(params) {
        const {
            orderId,
            amount,
            customerDetails,
            itemDetails = [],
            paymentType = null // gopay, shopeepay, etc
        } = params;

        try {
            const parameter = {
                transaction_details: {
                    order_id: orderId,
                    gross_amount: amount,
                },
                customer_details: customerDetails,
                item_details: itemDetails.length > 0 ? itemDetails : [{
                    id: orderId,
                    price: amount,
                    quantity: 1,
                    name: 'Payment'
                }],
                callbacks: {
                    finish: `${process.env.FRONTEND_URL}/payment/finish`,
                    error: `${process.env.FRONTEND_URL}/payment/error`,
                    pending: `${process.env.FRONTEND_URL}/payment/pending`,
                },
                expiry: {
                    unit: 'minutes',
                    duration: parseInt(process.env.TRANSACTION_EXPIRY_MINUTES || '60')
                }
            };

            // Enable specific payment if specified
            if (paymentType) {
                parameter.enabled_payments = [paymentType];
            }

            const transaction = await this.snap.createTransaction(parameter);

            logTransaction('midtrans_transaction_created', {
                orderId,
                amount,
                token: transaction.token,
                redirectUrl: transaction.redirect_url
            });

            return {
                success: true,
                token: transaction.token,
                redirect_url: transaction.redirect_url,
                order_id: orderId
            };

        } catch (error) {
            logger.error('Midtrans create transaction error:', {
                orderId,
                error: error.message,
                response: error.ApiResponse
            });

            return {
                success: false,
                error: error.message,
                details: error.ApiResponse
            };
        }
    }

    /**
     * Create direct charge (for specific payment methods)
     */
    async createDirectCharge(params) {
        const {
            orderId,
            amount,
            paymentType,
            customerDetails,
            itemDetails = []
        } = params;

        try {
            let chargeParameter = {
                payment_type: paymentType,
                transaction_details: {
                    order_id: orderId,
                    gross_amount: amount,
                },
                customer_details: customerDetails,
                item_details: itemDetails.length > 0 ? itemDetails : [{
                    id: orderId,
                    price: amount,
                    quantity: 1,
                    name: 'Payment'
                }]
            };

            // Add payment type specific parameters
            switch (paymentType) {
                case 'gopay':
                    chargeParameter.gopay = {
                        enable_callback: true,
                        callback_url: `${process.env.APP_URL}/api/webhooks/midtrans/gopay`
                    };
                    break;

                case 'shopeepay':
                    chargeParameter.shopeepay = {
                        callback_url: `${process.env.APP_URL}/api/webhooks/midtrans/shopeepay`
                    };
                    break;

                case 'qris':
                    chargeParameter.qris = {
                        acquirer: 'gopay'
                    };
                    break;

                case 'bank_transfer':
                    // Virtual Account
                    chargeParameter.bank_transfer = {
                        bank: params.bank || 'bca' // bca, bni, mandiri, permata
                    };
                    break;
            }

            const charge = await this.coreApi.charge(chargeParameter);

            logTransaction('midtrans_direct_charge', {
                orderId,
                amount,
                paymentType,
                transactionId: charge.transaction_id,
                status: charge.transaction_status
            });

            return {
                success: true,
                transaction_id: charge.transaction_id,
                order_id: charge.order_id,
                status: charge.transaction_status,
                payment_type: charge.payment_type,
                actions: charge.actions || null,
                va_numbers: charge.va_numbers || null,
                qr_string: charge.qr_string || null,
                deeplink_redirect: charge.actions?.find(a => a.name === 'deeplink-redirect')?.url || null,
                response: charge
            };

        } catch (error) {
            logger.error('Midtrans direct charge error:', {
                orderId,
                paymentType,
                error: error.message,
                response: error.ApiResponse
            });

            return {
                success: false,
                error: error.message,
                details: error.ApiResponse
            };
        }
    }

    /**
     * Get transaction status
     */
    async getTransactionStatus(orderId) {
        try {
            const status = await this.coreApi.transaction.status(orderId);

            return {
                success: true,
                order_id: status.order_id,
                transaction_id: status.transaction_id,
                transaction_status: status.transaction_status,
                payment_type: status.payment_type,
                gross_amount: status.gross_amount,
                transaction_time: status.transaction_time,
                settlement_time: status.settlement_time,
                fraud_status: status.fraud_status,
                status_code: status.status_code,
                full_response: status
            };

        } catch (error) {
            logger.error('Midtrans get status error:', {
                orderId,
                error: error.message
            });

            return {
                success: false,
                error: error.message
            };
        }
    }

    /**
     * Cancel transaction
     */
    async cancelTransaction(orderId) {
        try {
            const result = await this.coreApi.transaction.cancel(orderId);

            logTransaction('midtrans_transaction_cancelled', {
                orderId,
                status: result.transaction_status
            });

            return {
                success: true,
                order_id: result.order_id,
                transaction_status: result.transaction_status,
                status_code: result.status_code
            };

        } catch (error) {
            logger.error('Midtrans cancel transaction error:', {
                orderId,
                error: error.message
            });

            return {
                success: false,
                error: error.message
            };
        }
    }

    /**
     * Refund transaction
     */
    async refundTransaction(orderId, amount = null) {
        try {
            const parameter = amount ? { amount } : {};
            const result = await this.coreApi.transaction.refund(orderId, parameter);

            logTransaction('midtrans_transaction_refunded', {
                orderId,
                amount,
                status: result.transaction_status
            });

            return {
                success: true,
                order_id: result.order_id,
                transaction_status: result.transaction_status,
                refund_amount: result.refund_amount,
                status_code: result.status_code
            };

        } catch (error) {
            logger.error('Midtrans refund transaction error:', {
                orderId,
                error: error.message
            });

            return {
                success: false,
                error: error.message
            };
        }
    }

    /**
     * Verify webhook notification signature
     */
    verifyNotificationSignature(notification) {
        try {
            const {
                order_id,
                status_code,
                gross_amount,
                signature_key: receivedSignature
            } = notification;

            const serverKey = process.env.MIDTRANS_SERVER_KEY;
            const input = order_id + status_code + gross_amount + serverKey;
            const crypto = require('crypto');
            const expectedSignature = crypto
                .createHash('sha512')
                .update(input)
                .digest('hex');

            return expectedSignature === receivedSignature;

        } catch (error) {
            logger.error('Midtrans signature verification error:', error);
            return false;
        }
    }

    /**
     * Process webhook notification
     */
    async processNotification(notification) {
        try {
            // Verify signature
            if (!this.verifyNotificationSignature(notification)) {
                logger.error('Invalid Midtrans notification signature');
                return {
                    success: false,
                    error: 'Invalid signature'
                };
            }

            const {
                order_id,
                transaction_status,
                fraud_status,
                payment_type,
                gross_amount,
                transaction_id,
                settlement_time,
                transaction_time
            } = notification;

            // Map Midtrans status to our internal status
            let internalStatus = 'pending';

            if (transaction_status === 'capture') {
                if (fraud_status === 'accept') {
                    internalStatus = 'success';
                }
            } else if (transaction_status === 'settlement') {
                internalStatus = 'success';
            } else if (transaction_status === 'pending') {
                internalStatus = 'pending';
            } else if (transaction_status === 'deny' || transaction_status === 'cancel') {
                internalStatus = 'failed';
            } else if (transaction_status === 'expire') {
                internalStatus = 'expired';
            } else if (transaction_status === 'refund' || transaction_status === 'partial_refund') {
                internalStatus = 'refunded';
            }

            logTransaction('midtrans_notification_processed', {
                orderId: order_id,
                transactionStatus: transaction_status,
                internalStatus,
                paymentType: payment_type
            });

            return {
                success: true,
                order_id,
                status: internalStatus,
                midtrans_status: transaction_status,
                payment_type,
                gross_amount,
                transaction_id,
                settlement_time,
                transaction_time,
                fraud_status
            };

        } catch (error) {
            logger.error('Midtrans process notification error:', error);
            return {
                success: false,
                error: error.message
            };
        }
    }

    /**
     * Get available payment methods
     */
    getPaymentMethods() {
        return [
            {
                code: 'gopay',
                name: 'GoPay',
                type: 'e-wallet',
                logo: '/assets/payment/gopay.png'
            },
            {
                code: 'shopeepay',
                name: 'ShopeePay',
                type: 'e-wallet',
                logo: '/assets/payment/shopeepay.png'
            },
            {
                code: 'qris',
                name: 'QRIS',
                type: 'qris',
                logo: '/assets/payment/qris.png'
            },
            {
                code: 'bca_va',
                name: 'BCA Virtual Account',
                type: 'bank_transfer',
                bank: 'bca',
                logo: '/assets/payment/bca.png'
            },
            {
                code: 'bni_va',
                name: 'BNI Virtual Account',
                type: 'bank_transfer',
                bank: 'bni',
                logo: '/assets/payment/bni.png'
            },
            {
                code: 'mandiri_va',
                name: 'Mandiri Virtual Account',
                type: 'bank_transfer',
                bank: 'mandiri',
                logo: '/assets/payment/mandiri.png'
            },
            {
                code: 'permata_va',
                name: 'Permata Virtual Account',
                type: 'bank_transfer',
                bank: 'permata',
                logo: '/assets/payment/permata.png'
            }
        ];
    }
}

module.exports = new MidtransService();
