// r2-files.js - presigned upload/download against Cloudflare R2
//
// Install:  npm i @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
// Env:      CLOUDFLARE_R2_ACCOUNT_ID, CLOUDFLARE_R2_ACCESS_KEY_ID,
//           CLOUDFLARE_R2_SECRET_ACCESS_KEY, CLOUDFLARE_R2_BUCKET
//
// Mount in server.js AFTER app.use('/api', requireAuth / requireWorkspaceAccess):
//   require('./r2-files')(app, pool, { logUserActivity });
//
// Bucket CORS must allow PUT/GET/HEAD from your Angular origin(s)
// and expose the ETag header.

const crypto = require('crypto');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const R2_ACCOUNT_ID = process.env.CLOUDFLARE_R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
const BUCKET = process.env.CLOUDFLARE_R2_BUCKET;

if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !BUCKET) {
  console.error('R2 env vars missing: check CLOUDFLARE_R2_ACCOUNT_ID, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY, _BUCKET');
}

const UPLOAD_URL_TTL = 15 * 60; // seconds
const DOWNLOAD_URL_TTL = 10 * 60;
const MAX_FILE_BYTES = 200 * 1024 * 1024; // 200 MB per file; raise for RAW/video if needed

const r2 = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

const ALLOWED_CATEGORIES = ['raw', 'edited', 'album', 'final', 'other'];

function safeName(name) {
  return String(name).replace(/[^\w.\-]+/g, '_').slice(0, 150);
}

module.exports = registerR2Routes;
module.exports.r2 = r2;
module.exports.BUCKET = BUCKET;

function registerR2Routes(app, pool, { logUserActivity }) {
  // Staff/admin: any booking in the workspace.
  // Client: only bookings belonging to the client record with their email.
  async function canAccessBooking(user, bookingId) {
    if (user.role !== 'client') {
      const r = await pool.query(
        'SELECT 1 FROM bookings WHERE id = $1 AND workspace_id = $2',
        [bookingId, user.workspace_id]
      );
      return r.rows.length > 0;
    }
    const r = await pool.query(
      `SELECT 1 FROM bookings b
       JOIN client c ON c.id = b.client_id AND c.workspace_id = b.workspace_id
       WHERE b.id = $1 AND b.workspace_id = $2 AND LOWER(c.email) = LOWER($3)`,
      [bookingId, user.workspace_id, user.email]
    );
    return r.rows.length > 0;
  }

  // Step 1 / 4: ask for a presigned PUT URL (staff only)
  app.post('/api/files/presign-upload', async (req, res) => {
    try {
      if (req.user.role === 'client') {
        return res.status(403).json({ error: 'Clients cannot upload files' });
      }

      const { booking_id, file_name, content_type, file_size, category, file_type } = req.body;
      if (!booking_id || !file_name || !file_size) {
        return res.status(400).json({ error: 'booking_id, file_name and file_size are required' });
      }
      const size = Number(file_size);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_FILE_BYTES) {
        return res.status(400).json({ error: 'Invalid file size' });
      }
      const cat = ALLOWED_CATEGORIES.includes(category) ? category : 'other';

      if (!(await canAccessBooking(req.user, booking_id))) {
        return res.status(400).json({ error: 'Booking not found in this workspace' });
      }

      const key = `${req.user.workspace_id}/${booking_id}/${cat}/${crypto.randomUUID()}-${safeName(file_name)}`;

      // Use r2_infrequent for final photos, standard for everything else
      const storageClass = cat === 'final' ? 'r2_infrequent' : 'r2_standard';

      const ins = await pool.query(
        `INSERT INTO files (workspace_id, booking_id, file_name, file_type, category,
                            storage_path, r2_key, content_type, file_size,
                            storage_class, upload_status, status)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,'pending','active')
         RETURNING id`,
        [req.user.workspace_id, booking_id, String(file_name).trim(), file_type || null,
         cat, key, content_type || 'application/octet-stream', size, storageClass]
      );

      const uploadUrl = await getSignedUrl(
        r2,
        new PutObjectCommand({
          Bucket: BUCKET,
          Key: key,
          ContentType: content_type || 'application/octet-stream',
          ContentLength: size,
        }),
        { expiresIn: UPLOAD_URL_TTL }
      );

      return res.status(201).json({ success: true, fileId: ins.rows[0].id, uploadUrl, expiresIn: UPLOAD_URL_TTL });
    } catch (error) {
      console.error('presign-upload error:', error);
      return res.status(500).json({ error: 'Failed to create upload URL' });
    }
  });

  // After the browser finishes the PUT, verify the object really exists
  app.post('/api/files/:id/confirm-upload', async (req, res) => {
    try {
      const f = await pool.query(
        `SELECT id, r2_key, booking_id, file_name FROM files
         WHERE id = $1 AND workspace_id = $2 AND upload_status = 'pending'`,
        [req.params.id, req.user.workspace_id]
      );
      if (f.rows.length === 0) return res.status(404).json({ error: 'Pending file not found' });
      if (!(await canAccessBooking(req.user, f.rows[0].booking_id)) || req.user.role === 'client') {
        return res.status(403).json({ error: 'Not allowed' });
      }

      let head;
      try {
        head = await r2.send(new HeadObjectCommand({ Bucket: BUCKET, Key: f.rows[0].r2_key }));
      } catch {
        await pool.query(`UPDATE files SET upload_status = 'failed' WHERE id = $1`, [req.params.id]);
        return res.status(409).json({ error: 'Object not found in storage; upload failed' });
      }

      const updated = await pool.query(
        `UPDATE files SET upload_status = 'uploaded', file_size = $1 WHERE id = $2 RETURNING *`,
        [head.ContentLength, req.params.id]
      );

      await logUserActivity({
        userId: req.user.id,
        action: 'file_uploaded',
        description: `Uploaded ${f.rows[0].file_name}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({ success: true, file: updated.rows[0] });
    } catch (error) {
      console.error('confirm-upload error:', error);
      return res.status(500).json({ error: 'Failed to confirm upload' });
    }
  });

  // Step 5 (single file): short-lived presigned GET; browser downloads straight from R2
  app.get('/api/files/:id/download-url', async (req, res) => {
    try {
      const f = await pool.query(
        `SELECT * FROM files
         WHERE id = $1 AND workspace_id = $2 AND status = 'active' AND upload_status = 'uploaded'`,
        [req.params.id, req.user.workspace_id]
      );
      if (f.rows.length === 0) return res.status(404).json({ error: 'File not found or not available' });
      const file = f.rows[0];

      if (!file.r2_key) {
        return res.status(409).json({ error: 'This is an old record with no stored file. Please upload it again.' });
      }

      if (!(await canAccessBooking(req.user, file.booking_id))) {
        return res.status(403).json({ error: 'Not allowed' });
      }
      if (file.storage_class === 'glacier_deep_archive') {
        return res.status(409).json({ error: 'File is archived. Request a restore first.' });
      }

      const url = await getSignedUrl(
        r2,
        new GetObjectCommand({
          Bucket: BUCKET,
          Key: file.r2_key,
          ResponseContentDisposition: `attachment; filename="${safeName(file.file_name)}"`,
        }),
        { expiresIn: DOWNLOAD_URL_TTL }
      );

      await logUserActivity({
        userId: req.user.id,
        action: 'file_downloaded',
        description: `Downloaded ${file.file_name}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({ success: true, url, expiresIn: DOWNLOAD_URL_TTL });
    } catch (error) {
      console.error('download-url error:', error);
      return res.status(500).json({ error: 'Failed to create download URL' });
    }
  });

  // Delete a file (staff only)
  app.delete('/api/files/:id', async (req, res) => {
    try {
      if (req.user.role === 'client') {
        return res.status(403).json({ error: 'Clients cannot delete files' });
      }

      const f = await pool.query(
        `SELECT id, r2_key, booking_id, file_name FROM files
         WHERE id = $1 AND workspace_id = $2 AND status != 'deleted'`,
        [req.params.id, req.user.workspace_id]
      );

      if (f.rows.length === 0) return res.status(404).json({ error: 'File not found' });
      const file = f.rows[0];

      if (!(await canAccessBooking(req.user, file.booking_id))) {
        return res.status(403).json({ error: 'Not allowed' });
      }

      // Delete from R2 if it has an r2_key
      if (file.r2_key) {
        try {
          const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
          await r2.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: file.r2_key }));
        } catch (r2Error) {
          console.error('R2 delete error (continuing with DB delete):', r2Error);
        }
      }

      // Mark as deleted in database (soft delete)
      await pool.query(
        `UPDATE files SET status = 'deleted', updated_at = NOW() WHERE id = $1`,
        [req.params.id]
      );

      await logUserActivity({
        userId: req.user.id,
        action: 'file_deleted',
        description: `Deleted file ${file.file_name}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({ success: true, message: 'File deleted successfully' });
    } catch (error) {
      console.error('delete file error:', error);
      return res.status(500).json({ error: 'Failed to delete file' });
    }
  });
}
