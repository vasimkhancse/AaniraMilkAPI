const express = require('express');
const router = express.Router();
const db = require('../db/pool');

function parseMonthStart(monthStr) {
  if (typeof monthStr === 'string' && /^\d{4}-\d{2}$/.test(monthStr.trim())) {
    return `${monthStr.trim()}-01`;
  }
  return null;
}

// GET /api/deliveries/meta - lightweight distinct dates & months for calendar dots and month selectors
router.get('/meta', async (req, res) => {
  try {
    const datesRes = await db.query(`
      SELECT TO_CHAR(sub.date, 'YYYY-MM-DD') as date
      FROM (SELECT DISTINCT date FROM deliveries) sub
      ORDER BY sub.date DESC
    `);
    const dates = datesRes.rows.map((r) => r.date).filter(Boolean);
    const months = Array.from(new Set(dates.map((d) => d.slice(0, 7))));
    res.json({ months, dates });
  } catch (err) {
    console.error('Error fetching delivery metadata:', err);
    res.status(500).json({ error: 'Failed to fetch delivery metadata', details: err.message });
  }
});

// GET deliveries with optional filters
router.get('/', async (req, res) => {
  try {
    const { date, shift, customerId, month, areaId, limit, offset } = req.query;
    let query = `
      SELECT 
        d.id,
        d.customer_id as "customerId",
        COALESCE(c.name, d.customer_name) as "customerName",
        TO_CHAR(d.date, 'YYYY-MM-DD') as "date",
        d.shift,
        d.qty::float as "qty",
        d.rate::float as "rate",
        d.amount::float as "amount",
        d.supply_boy_id as "supplyBoyId",
        COALESCE(c.area_id, d.area_id) as "areaId",
        d.recorded_at as "recordedAt"
      FROM deliveries d
      LEFT JOIN customers c ON d.customer_id = c.id
      WHERE 1=1
    `;
    const params = [];

    if (date) {
      params.push(date.slice(0, 10));
      query += ` AND d.date = $${params.length}::date`;
    }

    if (shift) {
      params.push(shift.toLowerCase());
      query += ` AND LOWER(d.shift) = $${params.length}`;
    }

    if (customerId) {
      params.push(customerId);
      query += ` AND d.customer_id = $${params.length}`;
    }

    const monthStart = parseMonthStart(month);
    if (monthStart) {
      params.push(monthStart);
      query += ` AND d.date >= $${params.length}::date AND d.date < ($${params.length}::date + INTERVAL '1 month')`;
    }

    if (areaId && areaId !== 'all') {
      params.push(areaId);
      query += ` AND COALESCE(c.area_id, d.area_id) = $${params.length}`;
    }

    query += ` ORDER BY d.date DESC, d.shift ASC, d.customer_name ASC`;

    // Guard against unbounded full-table scans when no scoping filter is passed
    const isScoped = Boolean(date || monthStart || customerId);
    const parsedLimit = limit ? parseInt(limit, 10) : null;
    if (parsedLimit && !isNaN(parsedLimit) && parsedLimit > 0) {
      params.push(Math.min(parsedLimit, 50000));
      query += ` LIMIT $${params.length}`;
    } else if (!isScoped) {
      params.push(5000);
      query += ` LIMIT $${params.length}`;
    }

    const parsedOffset = offset ? parseInt(offset, 10) : null;
    if (parsedOffset && !isNaN(parsedOffset) && parsedOffset >= 0) {
      params.push(parsedOffset);
      query += ` OFFSET $${params.length}`;
    }

    const result = await db.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching deliveries:', err);
    res.status(500).json({ error: 'Failed to fetch deliveries', details: err.message });
  }
});

// POST /api/deliveries/batch - batch save/upsert daily entries
router.post('/batch', async (req, res) => {
  try {
    const { entries, date, shift, supplyBoyId, areaId } = req.body;

    if (!Array.isArray(entries)) {
      return res.status(400).json({ error: 'Entries must be an array' });
    }

    const savedCount = await db.transaction(async (client) => {
      let count = 0;
      for (const item of entries) {
        const custId = item.customerId;
        const itemDate = item.date || date;
        const itemShift = item.shift || shift;
        const rawQty = item.qty !== undefined && item.qty !== null ? item.qty : 0;
        const qty = Math.max(0, parseFloat(rawQty) || 0);
        const rate = parseFloat(item.rate) || 60;
        const amount = Math.round(qty * rate);
        const sbId = item.supplyBoyId || supplyBoyId || 'admin';
        const aId = item.areaId || areaId || 'area-1';
        const custName = item.customerName || '';
        const entryId = item.id || `del-${custId}-${itemDate}-${itemShift.toLowerCase()}`;

        // Upsert delivery (0 is a valid quantity, not empty/null)
        await client.query(`
          INSERT INTO deliveries (
            id, customer_id, customer_name, date, shift, qty, rate, amount, supply_boy_id, area_id, recorded_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
          ON CONFLICT (customer_id, date, shift) DO UPDATE SET
            qty = EXCLUDED.qty,
            rate = EXCLUDED.rate,
            amount = EXCLUDED.amount,
            customer_name = COALESCE(EXCLUDED.customer_name, deliveries.customer_name),
            supply_boy_id = EXCLUDED.supply_boy_id,
            area_id = EXCLUDED.area_id,
            recorded_at = CURRENT_TIMESTAMP
        `, [
          entryId,
          custId,
          custName,
          itemDate,
          itemShift,
          qty,
          rate,
          amount,
          sbId,
          aId,
        ]);
        count++;
      }
      return count;
    });

    res.json({ success: true, count: savedCount, message: `Processed ${entries.length} entries successfully` });
  } catch (err) {
    console.error('Error saving deliveries batch:', err);
    res.status(500).json({ error: 'Failed to save deliveries batch', details: err.message });
  }
});

// DELETE single delivery
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await db.query('DELETE FROM deliveries WHERE id = $1', [id]);
    res.json({ success: true, id });
  } catch (err) {
    console.error('Error deleting delivery:', err);
    res.status(500).json({ error: 'Failed to delete delivery', details: err.message });
  }
});

module.exports = router;
