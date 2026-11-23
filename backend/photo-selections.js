// photo-selections.js - Step 2: customer selects photos from the raw originals
//
// In server.js, after the r2-files line:
//   require('./photo-selections')(app, pool, { logUserActivity });

const { GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { r2, BUCKET } = require('./r2-files');

const VIEW_URL_TTL = 60 * 60; // 1 hour
const SELECTABLE_CATEGORY = 'raw';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = function registerSelectionRoutes(app, pool, { logUserActivity }) {
  // staff/admin: any booking in the workspace; client: only their own booking
  async function loadBookingForUser(user, bookingId) {
    if (!UUID_RE.test(String(bookingId))) return null;

    if (user.role !== 'client') {
      const r = await pool.query(
        `SELECT id, selection_limit, selection_locked_at FROM bookings
         WHERE id = $1 AND workspace_id = $2`,
        [bookingId, user.workspace_id]
      );
      return r.rows[0] || null;
    }
    const r = await pool.query(
      `SELECT b.id, b.selection_limit, b.selection_locked_at
       FROM bookings b
       JOIN client c ON c.id = b.client_id AND c.workspace_id = b.workspace_id
       WHERE b.id = $1 AND b.workspace_id = $2 AND LOWER(c.email) = LOWER($3)`,
      [bookingId, user.workspace_id, user.email]
    );
    return r.rows[0] || null;
  }

  // Gallery: raw originals with temporary view URLs and the current selection
  app.get('/api/bookings/:id/gallery', async (req, res) => {
    try {
      const booking = await loadBookingForUser(req.user, req.params.id);
      if (!booking) return res.status(404).json({ error: 'Booking not found' });

      const result = await pool.query(
        `SELECT f.id, f.file_name, f.r2_key, (ps.id IS NOT NULL) AS selected
         FROM files f
         LEFT JOIN photo_selections ps ON ps.file_id = f.id AND ps.booking_id = f.booking_id
         WHERE f.booking_id = $1 AND f.workspace_id = $2
           AND f.category = $3 AND f.file_type = 'photo'
           AND f.status = 'active' AND f.upload_status = 'uploaded'
           AND f.storage_class <> 'glacier_deep_archive'
           AND f.r2_key IS NOT NULL
         ORDER BY f.file_name ASC`,
        [booking.id, req.user.workspace_id, SELECTABLE_CATEGORY]
      );

      const photos = await Promise.all(
        result.rows.map(async (row) => ({
          id: row.id,
          name: row.file_name,
          selected: row.selected,
          url: await getSignedUrl(
            r2,
            new GetObjectCommand({ Bucket: BUCKET, Key: row.r2_key }),
            { expiresIn: VIEW_URL_TTL }
          ),
        }))
      );

      return res.json({
        success: true,
        limit: booking.selection_limit,
        locked: !!booking.selection_locked_at,
        lockedAt: booking.selection_locked_at,
        isStaff: req.user.role !== 'client',
        photos,
      });
    } catch (error) {
      console.error('gallery error:', error);
      return res.status(500).json({ error: 'Failed to load gallery' });
    }
  });

  // Save the whole selection (idempotent: replaces the previous set)
  app.put('/api/bookings/:id/selections', async (req, res) => {
    const db = await pool.connect();
    try {
      const fileIds = Array.isArray(req.body.file_ids) ? [...new Set(req.body.file_ids.map(String))] : null;
      if (!fileIds || fileIds.some((id) => !UUID_RE.test(id))) {
        return res.status(400).json({ error: 'file_ids must be an array of file ids' });
      }

      const access = await loadBookingForUser(req.user, req.params.id);
      if (!access) return res.status(404).json({ error: 'Booking not found' });

      await db.query('BEGIN');
      // lock the booking row so two saves can't interleave
      const b = await db.query(
        `SELECT id, selection_limit, selection_locked_at FROM bookings
         WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [access.id, req.user.workspace_id]
      );
      const booking = b.rows[0];

      if (booking.selection_locked_at) {
        await db.query('ROLLBACK');
        return res.status(409).json({ error: 'Selection is already submitted and locked' });
      }
      if (fileIds.length > booking.selection_limit) {
        await db.query('ROLLBACK');
        return res.status(400).json({ error: `You can select at most ${booking.selection_limit} photos` });
      }

      if (fileIds.length > 0) {
        const valid = await db.query(
          `SELECT COUNT(*)::int AS n FROM files
           WHERE id = ANY($1::uuid[]) AND booking_id = $2 AND workspace_id = $3
             AND category = $4 AND status = 'active' AND upload_status = 'uploaded'`,
          [fileIds, booking.id, req.user.workspace_id, SELECTABLE_CATEGORY]
        );
        if (valid.rows[0].n !== fileIds.length) {
          await db.query('ROLLBACK');
          return res.status(400).json({ error: 'Some files are not selectable for this booking' });
        }
      }

      await db.query('DELETE FROM photo_selections WHERE booking_id = $1', [booking.id]);
      if (fileIds.length > 0) {
        await db.query(
          `INSERT INTO photo_selections (workspace_id, booking_id, file_id, selected_by)
           SELECT $1, $2, UNNEST($3::uuid[]), $4`,
          [req.user.workspace_id, booking.id, fileIds, req.user.id]
        );
      }
      await db.query('COMMIT');

      return res.json({ success: true, count: fileIds.length, limit: booking.selection_limit });
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      console.error('save selections error:', error);
      return res.status(500).json({ error: 'Failed to save selection' });
    } finally {
      db.release();
    }
  });

  // Customer submits: locks the selection so editing can begin
  app.post('/api/bookings/:id/selections/submit', async (req, res) => {
    try {
      const booking = await loadBookingForUser(req.user, req.params.id);
      if (!booking) return res.status(404).json({ error: 'Booking not found' });
      if (booking.selection_locked_at) {
        return res.status(409).json({ error: 'Selection was already submitted' });
      }

      const count = await pool.query(
        'SELECT COUNT(*)::int AS n FROM photo_selections WHERE booking_id = $1',
        [booking.id]
      );
      if (count.rows[0].n === 0) {
        return res.status(400).json({ error: 'Select at least one photo before submitting' });
      }

      await pool.query(
        `UPDATE bookings SET selection_locked_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [booking.id, req.user.workspace_id]
      );

      await logUserActivity({
        userId: req.user.id,
        action: 'photo_selection_submitted',
        description: `Submitted ${count.rows[0].n} selected photos for booking ${booking.id}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({ success: true, count: count.rows[0].n });
    } catch (error) {
      console.error('submit selections error:', error);
      return res.status(500).json({ error: 'Failed to submit selection' });
    }
  });

  // Staff / Photographer: Export selected photo filenames for local SSD editing (Step 3)
  app.get('/api/bookings/:id/selections/export', async (req, res) => {
    try {
      const booking = await loadBookingForUser(req.user, req.params.id);
      if (!booking) return res.status(404).json({ error: 'Booking not found' });

      if (req.user.role === 'client') {
        return res.status(403).json({ error: 'Only staff can export selection lists for editing' });
      }

      const format = (req.query.format || 'txt').toLowerCase();

      const result = await pool.query(
        `SELECT f.file_name, f.file_size
         FROM photo_selections ps
         JOIN files f ON f.id = ps.file_id
         WHERE ps.booking_id = $1 AND ps.workspace_id = $2
         ORDER BY f.file_name ASC`,
        [booking.id, req.user.workspace_id]
      );

      const fileNames = result.rows.map((r) => r.file_name);

      if (format === 'json') {
        return res.json({
          success: true,
          bookingId: booking.id,
          count: fileNames.length,
          files: result.rows,
        });
      }

      // Plain text list of file names (1 per line) - easy to paste into Lightroom filter / Finder / Explorer search
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="selected_photos_${booking.id.slice(0, 8)}.txt"`
      );
      return res.send(fileNames.join('\n'));
    } catch (error) {
      console.error('export selections error:', error);
      return res.status(500).json({ error: 'Failed to export selection' });
    }
  });

  // Admin: reopen a locked selection (e.g. customer asks to change)
  app.post('/api/bookings/:id/selections/unlock', async (req, res) => {
    try {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin access required' });
      }
      const r = await pool.query(
        `UPDATE bookings SET selection_locked_at = NULL, updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2 RETURNING id`,
        [req.params.id, req.user.workspace_id]
      );
      if (r.rows.length === 0) return res.status(404).json({ error: 'Booking not found' });

      await logUserActivity({
        userId: req.user.id,
        action: 'photo_selection_unlocked',
        description: `Unlocked photo selection for booking ${req.params.id}`,
        req,
        workspaceId: req.user.workspace_id,
      });

      return res.json({ success: true });
    } catch (error) {
      console.error('unlock selections error:', error);
      return res.status(500).json({ error: 'Failed to unlock selection' });
    }
  });
};
