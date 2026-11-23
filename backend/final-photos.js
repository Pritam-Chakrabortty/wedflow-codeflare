// final-photos.js - Step 3 + Step 5
//   GET  /api/bookings/:id/final-photos    customer gallery of delivered (category 'final') photos
//   POST /api/bookings/:id/download-links  temporary R2 links; the browser builds the ZIP itself
//
// In server.js, after the photo-selections line:
//   require('./final-photos')(app, pool, { logUserActivity });

const { GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { r2, BUCKET } = require('./r2-files');

const VIEW_URL_TTL = 60 * 60;      // 1 hour
const LINK_TTL = 2 * 60 * 60;      // 2 hours: must outlast a big download
const MAX_FILES = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = function registerFinalPhotoRoutes(app, pool, { logUserActivity }) {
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

  // Customer view: final photos with preview links
  app.get('/api/bookings/:id/final-photos', async (req, res) => {
    try {
      const booking = await loadBookingForUser(req.user, req.params.id);
      if (!booking) return res.status(404).json({ error: 'Booking not found' });

      const result = await pool.query(
        `SELECT f.id, f.file_name, f.file_size, f.r2_key
         FROM files f
         WHERE f.booking_id = $1 AND f.workspace_id = $2
           AND f.category = 'final' AND f.file_type = 'photo' AND ${AVAILABLE}
         ORDER BY f.file_name ASC`,
        [booking.id, req.user.workspace_id]
      );

      const photos = await Promise.all(
        result.rows.map(async (row) => ({
          id: row.id,
          name: row.file_name,
          size: Number(row.file_size) || 0,
          url: await getSignedUrl(
            r2,
            new GetObjectCommand({ Bucket: BUCKET, Key: row.r2_key }),
            { expiresIn: VIEW_URL_TTL }
          ),
        }))
      );

      return res.json({ success: true, photos });
    } catch (error) {
      console.error('final-photos error:', error);
      return res.status(500).json({ error: 'Failed to load final photos' });
    }
  });

  // Links for the browser-side ZIP.
  //   scope 'selected': the customer's selected originals (staff only, for editing)
  //   scope 'final':    delivered final files (customer or staff); optional file_ids subset
  app.post('/api/bookings/:id/download-links', async (req, res) => {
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

      let result;
      if (scope === 'selected') {
        result = await pool.query(
          `SELECT f.id, f.file_name, f.file_size, f.r2_key
           FROM photo_selections ps
           JOIN files f ON f.id = ps.file_id
           WHERE ps.booking_id = $1 AND f.workspace_id = $2 AND ${AVAILABLE}
           ORDER BY f.file_name ASC
           LIMIT ${MAX_FILES}`,
          [booking.id, req.user.workspace_id]
        );
      } else {
        result = await pool.query(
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

      const files = await Promise.all(
        result.rows.map(async (row) => ({
          id: row.id,
          name: row.file_name,
          size: Number(row.file_size) || 0,
          url: await getSignedUrl(
            r2,
            new GetObjectCommand({ Bucket: BUCKET, Key: row.r2_key }),
            { expiresIn: LINK_TTL }
          ),
        }))
      );

      await logUserActivity({
        userId: req.user.id,
        action: 'zip_download_requested',
        description: `Requested ${files.length} ${scope} files for booking ${booking.id}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({
        success: true,
        files,
        totalBytes: files.reduce((sum, f) => sum + f.size, 0),
        expiresIn: LINK_TTL,
      });
    } catch (error) {
      console.error('download-links error:', error);
      return res.status(500).json({ error: 'Failed to create download links' });
    }
  });
};
