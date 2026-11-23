// Safe migration runner - checks for existing columns before adding them
const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || null,
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

async function columnExists(tableName, columnName) {
  const result = await pool.query(
    `SELECT column_name FROM information_schema.columns 
     WHERE table_name = $1 AND column_name = $2`,
    [tableName, columnName]
  );
  return result.rows.length > 0;
}

async function tableExists(tableName) {
  const result = await pool.query(
    `SELECT table_name FROM information_schema.tables 
     WHERE table_name = $1`,
    [tableName]
  );
  return result.rows.length > 0;
}

async function runSafeMigration() {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');

    // FILES table additions
    console.log('Checking files table columns...');
    
    if (!(await columnExists('files', 'r2_key'))) {
      await client.query('ALTER TABLE files ADD COLUMN r2_key TEXT');
      console.log('✓ Added r2_key to files');
    }

    if (!(await columnExists('files', 'content_type'))) {
      await client.query('ALTER TABLE files ADD COLUMN content_type VARCHAR(150)');
      console.log('✓ Added content_type to files');
    }

    if (!(await columnExists('files', 'storage_class'))) {
      await client.query(`ALTER TABLE files ADD COLUMN storage_class VARCHAR(30) NOT NULL DEFAULT 'r2_standard'
        CHECK (storage_class IN ('r2_standard', 'r2_infrequent', 'glacier_deep_archive'))`);
      console.log('✓ Added storage_class to files');
    }

    if (!(await columnExists('files', 'upload_status'))) {
      await client.query(`ALTER TABLE files ADD COLUMN upload_status VARCHAR(20) NOT NULL DEFAULT 'uploaded'
        CHECK (upload_status IN ('pending', 'uploaded', 'failed'))`);
      console.log('✓ Added upload_status to files');
    }

    if (!(await columnExists('files', 'archive_id'))) {
      await client.query('ALTER TABLE files ADD COLUMN archive_id UUID');
      console.log('✓ Added archive_id to files');
    }

    // Update status constraint
    console.log('Updating files status constraint...');
    await client.query('ALTER TABLE files DROP CONSTRAINT IF EXISTS files_status_check');
    await client.query(`ALTER TABLE files ADD CONSTRAINT files_status_check
      CHECK (status IN ('active', 'archived', 'restoring', 'deleted'))`);
    console.log('✓ Updated status constraint');

    // Create indexes
    console.log('Creating indexes...');
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_files_r2_key ON files(r2_key) WHERE r2_key IS NOT NULL');
    await client.query('CREATE INDEX IF NOT EXISTS idx_files_storage_class ON files(storage_class)');
    console.log('✓ Created indexes');

    // BOOKINGS table additions
    console.log('Checking bookings table columns...');
    
    if (!(await columnExists('bookings', 'selection_limit'))) {
      await client.query('ALTER TABLE bookings ADD COLUMN selection_limit INT NOT NULL DEFAULT 200');
      console.log('✓ Added selection_limit to bookings');
    }

    if (!(await columnExists('bookings', 'selection_locked_at'))) {
      await client.query('ALTER TABLE bookings ADD COLUMN selection_locked_at TIMESTAMPTZ');
      console.log('✓ Added selection_locked_at to bookings');
    }

    // PHOTO SELECTIONS table
    if (!(await tableExists('photo_selections'))) {
      console.log('Creating photo_selections table...');
      await client.query(`
        CREATE TABLE photo_selections (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          workspace_id UUID NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
          booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
          file_id UUID NOT NULL REFERENCES files(id) ON DELETE CASCADE,
          selected_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (booking_id, file_id)
        )
      `);
      await client.query('CREATE INDEX IF NOT EXISTS idx_photo_selections_booking ON photo_selections(booking_id)');
      console.log('✓ Created photo_selections table');
    } else {
      console.log('✓ photo_selections table already exists');
    }

    // ARCHIVES table
    if (!(await tableExists('archives'))) {
      console.log('Creating archives table...');
      await client.query(`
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
        )
      `);
      await client.query('CREATE INDEX IF NOT EXISTS idx_archives_booking ON archives(booking_id)');
      console.log('✓ Created archives table');
    } else {
      console.log('✓ archives table already exists');
    }

    // Add foreign key for archive_id
    try {
      await client.query(`ALTER TABLE files ADD CONSTRAINT fk_files_archive
        FOREIGN KEY (archive_id) REFERENCES archives(id) ON DELETE SET NULL`);
      console.log('✓ Added archive_id foreign key');
    } catch (e) {
      if (e.code !== '42710') { // 42710 = constraint already exists
        throw e;
      }
      console.log('✓ archive_id foreign key already exists');
    }

    // ZIP JOBS table
    if (!(await tableExists('zip_jobs'))) {
      console.log('Creating zip_jobs table...');
      await client.query(`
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
        )
      `);
      await client.query('CREATE INDEX IF NOT EXISTS idx_zip_jobs_booking ON zip_jobs(booking_id)');
      await client.query('CREATE INDEX IF NOT EXISTS idx_zip_jobs_status ON zip_jobs(status)');
      console.log('✓ Created zip_jobs table');
    } else {
      console.log('✓ zip_jobs table already exists');
    }

    // Create triggers for updated_at
    console.log('Creating updated_at triggers...');
    await client.query(`
      CREATE TRIGGER update_archives_updated_at BEFORE UPDATE ON archives
        FOR EACH ROW EXECUTE FUNCTION update_files_updated_at()
    `).catch(() => {});
    
    await client.query(`
      CREATE TRIGGER update_zip_jobs_updated_at BEFORE UPDATE ON zip_jobs
        FOR EACH ROW EXECUTE FUNCTION update_files_updated_at()
    `).catch(() => {});
    
    console.log('✓ Triggers created (or already exist)');

    await client.query('COMMIT');
    console.log('\n✅ Migration completed successfully!');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('❌ Migration failed:', error);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

runSafeMigration();
