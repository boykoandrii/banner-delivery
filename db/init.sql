-- Schema exactly as given in the task statement.
CREATE TABLE banners (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(255) NOT NULL,
    image_url TEXT NOT NULL,
    target_url TEXT NOT NULL,
    priority INT DEFAULT 0,
    is_active BOOLEAN DEFAULT TRUE,
    start_date TIMESTAMP,
    end_date TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Partial index matching the only read query: inactive rows are dead weight
-- for this workload, and the column order lets Postgres skip the sort.
CREATE INDEX idx_banners_active_window
    ON banners (priority DESC, created_at DESC)
    WHERE is_active = TRUE;

-- Seed data covering every branch of the "active right now" predicate.
INSERT INTO banners (title, image_url, target_url, priority, is_active, start_date, end_date)
VALUES
    ('Welcome Bonus 100%',  'https://cdn.example.com/welcome.png',  'https://example.com/promo/welcome',  100, TRUE,  NULL,                        NULL),
    ('Weekend Free Spins',  'https://cdn.example.com/spins.png',    'https://example.com/promo/spins',     50, TRUE,  NOW() - INTERVAL '1 day',    NOW() + INTERVAL '7 days'),
    ('Live Casino Cashback','https://cdn.example.com/cashback.png', 'https://example.com/promo/cashback',  50, TRUE,  NOW() - INTERVAL '2 hours',  NULL),
    ('Sportsbook Acca',     'https://cdn.example.com/acca.png',     'https://example.com/promo/acca',      10, TRUE,  NULL,                        NOW() + INTERVAL '30 days'),
    ('Retired Campaign',    'https://cdn.example.com/old.png',      'https://example.com/promo/old',      999, FALSE, NULL,                        NULL),
    ('Christmas Teaser',    'https://cdn.example.com/xmas.png',     'https://example.com/promo/xmas',     500, TRUE,  NOW() + INTERVAL '90 days',  NULL),
    ('Expired Reload',      'https://cdn.example.com/reload.png',   'https://example.com/promo/reload',   500, TRUE,  NOW() - INTERVAL '30 days',  NOW() - INTERVAL '1 day');
