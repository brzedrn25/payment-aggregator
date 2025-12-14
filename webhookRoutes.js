// src/routes/webhookRoutes.js
const express = require('express');
const router = express.Router();
const webhookController = require('../controllers/webhookController');

// Midtrans webhook
router.post('/midtrans', webhookController.handleMidtransWebhook);

// Xendit webhook (for future expansion)
router.post('/xendit', webhookController.handleXenditWebhook);

module.exports = router;
