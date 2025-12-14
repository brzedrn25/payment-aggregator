-- ========================================
-- PAYMENT AGGREGATOR WITH CASHBACK
-- Database Schema - PostgreSQL
-- ========================================

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ========================================
-- USERS & AUTHENTICATION
-- ========================================

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    phone VARCHAR(20) UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    role VARCHAR(50) DEFAULT 'customer', -- customer, merchant, admin, super_admin
    status VARCHAR(50) DEFAULT 'active', -- active, suspended, banned
    email_verified BOOLEAN DEFAULT FALSE,
    phone_verified BOOLEAN DEFAULT FALSE,
    two_factor_enabled BOOLEAN DEFAULT FALSE,
    two_factor_secret VARCHAR(255),
    referral_code VARCHAR(20) UNIQUE,
    referred_by UUID REFERENCES users(id),
    balance DECIMAL(15,2) DEFAULT 0.00,
    cashback_balance DECIMAL(15,2) DEFAULT 0.00,
    total_transactions DECIMAL(15,2) DEFAULT 0.00,
    total_cashback_earned DECIMAL(15,2) DEFAULT 0.00,
    kyc_status VARCHAR(50) DEFAULT 'unverified', -- unverified, pending, verified, rejected
    kyc_document_url TEXT,
    last_login_at TIMESTAMP,
    last_login_ip VARCHAR(45),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE user_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    token_hash VARCHAR(255) UNIQUE NOT NULL,
    refresh_token_hash VARCHAR(255) UNIQUE,
    ip_address VARCHAR(45),
    user_agent TEXT,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- MERCHANTS
-- ========================================

CREATE TABLE merchants (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    business_name VARCHAR(255) NOT NULL,
    business_type VARCHAR(100),
    description TEXT,
    logo_url TEXT,
    website VARCHAR(255),
    address TEXT,
    city VARCHAR(100),
    province VARCHAR(100),
    postal_code VARCHAR(10),
    tax_id VARCHAR(50), -- NPWP
    status VARCHAR(50) DEFAULT 'pending', -- pending, active, suspended
    api_key VARCHAR(255) UNIQUE,
    api_secret VARCHAR(255),
    webhook_url TEXT,
    webhook_secret VARCHAR(255),
    settlement_schedule VARCHAR(50) DEFAULT 'daily', -- daily, weekly, monthly
    commission_rate DECIMAL(5,4) DEFAULT 0.0250, -- 2.5% default
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- PAYMENT GATEWAYS
-- ========================================

CREATE TABLE payment_gateways (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(100) NOT NULL,
    code VARCHAR(50) UNIQUE NOT NULL, -- midtrans, xendit, doku, etc
    type VARCHAR(50) NOT NULL, -- e-wallet, virtual_account, credit_card, qris
    display_name VARCHAR(100),
    logo_url TEXT,
    is_active BOOLEAN DEFAULT TRUE,
    min_amount DECIMAL(15,2) DEFAULT 10000.00,
    max_amount DECIMAL(15,2) DEFAULT 50000000.00,
    fee_percentage DECIMAL(5,4) DEFAULT 0.0000,
    fee_fixed DECIMAL(10,2) DEFAULT 0.00,
    api_endpoint TEXT,
    api_key_encrypted TEXT,
    api_secret_encrypted TEXT,
    config JSONB, -- Gateway-specific configuration
    priority INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- TRANSACTIONS
-- ========================================

CREATE TABLE transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    transaction_number VARCHAR(50) UNIQUE NOT NULL,
    user_id UUID REFERENCES users(id),
    merchant_id UUID REFERENCES merchants(id),
    gateway_id UUID REFERENCES payment_gateways(id),
    
    -- Transaction Details
    amount DECIMAL(15,2) NOT NULL,
    fee_amount DECIMAL(15,2) DEFAULT 0.00,
    cashback_amount DECIMAL(15,2) DEFAULT 0.00,
    total_amount DECIMAL(15,2) NOT NULL,
    currency VARCHAR(3) DEFAULT 'IDR',
    
    -- Status
    status VARCHAR(50) DEFAULT 'pending', 
    -- pending, processing, success, failed, expired, cancelled, refunded
    
    -- Payment Method Details
    payment_method VARCHAR(100), -- gopay, ovo, bca_va, etc
    payment_details JSONB,
    
    -- Gateway Response
    gateway_transaction_id VARCHAR(255),
    gateway_response JSONB,
    
    -- Timing
    expired_at TIMESTAMP,
    paid_at TIMESTAMP,
    settled_at TIMESTAMP,
    
    -- Additional Info
    description TEXT,
    customer_name VARCHAR(255),
    customer_email VARCHAR(255),
    customer_phone VARCHAR(20),
    metadata JSONB,
    
    -- IP & Device Info
    ip_address VARCHAR(45),
    user_agent TEXT,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- CASHBACK PROGRAMS
-- ========================================

CREATE TABLE cashback_programs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(255) NOT NULL,
    code VARCHAR(50) UNIQUE NOT NULL,
    description TEXT,
    type VARCHAR(50) NOT NULL, -- percentage, fixed, tiered
    
    -- Cashback Rules
    cashback_percentage DECIMAL(5,4), -- for percentage type
    cashback_fixed DECIMAL(10,2), -- for fixed type
    max_cashback DECIMAL(10,2), -- maximum cashback per transaction
    
    -- Conditions
    min_transaction DECIMAL(15,2) DEFAULT 0.00,
    max_transaction DECIMAL(15,2),
    applicable_gateways JSONB, -- array of gateway codes
    applicable_merchants JSONB, -- array of merchant IDs
    
    -- User Limitations
    max_usage_per_user INTEGER,
    max_usage_total INTEGER,
    current_usage_count INTEGER DEFAULT 0,
    
    -- Validity
    start_date TIMESTAMP NOT NULL,
    end_date TIMESTAMP NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    
    -- Priority (higher number = higher priority)
    priority INTEGER DEFAULT 0,
    
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Tiered cashback configuration
CREATE TABLE cashback_tiers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    program_id UUID REFERENCES cashback_programs(id) ON DELETE CASCADE,
    min_amount DECIMAL(15,2) NOT NULL,
    max_amount DECIMAL(15,2),
    cashback_percentage DECIMAL(5,4),
    cashback_fixed DECIMAL(10,2),
    tier_order INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- CASHBACK TRANSACTIONS
-- ========================================

CREATE TABLE cashback_transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    transaction_id UUID REFERENCES transactions(id),
    user_id UUID REFERENCES users(id),
    program_id UUID REFERENCES cashback_programs(id),
    
    amount DECIMAL(15,2) NOT NULL,
    status VARCHAR(50) DEFAULT 'pending', -- pending, credited, expired, cancelled
    
    calculation_details JSONB,
    
    credited_at TIMESTAMP,
    expires_at TIMESTAMP,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- WALLET & BALANCE
-- ========================================

CREATE TABLE wallet_transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id),
    transaction_id UUID REFERENCES transactions(id),
    
    type VARCHAR(50) NOT NULL, -- credit, debit
    category VARCHAR(50) NOT NULL, -- payment, cashback, withdrawal, refund, referral
    
    amount DECIMAL(15,2) NOT NULL,
    balance_before DECIMAL(15,2) NOT NULL,
    balance_after DECIMAL(15,2) NOT NULL,
    
    description TEXT,
    reference_id VARCHAR(255),
    metadata JSONB,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- WITHDRAWALS
-- ========================================

CREATE TABLE withdrawals (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id),
    
    amount DECIMAL(15,2) NOT NULL,
    fee DECIMAL(10,2) DEFAULT 0.00,
    total_amount DECIMAL(15,2) NOT NULL,
    
    bank_code VARCHAR(50),
    account_number VARCHAR(50),
    account_name VARCHAR(255),
    
    status VARCHAR(50) DEFAULT 'pending', -- pending, processing, success, failed, cancelled
    
    admin_note TEXT,
    processed_by UUID REFERENCES users(id),
    processed_at TIMESTAMP,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- REFUNDS
-- ========================================

CREATE TABLE refunds (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    transaction_id UUID REFERENCES transactions(id),
    
    amount DECIMAL(15,2) NOT NULL,
    reason VARCHAR(50), -- customer_request, fraud, duplicate, error
    description TEXT,
    
    status VARCHAR(50) DEFAULT 'pending',
    
    requested_by UUID REFERENCES users(id),
    approved_by UUID REFERENCES users(id),
    
    approved_at TIMESTAMP,
    processed_at TIMESTAMP,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- NOTIFICATIONS
-- ========================================

CREATE TABLE notifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    
    type VARCHAR(50), -- transaction, cashback, system, promotion
    title VARCHAR(255),
    message TEXT,
    
    data JSONB,
    
    is_read BOOLEAN DEFAULT FALSE,
    read_at TIMESTAMP,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- WEBHOOK LOGS
-- ========================================

CREATE TABLE webhook_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    transaction_id UUID REFERENCES transactions(id),
    gateway_id UUID REFERENCES payment_gateways(id),
    
    event_type VARCHAR(100),
    payload JSONB,
    signature VARCHAR(255),
    signature_verified BOOLEAN,
    
    response_status INTEGER,
    response_body TEXT,
    
    ip_address VARCHAR(45),
    processed_at TIMESTAMP,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- AUDIT LOGS
-- ========================================

CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id),
    
    action VARCHAR(100) NOT NULL,
    entity_type VARCHAR(100),
    entity_id UUID,
    
    old_data JSONB,
    new_data JSONB,
    
    ip_address VARCHAR(45),
    user_agent TEXT,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- API RATE LIMITING
-- ========================================

CREATE TABLE rate_limits (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    identifier VARCHAR(255) NOT NULL, -- IP or API key
    endpoint VARCHAR(255) NOT NULL,
    
    request_count INTEGER DEFAULT 0,
    window_start TIMESTAMP NOT NULL,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    
    UNIQUE(identifier, endpoint)
);

-- ========================================
-- SETTINGS & CONFIGURATION
-- ========================================

CREATE TABLE system_settings (
    key VARCHAR(100) PRIMARY KEY,
    value TEXT,
    type VARCHAR(50), -- string, number, boolean, json
    description TEXT,
    is_public BOOLEAN DEFAULT FALSE,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ========================================
-- INDEXES for Performance
-- ========================================

-- Users
CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_users_phone ON users(phone);
CREATE INDEX idx_users_referral_code ON users(referral_code);
CREATE INDEX idx_users_status ON users(status);

-- Transactions
CREATE INDEX idx_transactions_user_id ON transactions(user_id);
CREATE INDEX idx_transactions_merchant_id ON transactions(merchant_id);
CREATE INDEX idx_transactions_gateway_id ON transactions(gateway_id);
CREATE INDEX idx_transactions_status ON transactions(status);
CREATE INDEX idx_transactions_created_at ON transactions(created_at DESC);
CREATE INDEX idx_transactions_transaction_number ON transactions(transaction_number);
CREATE INDEX idx_transactions_gateway_transaction_id ON transactions(gateway_transaction_id);

-- Cashback
CREATE INDEX idx_cashback_transactions_user_id ON cashback_transactions(user_id);
CREATE INDEX idx_cashback_transactions_transaction_id ON cashback_transactions(transaction_id);
CREATE INDEX idx_cashback_transactions_status ON cashback_transactions(status);

-- Wallet
CREATE INDEX idx_wallet_transactions_user_id ON wallet_transactions(user_id);
CREATE INDEX idx_wallet_transactions_created_at ON wallet_transactions(created_at DESC);

-- Notifications
CREATE INDEX idx_notifications_user_id ON notifications(user_id);
CREATE INDEX idx_notifications_is_read ON notifications(is_read);

-- Audit Logs
CREATE INDEX idx_audit_logs_user_id ON audit_logs(user_id);
CREATE INDEX idx_audit_logs_entity ON audit_logs(entity_type, entity_id);
CREATE INDEX idx_audit_logs_created_at ON audit_logs(created_at DESC);

-- ========================================
-- TRIGGERS for Updated At
-- ========================================

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ language 'plpgsql';

CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_merchants_updated_at BEFORE UPDATE ON merchants
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_transactions_updated_at BEFORE UPDATE ON transactions
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_cashback_programs_updated_at BEFORE UPDATE ON cashback_programs
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ========================================
-- INITIAL DATA
-- ========================================

-- System Settings
INSERT INTO system_settings (key, value, type, description, is_public) VALUES
('app_name', 'PayCash', 'string', 'Application name', true),
('app_version', '1.0.0', 'string', 'Application version', true),
('maintenance_mode', 'false', 'boolean', 'Maintenance mode flag', true),
('min_withdrawal', '50000', 'number', 'Minimum withdrawal amount', true),
('withdrawal_fee', '5000', 'number', 'Withdrawal fee', true),
('cashback_expiry_days', '90', 'number', 'Cashback expiry in days', true);

-- Sample Payment Gateways
INSERT INTO payment_gateways (name, code, type, display_name, is_active, min_amount, max_amount, fee_percentage) VALUES
('Midtrans - Gopay', 'midtrans_gopay', 'e-wallet', 'GoPay', true, 10000, 2000000, 0.02),
('Midtrans - OVO', 'midtrans_ovo', 'e-wallet', 'OVO', true, 10000, 2000000, 0.02),
('Midtrans - DANA', 'midtrans_dana', 'e-wallet', 'DANA', true, 10000, 2000000, 0.02),
('Midtrans - ShopeePay', 'midtrans_shopeepay', 'e-wallet', 'ShopeePay', true, 10000, 2000000, 0.02),
('Midtrans - BCA VA', 'midtrans_bca_va', 'virtual_account', 'BCA Virtual Account', true, 10000, 50000000, 0.0150),
('Midtrans - BNI VA', 'midtrans_bni_va', 'virtual_account', 'BNI Virtual Account', true, 10000, 50000000, 0.0150),
('Midtrans - Mandiri VA', 'midtrans_mandiri_va', 'virtual_account', 'Mandiri Virtual Account', true, 10000, 50000000, 0.0150),
('Midtrans - QRIS', 'midtrans_qris', 'qris', 'QRIS', true, 10000, 10000000, 0.007);

COMMENT ON TABLE users IS 'User accounts including customers, merchants, and admins';
COMMENT ON TABLE transactions IS 'Main transaction records with payment gateway integration';
COMMENT ON TABLE cashback_programs IS 'Cashback campaign configurations';
COMMENT ON TABLE cashback_transactions IS 'Individual cashback records linked to transactions';
COMMENT ON TABLE wallet_transactions IS 'User wallet balance movements';
