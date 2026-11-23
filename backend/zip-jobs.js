// zip-jobs.js - Backend ZIP generation with temporary R2 storage
//
// In server.js, after the final-photos line:
//   require('./zip-jobs')(app, pool, { logUserActivity });

const archiver = require('archiver');
const crypto = require('crypto');
const {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { r2, BUCKET } = require('./r2-files');

const DOWNLOAD_URL_TTL = 2 * 60 * 60; // 2 hours
const ZIP_TTL = 24 * 60 * 60; // 24 hours - ZIP files expire after this
const MAX_ZIP_SIZE = 5 * 1024 * 1024 * 1024; // 5 GB max ZIP size
const MAX_FILES = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = function registerZipJobRoutes(app, pool, { logUserActivity }) {
  async function loadBookingForUser(user, bookingId) {
    if (!UUID_RE.test(String(bookingId))) return null;

    if (user.role !== 'client') {
      const r = await pool.query(
        'SELECT id FROM bookings WHERE id = $1 AND workspace_id = $2',
        [bookingId, user.workspace_id]
      );
      return r.rows[0] || null;
    }
    const r = await pool.query(
      `SELECT b.id FROM bookings b
       JOIN client c ON c.id = b.client_id AND c.workspace_id = b.workspace_id
       WHERE b.id = $1 AND b.workspace_id = $2 AND LOWER(c.email) = LOWER($3)`,
      [bookingId, user.workspace_id, user.email]
    );
    return r.rows[0] || null;
  }

  const AVAILABLE = `f.status = 'active' AND f.upload_status = 'uploaded'
                     AND f.storage_class <> 'glacier_deep_archive' AND f.r2_key IS NOT NULL`;

  // Create a ZIP job and start generation
  app.post('/api/bookings/:id/zip-jobs', async (req, res) => {
    const db = await pool.connect();
    try {
      const { scope, file_ids } = req.body;
      if (scope !== 'selected' && scope !== 'final') {
        return res.status(400).json({ error: "scope must be 'selected' or 'final'" });
      }
      if (scope === 'selected' && req.user.role === 'client') {
        return res.status(403).json({ error: 'Only staff can download the original selection' });
      }

      let ids = null;
      if (file_ids !== undefined && file_ids !== null) {
        if (!Array.isArray(file_ids) || file_ids.length > MAX_FILES ||
            file_ids.some((id) => !UUID_RE.test(String(id)))) {
          return res.status(400).json({ error: 'Invalid file_ids' });
        }
        ids = [...new Set(file_ids.map(String))];
      }

      const booking = await loadBookingForUser(req.user, req.params.id);
      if (!booking) return res.status(404).json({ error: 'Booking not found' });

      await db.query('BEGIN');

      // Get the files to include
      let result;
      if (scope === 'selected') {
        result = await db.query(
          `SELECT f.id, f.file_name, f.file_size, f.r2_key
           FROM photo_selections ps
           JOIN files f ON f.id = ps.file_id
           WHERE ps.booking_id = $1 AND f.workspace_id = $2 AND ${AVAILABLE}
           ORDER BY f.file_name ASC
           LIMIT ${MAX_FILES}`,
          [booking.id, req.user.workspace_id]
        );
      } else {
        result = await db.query(
          `SELECT f.id, f.file_name, f.file_size, f.r2_key
           FROM files f
           WHERE f.booking_id = $1 AND f.workspace_id = $2 AND f.category = 'final'
             AND ${AVAILABLE}
             AND ($3::uuid[] IS NULL OR f.id = ANY($3::uuid[]))
           ORDER BY f.file_name ASC
           LIMIT ${MAX_FILES}`,
          [booking.id, req.user.workspace_id, ids]
        );
      }

      const files = result.rows;
      if (files.length === 0) {
        await db.query('ROLLBACK');
        return res.status(400).json({ error: 'No files to download' });
      }

      const totalBytes = files.reduce((sum, f) => sum + (Number(f.file_size) || 0), 0);
      if (totalBytes > MAX_ZIP_SIZE) {
        await db.query('ROLLBACK');
        return res.status(400).json({ error: 'Total size exceeds 5 GB limit' });
      }

      // Create ZIP job record
      const zipKey = `${req.user.workspace_id}/zips/${crypto.randomUUID()}.zip`;
      const zipResult = await db.query(
        `INSERT INTO zip_jobs (workspace_id, booking_id, requested_by, file_ids, status, r2_key, size_bytes, expires_at)
         VALUES ($1, $2, $3, $4, 'processing', $5, $6, NOW() + INTERVAL '24 hours')
         RETURNING id`,
        [req.user.workspace_id, booking.id, req.user.id, files.map(f => f.id), zipKey, totalBytes]
      );

      const zipJobId = zipResult.rows[0].id;
      await db.query('COMMIT');

      // Start ZIP generation in background
      generateZip(zipJobId, files, zipKey, req.user.workspace_id, req.user.id, pool, logUserActivity);

      return res.status(201).json({
        success: true,
        zipJobId,
        status: 'processing',
        fileCount: files.length,
        totalBytes,
      });
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      console.error('create zip job error:', error);
      return res.status(500).json({ error: 'Failed to create ZIP job' });
    } finally {
      db.release();
    }
  });

  // Get ZIP job status and download URL when ready
  app.get('/api/zip-jobs/:id', async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT * FROM zip_jobs
         WHERE id = $1 AND workspace_id = $2`,
        [req.params.id, req.user.workspace_id]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'ZIP job not found' });
      }

      const job = result.rows[0];

      if (job.status === 'ready') {
        const url = await getSignedUrl(
          r2,
          new GetObjectCommand({
            Bucket: BUCKET,
            Key: job.r2_key,
            ResponseContentDisposition: `attachment; filename="download-${job.id.slice(0, 8)}.zip"`,
          }),
          { expiresIn: DOWNLOAD_URL_TTL }
        );

        return res.json({
          success: true,
          status: job.status,
          url,
          expiresIn: DOWNLOAD_URL_TTL,
          sizeBytes: job.size_bytes,
          fileCount: job.file_ids.length,
        });
      }

      return res.json({
        success: true,
        status: job.status,
        error: job.error_message,
        fileCount: job.file_ids.length,
      });
    } catch (error) {
      console.error('get zip job error:', error);
      return res.status(500).json({ error: 'Failed to get ZIP job status' });
    }
  });
};

// Background function to generate ZIP
async function generateZip(zipJobId, files, zipKey, workspaceId, userId, pool, logUserActivity) {
  let passThrough;
  let uploadStream;

  try {
    const db = await pool.connect();

    try {
      // Create a PassThrough stream for archiver
      passThrough = require('stream').PassThrough();

      // Create archiver
      const archive = archiver('zip', {
        zlib: { level: 9 } // Maximum compression
      });

      archive.on('error', async (err) => {
        console.error('Archive error:', err);
        await db.query(
          `UPDATE zip_jobs SET status = 'failed', error_message = $1 WHERE id = $2`,
          [err.message, zipJobId]
        );
      });

      // Pipe archive to passThrough
      archive.pipe(passThrough);

      // Upload to R2
      const uploadPromise = r2.send(
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: zipKey,
          Body: passThrough,
          ContentType: 'application/zip',
        })
      );

      // Add files to archive
      const used = new Map();
      for (const file of files) {
        const cleanName = sanitizeFileName(file.file_name, used);
        const getObject = new GetObjectCommand({ Bucket: BUCKET, Key: file.r2_key });
        const s3Response = await r2.send(getObject);
        archive.append(s3Response.Body, { name: cleanName });
      }

      // Finalize archive
      await archive.finalize();

      // Wait for upload to complete
      await uploadPromise;

      // Update job status to ready
      await db.query(
        `UPDATE zip_jobs SET status = 'ready', updated_at = NOW() WHERE id = $1`,
        [zipJobId]
      );

      await logUserActivity({
        userId,
        action: 'zip_job_completed',
        description: `ZIP job ${zipJobId} completed with ${files.length} files`,
        req: null,
        workspaceId,
      });
    } catch (error) {
      console.error('ZIP generation error:', error);
      await db.query(
        `UPDATE zip_jobs SET status = 'failed', error_message = $1 WHERE id = $2`,
        [error.message, zipJobId]
      );
    } finally {
      db.release();
    }
  } catch (error) {
    console.error('ZIP generation fatal error:', error);
  }
}

function sanitizeFileName(name, used) {
  const clean = name.replace(/[\\/:*?"<>|]+/g, '_');
  const count = used.get(clean) ?? 0;
  used.set(clean, count + 1);
  if (count === 0) return clean;
  const dot = clean.lastIndexOf('.');
  return dot > 0 ? `${clean.slice(0, dot)} (${count})${clean.slice(dot)}` : `${clean} (${count})`;
}
