const express = require('express');
const router = express.Router();
const db = require('../db/pool');

function normalizeYearMonth(month) {
  if (typeof month === 'string' && /^\d{4}-\d{2}$/.test(month.trim())) {
    return month.trim();
  }
  return new Date().toISOString().slice(0, 7);
}

// GET /api/reports/monthly-summary?month=YYYY-MM&areaId=...
router.get('/monthly-summary', async (req, res) => {
  try {
    const { month, areaId } = req.query;
    const targetMonth = normalizeYearMonth(month); // 'YYYY-MM'
    const monthStart = `${targetMonth}-01`;

    // Get all active customers first (optionally filtered by area)
    let custQuery = `
      SELECT 
        c.id as "customerId",
        c.name as "customerName",
        c.phone,
        c.area_id as "areaId",
        c.price_per_liter::float as "pricePerLiter",
        COALESCE(c.sequence, 0)::int as "sequence"
      FROM customers c
      WHERE c.active = true
    `;
    const custParams = [];
    if (areaId && areaId !== 'all') {
      custParams.push(areaId);
      custQuery += ` AND c.area_id = $${custParams.length}`;
    }
    custQuery += ` ORDER BY COALESCE(c.sequence, 0) ASC, c.name ASC`;

    // Aggregate monthly deliveries directly in PostgreSQL using indexed date range
    let aggQuery = `
      SELECT 
        d.customer_id as "customerId",
        MAX(COALESCE(c.name, d.customer_name)) as "customerName",
        COALESCE(c.area_id, MAX(d.area_id)) as "areaId",
        COALESCE(c.sequence, 0)::int as "sequence",
        COALESCE(SUM(d.qty), 0)::float as "totalMilk",
        COALESCE(SUM(d.amount), 0)::float as "totalAmount",
        COUNT(d.id)::int as "deliveryCount"
      FROM deliveries d
      LEFT JOIN customers c ON d.customer_id = c.id
      WHERE d.date >= $1::date
        AND d.date < ($1::date + INTERVAL '1 month')
    `;
    const aggParams = [monthStart];

    if (areaId && areaId !== 'all') {
      aggParams.push(areaId);
      aggQuery += ` AND COALESCE(c.area_id, d.area_id) = $2`;
    }

    aggQuery += ` GROUP BY d.customer_id, c.area_id, c.sequence`;

    const [customersResult, aggResult] = await Promise.all([
      db.query(custQuery, custParams),
      db.query(aggQuery, aggParams),
    ]);
    const customers = customersResult.rows;
    const aggregatedRows = aggResult.rows;

    const customerMap = {};
    customers.forEach((c) => {
      customerMap[c.customerId] = {
        customerId: c.customerId,
        customerName: c.customerName,
        phone: c.phone || '',
        areaId: c.areaId,
        sequence: c.sequence || 0,
        totalMilk: 0,
        totalAmount: 0,
        deliveryCount: 0,
      };
    });

    aggregatedRows.forEach((row) => {
      if (!customerMap[row.customerId]) {
        customerMap[row.customerId] = {
          customerId: row.customerId,
          customerName: row.customerName || 'Customer',
          phone: '',
          areaId: row.areaId || 'area-1',
          sequence: row.sequence || 0,
          totalMilk: 0,
          totalAmount: 0,
          deliveryCount: 0,
        };
      }
      const item = customerMap[row.customerId];
      item.totalMilk = Math.round(Number(row.totalMilk || 0) * 100) / 100;
      item.totalAmount = Math.round(Number(row.totalAmount || 0));
      item.deliveryCount = Number(row.deliveryCount || 0);
    });

    const customerSummaries = Object.values(customerMap)
      .sort((a, b) => (a.sequence || 0) - (b.sequence || 0) || a.customerName.localeCompare(b.customerName));

    const grandTotalMilk = customerSummaries.reduce((sum, c) => sum + c.totalMilk, 0);
    const grandTotalAmount = customerSummaries.reduce((sum, c) => sum + c.totalAmount, 0);
    const activeCustomersCount = customerSummaries.filter((c) => c.totalMilk > 0).length || customerSummaries.length;

    res.json({
      month: targetMonth,
      totalCustomers: activeCustomersCount,
      totalMilk: Math.round(grandTotalMilk * 100) / 100,
      totalAmount: grandTotalAmount,
      customerSummaries,
    });
  } catch (err) {
    console.error('Error generating monthly summary:', err);
    res.status(500).json({ error: 'Failed to generate monthly summary', details: err.message });
  }
});

// GET /api/reports/monthly-area-matrix?month=YYYY-MM&areaId=...
router.get('/monthly-area-matrix', async (req, res) => {
  try {
    const { month, areaId } = req.query;
    const targetMonth = normalizeYearMonth(month); // 'YYYY-MM'
    const monthStart = `${targetMonth}-01`;

    // Compute days in month
    const [yearStr, monthStr] = targetMonth.split('-');
    const year = parseInt(yearStr, 10);
    const monthNum = parseInt(monthStr, 10);
    const daysInMonth = new Date(year, monthNum, 0).getDate();

    // Fetch areas
    const areasRes = await db.query(`SELECT id, name, short_name as "shortName" FROM areas ORDER BY id ASC`);
    let areas = areasRes.rows;
    if (areaId && areaId !== 'all') {
      areas = areas.filter(a => a.id === areaId);
    }

    // Fetch customers
    let custQuery = `
      SELECT 
        c.id as "customerId",
        c.name as "customerName",
        c.phone,
        c.area_id as "areaId",
        COALESCE(c.sequence, 0)::int as "sequence",
        c.price_per_liter::float as "pricePerLiter"
      FROM customers c
      WHERE c.active = true
    `;
    const custParams = [];
    if (areaId && areaId !== 'all') {
      custParams.push(areaId);
      custQuery += ` AND c.area_id = $1`;
    }
    custQuery += ` ORDER BY COALESCE(c.sequence, 0) ASC, c.name ASC`;
    const custRes = await db.query(custQuery, custParams);
    const customers = custRes.rows;

    // Fetch daily totals per customer for month (uses indexed date range)
    let delQuery = `
      SELECT 
        d.customer_id as "customerId",
        TO_CHAR(d.date, 'YYYY-MM-DD') as "date",
        COALESCE(SUM(d.qty), 0)::float as "qty"
      FROM deliveries d
      LEFT JOIN customers c ON d.customer_id = c.id
      WHERE d.date >= $1::date
        AND d.date < ($1::date + INTERVAL '1 month')
    `;
    const delParams = [monthStart];
    if (areaId && areaId !== 'all') {
      delParams.push(areaId);
      delQuery += ` AND COALESCE(c.area_id, d.area_id) = $2`;
    }
    delQuery += ` GROUP BY d.customer_id, d.date`;
    const delRes = await db.query(delQuery, delParams);
    const deliveries = delRes.rows;

    // Map deliveries: { customerId: { 'YYYY-MM-DD': totalDayQty, totalAmount } }
    const deliveryMap = {};
    deliveries.forEach(d => {
      if (!deliveryMap[d.customerId]) deliveryMap[d.customerId] = {};
      const cur = deliveryMap[d.customerId][d.date] || 0;
      deliveryMap[d.customerId][d.date] = Math.round((cur + Number(d.qty || 0)) * 100) / 100;
    });

    // Group customers by area
    const areaMap = {};
    areas.forEach(a => {
      areaMap[a.id] = {
        areaId: a.id,
        areaName: a.name,
        customers: [],
        dayTotals: Array(daysInMonth).fill(0),
        totalMilk: 0,
        totalAmount: 0,
      };
    });

    // Default fallback area for unassigned
    const defaultAreaId = areas[0]?.id || 'area-1';

    customers.forEach(c => {
      const aId = c.areaId && areaMap[c.areaId] ? c.areaId : defaultAreaId;
      if (!areaMap[aId]) {
        areaMap[aId] = {
          areaId: aId,
          areaName: aId,
          customers: [],
          dayTotals: Array(daysInMonth).fill(0),
          totalMilk: 0,
          totalAmount: 0,
        };
      }

      const dailyQuantities = [];
      let custTotalMilk = 0;
      const custDeliveryMap = deliveryMap[c.customerId] || {};

      for (let day = 1; day <= daysInMonth; day++) {
        const dayStr = String(day).padStart(2, '0');
        const dateKey = `${targetMonth}-${dayStr}`;
        const dayQty = custDeliveryMap[dateKey] || 0;
        dailyQuantities.push(dayQty);
        custTotalMilk += dayQty;
        areaMap[aId].dayTotals[day - 1] += dayQty;
      }

      custTotalMilk = Math.round(custTotalMilk * 100) / 100;
      const rate = Number(c.pricePerLiter) || 60;
      const custTotalAmount = Math.round(custTotalMilk * rate);

      areaMap[aId].totalMilk += custTotalMilk;
      areaMap[aId].totalAmount += custTotalAmount;

      areaMap[aId].customers.push({
        ...c,
        dailyQuantities,
        totalMilk: custTotalMilk,
        totalAmount: custTotalAmount,
      });
    });

    // Compute grand totals
    const grandDayTotals = Array(daysInMonth).fill(0);
    let grandTotalMilk = 0;
    let grandTotalAmount = 0;

    const areaList = Object.values(areaMap).map(a => {
      a.totalMilk = Math.round(a.totalMilk * 100) / 100;
      a.dayTotals = a.dayTotals.map(v => Math.round(v * 100) / 100);
      a.dayTotals.forEach((val, idx) => {
        grandDayTotals[idx] += val;
      });
      grandTotalMilk += a.totalMilk;
      grandTotalAmount += a.totalAmount;
      return a;
    });

    res.json({
      month: targetMonth,
      daysInMonth,
      areas: areaList,
      grandTotals: {
        dayTotals: grandDayTotals.map(v => Math.round(v * 100) / 100),
        totalMilk: Math.round(grandTotalMilk * 100) / 100,
        totalAmount: grandTotalAmount,
      },
    });
  } catch (err) {
    console.error('Error generating monthly area matrix:', err);
    res.status(500).json({ error: 'Failed to generate monthly area matrix', details: err.message });
  }
});

// GET /api/reports/customer-bill?customerId=...&month=YYYY-MM
router.get('/customer-bill', async (req, res) => {
  try {
    const { customerId, month } = req.query;
    if (!customerId) {
      return res.status(400).json({ error: 'customerId is required' });
    }

    const targetMonth = normalizeYearMonth(month);
    const monthStart = `${targetMonth}-01`;

    // Get customer details
    const custResult = await db.query(`
      SELECT 
        id, 
        name, 
        phone, 
        area_id as "areaId", 
        default_morning_qty::float as "defaultMorningQty", 
        default_evening_qty::float as "defaultEveningQty", 
        price_per_liter::float as "pricePerLiter"
      FROM customers 
      WHERE id = $1
    `, [customerId]);

    const customer = custResult.rows[0] || {
      id: customerId,
      name: 'Customer',
      phone: '',
      pricePerLiter: 60,
    };

    // Get all delivery entries for this customer in target month
    const delResult = await db.query(`
      SELECT 
        id,
        customer_id as "customerId",
        customer_name as "customerName",
        TO_CHAR(date, 'YYYY-MM-DD') as "date",
        shift,
        qty::float as "qty",
        rate::float as "rate",
        amount::float as "amount",
        supply_boy_id as "supplyBoyId",
        area_id as "areaId",
        recorded_at as "recordedAt"
      FROM deliveries
      WHERE customer_id = $1
        AND date >= $2::date
        AND date < ($2::date + INTERVAL '1 month')
      ORDER BY date ASC, shift ASC
    `, [customerId, monthStart]);

    const entries = delResult.rows;
    const totalMilk = entries.reduce((sum, e) => sum + Number(e.qty || 0), 0);
    const totalAmount = entries.reduce((sum, e) => sum + Number(e.amount || 0), 0);

    res.json({
      customer,
      month: targetMonth,
      entries,
      totalMilk: Math.round(totalMilk * 100) / 100,
      totalAmount: Math.round(totalAmount),
    });
  } catch (err) {
    console.error('Error generating customer bill:', err);
    res.status(500).json({ error: 'Failed to generate customer bill', details: err.message });
  }
});

module.exports = router;
