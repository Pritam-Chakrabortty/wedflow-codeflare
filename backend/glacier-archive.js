// glacier-archive.js - AWS S3 Glacier Deep Archive integration for WedFlow
//
// Plan Step 6: Long-term archival
// Handles streaming objects from Cloudflare R2 into AWS S3 Glacier Deep Archive (DEEP_ARCHIVE)
// and initiating / checking status of Glacier restores.
//
// Mount in server.js:
//   require('./glacier-archive')(app, pool, { logUserActivity });

const {
  S3Client,
  PutObjectCommand,
  RestoreObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { r2, BUCKET: R2_BUCKET } = require('./r2-files');

const AWS_REGION = process.env.AWS_REGION || 'ap-south-1';
const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID;
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY;
const GLACIER_BUCKET = process.env.AWS_GLACIER_BUCKET;

let s3Glacier = null;
if (AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY && GLACIER_BUCKET) {
  s3Glacier = new S3Client({
    region: AWS_REGION,
    credentials: {
      accessKeyId: AWS_ACCESS_KEY_ID,
      secretAccessKey: AWS_SECRET_ACCESS_KEY,
    },
  });
} else {
  console.warn('[Glacier] AWS S3 Glacier env vars missing: check AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_GLACIER_BUCKET');
}

module.exports = function registerGlacierRoutes(app, pool, { logUserActivity }) {
  // Archive a single file or booking's files into AWS S3 Glacier Deep Archive
  app.put('/api/files/:id/archive', async (req, res) => {
    try {
      if (req.user.role !== 'admin' && req.user.role !== 'superadmin') {
        return res.status(403).json({ error: 'Admin access required to archive files' });
      }

      if (!s3Glacier || !GLACIER_BUCKET) {
        return res.status(503).json({ error: 'AWS Glacier storage is not configured on this server' });
      }

      const fileResult = await pool.query(
        `SELECT id, workspace_id, booking_id, file_name, r2_key, file_size, content_type, status, storage_class
         FROM files
         WHERE id = $1 AND workspace_id = $2 AND status = 'active'`,
        [req.params.id, req.user.workspace_id]
      );

      if (fileResult.rows.length === 0) {
        return res.status(404).json({ error: 'Active file not found in workspace' });
      }

      const file = fileResult.rows[0];
      if (!file.r2_key) {
        return res.status(400).json({ error: 'File has no physical object in R2 to archive' });
      }

      const glacierKey = `archives/${file.workspace_id}/${file.booking_id}/${file.id}-${file.file_name}`;

      // 1. Stream from R2
      const r2Object = await r2.send(new GetObjectCommand({
        Bucket: R2_BUCKET,
        Key: file.r2_key,
      }));

      // 2. Upload to S3 with StorageClass: DEEP_ARCHIVE
      await s3Glacier.send(new PutObjectCommand({
        Bucket: GLACIER_BUCKET,
        Key: glacierKey,
        Body: r2Object.Body,
        ContentType: file.content_type || 'application/octet-stream',
        StorageClass: 'DEEP_ARCHIVE',
      }));

      // 3. Record in archives table
      const archiveRecord = await pool.query(
        `INSERT INTO archives (workspace_id, booking_id, s3_bucket, s3_key, size_bytes, file_count, status, archived_at)
         VALUES ($1, $2, $3, $4, $5, 1, 'archived', NOW())
         RETURNING id`,
        [file.workspace_id, file.booking_id, GLACIER_BUCKET, glacierKey, file.file_size]
      );

      // 4. Update file record
      const updatedFile = await pool.query(
        `UPDATE files
         SET status = 'archived',
             storage_class = 'glacier_deep_archive',
             archive_id = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [archiveRecord.rows[0].id, file.id]
      );

      // 5. Delete from Cloudflare R2 to save hot storage costs
      try {
        const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
        await r2.send(new DeleteObjectCommand({
          Bucket: R2_BUCKET,
          Key: file.r2_key,
        }));
      } catch (delErr) {
        console.warn('Failed to delete archived file from R2:', delErr.message);
      }

      await logUserActivity({
        userId: req.user.id,
        action: 'file_archived_glacier',
        description: `Moved ${file.file_name} to AWS S3 Glacier Deep Archive`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({
        success: true,
        message: 'File successfully archived to AWS Glacier Deep Archive',
        file: updatedFile.rows[0],
      });
    } catch (error) {
      console.error('Archive file error:', error);
      return res.status(500).json({ error: error.message || 'Failed to archive file to Glacier' });
    }
  });

  // Request Restore from AWS Glacier Deep Archive (takes 12-48 hours for Bulk/Standard)
  app.put('/api/files/:id/restore', async (req, res) => {
    try {
      if (req.user.role !== 'admin' && req.user.role !== 'superadmin') {
        return res.status(403).json({ error: 'Admin access required to restore files' });
      }

      if (!s3Glacier || !GLACIER_BUCKET) {
        return res.status(503).json({ error: 'AWS Glacier storage is not configured on this server' });
      }

      const fileResult = await pool.query(
        `SELECT f.id, f.file_name, f.workspace_id, f.booking_id, f.status, f.storage_class, a.s3_bucket, a.s3_key, a.status as archive_status
         FROM files f
         LEFT JOIN archives a ON a.id = f.archive_id
         WHERE f.id = $1 AND f.workspace_id = $2`,
        [req.params.id, req.user.workspace_id]
      );

      if (fileResult.rows.length === 0) {
        return res.status(404).json({ error: 'File not found' });
      }

      const file = fileResult.rows[0];
      if (file.status !== 'archived' && file.status !== 'restoring') {
        return res.status(400).json({ error: `File status is '${file.status}'; not archived` });
      }

      const s3Key = file.s3_key;
      const s3Bucket = file.s3_bucket || GLACIER_BUCKET;

      if (!s3Key) {
        return res.status(400).json({ error: 'Archive S3 key not found for file' });
      }

      // Check current restore state via HeadObject
      let head;
      try {
        head = await s3Glacier.send(new HeadObjectCommand({ Bucket: s3Bucket, Key: s3Key }));
      } catch (headErr) {
        return res.status(404).json({ error: 'Archive object not found in AWS S3' });
      }

      // head.Restore example: 'ongoing-request="true"' or 'ongoing-request="false", expiry-date="..."'
      if (head.Restore) {
        if (head.Restore.includes('ongoing-request="true"')) {
          await pool.query(`UPDATE files SET status = 'restoring' WHERE id = $1`, [file.id]);
          return res.json({
            success: true,
            status: 'restoring',
            message: 'Glacier restore is already in progress. Deep Archive typically takes 12-48 hours.',
          });
        }

        if (head.Restore.includes('ongoing-request="false"')) {
          // Already restored and temporarily accessible in S3
          await pool.query(
            `UPDATE files SET status = 'active', storage_class = 'r2_standard', updated_at = NOW() WHERE id = $1`,
            [file.id]
          );
          return res.json({
            success: true,
            status: 'restored',
            message: 'File has been restored and is ready.',
          });
        }
      }

      // Request restore: 7 days temporary availability using Standard tier
      await s3Glacier.send(new RestoreObjectCommand({
        Bucket: s3Bucket,
        Key: s3Key,
        RestoreRequest: {
          Days: 7,
          GlacierJobParameters: {
            Tier: 'Standard', // Standard for Deep Archive: 12 hours
          },
        },
      }));

      await pool.query(
        `UPDATE files SET status = 'restoring', updated_at = NOW() WHERE id = $1`,
        [file.id]
      );

      if (file.archive_id) {
        await pool.query(
          `UPDATE archives SET status = 'restoring', restore_requested_at = NOW() WHERE id = $1`,
          [file.archive_id]
        );
      }

      await logUserActivity({
        userId: req.user.id,
        action: 'glacier_restore_requested',
        description: `Initiated Glacier restore for ${file.file_name}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({
        success: true,
        status: 'restoring',
        message: 'Restore request submitted to AWS Glacier Deep Archive (Standard Tier: ~12 hours).',
      });
    } catch (error) {
      console.error('Glacier restore error:', error);
      return res.status(500).json({ error: error.message || 'Failed to initiate restore' });
    }
  });

  // Archive all raw originals for a booking once editing/delivery is complete
  app.post('/api/bookings/:id/archive-originals', async (req, res) => {
    try {
      if (req.user.role !== 'admin' && req.user.role !== 'superadmin') {
        return res.status(403).json({ error: 'Admin access required' });
      }

      if (!s3Glacier || !GLACIER_BUCKET) {
        return res.status(503).json({ error: 'AWS Glacier storage is not configured' });
      }

      const bookingId = req.params.id;
      const rawFiles = await pool.query(
        `SELECT id, file_name, r2_key, file_size, content_type
         FROM files
         WHERE booking_id = $1 AND workspace_id = $2
           AND category = 'raw' AND status = 'active' AND upload_status = 'uploaded'
           AND r2_key IS NOT NULL`,
        [bookingId, req.user.workspace_id]
      );

      if (rawFiles.rows.length === 0) {
        return res.status(400).json({ error: 'No active raw original files found to archive for this booking' });
      }

      let count = 0;
      let totalBytes = 0;
      const errors = [];

      for (const file of rawFiles.rows) {
        try {
          const glacierKey = `archives/${req.user.workspace_id}/${bookingId}/${file.id}-${file.file_name}`;

          const r2Object = await r2.send(new GetObjectCommand({
            Bucket: R2_BUCKET,
            Key: file.r2_key,
          }));

          await s3Glacier.send(new PutObjectCommand({
            Bucket: GLACIER_BUCKET,
            Key: glacierKey,
            Body: r2Object.Body,
            ContentType: file.content_type || 'application/octet-stream',
            StorageClass: 'DEEP_ARCHIVE',
          }));

          const archRes = await pool.query(
            `INSERT INTO archives (workspace_id, booking_id, s3_bucket, s3_key, size_bytes, file_count, status, archived_at)
             VALUES ($1, $2, $3, $4, $5, 1, 'archived', NOW())
             RETURNING id`,
            [req.user.workspace_id, bookingId, GLACIER_BUCKET, glacierKey, file.file_size]
          );

          await pool.query(
            `UPDATE files
             SET status = 'archived',
                 storage_class = 'glacier_deep_archive',
                 archive_id = $1,
                 updated_at = NOW()
             WHERE id = $2`,
            [archRes.rows[0].id, file.id]
          );

          // Remove hot copy from R2
          try {
            const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
            await r2.send(new DeleteObjectCommand({
              Bucket: R2_BUCKET,
              Key: file.r2_key,
            }));
          } catch (_) {}

          count++;
          totalBytes += Number(file.file_size) || 0;
        } catch (fErr) {
          errors.push({ fileId: file.id, name: file.file_name, error: fErr.message });
        }
      }

      await logUserActivity({
        userId: req.user.id,
        action: 'booking_raws_archived',
        description: `Archived ${count} raw files (${totalBytes} bytes) for booking ${bookingId}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({
        success: true,
        archivedCount: count,
        totalBytes,
        errors: errors.length > 0 ? errors : undefined,
      });
    } catch (error) {
      console.error('Archive booking originals error:', error);
      return res.status(500).json({ error: error.message || 'Failed to archive booking originals' });
    }
  });
};
