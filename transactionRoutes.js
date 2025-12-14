// src/routes/transactionRoutes.js
const express = require('express');
const router = express.Router();
const { body, query, param, validationResult } = require('express-validator');
const { authenticate, requireEmailVerification, userRateLimit } = require('../middleware/authMiddleware');
const transactionController = require('../controllers/transactionController');

// Validation middleware
const validate = (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({
            success: false,
            errors: errors.array()
        });
    }
    next();
};

// ==========================================
// PUBLIC ROUTES
// ==========================================

// Get payment methods
router.get('/payment-methods',
    transactionController.getPaymentMethods
);

// ==========================================
// PROTECTED ROUTES
// ==========================================

// Create new transaction
router.post('/create',
    authenticate,
    requireEmailVerification,
    userRateLimit(20, 900), // 20 requests per 15 minutes
    [
        body('amount').isFloat({ min: 10000 }).withMessage('Minimum amount is Rp 10,000'),
        body('payment_method').notEmpty().withMessage('Payment method is required'),
        body('description').optional().isString().withMessage('Description must be string'),
        body('customer_name').optional().isString(),
        body('customer_email').optional().isEmail(),
        body('customer_phone').optional().isMobilePhone('id-ID'),
    ],
    validate,
    transactionController.createTransaction
);

// Get transaction details
router.get('/:transactionId',
    authenticate,
    [
        param('transactionId').isUUID().withMessage('Invalid transaction ID')
    ],
    validate,
    transactionController.getTransactionDetails
);

// Get user transactions (with pagination)
router.get('/',
    authenticate,
    [
        query('page').optional().isInt({ min: 1 }).withMessage('Page must be positive integer'),
        query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('Limit must be between 1 and 100'),
        query('status').optional().isIn(['pending', 'processing', 'success', 'failed', 'expired', 'cancelled', 'refunded']),
        query('start_date').optional().isISO8601(),
        query('end_date').optional().isISO8601()
    ],
    validate,
    transactionController.getUserTransactions
);

// Check transaction status
router.get('/:transactionId/status',
    authenticate,
    [
        param('transactionId').isUUID().withMessage('Invalid transaction ID')
    ],
    validate,
    transactionController.checkTransactionStatus
);

// Cancel transaction
router.post('/:transactionId/cancel',
    authenticate,
    userRateLimit(10, 900),
    [
        param('transactionId').isUUID().withMessage('Invalid transaction ID'),
        body('reason').optional().isString()
    ],
    validate,
    transactionController.cancelTransaction
);

// Request refund
router.post('/:transactionId/refund',
    authenticate,
    userRateLimit(5, 3600), // 5 requests per hour
    [
        param('transactionId').isUUID().withMessage('Invalid transaction ID'),
        body('reason').isIn(['customer_request', 'fraud', 'duplicate', 'error']).withMessage('Invalid refund reason'),
        body('description').optional().isString(),
        body('amount').optional().isFloat({ min: 0 })
    ],
    validate,
    transactionController.requestRefund
);

// Get transaction receipt/invoice
router.get('/:transactionId/receipt',
    authenticate,
    [
        param('transactionId').isUUID().withMessage('Invalid transaction ID')
    ],
    validate,
    transactionController.getTransactionReceipt
);

// Download transaction receipt PDF
router.get('/:transactionId/receipt/download',
    authenticate,
    [
        param('transactionId').isUUID().withMessage('Invalid transaction ID')
    ],
    validate,
    transactionController.downloadReceipt
);

// Get transaction statistics
router.get('/stats/summary',
    authenticate,
    [
        query('period').optional().isIn(['today', 'week', 'month', 'year', 'custom']),
        query('start_date').optional().isISO8601(),
        query('end_date').optional().isISO8601()
    ],
    validate,
    transactionController.getTransactionStats
);

module.exports = router;
