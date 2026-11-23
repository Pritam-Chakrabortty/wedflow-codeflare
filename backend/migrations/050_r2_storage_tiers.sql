-- Migration: R2 storage tiers, photo selection, ZIP jobs, archive tracking
-- Builds on 026_create_files_table.sql

-- ============================================
-- FILES: R2 object tracking
-- ============================================
ALTER TABLE files
    ADD COLUMN r2_key        TEXT,
    ADD COLUMN content_type  VARCHAR(150),
    ADD COLUMN storage_class VARCHAR(30) NOT NULL DEFAULT 'r2_standard'
        CHECK (storage_class IN ('r2_standard', 'r2_infrequent', 'glacier_deep_archive')),
    ADD COLUMN upload_status VARCHAR(20) NOT NULL DEFAULT 'uploaded'
        CHECK (upload_status IN ('pending', 'uploaded', 'failed')),
    ADD COLUMN archive_id    UUID;  -- FK added below, after archives table exists

-- 'restoring' = Glacier restore requested, not yet available
ALTER TABLE files DROP CONSTRAINT IF EXISTS files_status_check;
ALTER TABLE files ADD CONSTRAINT files_status_check
    CHECK (status IN ('active', 'archived', 'restoring', 'deleted'));

CREATE UNIQUE INDEX idx_files_r2_key ON files(r2_key) WHERE r2_key IS NOT NULL;
CREATE INDEX idx_files_storage_class ON files(storage_class);

-- ============================================
-- BOOKINGS: selection rules
-- ============================================
ALTER TABLE bookings
    ADD COLUMN selection_limit     INT NOT NULL DEFAULT 200,
    ADD COLUMN selection_locked_at TIMESTAMPTZ;  -- set when customer submits; editing is blocked after

-- ============================================
-- PHOTO SELECTIONS (Step 2: customer picks 200)
-- ============================================
CREATE TABLE photo_selections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
    booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    file_id UUID NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    selected_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (booking_id, file_id)
);
CREATE INDEX idx_photo_selections_booking ON photo_selections(booking_id);

-- ============================================
-- ARCHIVES (Step 6: one bundle per project in Glacier Deep Archive)
-- ============================================
CREATE TABLE archives (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
    booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    s3_bucket VARCHAR(255) NOT NULL,
    s3_key TEXT NOT NULL,
    size_bytes BIGINT,
    file_count INT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'archived', 'restoring', 'restored', 'failed')),
    archived_at TIMESTAMPTZ,
    restore_requested_at TIMESTAMPTZ,
    restore_expires_at TIMESTAMPTZ,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_archives_booking ON archives(booking_id);

ALTER TABLE files ADD CONSTRAINT fk_files_archive
    FOREIGN KEY (archive_id) REFERENCES archives(id) ON DELETE SET NULL;

-- ============================================
-- ZIP JOBS (Step 5: bulk download)
-- ============================================
CREATE TABLE zip_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
    booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
    file_ids UUID[] NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'expired')),
    r2_key TEXT,
    size_bytes BIGINT,
    error_message TEXT,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_zip_jobs_booking ON zip_jobs(booking_id);
CREATE INDEX idx_zip_jobs_status ON zip_jobs(status);

-- Reuse the updated_at trigger pattern
CREATE TRIGGER update_archives_updated_at BEFORE UPDATE ON archives
    FOR EACH ROW EXECUTE FUNCTION update_files_updated_at();
CREATE TRIGGER update_zip_jobs_updated_at BEFORE UPDATE ON zip_jobs
    FOR EACH ROW EXECUTE FUNCTION update_files_updated_at();
