const db = require('../models/db');
const { resolveInventoryGlAccountId } = require('../helpers/glHelper');

function isAdminRole(roleValue) {
  const normalizedRole = String(roleValue || '').trim().toLowerCase();
  return normalizedRole.includes('admin') || normalizedRole === '1' || Number(normalizedRole) === 1;
}

function getConnection() {
  return db.getConnection();
}

function isMobileOilFuelType(fuelType) {
  const lower = String(fuelType || '').trim().toLowerCase();
  return lower.includes('mobile') || lower.includes('lube') || lower.includes('oil');
}

/**
 * Computes live Mobile Oil stock (liters) per pump from active mobile_oil_purchase
 * minus active mobile_oil_cash_sales. Only pumps with active purchase rows are included
 * in the returned Map so callers can fall back to fuel_tanks.current_level otherwise.
 */
async function getLiveMobileOilStockByPump(connection, pumpIds) {
  const normalizedIds = Array.from(
    new Set(
      (pumpIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0)
    )
  );
  const liveStockByPump = new Map();
  if (normalizedIds.length === 0) {
    return liveStockByPump;
  }

  const placeholders = normalizedIds.map(() => '?').join(',');
  let purchaseRows = [];
  try {
    const [rows] = await connection.execute(
      `SELECT
         pump_id,
         COALESCE(SUM(liters_purchased), 0) AS total_purchased
       FROM mobile_oil_purchase
       WHERE pump_id IN (${placeholders})
         AND (active = 1 OR active IS NULL)
       GROUP BY pump_id`,
      normalizedIds
    );
    purchaseRows = rows || [];
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
      return liveStockByPump;
    }
    throw err;
  }

  if (purchaseRows.length === 0) {
    return liveStockByPump;
  }

  const purchasedByPump = new Map();
  for (const row of purchaseRows) {
    const pid = Number(row.pump_id);
    if (Number.isFinite(pid) && pid > 0) {
      purchasedByPump.set(pid, Number(row.total_purchased) || 0);
    }
  }
  if (purchasedByPump.size === 0) {
    return liveStockByPump;
  }

  const soldByPump = new Map();
  const activePumpIds = Array.from(purchasedByPump.keys());
  const salePlaceholders = activePumpIds.map(() => '?').join(',');
  try {
    const [saleRows] = await connection.execute(
      `SELECT
         pump_id,
         COALESCE(SUM(liters_sold), 0) AS total_sold
       FROM mobile_oil_cash_sales
       WHERE pump_id IN (${salePlaceholders})
         AND (Active = 1 OR Active IS NULL)
       GROUP BY pump_id`,
      activePumpIds
    );
    for (const row of (saleRows || [])) {
      const pid = Number(row.pump_id);
      if (Number.isFinite(pid) && pid > 0) {
        soldByPump.set(pid, Number(row.total_sold) || 0);
      }
    }
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') {
      throw err;
    }
  }

  for (const [pid, totalPurchased] of purchasedByPump.entries()) {
    const totalSold = soldByPump.get(pid) || 0;
    const netLiters = Math.max(0, Number((totalPurchased - totalSold).toFixed(4)));
    liveStockByPump.set(pid, netLiters);
  }

  return liveStockByPump;
}

async function upsertMobileOilPurchaseRows(connection, { pumpId, stockItems, actorName, backdateDays = 0 }) {
  const rows = Array.isArray(stockItems) ? stockItems : [];
  const normalizedRows = rows
    .map((row) => {
      const containerType = String(row?.container_type || '').trim().toLowerCase();
      const normalizedContainerType = ['carton', 'can', 'drum', 'dew', 'bottle', 'bucket'].includes(containerType)
        ? containerType
        : (containerType || 'can');
      const containerLiters = row?.container_liters != null ? Number(row.container_liters) : null;
      const count = row?.count != null ? Number(row.count) : (row?.no_of_containers != null ? Number(row.no_of_containers) : null);
      const totalLiters = Number(row?.total_liters || 0);
      const ratePerLiter = row?.rate_per_liter != null ? Number(row.rate_per_liter) : null;
      const totalAmount = row?.total_amount != null ? Number(row.total_amount) : null;
      const lubeProductId = row?.lube_product_id != null && !isNaN(Number(row.lube_product_id)) ? Number(row.lube_product_id) : null;

      return {
        lube_product_id: lubeProductId,
        container_type: normalizedContainerType,
        container_liters: Number.isFinite(containerLiters) ? containerLiters : null,
        no_of_containers: Number.isFinite(count) ? count : null,
        liters_purchased: Number.isFinite(totalLiters) ? totalLiters : 0,
        rate_per_liter: Number.isFinite(ratePerLiter) ? ratePerLiter : null,
        total_amount: Number.isFinite(totalAmount) ? totalAmount : null
      };
    })
    .filter((row) => row.container_type && row.liters_purchased > 0);

  if (normalizedRows.length === 0) {
    return;
  }

  // Fetch latest mobile oil rate if not provided in stock item
  let defaultRate = 0;
  try {
    const [rateRows] = await connection.execute(
      `SELECT rate_per_liter FROM fuel_rates 
       WHERE fuel_type_id = 3 AND (Active = 1 OR Active IS NULL)
       ORDER BY effective_date DESC LIMIT 1`
    );
    if (rateRows && rateRows.length > 0) {
      defaultRate = Number(rateRows[0].rate_per_liter || 0);
    }
  } catch (err) {
    console.warn('Could not fetch mobile oil rate from fuel_rates:', err.message);
  }

  // Check if mobile_oil_purchase table exists first
  let availableColumns = new Set();
  try {
    const [columnRows] = await connection.execute(`SHOW COLUMNS FROM mobile_oil_purchase`);
    availableColumns = new Set((columnRows || []).map((c) => String(c.Field || '').toLowerCase()));
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') {
      console.warn('mobile_oil_purchase table does not exist, skipping upsert');
      return;
    }
    throw err;
  }

  // For updates, deactivate previous rows when table supports pump linkage.
  if (availableColumns.has('pump_id')) {
    await connection.execute(
      `UPDATE mobile_oil_purchase SET active = 0, md = NOW(), mb = ? WHERE pump_id = ? AND (active = 1 OR active IS NULL)`,
      [actorName, pumpId]
    );
  }

  for (const row of normalizedRows) {
    const columns = [];
    const values = [];
    const placeholders = [];

    const maybeAdd = (column, value) => {
      if (availableColumns.has(column.toLowerCase())) {
        columns.push(column);
        values.push(value);
        placeholders.push('?');
      }
    };

    // Use rate from stock item, or default to latest from fuel_rates
    const finalRate = row.rate_per_liter != null ? row.rate_per_liter : defaultRate;
    const finalTotal = row.total_amount != null ? row.total_amount : (row.liters_purchased * finalRate);

    maybeAdd('pump_id', pumpId);
    maybeAdd('liters_purchased', row.liters_purchased);
    maybeAdd('rate_per_liter', finalRate);
    maybeAdd('total_amount', finalTotal);
    maybeAdd('container_type', row.container_type);
    maybeAdd('container_liters', row.container_liters);
    maybeAdd('no_of_containers', row.no_of_containers);
    maybeAdd('lube_product_id', row.lube_product_id);
    maybeAdd('cb', actorName);
    maybeAdd('mb', actorName);

    // Handle active, cd, md with proper value placement
    if (availableColumns.has('active')) {
      columns.push('active');
      values.push(1);
      placeholders.push('?');
    }
    if (availableColumns.has('cd')) {
      columns.push('cd');
      const safeBackdateDays = Math.max(0, Math.floor(Number(backdateDays) || 0));
      if (safeBackdateDays > 0) {
        placeholders.push(`DATE_SUB(NOW(), INTERVAL ${safeBackdateDays} DAY)`);
      } else {
        values.push(new Date());
        placeholders.push('?');
      }
    }
    if (availableColumns.has('md')) {
      columns.push('md');
      values.push(new Date());
      placeholders.push('?');
    }

    if (columns.length === 0) {
      continue;
    }

    const sql = `INSERT INTO mobile_oil_purchase (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`;
    await connection.execute(sql, values);
  }
}

exports.getTankTypes = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    let rows = [];

    try {
      const [resultRows] = await connection.execute(
        `SELECT id, total_capacity_liters, radius_mm, length_mm, clearance_base_plate_mm, max_dip_mm
         FROM tank_types
         WHERE Active = 1
         ORDER BY total_capacity_liters`
      );
      rows = resultRows || [];
    } catch (queryErr) {
      // If the query fails (e.g., missing columns), try fallback query
      if (queryErr.code !== 'ER_BAD_FIELD_ERROR') {
        throw queryErr;
      }

      const [fallbackRows] = await connection.execute(  // ← FIXED: Use connection, not getConnection()
        `SELECT id, fuel_type, total_capacity_liters, max_dip_mm
         FROM tank_types
         ORDER BY total_capacity_liters`
      );
      rows = fallbackRows || [];
    }

    res.json(rows.map((row) => ({
      id: Number(row.id),
      fuel_type: row.fuel_type || '',
      total_capacity_liters: Number(row.total_capacity_liters) || 0,
      max_dip_mm: Number(row.max_dip_mm) || 0
    })));
  } catch (err) {
    console.error('Error fetching tank types:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.json([]);
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();  // ← FIXED: connection is now in scope here
  }
};

exports.getMobileOilRate = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    // Get latest fuel rate for Mobile Oil (fuel_type_id = 3) with Active = 1
    const [rateRows] = await connection.execute(
      `SELECT rate_per_liter, effective_date 
       FROM fuel_rates 
       WHERE fuel_type_id = 3 AND (Active = 1 OR Active IS NULL)
       ORDER BY effective_date DESC 
       LIMIT 1`
    );

    if (rateRows && rateRows.length > 0) {
      const rate = rateRows[0];
      return res.json({
        rate_per_liter: Number(rate.rate_per_liter || 0),
        effective_date: rate.effective_date || new Date().toISOString().split('T')[0]
      });
    }

    // Default to 0 if no rate found
    res.json({
      rate_per_liter: 0,
      effective_date: new Date().toISOString().split('T')[0]
    });
  } catch (err) {
    console.error('Error fetching mobile oil rate:', err);
    res.status(500).json({
      rate_per_liter: 0,
      effective_date: new Date().toISOString().split('T')[0]
    });
  } finally {
    if (connection) connection.release();
  }
};

exports.getMobileOilStockItems = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const { pump_id } = req.query;

    if (!pump_id) {
      return res.status(400).json({ message: 'pump_id is required' });
    }

    // Get active mobile oil purchase records for the pump
    let mopCols = new Set();
    try {
      const [cRows] = await connection.execute(`SHOW COLUMNS FROM mobile_oil_purchase`);
      mopCols = new Set((cRows || []).map((c) => String(c.Field || '').toLowerCase()));
    } catch (err) {}

    const hasLubeProductId = mopCols.has('lube_product_id');
    const query = hasLubeProductId
      ? `SELECT 
          mop.id, mop.pump_id, mop.liters_purchased, mop.rate_per_liter, mop.total_amount,
          mop.container_type, mop.container_liters, mop.no_of_containers, mop.lube_product_id,
          lp.brand_name, mop.active, mop.cd, mop.md, mop.cb, mop.mb
         FROM mobile_oil_purchase mop
         LEFT JOIN lube_products lp ON mop.lube_product_id = lp.id
         WHERE mop.pump_id = ? AND (mop.active = 1 OR mop.active IS NULL)
         ORDER BY mop.cd DESC`
      : `SELECT 
          id, pump_id, liters_purchased, rate_per_liter, total_amount,
          container_type, container_liters, no_of_containers,
          active, cd, md, cb, mb
         FROM mobile_oil_purchase
         WHERE pump_id = ? AND (active = 1 OR active IS NULL)
         ORDER BY cd DESC`;

    const [rows] = await connection.execute(query, [pump_id]);

    const stockItems = (rows || []).map((row) => ({
      id: Number(row.id),
      pump_id: Number(row.pump_id),
      lube_product_id: row.lube_product_id != null ? Number(row.lube_product_id) : null,
      brand_name: row.brand_name || null,
      liters_purchased: Number(row.liters_purchased || 0),
      rate_per_liter: Number(row.rate_per_liter || 0),
      total_amount: Number(row.total_amount || 0),
      container_type: String(row.container_type || '').toLowerCase(),
      container_liters: Number(row.container_liters || 0),
      no_of_containers: Number(row.no_of_containers || 0),
      active: Number(row.active || 1),
      cd: row.cd,
      md: row.md,
      cb: row.cb,
      mb: row.mb
    }));

    res.json(stockItems);
  } catch (err) {
    console.error('Error fetching mobile oil stock items:', err);
    // Handle table or column errors gracefully
    if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
      return res.json([]);
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

/* exports.saveAdjustmentValues = async (req, res) => {
  try {
    const { pump_id, adjustments } = req.body;

    if (!pump_id || !Array.isArray(adjustments) || adjustments.length === 0) {
      return res.status(400).json({ message: 'pump_id and adjustments array are required' });
    }

    let connection;
    connection = await db.getConnection();

    try {
      await connection.beginTransaction();

      let updatedCount = 0;
      for (const adj of adjustments) {
        const { tank_id, adjustment_value, variance } = adj;
        if (!tank_id || adjustment_value === null || adjustment_value === undefined) {
          continue;
        }

        const adjustmentNum = Number(adjustment_value);
        const varianceNum = variance === null || variance === undefined ? adjustmentNum : Number(variance);

        // Apply the same signed adjustment to the tank's current stock level.
        await connection.execute(
          `UPDATE fuel_tanks
             SET current_level = COALESCE(current_level, 0) + ?, MB = NOW(), MD = NOW()
             WHERE id = ?`,
          [adjustmentNum, tank_id]
        );
        updatedCount++;
        // Find the most recent physical dip reading for this tank
        const [[latestDip]] = await connection.execute(
          `SELECT id FROM physical_dip_readings 
           WHERE tank_id = ? AND Active = 1 
           ORDER BY reading_time DESC, id DESC LIMIT 1`,
          [tank_id]
        );

        if (latestDip) {
          // Update the adjustment_value on the existing record
          await connection.execute(
            `UPDATE physical_dip_readings 
             SET adjustment_value = ?, MB = NOW(), MD = NOW()
             WHERE id = ?`,
            [adjustmentNum, latestDip.id]
          );


        }
      }

      await connection.commit();

      res.json({
        success: true,
        message: `${updatedCount} adjustment(s) saved successfully`,
        updated_count: updatedCount
      });
    } finally {
      if (connection) connection.release();
    }
  } catch (err) {
    console.error('Error saving adjustment values:', err);
    res.status(500).json({ message: 'Server Error', error: err.message });
  }
}; */


exports.saveAdjustmentValues = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const { pump_id, adjustments } = req.body;

    if (!pump_id || !Array.isArray(adjustments) || adjustments.length === 0) {
      return res.status(400).json({ message: 'pump_id and adjustments array are required' });
    }

    // Get the current user (adjuster) – adjust based on your auth system
    const currentUser = req.user?.username || req.user?.id || 'system';

    await connection.beginTransaction();

    let updatedCount = 0;
    for (const adj of adjustments) {
      const { tank_id, adjustment_value, variance, cb, mb } = adj;
      const createdBy = cb || currentUser;  // FIXED: Use currentUser instead of 'system'
      const modifiedBy = mb || createdBy;

      if (!tank_id || adjustment_value === null || adjustment_value === undefined) {
        continue;
      }

      const adjustmentNum = Number(adjustment_value);
      const varianceNum = variance === null || variance === undefined ? adjustmentNum : Number(variance);

      // 1. Update tank's current level
      await connection.execute(
        `UPDATE fuel_tanks
           SET current_level = COALESCE(current_level, 0) + ?, MB = ?, MD = NOW()
           WHERE id = ?`,
        [adjustmentNum, modifiedBy, tank_id]  // FIXED: Added modifiedBy instead of NOW()
      );

      // 2. Insert into fuel_tank_adjustments
      // FIXED: Removed extra parameter - only 4 placeholders needed
      await connection.execute(
        `INSERT INTO fuel_tank_adjustments
           (tank_id, adjustment_value, CB, MB, CD, MD, Active, Entry_Date)
         VALUES (?, ?, ?, ?, NOW(), NOW(), 1, CURDATE())`,
        [tank_id, adjustmentNum, createdBy, modifiedBy]
      );

      // 3. Find the most recent physical dip reading for this tank
      const [latestDipRows] = await connection.execute(  // FIXED: Removed double brackets
        `SELECT id FROM physical_dip_readings 
         WHERE tank_id = ? AND Active = 1 
         ORDER BY reading_time DESC, id DESC LIMIT 1`,
        [tank_id]
      );
      const latestDip = latestDipRows && latestDipRows.length > 0 ? latestDipRows[0] : null;

      if (latestDip) {
        // 4. Update adjustment_value on that dip reading
        await connection.execute(
          `UPDATE physical_dip_readings 
           SET adjustment_value = ?, MB = ?, MD = NOW()
           WHERE id = ?`,
          [adjustmentNum, modifiedBy, latestDip.id]  // FIXED: Added modifiedBy
        );
      }

      updatedCount++;
    }

    await connection.commit();

    res.json({
      success: true,
      message: `${updatedCount} adjustment(s) saved successfully`,
      updated_count: updatedCount
    });
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Error rolling back transaction:', rollbackErr);
      }
    }
    console.error('Error saving adjustment values:', err);

    // FIXED: Better error handling for specific cases
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({
        message: 'Required tables do not exist. Please verify database schema.'
      });
    }
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({
        message: 'Database schema mismatch. Please verify table structures.'
      });
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

exports.getPumps = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const query = `
      SELECT 
        pp.id,
        pp.name,
        pp.location,
        pp.manager_id,
        m.name AS manager_name,
        pp.Active,
        pp.CB,
        pp.CD,
        DATE_FORMAT(pp.CD, '%Y-%m-%d') AS created_date,
        pp.MB,
        pp.MD,
        (
          SELECT COUNT(*) 
          FROM fuel_tanks ft 
          WHERE ft.pump_id = pp.id AND ft.Active = 1
        ) AS tank_count,
        (
          SELECT COUNT(*) 
          FROM machines mc 
          WHERE mc.pump_id = pp.id AND mc.Active = 1
        ) AS machine_count,
        (
          SELECT COUNT(*) 
          FROM nozzles nz
          JOIN machines mc2 ON nz.machine_id = mc2.id
          WHERE mc2.pump_id = pp.id AND nz.Active = 1
        ) AS nozzle_count
      FROM petrol_pumps pp
      LEFT JOIN users m ON pp.manager_id = m.id
      WHERE pp.Active = 1
      ORDER BY pp.name;
    `;

    const [rows] = await connection.execute(query);
    const pumpIds = (rows || []).map((r) => r.id).filter(Boolean);
    let inventoryByPump = {};

    if (pumpIds.length > 0) {
      const placeholders = pumpIds.map(() => '?').join(',');
      // FIXED: Changed from db.execute to connection.execute
      const [tankRows] = await connection.execute(
        `SELECT pump_id, fuel_type,
          SUM(current_level) AS current_level,
          SUM(capacity) AS capacity
         FROM fuel_tanks
         WHERE pump_id IN (${placeholders}) AND Active = 1
         GROUP BY pump_id, fuel_type`,
        pumpIds
      );
      const liveMobileOilByPump = await getLiveMobileOilStockByPump(connection, pumpIds);

      (tankRows || []).forEach((t) => {
        if (!inventoryByPump[t.pump_id]) inventoryByPump[t.pump_id] = [];
        const liveMobileLevel = liveMobileOilByPump.get(Number(t.pump_id));
        const currentLevel = isMobileOilFuelType(t.fuel_type) && liveMobileLevel !== undefined
          ? liveMobileLevel
          : (Number(t.current_level) || 0);
        inventoryByPump[t.pump_id].push({
          fuel_type: t.fuel_type,
          current_level: currentLevel,
          capacity: Number(t.capacity) || 0
        });
      });

      for (const [pid, liveMobileLevel] of liveMobileOilByPump.entries()) {
        if (!inventoryByPump[pid]) inventoryByPump[pid] = [];
        const hasMobileOilEntry = inventoryByPump[pid].some((item) => isMobileOilFuelType(item.fuel_type));
        if (!hasMobileOilEntry) {
          inventoryByPump[pid].push({
            fuel_type: 'Mobile Oil',
            current_level: liveMobileLevel,
            capacity: 0
          });
        }
      }
    }

    const result = (rows || []).map((p) => ({
      ...p,
      inventory: inventoryByPump[p.id] || []
    }));
    res.json(result);
  } catch (err) {
    console.error('Error fetching pumps:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.json([]);
    }
    // FIXED: Added specific handling for missing columns
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      console.warn('Some columns may not exist in the database schema');
      return res.json([]);
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

exports.getPumpDetails = async (req, res) => {
  const rawPumpId = req.query.id || req.query.pump_id || req.query.pumpId;
  if (Array.isArray(rawPumpId)) {
    return res.status(400).json({ message: 'Valid Pump ID is required' });
  }

  const normalizedPumpId = rawPumpId !== undefined && rawPumpId !== null ? String(rawPumpId).trim() : '';
  const id = Number(normalizedPumpId);
  if (!/^\d+$/.test(normalizedPumpId) || !Number.isSafeInteger(id) || id <= 0) {
    return res.status(400).json({ message: 'Valid Pump ID is required' });
  }

  let connection;
  try {
    connection = await db.getConnection();

    const [pumpRows] = await connection.execute(
      `SELECT 
         pp.*,
         DATE_FORMAT(pp.CD, '%Y-%m-%d') AS created_date,
         m.name AS manager_name,
         m.email AS manager_email
       FROM petrol_pumps pp
       LEFT JOIN users m ON pp.manager_id = m.id
       WHERE pp.id = ?`,
      [id]
    );

    if (!pumpRows || pumpRows.length === 0) {
      return res.status(404).json({ message: 'Pump not found' });
    }

    let tankRows = [];
    try {
      const [rows] = await connection.execute(
        `SELECT 
           ft.*, 
           tt.total_capacity_liters
         FROM fuel_tanks ft
         LEFT JOIN tank_types tt ON ft.tank_type_id = tt.id
         WHERE ft.pump_id = ? AND (ft.Active = 1 OR ft.Active IS NULL)
         ORDER BY ft.fuel_type, ft.tank_number`,
        [id]
      );
      tankRows = rows || [];
    } catch (tankErr) {
      if (tankErr.code === 'ER_NO_SUCH_TABLE' || tankErr.code === 'ER_BAD_FIELD_ERROR') {
        console.warn('Tank types table or fields missing, fetching basic tank data');
        const [basicTankRows] = await connection.execute(
          `SELECT ft.*
           FROM fuel_tanks ft
           WHERE ft.pump_id = ? AND (ft.Active = 1 OR ft.Active IS NULL)
           ORDER BY ft.fuel_type, ft.tank_number`,
          [id]
        );
        tankRows = basicTankRows || [];
      } else {
        throw tankErr;
      }
    }

    try {
      const [openingBatches] = await connection.execute(
        `SELECT LOWER(TRIM(COALESCE(fuel_type, ''))) AS fuel_key, cost_per_liter
         FROM inventory_batches
         WHERE pump_id = ?
           AND reference_type = 'OPENING_STOCK'
           AND (Active = 1 OR Active IS NULL)
         ORDER BY id ASC`,
        [id]
      );
      const openingCostMap = new Map();
      for (const b of openingBatches || []) {
        if (b.fuel_key && !openingCostMap.has(b.fuel_key) && b.cost_per_liter != null) {
          openingCostMap.set(b.fuel_key, Number(b.cost_per_liter));
        }
      }
      tankRows = tankRows.map((t) => {
        const key = String(t.fuel_type || '').trim().toLowerCase();
        const batchCost = openingCostMap.has(key) ? openingCostMap.get(key) : null;
        return {
          ...t,
          cost_per_liter: batchCost != null ? batchCost : (t.opening_rate != null ? Number(t.opening_rate) : null),
          opening_rate: batchCost != null ? batchCost : (t.opening_rate != null ? Number(t.opening_rate) : null)
        };
      });
    } catch (_) {}

    const [machineRows] = await connection.execute(
      `SELECT * 
       FROM machines 
       WHERE pump_id = ? AND (Active = 1 OR Active IS NULL)
       ORDER BY machine_number`,
      [id]
    );

    let nozzleRows = [];
    try {
      const [rows] = await connection.execute(
        `SELECT nz.*,
                ft.tank_number,
                ft.fuel_type,
                nr_latest.closing_digital_reading AS latest_closing_digital_reading,
                nr_latest.closing_mechanical_reading AS latest_closing_mechanical_reading
         FROM nozzles nz
         JOIN machines mc ON nz.machine_id = mc.id
         LEFT JOIN fuel_tanks ft ON nz.tank_id = ft.id
         LEFT JOIN (
           SELECT nr1.nozzle_id,
                  nr1.closing_digital_reading,
                  nr1.closing_mechanical_reading
           FROM nozzle_readings nr1
           INNER JOIN (
             SELECT nozzle_id, MAX(id) AS max_id
             FROM nozzle_readings
             WHERE Active = 1 OR Active IS NULL
             GROUP BY nozzle_id
           ) latest ON latest.nozzle_id = nr1.nozzle_id AND latest.max_id = nr1.id
           WHERE nr1.Active = 1 OR nr1.Active IS NULL
         ) nr_latest ON nr_latest.nozzle_id = nz.id
         WHERE mc.pump_id = ?
           AND (mc.Active = 1 OR mc.Active IS NULL)
           AND (nz.Active = 1 OR nz.Active IS NULL)
         ORDER BY mc.machine_number, nz.nozzle_number`,
        [id]
      );
      nozzleRows = rows || [];
    } catch (nozzleErr) {
      // If nozzle_readings table doesn't exist, query without the subquery
      if (nozzleErr.code === 'ER_NO_SUCH_TABLE' || nozzleErr.code === 'ER_BAD_FIELD_ERROR') {
        console.warn('Nozzle readings table or fields missing, fetching basic nozzle data');
        const [basicNozzleRows] = await connection.execute(
          `SELECT nz.*,
                  ft.tank_number,
                  ft.fuel_type
           FROM nozzles nz
           JOIN machines mc ON nz.machine_id = mc.id
           LEFT JOIN fuel_tanks ft ON nz.tank_id = ft.id
           WHERE mc.pump_id = ?
             AND (mc.Active = 1 OR mc.Active IS NULL)
             AND (nz.Active = 1 OR nz.Active IS NULL)
           ORDER BY mc.machine_number, nz.nozzle_number`,
          [id]
        );
        nozzleRows = basicNozzleRows || [];
      } else {
        throw nozzleErr;
      }
    }

    let staffRows = [];
    try {
      const [rows] = await connection.execute(
        `SELECT ps.staffid, s.name, s.phone, s.designation, s.role
         FROM pump_staff ps
         JOIN staff s ON s.id = ps.staffid
         WHERE ps.pumpid = ? AND (ps.Active = 1 OR ps.Active IS NULL)`,
        [id]
      );
      staffRows = rows || [];
    } catch (staffErr) {
      // Handle case where pump_staff or staff table doesn't exist
      if (staffErr.code === 'ER_NO_SUCH_TABLE' || staffErr.code === 'ER_BAD_FIELD_ERROR') {
        console.warn('Staff tables missing or schema mismatch');
        staffRows = [];
      } else {
        throw staffErr;
      }
    }

    const liveMobileOilByPump = await getLiveMobileOilStockByPump(connection, [id]);
    const liveMobileLevel = liveMobileOilByPump.get(id);

    const pump = pumpRows[0];
    const tanks = (tankRows || []).map((t) => {
      if (liveMobileLevel !== undefined && isMobileOilFuelType(t.fuel_type)) {
        return {
          ...t,
          current_level: liveMobileLevel
        };
      }
      return t;
    });
    const machines = (machineRows || []).map((mc) => ({
      ...mc,
      nozzles: (nozzleRows || []).filter((nz) => Number(nz.machine_id) === Number(mc.id))
    }));
    const staff = staffRows || [];

    return res.status(200).json({ pump, tanks, machines, staff });
  } catch (err) {
    console.error('Error fetching pump details:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({ message: 'Required tables do not exist. Please verify database schema.' });
    }
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({ message: 'Database schema mismatch. Please verify table structures.' });
    }
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

exports.createPump = async (req, res) => {
  const payload = req.body || {};
  const pump = payload.pump || {};
  const tanks = Array.isArray(payload.tanks) ? payload.tanks : [];
  const machines = Array.isArray(payload.machines) ? payload.machines : [];
  const mobileOilStockItems = Array.isArray(payload.mobileOilStockItems) ? payload.mobileOilStockItems : [];

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const CB = pump.CB || 'System';

    const [pumpResult] = await connection.execute(
      `INSERT INTO petrol_pumps (name, location, manager_id, Active, CB, CD, MB, MD)
       VALUES (?, ?, ?, 1, ?, DATE_SUB(NOW(), INTERVAL 2 DAY), ?, NOW())`,
      [
        pump.name || null,
        pump.location || null,
        pump.manager_id || null,
        CB,
        CB
      ]
    );

    const pumpId = pumpResult.insertId;

    // Resolve missing tank capacities from tank_types to avoid NULL inserts.
    const tankTypeIdsNeedingCapacity = [...new Set(
      tanks
        .map((t) => (t && t.tank_type_id != null ? Number(t.tank_type_id) : null))
        .filter((id, idx, arr) => Number.isFinite(id) && tanks[idx] && (tanks[idx].capacity == null || String(tanks[idx].capacity).trim() === ''))
    )];

    const tankTypeCapacityById = new Map();
    if (tankTypeIdsNeedingCapacity.length > 0) {
      const placeholders = tankTypeIdsNeedingCapacity.map(() => '?').join(', ');
      const [tankTypeRows] = await connection.execute(
        `SELECT id, total_capacity_liters FROM tank_types WHERE id IN (${placeholders})`,
        tankTypeIdsNeedingCapacity
      );

      (tankTypeRows || []).forEach((row) => {
        const id = Number(row.id);
        const capacity = Number(row.total_capacity_liters);
        if (Number.isFinite(id) && Number.isFinite(capacity) && capacity > 0) {
          tankTypeCapacityById.set(id, capacity);
        }
      });
    }

    // Check available columns in fuel_tanks
    let availableTankColumns = new Set();
    try {
      const [colRows] = await connection.execute(`SHOW COLUMNS FROM fuel_tanks`);
      availableTankColumns = new Set((colRows || []).map((c) => String(c.Field || '').toLowerCase()));
    } catch (err) {}

    // Map tank_number -> fuel_tanks.id for use when saving nozzle tank_id
    const tankNumberToIdMap = new Map();

    {
      const nowTs = new Date();
      const hasOpeningRateCol = availableTankColumns.has('opening_rate');
      const tankValues = [];
      const tankMeta = [];

      for (let index = 0; index < tanks.length; index++) {
        const t = tanks[index];
        const fuelTypeKey = String(t.fuel_type || '').trim().toLowerCase();
        const isMobileOilTank = fuelTypeKey === 'mobile oil';
        const tankTypeId = t.tank_type_id != null ? Number(t.tank_type_id) : null;
        const providedCapacity = (t.capacity != null && String(t.capacity).trim() !== '') ? Number(t.capacity) : null;
        const resolvedCapacity = Number.isFinite(providedCapacity)
          ? providedCapacity
          : (Number.isFinite(tankTypeId) ? tankTypeCapacityById.get(tankTypeId) : null);

        if (!isMobileOilTank && (!Number.isFinite(resolvedCapacity) || resolvedCapacity <= 0)) {
          const validationError = new Error(`Tank capacity is required for tank #${index + 1}`);
          validationError.statusCode = 400;
          throw validationError;
        }

        const currentLevel = t.current_level != null ? Number(t.current_level) : 0;
        const lowAlertLevel = t.low_alert_level != null ? Number(t.low_alert_level) : 0;
        const openingRate = t.opening_rate != null ? Number(t.opening_rate) : null;

        const row = [
          pumpId,
          Number.isFinite(tankTypeId) ? tankTypeId : null,
          t.fuel_type || null,
          isMobileOilTank ? null : resolvedCapacity,
          Number.isFinite(currentLevel) ? currentLevel : 0,
          Number.isFinite(lowAlertLevel) ? lowAlertLevel : 0,
          t.tank_number != null ? t.tank_number : null,
          1,
          CB,
          nowTs,
          CB,
          nowTs
        ];
        if (hasOpeningRateCol) {
          row.push(Number.isFinite(openingRate) ? openingRate : null);
        }
        tankValues.push(row);
        tankMeta.push({
          tank_number: t.tank_number,
          fuel_type: t.fuel_type,
          currentLevel: Number.isFinite(currentLevel) ? currentLevel : 0,
          batchOpeningRate: Number(t.opening_rate) || 250
        });
      }

      // TASK 1: Bulk Insert fuel_tanks
      const tankBatchValues = [];
      if (tankValues.length > 0) {
        const tankCols = hasOpeningRateCol
          ? `pump_id, tank_type_id, fuel_type, capacity, current_level, low_alert_level, tank_number, Active, CB, CD, MB, MD, opening_rate`
          : `pump_id, tank_type_id, fuel_type, capacity, current_level, low_alert_level, tank_number, Active, CB, CD, MB, MD`;

        const [tankInsertResult] = await connection.query(
          `INSERT INTO fuel_tanks (${tankCols}) VALUES ?`,
          [tankValues]
        );
        const firstTankId = tankInsertResult && tankInsertResult.insertId ? Number(tankInsertResult.insertId) : 0;

        tankMeta.forEach((meta, idx) => {
          const newTankId = firstTankId > 0 ? firstTankId + idx : null;
          if (meta.tank_number != null && newTankId) {
            tankNumberToIdMap.set(String(meta.tank_number), newTankId);
          }
          const isMobileOil = String(meta.fuel_type || '').trim().toLowerCase() === 'mobile oil';
          if (!isMobileOil && meta.currentLevel > 0 && newTankId) {
            tankBatchValues.push([
              pumpId,
              meta.fuel_type,
              'OPENING_STOCK',
              newTankId,
              meta.currentLevel,
              meta.currentLevel,
              meta.batchOpeningRate,
              1
            ]);
          }
        });
      }

      // Bulk Insert opening stock batches for underground tanks stamped to pump start date (today - 2 days)
      if (tankBatchValues.length > 0) {
        const tankBatchPlaceholders = tankBatchValues
          .map(() => `(?, ?, ?, ?, ?, ?, ?, DATE_SUB(CURDATE(), INTERVAL 2 DAY), ?)`)
          .join(', ');
        await connection.execute(
          `INSERT INTO inventory_batches (
            pump_id, fuel_type, reference_type, reference_id,
            original_qty, remaining_qty, cost_per_liter, entry_date, Active
          ) VALUES ${tankBatchPlaceholders}`,
          tankBatchValues.flat()
        );
      }
    }

    // TASK 2 & 3: Bulk Insert machines and nozzles
    if (machines.length > 0) {
      const nowTs = new Date();
      const machineValues = machines.map((m) => [
        pumpId,
        m.machine_number != null ? m.machine_number : null,
        1,
        CB,
        nowTs,
        CB,
        nowTs
      ]);

      const [machineResult] = await connection.query(
        `INSERT INTO machines (pump_id, machine_number, Active, CB, CD, MB, MD) VALUES ?`,
        [machineValues]
      );
      const firstMachineId = machineResult && machineResult.insertId ? Number(machineResult.insertId) : 0;

      const nozzleValues = [];
      machines.forEach((m, mIdx) => {
        const machineId = firstMachineId + mIdx;
        const machineTankId = m.tank_number != null ? (tankNumberToIdMap.get(String(m.tank_number)) || null) : null;
        const nozzles = Array.isArray(m.nozzles) ? m.nozzles : [];

        for (const nz of nozzles) {
          nozzleValues.push([
            machineId,
            machineTankId,
            nz.nozzle_number != null ? nz.nozzle_number : null,
            nz.nozzle_type || null,
            nz.initial_reading_digital != null ? nz.initial_reading_digital : 0,
            nz.initial_reading_mechanical != null ? nz.initial_reading_mechanical : 0,
            nz.current_reading_digital != null ? nz.current_reading_digital : 0,
            nz.current_reading_mechanical != null ? nz.current_reading_mechanical : 0,
            1,
            CB,
            nowTs,
            CB,
            nowTs
          ]);
        }
      });

      if (nozzleValues.length > 0) {
        await connection.query(
          `INSERT INTO nozzles (
             machine_id, tank_id, nozzle_number, nozzle_type,
             initial_reading_digital, initial_reading_mechanical,
             current_reading_digital, current_reading_mechanical,
             Active, CB, CD, MB, MD
           ) VALUES ?`,
          [nozzleValues]
        );
      }
    }

    // Bulk Insert pump_staff assignments
    const staffIds = Array.isArray(payload.staffIds) ? payload.staffIds.map(Number).filter(Boolean) : [];
    if (staffIds.length > 0) {
      try {
        const nowTs = new Date();
        const staffValues = staffIds.map((staffId) => [pumpId, staffId, 1, CB, nowTs, CB, nowTs]);
        await connection.query(
          `INSERT INTO pump_staff (pumpid, staffid, Active, CB, CD, MB, MD) VALUES ?`,
          [staffValues]
        );
      } catch (staffErr) {
        if (staffErr.code !== 'ER_NO_SUCH_TABLE') throw staffErr;
      }
    }

    await upsertMobileOilPurchaseRows(connection, {
      pumpId,
      stockItems: mobileOilStockItems,
      actorName: CB,
      backdateDays: 2
    });

    // TASK 4: Bulk Insert opening stock batches for mobile oil stamped to pump start date (today - 2 days)
    if (Array.isArray(mobileOilStockItems) && mobileOilStockItems.length > 0) {
      let ibColumns = new Set();
      try {
        const [ibColRows] = await connection.execute(`SHOW COLUMNS FROM inventory_batches`);
        ibColumns = new Set((ibColRows || []).map(c => String(c.Field || '').toLowerCase()));
      } catch (e) {}

      const hasLubeProductCol = ibColumns.has('lube_product_id');
      const moBatchValues = [];

      for (const item of mobileOilStockItems) {
        const itemLiters = Number(item.total_liters || 0);
        const itemRate = Number(item.rate_per_liter || 0) || 800;
        const lubeProductId = item.lube_product_id != null && !isNaN(Number(item.lube_product_id)) ? Number(item.lube_product_id) : null;

        if (itemLiters > 0) {
          if (hasLubeProductCol) {
            moBatchValues.push([pumpId, 'Mobile Oil', 'OPENING_STOCK', pumpId, itemLiters, itemLiters, itemRate, 1, lubeProductId]);
          } else {
            moBatchValues.push([pumpId, 'Mobile Oil', 'OPENING_STOCK', pumpId, itemLiters, itemLiters, itemRate, 1]);
          }
        }
      }

      if (moBatchValues.length > 0) {
        if (hasLubeProductCol) {
          const moBatchPlaceholders = moBatchValues
            .map(() => `(?, ?, ?, ?, ?, ?, ?, DATE_SUB(CURDATE(), INTERVAL 2 DAY), ?, ?)`)
            .join(', ');
          await connection.execute(
            `INSERT INTO inventory_batches (
              pump_id, fuel_type, reference_type, reference_id,
              original_qty, remaining_qty, cost_per_liter, entry_date, Active, lube_product_id
            ) VALUES ${moBatchPlaceholders}`,
            moBatchValues.flat()
          );
        } else {
          const moBatchPlaceholders = moBatchValues
            .map(() => `(?, ?, ?, ?, ?, ?, ?, DATE_SUB(CURDATE(), INTERVAL 2 DAY), ?)`)
            .join(', ');
          await connection.execute(
            `INSERT INTO inventory_batches (
              pump_id, fuel_type, reference_type, reference_id,
              original_qty, remaining_qty, cost_per_liter, entry_date, Active
            ) VALUES ${moBatchPlaceholders}`,
            moBatchValues.flat()
          );
        }
      }
    }

    let totalInventoryValue = 0;
    const fuelValueByType = new Map();
    let totalLubeValue = 0;
    let totalTankLiters = 0;
    let totalMobileOilLiters = 0;

    // 1. Calculate value for Underground Tanks (grouped by exact fuel_type)
    for (const t of tanks) {
      const rawFuelType = String(t.fuel_type || '').trim();
      const fuelTypeKey = rawFuelType.toLowerCase();
      if (fuelTypeKey !== 'mobile oil') {
        const curLevel = t.current_level != null ? Number(t.current_level) : 0;
        const rate = t.opening_rate != null ? Number(t.opening_rate) : 250; // Use tank-specific rate

        if (curLevel > 0) {
          const val = curLevel * rate;
          totalTankLiters += curLevel;
          totalInventoryValue += val;
          const label = rawFuelType || 'Petrol';
          fuelValueByType.set(label, (fuelValueByType.get(label) || 0) + val);
        }
      }
    }

    // 2. Calculate value for Mobile Oil (aligned with DECIMAL(10,2) inventory_batches.cost_per_liter)
    if (Array.isArray(mobileOilStockItems)) {
      for (const item of mobileOilStockItems) {
        const liters = Number(item.total_liters || (Number(item.container_liters || 0) * Number(item.no_of_containers || item.count || 0)) || 0);
        const rawRate = item.rate_per_liter != null ? Number(item.rate_per_liter) : 800;
        const batchRate = Math.round(rawRate * 100) / 100;

        if (liters > 0) {
          const val = Math.round(liters * batchRate * 100) / 100;
          totalMobileOilLiters += liters;
          totalLubeValue = Math.round((totalLubeValue + val) * 100) / 100;
          totalInventoryValue = Math.round((totalInventoryValue + val) * 100) / 100;
        }
      }
    }

    // 3. Create GL Journal (If there is any value)
    if (totalInventoryValue > 0) {
      const entryDate = new Date().toISOString().substring(0, 10);
      const glDescription = `Opening Stock - ${pump.name || 'Station'} (Tanks: ${totalTankLiters}L, Oil: ${totalMobileOilLiters}L)`;

      const [journal] = await connection.execute(`
        INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, CB) 
        VALUES (?, ?, 'OPENING_FUEL_INVENTORY', ?, ?, ?)
      `, [entryDate, glDescription, pumpId, totalInventoryValue, CB]);

      const journalId = journal.insertId;

      const [equityAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '3000' LIMIT 1`);
      let equityAccId = equityAcc.length > 0 ? equityAcc[0].id : null;

      if (!equityAccId) {
        const [newEquity] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT')
        `);
        equityAccId = newEquity.insertId;
      }

      // Dynamically resolve and debit specific Inventory GL accounts per fuel type
      const debitByAccountId = new Map();
      for (const [fuelName, val] of fuelValueByType.entries()) {
        if (val > 0) {
          const accId = await resolveInventoryGlAccountId(connection, fuelName);
          debitByAccountId.set(accId, (debitByAccountId.get(accId) || 0) + val);
        }
      }
      if (totalLubeValue > 0) {
        const lubeAccId = await resolveInventoryGlAccountId(connection, 'Lube Oil');
        debitByAccountId.set(lubeAccId, (debitByAccountId.get(lubeAccId) || 0) + totalLubeValue);
      }

      for (const [accId, val] of debitByAccountId.entries()) {
        await connection.execute(
          `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`,
          [journalId, accId, val]
        );
      }

      // Credit Capital (Total Value)
      await connection.execute(`
        INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
        VALUES (?, ?, 0, ?)
      `, [journalId, equityAccId, totalInventoryValue]);
    }

    await connection.commit();

    res.json({
      message: 'Pump created successfully',
      pump_id: pumpId
    });
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (e) {
        console.error('Error rolling back transaction:', e);
      }
    }
    console.error('Error creating pump:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({ message: 'Required tables do not exist. Please verify database schema.' });
    }
    if (err.statusCode === 400) {
      return res.status(400).json({ message: err.message });
    }
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ message: 'Duplicate tank, machine, or nozzle configuration detected' });
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

exports.updatePump = async (req, res) => {
  const payload = req.body || {};
  const pump = payload.pump || {};
  const pumpId = payload.id || pump.id;
  const tanks = Array.isArray(payload.tanks) ? payload.tanks : [];
  const machines = Array.isArray(payload.machines) ? payload.machines : [];
  const mobileOilStockItems = Array.isArray(payload.mobileOilStockItems) ? payload.mobileOilStockItems : [];

  // Support legacy format (direct fields in body)
  const name = pump.name || payload.name;
  const location = pump.location || payload.location;
  const manager_id = pump.manager_id !== undefined ? pump.manager_id : payload.manager_id;
  const Previous_Dues = payload.Previous_Dues;
  const is_active = payload.is_active;
  const active = payload.active;

  if (!pumpId) {
    return res.status(400).json({ message: 'Pump ID is required' });
  }
  if (!name && !pump.name) {
    return res.status(400).json({ message: 'Pump name is required' });
  }

  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();

    const MB = pump.MB || 'System';
    const activeValue = is_active !== undefined ? is_active : (active !== undefined ? active : 1);
    const previousDues = parseFloat(Previous_Dues || 0) || 0;

    // Update pump basic info
    let updateQuery = `
      UPDATE petrol_pumps SET 
        name = ?,
        location = ?,
        manager_id = ?,
        Active = ?,
        MB = ?,
        MD = NOW()
    `;
    let updateParams = [
      name || pump.name,
      location !== undefined ? location : pump.location,
      manager_id !== undefined ? manager_id : pump.manager_id,
      activeValue ? 1 : 0,
      MB
    ];

    // Try to include Previous_Dues if column exists
    try {
      updateQuery = `
        UPDATE petrol_pumps SET 
          name = ?,
          location = ?,
          manager_id = ?,
          Previous_Dues = ?,
          Active = ?,
          MB = ?,
          MD = NOW()
        WHERE id = ?
      `;
      updateParams = [
        name || pump.name,
        location !== undefined ? location : pump.location,
        manager_id !== undefined ? manager_id : pump.manager_id,
        previousDues,
        activeValue ? 1 : 0,
        MB,
        pumpId
      ];
      await conn.execute(updateQuery, updateParams);
    } catch (colErr) {
      if (colErr.code === 'ER_BAD_FIELD_ERROR' && colErr.sqlMessage && colErr.sqlMessage.includes('Previous_Dues')) {
        updateQuery = `
          UPDATE petrol_pumps SET 
            name = ?,
            location = ?,
            manager_id = ?,
            Active = ?,
            MB = ?,
            MD = NOW()
          WHERE id = ?
        `;
        updateParams = [
          name || pump.name,
          location !== undefined ? location : pump.location,
          manager_id !== undefined ? manager_id : pump.manager_id,
          activeValue ? 1 : 0,
          MB,
          pumpId
        ];
        await conn.execute(updateQuery, updateParams);
      } else {
        throw colErr;
      }
    }
    // FIXED: Removed premature connection release from here

    // Inside updatePump, BEFORE updating tanks and mobile oil, calculate the OLD total inventory:
    let updateTankCols = new Set();
    try {
      const [colRows] = await conn.execute(`SHOW COLUMNS FROM fuel_tanks`);
      updateTankCols = new Set((colRows || []).map((c) => String(c.Field || '').toLowerCase()));
    } catch (err) {}

    let oldTankValue = 0;
    let oldTankLiters = 0;
    if (tanks.length > 0) {
      const [oldTanks] = await conn.execute(
        `SELECT current_level, fuel_type ${updateTankCols.has('opening_rate') ? ', opening_rate' : ''} 
         FROM fuel_tanks 
         WHERE pump_id = ? AND LOWER(TRIM(fuel_type)) != 'mobile oil' AND Active = 1`, 
        [pumpId]
      );
      for (const ot of (oldTanks || [])) {
        const curLevel = ot.current_level != null ? Number(ot.current_level) : 0;
        let rate = ot.opening_rate != null ? Number(ot.opening_rate) : null;
        if (!rate || rate <= 0) {
          const ft = String(ot.fuel_type || '').toLowerCase();
          rate = ft.includes('diesel') ? 260 : 250;
        }
        if (curLevel > 0) {
          oldTankLiters += curLevel;
          oldTankValue += (curLevel * rate);
        }
      }
    }

    let oldMobileOilValue = 0;
    let oldMobileOilLiters = 0;
    try {
      const [moRows] = await conn.execute(
        `SELECT SUM(COALESCE(total_amount, liters_purchased * rate_per_liter, 0)) as total_val, SUM(liters_purchased) as total_liters 
         FROM mobile_oil_purchase WHERE pump_id = ? AND (active = 1 OR active IS NULL)`,
        [pumpId]
      );
      if (moRows && moRows.length > 0) {
        oldMobileOilValue = Number(moRows[0].total_val || 0);
        oldMobileOilLiters = Number(moRows[0].total_liters || 0);
      }
    } catch (e) {}

    const oldTotalInventoryValue = oldTankValue + oldMobileOilValue;

    // If tanks/machines are provided, update them (full replacement)
    if (tanks.length > 0 || machines.length > 0) {
      // Get existing tank IDs and current levels to track which ones to keep and detect level changes
      const [existingTanks] = await conn.execute(
        `SELECT id, fuel_type, tank_number, current_level FROM fuel_tanks WHERE pump_id = ?`,
        [pumpId]
      );
      const existingTankMap = new Map();
      const existingTankLevelMap = new Map();
      (existingTanks || []).forEach(t => {
        const key = `${t.fuel_type}-${t.tank_number}`;
        existingTankMap.set(key, t.id);
        existingTankLevelMap.set(t.id, Number(t.current_level != null ? t.current_level : 0));
      });

      // TASK 1: Batch Tank Updates & Bulk Tank Inserts
      const nowTs = new Date();
      const todayStr = nowTs.toISOString().substring(0, 10);
      const hasOpeningRateCol = updateTankCols.has('opening_rate');
      const processedTankIds = new Set();
      const tankNumberToIdMap = new Map();

      const tanksToUpdate = [];
      const tanksToInsert = [];
      const modifiedTankLevels = [];

      for (const t of tanks) {
        let existingId = t.id ? Number(t.id) : null;
        if (!existingId) {
          const key = `${t.fuel_type || ''}-${t.tank_number || ''}`;
          existingId = existingTankMap.get(key);
        }

        if (existingId) {
          const oldLevel = existingTankLevelMap.get(existingId);
          const newLevel = t.current_level != null ? Number(t.current_level) : 0;
          tanksToUpdate.push({
            id: existingId,
            tank_type_id: t.tank_type_id != null ? Number(t.tank_type_id) : null,
            capacity: t.capacity != null ? t.capacity : null,
            current_level: newLevel,
            low_alert_level: t.low_alert_level != null ? t.low_alert_level : 0,
            opening_rate: t.opening_rate != null ? Number(t.opening_rate) : null
          });
          processedTankIds.add(existingId);
          if (t.tank_number != null) {
            tankNumberToIdMap.set(String(t.tank_number), existingId);
          }
          const isMobileOil = String(t.fuel_type || '').trim().toLowerCase() === 'mobile oil';
          if (!isMobileOil && oldLevel !== undefined && oldLevel !== newLevel) {
            modifiedTankLevels.push({ id: existingId, newLevel });
          }
        } else {
          tanksToInsert.push(t);
        }
      }

      // Batched UPDATE for existing tanks using CASE WHEN
      if (tanksToUpdate.length > 0) {
        const ids = tanksToUpdate.map(t => t.id);
        const typeCases = tanksToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const capCases = tanksToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const lvlCases = tanksToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const alertCases = tanksToUpdate.map(() => 'WHEN ? THEN ?').join(' ');

        const params = [];
        tanksToUpdate.forEach(t => params.push(t.id, t.tank_type_id));
        tanksToUpdate.forEach(t => params.push(t.id, t.capacity));
        tanksToUpdate.forEach(t => params.push(t.id, t.current_level));
        tanksToUpdate.forEach(t => params.push(t.id, t.low_alert_level));

        let sql = `UPDATE fuel_tanks SET
          tank_type_id = CASE id ${typeCases} ELSE tank_type_id END,
          capacity = CASE id ${capCases} ELSE capacity END,
          current_level = CASE id ${lvlCases} ELSE current_level END,
          low_alert_level = CASE id ${alertCases} ELSE low_alert_level END`;

        if (hasOpeningRateCol) {
          const rateCases = tanksToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
          tanksToUpdate.forEach(t => params.push(t.id, t.opening_rate));
          sql += `, opening_rate = CASE id ${rateCases} ELSE opening_rate END`;
        }

        sql += `, Active = 1, MB = ?, MD = NOW() WHERE id IN (?)`;
        params.push(MB, ids);
        await conn.query(sql, params);
      }

      // Note: Do NOT mutate inventory_batches on pump edit; stock changes must go through Stock Adjustment / Journal Voucher.

      // Bulk INSERT for new tanks (metadata only; no inventory_batches insert on edit)
      if (tanksToInsert.length > 0) {
        const tankInsertCols = hasOpeningRateCol
          ? `pump_id, tank_type_id, fuel_type, capacity, current_level, low_alert_level, tank_number, Active, CB, CD, MB, MD, opening_rate`
          : `pump_id, tank_type_id, fuel_type, capacity, current_level, low_alert_level, tank_number, Active, CB, CD, MB, MD`;

        const tankValues = tanksToInsert.map(t => {
          const row = [
            pumpId,
            t.tank_type_id != null ? Number(t.tank_type_id) : null,
            t.fuel_type || null,
            t.capacity != null ? t.capacity : null,
            t.current_level != null ? t.current_level : 0,
            t.low_alert_level != null ? t.low_alert_level : 0,
            t.tank_number != null ? t.tank_number : null,
            1,
            MB,
            nowTs,
            MB,
            nowTs
          ];
          if (hasOpeningRateCol) {
            row.push(t.opening_rate != null ? Number(t.opening_rate) : null);
          }
          return row;
        });

        const [insertResult] = await conn.query(
          `INSERT INTO fuel_tanks (${tankInsertCols}) VALUES ?`,
          [tankValues]
        );
        const firstTankId = insertResult && insertResult.insertId ? Number(insertResult.insertId) : 0;

        tanksToInsert.forEach((t, idx) => {
          const newId = firstTankId > 0 ? firstTankId + idx : null;
          if (newId) {
            processedTankIds.add(newId);
            if (t.tank_number != null) {
              tankNumberToIdMap.set(String(t.tank_number), newId);
            }
          }
        });
      }

      // Soft delete tanks that are not in the new list
      if (processedTankIds.size > 0) {
        await conn.query(
          `UPDATE fuel_tanks SET Active = 0, MD = NOW() WHERE pump_id = ? AND id NOT IN (?)`,
          [pumpId, Array.from(processedTankIds)]
        );
      } else {
        await conn.execute(
          `UPDATE fuel_tanks SET Active = 0, MD = NOW() WHERE pump_id = ?`,
          [pumpId]
        );
      }

      // Get existing machine IDs to track which ones to keep (including inactive)
      const [existingMachines] = await conn.execute(
        `SELECT id, machine_number FROM machines WHERE pump_id = ?`,
        [pumpId]
      );

      const existingMachineMap = new Map();
      (existingMachines || []).forEach(m => {
        existingMachineMap.set(`${m.machine_number}`, m.id);
      });

      // TASK 2: Batch Machine Updates & Bulk Machine Inserts
      const processedMachineIds = new Set();
      const machinesToUpdateIds = [];
      const machinesToInsert = [];
      const resolvedMachineEntries = [];

      for (const m of machines) {
        const key = `${m.machine_number || ''}`;
        const existingMachineId = existingMachineMap.get(key);
        if (existingMachineId) {
          machinesToUpdateIds.push(existingMachineId);
          processedMachineIds.add(existingMachineId);
          resolvedMachineEntries.push({ machine: m, machineId: existingMachineId });
        } else {
          machinesToInsert.push(m);
        }
      }

      if (machinesToUpdateIds.length > 0) {
        await conn.query(
          `UPDATE machines SET Active = 1, MB = ?, MD = NOW() WHERE id IN (?)`,
          [MB, machinesToUpdateIds]
        );
      }

      if (machinesToInsert.length > 0) {
        const machineValues = machinesToInsert.map(m => [
          pumpId,
          m.machine_number != null ? m.machine_number : null,
          1,
          MB,
          nowTs,
          MB,
          nowTs
        ]);
        const [mInsertRes] = await conn.query(
          `INSERT INTO machines (pump_id, machine_number, Active, CB, CD, MB, MD) VALUES ?`,
          [machineValues]
        );
        const firstMachineId = mInsertRes && mInsertRes.insertId ? Number(mInsertRes.insertId) : 0;
        machinesToInsert.forEach((m, idx) => {
          const newId = firstMachineId + idx;
          processedMachineIds.add(newId);
          resolvedMachineEntries.push({ machine: m, machineId: newId });
        });
      }

      // TASK 3: Batch Nozzle Updates & Bulk Nozzle Inserts across ALL machines
      const allMachineIds = Array.from(processedMachineIds);
      const existingNozzleMap = new Map(); // `${machineId}-${nozzle_number}` -> id
      if (allMachineIds.length > 0) {
        const [allExistingNozzles] = await conn.query(
          `SELECT id, machine_id, nozzle_number FROM nozzles WHERE machine_id IN (?)`,
          [allMachineIds]
        );
        (allExistingNozzles || []).forEach(nz => {
          existingNozzleMap.set(`${nz.machine_id}-${nz.nozzle_number}`, nz.id);
        });
      }

      const nozzlesToUpdate = [];
      const nozzlesToInsert = [];
      const processedNozzleIds = new Set();

      for (const entry of resolvedMachineEntries) {
        const { machine: m, machineId } = entry;
        const nozzles = Array.isArray(m.nozzles) ? m.nozzles : [];
        const machineTankId = m.tank_number != null ? (tankNumberToIdMap.get(String(m.tank_number)) || null) : null;

        for (const nz of nozzles) {
          const nozzleNumber = nz.nozzle_number != null ? nz.nozzle_number : null;
          const existingNozzleId = existingNozzleMap.get(`${machineId}-${nozzleNumber}`);
          const initDigital = nz.initial_reading_digital != null ? nz.initial_reading_digital : 0;
          const initMech = nz.initial_reading_mechanical != null ? nz.initial_reading_mechanical : 0;
          const currDigital = nz.current_reading_digital != null ? nz.current_reading_digital : 0;
          const currMech = nz.current_reading_mechanical != null ? nz.current_reading_mechanical : 0;

          if (existingNozzleId) {
            nozzlesToUpdate.push({
              id: existingNozzleId,
              tank_id: machineTankId,
              nozzle_type: nz.nozzle_type || null,
              initDigital,
              initMech,
              currDigital,
              currMech
            });
            processedNozzleIds.add(existingNozzleId);
          } else {
            nozzlesToInsert.push([
              machineId,
              machineTankId,
              nozzleNumber,
              nz.nozzle_type || null,
              initDigital,
              initMech,
              currDigital,
              currMech,
              1,
              MB,
              nowTs,
              MB,
              nowTs
            ]);
          }
        }
      }

      if (nozzlesToUpdate.length > 0) {
        const nIds = nozzlesToUpdate.map(n => n.id);
        const tankCases = nozzlesToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const typeCases = nozzlesToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const initDigCases = nozzlesToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const initMechCases = nozzlesToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const currDigCases = nozzlesToUpdate.map(() => 'WHEN ? THEN ?').join(' ');
        const currMechCases = nozzlesToUpdate.map(() => 'WHEN ? THEN ?').join(' ');

        const nParams = [];
        nozzlesToUpdate.forEach(n => nParams.push(n.id, n.tank_id));
        nozzlesToUpdate.forEach(n => nParams.push(n.id, n.nozzle_type));
        nozzlesToUpdate.forEach(n => nParams.push(n.id, n.initDigital));
        nozzlesToUpdate.forEach(n => nParams.push(n.id, n.initMech));
        nozzlesToUpdate.forEach(n => nParams.push(n.id, n.currDigital));
        nozzlesToUpdate.forEach(n => nParams.push(n.id, n.currMech));
        nParams.push(MB, nIds);

        await conn.query(
          `UPDATE nozzles SET
            tank_id = CASE id ${tankCases} ELSE tank_id END,
            nozzle_type = CASE id ${typeCases} ELSE nozzle_type END,
            initial_reading_digital = CASE id ${initDigCases} ELSE initial_reading_digital END,
            initial_reading_mechanical = CASE id ${initMechCases} ELSE initial_reading_mechanical END,
            current_reading_digital = CASE id ${currDigCases} ELSE current_reading_digital END,
            current_reading_mechanical = CASE id ${currMechCases} ELSE current_reading_mechanical END,
            Active = 1, MB = ?, MD = NOW()
           WHERE id IN (?)`,
          nParams
        );
      }

      if (nozzlesToInsert.length > 0) {
        const [nzInsertRes] = await conn.query(
          `INSERT INTO nozzles (
             machine_id, tank_id, nozzle_number, nozzle_type,
             initial_reading_digital, initial_reading_mechanical,
             current_reading_digital, current_reading_mechanical,
             Active, CB, CD, MB, MD
           ) VALUES ?`,
          [nozzlesToInsert]
        );
        const firstNzId = nzInsertRes && nzInsertRes.insertId ? Number(nzInsertRes.insertId) : 0;
        for (let i = 0; i < nozzlesToInsert.length; i++) {
          if (firstNzId > 0) processedNozzleIds.add(firstNzId + i);
        }
      }

      // TASK 4: Batched Soft Delete for removed nozzles & machines
      if (allMachineIds.length > 0) {
        if (processedNozzleIds.size > 0) {
          await conn.query(
            `UPDATE nozzles SET Active = 0, MD = NOW() WHERE machine_id IN (?) AND id NOT IN (?)`,
            [allMachineIds, Array.from(processedNozzleIds)]
          );
        } else {
          await conn.query(
            `UPDATE nozzles SET Active = 0, MD = NOW() WHERE machine_id IN (?)`,
            [allMachineIds]
          );
        }
      }

      if (processedMachineIds.size > 0) {
        const activeMachineIds = Array.from(processedMachineIds);
        await conn.query(
          `UPDATE machines SET Active = 0, MD = NOW() WHERE pump_id = ? AND id NOT IN (?)`,
          [pumpId, activeMachineIds]
        );
        await conn.query(
          `UPDATE nozzles nz
           JOIN machines mc ON nz.machine_id = mc.id
           SET nz.Active = 0, nz.MD = NOW()
           WHERE mc.pump_id = ? AND mc.id NOT IN (?)`,
          [pumpId, activeMachineIds]
        );
      } else if (machines.length === 0) {
        await conn.execute(
          `UPDATE nozzles nz
           JOIN machines mc ON nz.machine_id = mc.id
           SET nz.Active = 0, nz.MD = NOW()
           WHERE mc.pump_id = ?`,
          [pumpId]
        );
        await conn.execute(
          `UPDATE machines SET Active = 0, MD = NOW() WHERE pump_id = ?`,
          [pumpId]
        );
      }
    }

    // Batched Differential update pump_staff
    if (payload.staffIds !== undefined) {
      const newStaffIds = (Array.isArray(payload.staffIds) ? payload.staffIds : []).map(Number).filter(Boolean);
      try {
        const [existingStaff] = await conn.execute(
          `SELECT staffid FROM pump_staff WHERE pumpid = ? AND Active = 1`,
          [pumpId]
        );
        const existingIds = (existingStaff || []).map(r => Number(r.staffid));

        const staffToRemove = existingIds.filter(id => !newStaffIds.includes(id));
        if (staffToRemove.length > 0) {
          await conn.query(
            `UPDATE pump_staff SET Active = 0, MD = NOW(), MB = ? WHERE pumpid = ? AND staffid IN (?)`,
            [MB, pumpId, staffToRemove]
          );
        }

        const staffToAdd = newStaffIds.filter(id => !existingIds.includes(id));
        if (staffToAdd.length > 0) {
          const nowTs = new Date();
          const staffValues = staffToAdd.map(id => [pumpId, id, 1, MB, nowTs, MB, nowTs]);
          await conn.query(
            `INSERT INTO pump_staff (pumpid, staffid, Active, CB, CD, MB, MD) VALUES ?`,
            [staffValues]
          );
        }
      } catch (staffErr) {
        if (staffErr.code !== 'ER_NO_SUCH_TABLE') throw staffErr;
      }
    }

    // Note: Do NOT call upsertMobileOilPurchaseRows on pump edit; new lube stock must go through Mobile Oil Purchase / Stock Adjustment.

    // AFTER updating tanks and mobile oil, calculate NEW inventory value per fuel type (aligned with DECIMAL(10,2) cost_per_liter)
    let newTotalInventoryValue = 0;
    let newTankLiters = 0;
    let newMobileOilLiters = 0;
    const newValueByFuelType = new Map();

    // 1. Calculate value for Underground Tanks
    for (const t of tanks) {
      const fuelTypeRaw = String(t.fuel_type || '').trim();
      const fuelTypeKey = fuelTypeRaw.toLowerCase();
      if (fuelTypeKey !== 'mobile oil') {
        const curLevel = t.current_level != null ? Number(t.current_level) : 0;
        const rawRate = t.opening_rate != null ? Number(t.opening_rate) : (fuelTypeKey.includes('diesel') ? 260 : 250);
        const batchRate = Math.round(rawRate * 100) / 100;
        
        if (curLevel > 0) {
          const val = Math.round(curLevel * batchRate * 100) / 100;
          newTankLiters += curLevel;
          newTotalInventoryValue = Math.round((newTotalInventoryValue + val) * 100) / 100;
          newValueByFuelType.set(fuelTypeRaw || 'Fuel', Math.round(((newValueByFuelType.get(fuelTypeRaw || 'Fuel') || 0) + val) * 100) / 100);
        }
      }
    }

    // 2. Calculate value for Mobile Oil
    let newLubeValue = 0;
    if (Array.isArray(mobileOilStockItems) && mobileOilStockItems.length > 0) {
      for (const item of mobileOilStockItems) {
        const liters = Number(item.total_liters || (Number(item.container_liters || 0) * Number(item.no_of_containers || item.count || 0)) || 0);
        const rawRate = item.rate_per_liter != null ? Number(item.rate_per_liter) : 800;
        const batchRate = Math.round(rawRate * 100) / 100;
        
        if (liters > 0) {
          const val = Math.round(liters * batchRate * 100) / 100;
          newMobileOilLiters += liters;
          newLubeValue = Math.round((newLubeValue + val) * 100) / 100;
          newTotalInventoryValue = Math.round((newTotalInventoryValue + val) * 100) / 100;
        }
      }
    } else if (payload.mobileOilStockItems === undefined) {
      newLubeValue = Math.round((Number(oldMobileOilValue) || 0) * 100) / 100;
      newTotalInventoryValue = Math.round((newTotalInventoryValue + newLubeValue) * 100) / 100;
      newMobileOilLiters = oldMobileOilLiters;
    }
    if (newLubeValue > 0) {
      newValueByFuelType.set('Lube Oil', newLubeValue);
    }

    const differenceInValue = Math.round((newTotalInventoryValue - oldTotalInventoryValue) * 100) / 100;

    // Pump edit updates metadata only; never post PUMP_EDIT GL journals or mutate inventory_batches here.
    await conn.commit();

    res.json({
      message: 'Pump updated successfully',
      pump_id: pumpId
    });
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (e) {
        console.error('Error rolling back transaction:', e);
      }
    }
    console.error('Error updating pump:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({ message: 'Required tables do not exist. Please verify database schema.' });
    }
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ message: 'Duplicate tank, machine, or nozzle configuration detected' });
    }
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({ message: 'Database schema mismatch. Please verify table structures.' });
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (conn) conn.release();
  }
};

exports.deletePump = async (req, res) => {
  let connection;
  try {
    const id = Number(req.body?.id);
    const role = req.body?.role;
    const MB = req.body?.MB || req.body?.username || 'System';

    if (!id) {
      return res.status(400).json({ message: 'Pump ID is required' });
    }

    if (!isAdminRole(role)) {
      return res.status(403).json({ message: 'Only admin can delete petrol pumps' });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    // 1. Soft delete nozzles first (child records)
    await connection.execute(
      `UPDATE nozzles n
       JOIN machines m ON n.machine_id = m.id
       SET n.Active = 0, n.MB = ?, n.MD = NOW()
       WHERE m.pump_id = ? AND n.Active = 1`,
      [MB, id]
    );

    // 2. Soft delete machines
    const [machinesResult] = await connection.execute(
      `UPDATE machines
       SET Active = 0, MB = ?, MD = NOW()
       WHERE pump_id = ? AND Active = 1`,
      [MB, id]
    );

    // 3. Soft delete tanks
    const [tankResult] = await connection.execute(
      `UPDATE fuel_tanks
       SET Active = 0, MB = ?, MD = NOW()
       WHERE pump_id = ? AND Active = 1`,
      [MB, id]
    );

    // 4. Soft delete pump staff assignments
    try {
      await connection.execute(
        `UPDATE pump_staff
         SET Active = 0, MB = ?, MD = NOW()
         WHERE pumpid = ? AND Active = 1`,
        [MB, id]
      );
    } catch (staffErr) {
      // If pump_staff table doesn't exist, ignore
      if (staffErr.code !== 'ER_NO_SUCH_TABLE') {
        throw staffErr;
      }
    }

    // 5. Soft delete the pump itself
    const [result] = await connection.execute(
      `UPDATE petrol_pumps
       SET Active = 0, MB = ?, MD = NOW()
       WHERE id = ? AND Active = 1`,
      [MB, id]
    );

    if (!result || result.affectedRows === 0) {
      await connection.rollback();
      return res.status(404).json({ message: 'Pump not found or already inactive' });
    }

    // 6. Reverse Opening Inventory in GL if tanks had fuel stock
    const [tankRows] = await connection.execute(
      `SELECT SUM(current_level) as total_liters FROM fuel_tanks WHERE pump_id = ? AND fuel_type != 'Mobile Oil'`, 
      [id]
    );
    const totalLiters = Number(tankRows[0]?.total_liters || 0);

    if (totalLiters > 0) {
      const parsedRate = Number(req.body?.openingStockRate);
      let estimatedCostPerLiter = (Number.isFinite(parsedRate) && parsedRate > 0) ? parsedRate : 250;
      if (!parsedRate) {
        try {
          const [origJournal] = await connection.execute(
            `SELECT description, total_amount FROM gl_journals WHERE module_source IN ('OPENING_FUEL_INVENTORY', 'PUMP_EDIT') AND module_link_id = ? ORDER BY id DESC LIMIT 1`,
            [id]
          );
          if (origJournal.length > 0) {
            const match = String(origJournal[0].description).match(/@\s*Rs\.?\s*([\d.]+)/i);
            if (match && Number(match[1])) {
              estimatedCostPerLiter = Number(match[1]);
            }
          }
        } catch (e) {
          // fallback to 250
        }
      }
      const totalValue = totalLiters * estimatedCostPerLiter;

      // Create Reversal Journal
      const [journal] = await connection.execute(`
        INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, CB) 
        VALUES (CURDATE(), 'REVERSAL: Pump Deletion - Inventory Wipe', 'PUMP_DELETE', ?, ?, ?)
      `, [id, totalValue, MB]);
      const journalId = journal.insertId;

      const [invAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1200' LIMIT 1`);
      const [equityAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '3000' LIMIT 1`);

      let invAccId = invAcc.length > 0 ? invAcc[0].id : null;
      let equityAccId = equityAcc.length > 0 ? equityAcc[0].id : null;

      if (!invAccId) {
        const [newInv] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('1200', 'Fuel Inventory', 'ASSET', 'Current Assets', 'DEBIT')
        `);
        invAccId = newInv.insertId;
      }

      if (!equityAccId) {
        const [newEquity] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT')
        `);
        equityAccId = newEquity.insertId;
      }

      // Reverse the original entry: Debit Equity (reduce capital), Credit Inventory (reduce asset)
      await connection.execute(`
        INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)
      `, [journalId, equityAccId, totalValue]);

      await connection.execute(`
        INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)
      `, [journalId, invAccId, totalValue]);
    }

    await connection.commit();

    return res.status(200).json({
      message: 'Pump deleted successfully',
      affected_rows: {
        pump: result.affectedRows || 0,
        machines: machinesResult.affectedRows || 0,
        tanks: tankResult.affectedRows || 0
      }
    });
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Error rolling back transaction:', rollbackErr);
      }
    }
    console.error('Error deleting pump:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({ message: 'Required tables do not exist. Please verify database schema.' });
    }
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({ message: 'Database schema mismatch. Please verify table structures.' });
    }
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

// Get tank inventory with low level alerts.
// Mobile Oil current level is sourced from the latest daily_tank_inventory row when available.
exports.getTankInventory = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const pumpId = req.query.pump_id;

    let query = `
      SELECT 
        ft.id,
        ft.pump_id,
        ft.tank_type_id,
        ft.fuel_type,
        ft.capacity,
        ft.current_level,
        ft.low_alert_level,
        ft.tank_number,
        ft.Active,
        pp.name as pump_name,
        tt.total_capacity_liters,
        tt.max_dip_mm,
        COALESCE(pdr_latest.volume_liters, 0) AS last_physical_dip_liters,
        CASE 
          WHEN ft.current_level <= ft.low_alert_level THEN 1
          ELSE 0
        END as is_low_level,
        CASE 
          WHEN ft.current_level <= ft.low_alert_level THEN 'Low Level Alert'
          ELSE 'Normal'
        END as alert_status,
        ROUND((ft.current_level / COALESCE(tt.total_capacity_liters, ft.capacity)) * 100, 2) as percentage_full
      FROM fuel_tanks ft
      LEFT JOIN petrol_pumps pp ON ft.pump_id = pp.id
      LEFT JOIN tank_types tt ON ft.tank_type_id = tt.id
      LEFT JOIN (
        SELECT p1.tank_id, p1.volume_liters
        FROM physical_dip_readings p1
        INNER JOIN (
          SELECT
            tank_id,
            MAX(COALESCE(reading_time, CD)) AS latest_reading_time
          FROM physical_dip_readings
          WHERE Active = 1
          GROUP BY tank_id
        ) px ON px.tank_id = p1.tank_id
            AND COALESCE(p1.reading_time, p1.CD) = px.latest_reading_time
        WHERE p1.Active = 1
      ) pdr_latest ON pdr_latest.tank_id = ft.id
      WHERE ft.Active = 1
    `;

    const params = [];

    if (pumpId) {
      query += ' AND ft.pump_id = ?';
      params.push(pumpId);
    }

    query += ' ORDER BY ft.pump_id, ft.fuel_type, ft.tank_number';

    let rows = [];
    try {
      const [resultRows] = await connection.execute(query, params);
      rows = resultRows || [];
    } catch (queryErr) {
      if (queryErr.code !== 'ER_BAD_FIELD_ERROR' && queryErr.code !== 'ER_NO_SUCH_TABLE') {
        throw queryErr;
      }

      const fallbackQuery = `
        SELECT 
          ft.id,
          ft.pump_id,
          NULL as tank_type_id,
          ft.fuel_type,
          ft.capacity,
          ft.current_level,
          ft.low_alert_level,
          ft.tank_number,
          ft.Active,
          pp.name as pump_name,
          NULL as total_capacity_liters,
          NULL as max_dip_mm,
          COALESCE(pdr_latest.volume_liters, 0) AS last_physical_dip_liters,
          CASE 
            WHEN ft.current_level <= ft.low_alert_level THEN 1
            ELSE 0
          END as is_low_level,
          CASE 
            WHEN ft.current_level <= ft.low_alert_level THEN 'Low Level Alert'
            ELSE 'Normal'
          END as alert_status,
          ROUND((ft.current_level / ft.capacity) * 100, 2) as percentage_full
        FROM fuel_tanks ft
        LEFT JOIN petrol_pumps pp ON ft.pump_id = pp.id
        LEFT JOIN (
          SELECT p1.tank_id, p1.volume_liters
          FROM physical_dip_readings p1
          INNER JOIN (
            SELECT
              tank_id,
              MAX(COALESCE(reading_time, CD)) AS latest_reading_time
            FROM physical_dip_readings
            WHERE Active = 1
            GROUP BY tank_id
          ) px ON px.tank_id = p1.tank_id
              AND COALESCE(p1.reading_time, p1.CD) = px.latest_reading_time
          WHERE p1.Active = 1
        ) pdr_latest ON pdr_latest.tank_id = ft.id
        WHERE ft.Active = 1
        ${pumpId ? ' AND ft.pump_id = ?' : ''}
        ORDER BY ft.pump_id, ft.fuel_type, ft.tank_number
      `;

      const [fallbackRows] = await connection.execute(fallbackQuery, params);
      rows = fallbackRows || [];
    }

    // For mobile oil, prefer latest daily_tank_inventory dip snapshot over static fuel_tanks.current_level.
    // const mobileTankLevelById = {};
    // try {
    //   // FIXED: Removed trailing comma after dti.id
    //   const mobileSnapshotQuery = `
    //     SELECT
    //       dti.tank_id,
    //       dti.closing_level,
    //       dti.opening_level,
    //       dse.entry_date,
    //       dti.id,
    //       dti.received_quantity
    //     FROM daily_tank_inventory dti
    //     INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id
    //     INNER JOIN fuel_tanks ft ON ft.id = dti.tank_id
    //     WHERE dti.Active = 1
    //       AND dse.Active = 1
    //       AND ft.Active = 1
    //       AND LOWER(ft.fuel_type) LIKE '%mobile%'
    //       ${pumpId ? 'AND ft.pump_id = ?' : ''}
    //     ORDER BY dse.entry_date DESC, dti.id DESC
    //   `;

    //   const [mobileSnapshotRows] = await connection.execute(mobileSnapshotQuery, pumpId ? [pumpId] : []);
    //   for (const row of (mobileSnapshotRows || [])) {
    //     const tankId = Number(row.tank_id || 0);
    //     if (!tankId || mobileTankLevelById[tankId] !== undefined) {
    //       continue;
    //     }
    //     const closing = row.closing_level;
    //     const opening = row.opening_level;
    //     const received = row.received_quantity;
    //     const level = (closing != null ? Number(closing) : (opening != null ? Number(opening) : 0)) + (received != null ? Number(received) : 0);
    //     mobileTankLevelById[tankId] = Number.isFinite(level) ? Math.max(0, level) : 0;
    //   }
    // } catch (snapshotErr) {
    //   if (
    //     snapshotErr.code !== 'ER_NO_SUCH_TABLE' &&
    //     snapshotErr.code !== 'ER_BAD_FIELD_ERROR' &&
    //     snapshotErr.code !== 'ER_PARSE_ERROR'
    //   ) {
    //     throw snapshotErr;
    //   }
    // }

    // For mobile oil, calculate exact inventory by Container Type from Purchase and Sale tables
    const mobileTankLevelById = {};
    const mobileOilContainerSummary = [];
    try {
      const normalizeContainerTypeKey = (val) => String(val || '').trim().toLowerCase();
      const normalizeContainerLitersKey = (val) => {
        const num = Number(val);
        return Number.isFinite(num) ? num.toFixed(2) : '0.00';
      };
      const formatContainerTypeLabel = (rawVal) => {
        const cleaned = String(rawVal || '').trim();
        if (!cleaned) return 'Other';
        const lower = cleaned.toLowerCase();
        const canonical = {
          can: 'Can',
          carton: 'Carton',
          drum: 'Drum',
          dew: 'Dew',
          bottle: 'Bottle',
          bucket: 'Bucket'
        };
        if (canonical[lower]) return canonical[lower];
        return lower.replace(/\b\w/g, (ch) => ch.toUpperCase());
      };

      const moFilterParams = pumpId ? [pumpId] : [];
      const [purchaseRows] = await connection.execute(
        `SELECT 
                LOWER(TRIM(COALESCE(container_type, ''))) AS container_type_key,
                MAX(TRIM(container_type)) AS raw_container_type,
                ROUND(COALESCE(container_liters, 0), 2) AS container_liters_norm,
                COALESCE(SUM(liters_purchased), 0) AS total_purchased_liters,
                COALESCE(SUM(
                  CASE
                    WHEN COALESCE(no_of_containers, 0) > 0 THEN no_of_containers
                    WHEN COALESCE(container_liters, 0) > 0 THEN ROUND(liters_purchased / container_liters)
                    ELSE 0
                  END
                ), 0) AS total_containers
             FROM mobile_oil_purchase 
             WHERE ${pumpId ? 'pump_id = ? AND ' : ''}(active = 1 OR active IS NULL)
             GROUP BY LOWER(TRIM(COALESCE(container_type, ''))), ROUND(COALESCE(container_liters, 0), 2)`,
        moFilterParams
      );

      const [saleRows] = await connection.execute(
        `SELECT 
                LOWER(TRIM(COALESCE(container_type, ''))) AS container_type_key,
                ROUND(COALESCE(container_liters, 0), 2) AS container_liters_norm,
                COALESCE(SUM(liters_sold), 0) AS total_sold_liters,
                COALESCE(SUM(
                  CASE
                    WHEN COALESCE(no_of_containers, 0) > 0 THEN no_of_containers
                    WHEN COALESCE(container_liters, 0) > 0 THEN ROUND(liters_sold / container_liters)
                    ELSE 0
                  END
                ), 0) AS total_sold_containers
             FROM mobile_oil_cash_sales 
             WHERE ${pumpId ? 'pump_id = ? AND ' : ''}(Active = 1 OR Active IS NULL)
             GROUP BY LOWER(TRIM(COALESCE(container_type, ''))), ROUND(COALESCE(container_liters, 0), 2)`,
        moFilterParams
      );

      // Map sales by normalized `${type}-${liters}` key
      const saleMap = new Map();
      (saleRows || []).forEach((sale) => {
        const typeKey = normalizeContainerTypeKey(sale.container_type_key);
        const litersKey = normalizeContainerLitersKey(sale.container_liters_norm);
        const key = `${typeKey}-${litersKey}`;
        const prev = saleMap.get(key) || { typeKey, litersKey, soldLiters: 0, soldContainers: 0 };
        prev.soldLiters += parseFloat(sale.total_sold_liters) || 0;
        prev.soldContainers += parseInt(sale.total_sold_containers, 10) || 0;
        saleMap.set(key, prev);
      });

      // Aggregate purchases by normalized `${type}-${liters}` key while preserving display label capitalization
      const purchaseMap = new Map();
      (purchaseRows || []).forEach((purchase) => {
        const typeKey = normalizeContainerTypeKey(purchase.container_type_key);
        const litersKey = normalizeContainerLitersKey(purchase.container_liters_norm);
        const key = `${typeKey}-${litersKey}`;
        const prev = purchaseMap.get(key) || {
          key,
          typeKey,
          litersKey,
          container_type: formatContainerTypeLabel(purchase.raw_container_type || typeKey),
          container_liters: parseFloat(litersKey) || 0,
          purchasedLiters: 0,
          purchasedContainers: 0
        };
        prev.purchasedLiters += parseFloat(purchase.total_purchased_liters) || 0;
        prev.purchasedContainers += parseInt(purchase.total_containers, 10) || 0;
        purchaseMap.set(key, prev);
      });

      const matchedSaleKeys = new Set();
      const overflowAllocations = [];

      // Create container summary
      purchaseMap.forEach((purchase, key) => {
        const soldData = saleMap.get(key) || { typeKey: purchase.typeKey, litersKey: purchase.litersKey, soldLiters: 0, soldContainers: 0 };
        if (saleMap.has(key)) {
          matchedSaleKeys.add(key);
        }

        const purchasedLiters = purchase.purchasedLiters;
        const soldLiters = soldData.soldLiters;
        const purchasedContainers = purchase.purchasedContainers;
        const soldContainers = soldData.soldContainers;

        const summaryItem = {
          container_type: purchase.container_type,
          container_liters: purchase.container_liters,
          total_purchased_liters: purchasedLiters,
          total_sold_liters: soldLiters,
          current_level: Math.max(0, Number((purchasedLiters - soldLiters).toFixed(4))),
          total_purchased_containers: purchasedContainers,
          total_sold_containers: soldContainers,
          no_of_containers: Math.max(0, purchasedContainers - soldContainers)
        };
        mobileOilContainerSummary.push(summaryItem);

        if (soldLiters > purchasedLiters + 1e-6) {
          overflowAllocations.push({
            sourceItem: summaryItem,
            typeKey: purchase.typeKey,
            litersKey: purchase.litersKey,
            soldLiters: Number((soldLiters - purchasedLiters).toFixed(4)),
            soldContainers: Math.max(0, soldContainers - purchasedContainers)
          });
        }
      });

      const allocateUnmatchedSale = (saleData, sourceItem = null) => {
        let litersToAllocate = Number(saleData.soldLiters) || 0;
        let containersToAllocate = Number(saleData.soldContainers) || 0;
        if (litersToAllocate <= 0 && containersToAllocate <= 0) return 0;

        let totalAllocatedLiters = 0;
        const applyDeduction = (item) => {
          if (item === sourceItem || item.current_level <= 0 || litersToAllocate <= 0) return;
          const deductLiters = Math.min(item.current_level, litersToAllocate);
          item.total_sold_liters = Number((item.total_sold_liters + deductLiters).toFixed(4));
          item.current_level = Math.max(0, Number((item.current_level - deductLiters).toFixed(4)));
          if (item.container_liters > 0 && item.no_of_containers > 0) {
            const expectedRemainingContainers = Math.ceil(Math.max(0, item.current_level - 1e-6) / item.container_liters);
            const deductContainers = Math.min(item.no_of_containers, Math.max(0, item.no_of_containers - expectedRemainingContainers));
            item.total_sold_containers += deductContainers;
            item.no_of_containers = Math.max(0, item.no_of_containers - deductContainers);
          } else if (item.container_liters <= 0 && item.no_of_containers > 0 && containersToAllocate > 0) {
            const deductContainers = Math.min(item.no_of_containers, containersToAllocate);
            item.total_sold_containers += deductContainers;
            item.no_of_containers = Math.max(0, item.no_of_containers - deductContainers);
            containersToAllocate -= deductContainers;
          }
          litersToAllocate = Math.max(0, Number((litersToAllocate - deductLiters).toFixed(4)));
          totalAllocatedLiters = Number((totalAllocatedLiters + deductLiters).toFixed(4));
        };

        // Pass 1: match container_type (e.g. null or mismatched container_liters)
        if (saleData.typeKey) {
          for (const item of mobileOilContainerSummary) {
            if (litersToAllocate <= 0) break;
            if (normalizeContainerTypeKey(item.container_type) === saleData.typeKey) {
              applyDeduction(item);
            }
          }
        }

        // Pass 2: match container_liters (e.g. null or mismatched container_type)
        if (litersToAllocate > 0 && saleData.litersKey && saleData.litersKey !== '0.00') {
          for (const item of mobileOilContainerSummary) {
            if (litersToAllocate <= 0) break;
            if (normalizeContainerLitersKey(item.container_liters) === saleData.litersKey) {
              applyDeduction(item);
            }
          }
        }

        // Pass 3: fallback to any remaining container stock when both type and size are null or mismatched
        if (litersToAllocate > 0) {
          for (const item of mobileOilContainerSummary) {
            if (litersToAllocate <= 0) break;
            applyDeduction(item);
          }
        }

        return totalAllocatedLiters;
      };

      // Reallocate any excess exact-key sales if other container buckets have available stock
      for (const overflow of overflowAllocations) {
        const absorbedLiters = allocateUnmatchedSale(overflow, overflow.sourceItem);
        if (absorbedLiters > 0) {
          overflow.sourceItem.total_sold_liters = Math.max(0, Number((overflow.sourceItem.total_sold_liters - absorbedLiters).toFixed(4)));
        }
      }

      // Apply any unmatched sales (null or mismatched container_type / container_liters) so stock totals stay accurate
      saleMap.forEach((saleData, key) => {
        if (matchedSaleKeys.has(key)) return;
        allocateUnmatchedSale(saleData);
      });

      // Determine live per-pump Mobile Oil liters for each Mobile Oil tank row
      const mobileTankPumpIds = (rows || [])
        .filter((row) => isMobileOilFuelType(row.fuel_type))
        .map((row) => Number(row.pump_id))
        .filter((pid) => Number.isFinite(pid) && pid > 0);
      const liveMobileOilByPump = await getLiveMobileOilStockByPump(connection, mobileTankPumpIds);
      for (const row of (rows || [])) {
        if (isMobileOilFuelType(row.fuel_type)) {
          const liveLevel = liveMobileOilByPump.get(Number(row.pump_id));
          if (liveLevel !== undefined) {
            mobileTankLevelById[Number(row.id)] = liveLevel;
          }
        }
      }

    } catch (snapshotErr) {
      if (
        snapshotErr.code !== 'ER_NO_SUCH_TABLE' &&
        snapshotErr.code !== 'ER_BAD_FIELD_ERROR' &&
        snapshotErr.code !== 'ER_PARSE_ERROR'
      ) {
        throw snapshotErr;
      }
    }
    // FIXED: Removed premature connection release from here

    const tanks = (rows || []).map(row => {
      const fuelType = String(row.fuel_type || '');
      const isMobileOil = isMobileOilFuelType(fuelType);
      const tankId = Number(row.id || 0);
      const baseCurrentLevel = parseFloat(row.current_level) || 0;
      const effectiveCurrentLevel = isMobileOil && mobileTankLevelById[tankId] !== undefined
        ? Number(mobileTankLevelById[tankId])
        : baseCurrentLevel;
      const capacity = parseFloat(row.capacity) || 0;
      const totalCapacityLiters = parseFloat(row.total_capacity_liters) || 0;
      const denominator = totalCapacityLiters || capacity;
      const percentageFull = denominator > 0 ? Number(((effectiveCurrentLevel / denominator) * 100).toFixed(2)) : 0;
      const isLowLevel = !isMobileOil && (effectiveCurrentLevel <= (parseFloat(row.low_alert_level) || 0));

      return {
        id: row.id,
        pump_id: row.pump_id,
        pump_name: row.pump_name,
        tank_type_id: row.tank_type_id,
        total_capacity_liters: totalCapacityLiters,
        max_dip_mm: parseFloat(row.max_dip_mm) || 0,
        fuel_type: fuelType,
        capacity,
        current_level: effectiveCurrentLevel,
        last_physical_dip_liters: parseFloat(row.last_physical_dip_liters) || 0,
        low_alert_level: parseFloat(row.low_alert_level) || 0,
        tank_number: row.tank_number,
        active: row.Active === 1,
        is_low_level: isLowLevel,
        alert_status: isLowLevel ? 'Low Level Alert' : 'Normal',
        percentage_full: percentageFull
      };
    });

    // Count low level alerts (Only count physical underground tanks: Petrol/Diesel; ignore Mobile Oil)
    const lowLevelCount = tanks.filter(t => {
      const fuelType = String(t.fuel_type || '').toLowerCase();
      const isMobileOil = fuelType.includes('mobile') || fuelType.includes('oil');
      if (isMobileOil) return false;
      return t.is_low_level === true;
    }).length;

    res.json({
      tanks,
      total_tanks: tanks.length,
      low_level_count: lowLevelCount,
      has_alerts: lowLevelCount > 0,
      mobile_oil_containers: mobileOilContainerSummary
    });
  } catch (err) {
    console.error('Error fetching tank inventory:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.json({ tanks: [], total_tanks: 0, low_level_count: 0, has_alerts: false });
    }
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.json({ tanks: [], total_tanks: 0, low_level_count: 0, has_alerts: false });
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

// Get volume liters from dip chart by tank type and dip reading (mm)
exports.getDipVolumeByType = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const tankTypeId = Number(req.query.tank_type_id);
    const dipMm = Number(req.query.dip_mm);

    if (!tankTypeId || Number.isNaN(tankTypeId)) {
      return res.status(400).json({ message: 'tank_type_id is required' });
    }
    if (Number.isNaN(dipMm) || dipMm < 0) {
      return res.status(400).json({ message: 'valid dip_mm is required' });
    }

    // Check if dip_chart table exists
    let dipChartExists = true;
    try {
      const [tables] = await connection.execute(
        `SELECT 1 FROM information_schema.tables 
         WHERE table_schema = DATABASE() AND table_name = 'dip_chart'`
      );
      dipChartExists = tables && tables.length > 0;
    } catch (tableErr) {
      dipChartExists = false;
    }

    if (!dipChartExists) {
      // Fall back to linear estimate from tank_types
      const [typeRows] = await connection.execute(
        `SELECT total_capacity_liters, max_dip_mm FROM tank_types WHERE id = ? LIMIT 1`,
        [tankTypeId]
      );
      if (!typeRows || typeRows.length === 0) {
        return res.status(404).json({ message: 'No dip chart data found for this tank type' });
      }
      const maxDip = parseFloat(typeRows[0].max_dip_mm) || 0;
      const maxCapacity = parseFloat(typeRows[0].total_capacity_liters) || 0;
      if (maxDip <= 0 || maxCapacity <= 0) {
        return res.status(404).json({ message: 'Invalid tank type configuration' });
      }
      const clampedDip = Math.min(dipMm, maxDip);
      const estimated = Math.round(((clampedDip / maxDip) * maxCapacity) * 100) / 100;
      return res.json({
        tank_type_id: tankTypeId,
        dip_mm: dipMm,
        volume_liters: estimated,
        source: 'estimated'
      });
    }

    // Try to find exact match
    const [exactRows] = await connection.execute(
      `SELECT volume_liters
       FROM dip_chart
       WHERE tank_type_id = ? AND dip_mm = ? AND Active = 1
       LIMIT 1`,
      [tankTypeId, dipMm]
    );

    if (exactRows && exactRows.length > 0) {
      return res.json({
        tank_type_id: tankTypeId,
        dip_mm: dipMm,
        volume_liters: parseFloat(exactRows[0].volume_liters) || 0,
        source: 'exact'
      });
    }

    // Find lower and upper bounds
    const [lowerRows] = await connection.execute(
      `SELECT dip_mm, volume_liters
       FROM dip_chart
       WHERE tank_type_id = ? AND dip_mm <= ? AND Active = 1
       ORDER BY dip_mm DESC
       LIMIT 1`,
      [tankTypeId, dipMm]
    );

    const [upperRows] = await connection.execute(
      `SELECT dip_mm, volume_liters
       FROM dip_chart
       WHERE tank_type_id = ? AND dip_mm >= ? AND Active = 1
       ORDER BY dip_mm ASC
       LIMIT 1`,
      [tankTypeId, dipMm]
    );

    const lower = lowerRows && lowerRows[0] ? lowerRows[0] : null;
    const upper = upperRows && upperRows[0] ? upperRows[0] : null;

    if (!lower && !upper) {
      // Fall back to linear interpolation using tank_types metadata
      const [typeRows] = await connection.execute(
        `SELECT total_capacity_liters, max_dip_mm FROM tank_types WHERE id = ? LIMIT 1`,
        [tankTypeId]
      );
      if (!typeRows || typeRows.length === 0) {
        return res.status(404).json({ message: 'No dip chart data found for this tank type' });
      }
      const maxDip = parseFloat(typeRows[0].max_dip_mm) || 0;
      const maxCapacity = parseFloat(typeRows[0].total_capacity_liters) || 0;
      if (maxDip <= 0 || maxCapacity <= 0) {
        return res.status(404).json({ message: 'No dip chart data found for this tank type' });
      }
      const clampedDip = Math.min(dipMm, maxDip);
      const estimated = Math.round(((clampedDip / maxDip) * maxCapacity) * 100) / 100;
      return res.json({
        tank_type_id: tankTypeId,
        dip_mm: dipMm,
        volume_liters: estimated,
        source: 'estimated'
      });
    }

    if (lower && upper) {
      const lowerDip = parseFloat(lower.dip_mm);
      const upperDip = parseFloat(upper.dip_mm);
      const lowerVol = parseFloat(lower.volume_liters);
      const upperVol = parseFloat(upper.volume_liters);

      if (upperDip === lowerDip) {
        return res.json({
          tank_type_id: tankTypeId,
          dip_mm: dipMm,
          volume_liters: lowerVol || 0,
          source: 'nearest'
        });
      }

      const ratio = (dipMm - lowerDip) / (upperDip - lowerDip);
      const interpolated = lowerVol + (upperVol - lowerVol) * ratio;
      return res.json({
        tank_type_id: tankTypeId,
        dip_mm: dipMm,
        volume_liters: Math.round((interpolated || 0) * 100) / 100,
        source: 'interpolated'
      });
    }

    const fallbackVol = parseFloat((lower || upper).volume_liters) || 0;
    return res.json({
      tank_type_id: tankTypeId,
      dip_mm: dipMm,
      volume_liters: fallbackVol,
      source: 'nearest'
    });
  } catch (err) {
    console.error('Error fetching dip chart volume:', err);

    // FIXED: Check if connection exists before using it
    if (err.code === 'ER_NO_SUCH_TABLE') {
      try {
        // Only try fallback if we have a connection and tankTypeId is valid
        if (connection && tankTypeId) {
          const [typeRows] = await connection.execute(
            `SELECT total_capacity_liters, max_dip_mm FROM tank_types WHERE id = ? LIMIT 1`,
            [tankTypeId]
          );
          if (typeRows && typeRows.length > 0) {
            const maxDip = parseFloat(typeRows[0].max_dip_mm) || 0;
            const maxCapacity = parseFloat(typeRows[0].total_capacity_liters) || 0;
            if (maxDip > 0 && maxCapacity > 0) {
              const clampedDip = Math.min(dipMm, maxDip);
              const estimated = Math.round(((clampedDip / maxDip) * maxCapacity) * 100) / 100;
              return res.json({
                tank_type_id: tankTypeId,
                dip_mm: dipMm,
                volume_liters: estimated,
                source: 'estimated'
              });
            }
          }
        }
      } catch (_) {
        // Ignore fallback error
        console.warn('Fallback estimation failed:', _.message);
      }
      return res.status(500).json({ message: 'dip_chart table not found' });
    }

    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({ message: 'Database schema mismatch. Please verify dip_chart table structure.' });
    }

    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

/**
 * Check if dip readings exist for a pump on a given date.
 * Validation is based on DATE(physical_dip_readings.reading_time) for the selected date.
 * Query params: pump_id, entry_date (YYYY-MM-DD)
 * Returns: { hasDipReadings: boolean, daily_entry_id: number | null }
 */
exports.checkTodayDipReadings = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const pumpId = req.query.pump_id;
    const entryDate = req.query.entry_date;

    if (!pumpId || !entryDate) {
      return res.status(400).json({ message: 'pump_id and entry_date are required' });
    }

    // FIXED: Removed double brackets - execute returns [rows, fields]
    const [entryRows] = await connection.execute(
      `SELECT id
       FROM daily_sales_entries
       WHERE pump_id = ?
         AND entry_date = ?
         AND Active = 1
       ORDER BY id DESC
       LIMIT 1`,
      [pumpId, entryDate]
    );

    const dailyEntryId = entryRows && entryRows.length > 0 ? entryRows[0].id : null;

    // FIXED: Removed double brackets - execute returns [rows, fields]
    const [dipRows] = await connection.execute(
      `SELECT COUNT(*) AS dip_count
       FROM physical_dip_readings pdr
       INNER JOIN fuel_tanks ft ON ft.id = pdr.tank_id AND ft.Active = 1
       WHERE ft.pump_id = ?
         AND DATE(pdr.reading_time) = ?
         AND pdr.Active = 1`,
      [pumpId, entryDate]
    );

    const dipCount = dipRows && dipRows.length > 0 ? Number(dipRows[0].dip_count || 0) : 0;
    const openingSaved = dipCount > 0;
    const closingSaved = false;

    return res.json({
      hasDipReadings: openingSaved,
      daily_entry_id: dailyEntryId,
      opening_saved: openingSaved,
      closing_saved: closingSaved,
      mode: openingSaved ? 'closing' : 'opening'
    });
  } catch (err) {
    console.error('Error checking dip readings:', err);
    // FIXED: Added specific error handling
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({ message: 'Required tables do not exist. Please verify database schema.' });
    }
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({ message: 'Database schema mismatch. Please verify table structures.' });
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

/**
 * Save dip readings for tanks into physical_dip_readings.
 * Rule: one active row per tank per date; if exists, update instead of insert.
 * Also creates/finds the daily_sales_entries record for that pump+date for response compatibility.
 * Body: { pump_id, entry_date (YYYY-MM-DD), shift, readings: [{tank_id, dip_mm, volume_liters}], CB, MB }
 * Returns: { success: true, daily_entry_id, message, updated_existing_count, inserted_count }
 */
exports.saveDipReadings = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const body = req.body || {};
    const pumpId = body.pump_id;
    const entryDate = body.entry_date;
    const readings = body.readings || [];
    const readingType = String(body.reading_type || 'opening').toLowerCase() === 'closing' ? 'closing' : 'opening';
    const cb = (body.CB && String(body.CB).trim()) ? String(body.CB).trim()
      : (body.username && String(body.username).trim()) ? String(body.username).trim()
        : 'System';
    const mb = (body.MB && String(body.MB).trim()) ? String(body.MB).trim()
      : cb;

    if (!pumpId || !entryDate) {
      return res.status(400).json({ message: 'pump_id and entry_date are required' });
    }
    if (!readings || readings.length === 0) {
      return res.status(400).json({ message: 'No readings provided' });
    }

    await connection.beginTransaction();

    // 1. Insert or get daily_sales_entries
    await connection.execute(
      `INSERT INTO daily_sales_entries (pump_id, entry_date, status, submitted_at, CB, MB, cd, md, Active)
       VALUES (?, ?, 'submitted', NOW(), ?, ?, NOW(), NOW(), 1)
       ON DUPLICATE KEY UPDATE
         status = 'submitted',
         MB = VALUES(MB),
         md = NOW()`,
      [pumpId, entryDate, cb, mb]
    );

    // FIXED: Removed double brackets - execute returns [rows, fields]
    const [entryRows] = await connection.execute(
      `SELECT id FROM daily_sales_entries WHERE pump_id = ? AND entry_date = ? LIMIT 1`,
      [pumpId, entryDate]
    );

    const entryRow = entryRows && entryRows.length > 0 ? entryRows[0] : null;
    if (!entryRow || !entryRow.id) {
      throw new Error('Failed to create or find daily_sales_entries record');
    }
    const dailyEntryId = entryRow.id;

    // 2. Upsert each tank reading by (tank_id + entry_date) in physical_dip_readings only.
    let primaryKeyFixed = false;
    let updatedExistingCount = 0;
    let insertedCount = 0;

    for (const r of readings) {
      // FIXED: Removed double brackets - execute returns [rows, fields]
      const [existingDipRows] = await connection.execute(
        `SELECT id
         FROM physical_dip_readings
         WHERE tank_id = ?
           AND DATE(reading_time) = ?
           AND Active = 1
         ORDER BY id DESC
         LIMIT 1`,
        [r.tank_id, entryDate]
      );

      const existingDipRow = existingDipRows && existingDipRows.length > 0 ? existingDipRows[0] : null;

      const readingTime = `${entryDate} ${new Date().toTimeString().slice(0, 8)}`;

      if (existingDipRow && existingDipRow.id) {
        await connection.execute(
          `UPDATE physical_dip_readings
           SET dip_level = ?,
               volume_liters = ?,
               reading_time = ?,
               MB = ?,
               MD = NOW()
           WHERE id = ?`,
          [
            r.dip_mm,
            r.volume_liters || 0,
            readingTime,
            mb,
            existingDipRow.id
          ]
        );
        updatedExistingCount += 1;
      } else {
        try {
          await connection.execute(
            `INSERT INTO physical_dip_readings
               (tank_id, dip_level, volume_liters, reading_time, Active, CB, MB, CD, MD)
             VALUES (?, ?, ?, ?, 1, ?, ?, NOW(), NOW())`,
            [
              r.tank_id,
              r.dip_mm,
              r.volume_liters || 0,
              readingTime,
              cb,
              mb
            ]
          );
          insertedCount += 1;
        } catch (insertErr) {
          const isPrimaryZeroDuplicate = insertErr &&
            insertErr.code === 'ER_DUP_ENTRY' &&
            insertErr.sqlMessage &&
            insertErr.sqlMessage.includes("Duplicate entry '0' for key 'PRIMARY'");

          if (!isPrimaryZeroDuplicate) {
            throw insertErr;
          }

          if (!primaryKeyFixed) {
            await connection.execute(
              `ALTER TABLE physical_dip_readings
               MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT`
            );
            primaryKeyFixed = true;
          }

          await connection.execute(
            `INSERT INTO physical_dip_readings
               (tank_id, dip_level, volume_liters, reading_time, Active, CB, MB, CD, MD)
             VALUES (?, ?, ?, ?, 1, ?, ?, NOW(), NOW())`,
            [
              r.tank_id,
              r.dip_mm,
              r.volume_liters || 0,
              readingTime,
              cb,
              mb
            ]
          );
          insertedCount += 1;
        }
      }
    }

    await connection.commit();

    return res.json({
      success: true,
      daily_entry_id: dailyEntryId,
      message: updatedExistingCount > 0
        ? `${readingType === 'opening' ? 'Opening' : 'Closing'} dip readings updated for existing tank/date (${updatedExistingCount}) and saved (${insertedCount} new).`
        : `${readingType === 'opening' ? 'Opening' : 'Closing'} dip readings saved successfully (${readings.length} tank${readings.length !== 1 ? 's' : ''})`,
      updated_existing_count: updatedExistingCount,
      inserted_count: insertedCount
    });
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Error rolling back transaction:', rollbackErr);
      }
    }
    console.error('Error saving dip readings:', err);

    // FIXED: Added specific error handling
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.status(500).json({ message: 'Required tables do not exist. Please verify database schema.' });
    }
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(500).json({ message: 'Database schema mismatch. Please verify table structures.' });
    }
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ message: 'Duplicate entry detected. Please check your data.' });
    }
    res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr);
      }
    }
  }
};


// POST /api/addTankType
exports.addTankType = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const {
      total_capacity_liters,
      radius_mm,
      length_mm,
      clearance_base_plate_mm,
      max_dip_mm
    } = req.body || {};

    const capacity = Number(total_capacity_liters) || 0;
    const radius = radius_mm != null && radius_mm !== '' ? Number(radius_mm) : 0;
    const length = length_mm != null && length_mm !== '' ? Number(length_mm) : 0;
    const clearance = clearance_base_plate_mm != null && clearance_base_plate_mm !== '' ? Number(clearance_base_plate_mm) : 0;
    const maxDip = max_dip_mm != null && max_dip_mm !== '' ? Number(max_dip_mm) : 0;

    if (capacity <= 0) {
      return res.status(400).json({ success: false, message: 'Total capacity (Liters) must be greater than 0.' });
    }

    const cb = (
      req.body?.CB ||
      req.body?.cb ||
      req.body?.username ||
      req.user?.username ||
      req.user?.name ||
      req.session?.user?.username ||
      'System'
    ).toString().trim() || 'System';

    const [result] = await connection.execute(
      `INSERT INTO tank_types (total_capacity_liters, radius_mm, length_mm, clearance_base_plate_mm, max_dip_mm, CB, MB, CD, MD, Active)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
      [capacity, radius, length, clearance, maxDip, cb, cb]
    );

    return res.status(201).json({
      success: true,
      id: result.insertId,
      total_capacity_liters: capacity,
      radius_mm: radius,
      length_mm: length,
      clearance_base_plate_mm: clearance,
      max_dip_mm: maxDip
    });
  } catch (err) {
    console.error('Error adding tank type:', err);
    return res.status(500).json({ success: false, message: 'Failed to add tank type', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};


// PUT /api/updateTankType
exports.updateTankType = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const {
      id,
      total_capacity_liters,
      radius_mm,
      length_mm,
      clearance_base_plate_mm,
      max_dip_mm
    } = req.body || {};

    const tankTypeId = Number(id);
    const capacity = Number(total_capacity_liters) || 0;
    const radius = radius_mm != null && radius_mm !== '' ? Number(radius_mm) : 0;
    const length = length_mm != null && length_mm !== '' ? Number(length_mm) : 0;
    const clearance = clearance_base_plate_mm != null && clearance_base_plate_mm !== '' ? Number(clearance_base_plate_mm) : 0;
    const maxDip = max_dip_mm != null && max_dip_mm !== '' ? Number(max_dip_mm) : 0;

    if (!tankTypeId) {
      return res.status(400).json({ success: false, message: 'Tank Type ID is required.' });
    }
    if (capacity <= 0) {
      return res.status(400).json({ success: false, message: 'Total capacity (Liters) must be greater than 0.' });
    }

    const mb = (
      req.body?.MB ||
      req.body?.CB ||
      req.user?.username ||
      req.session?.user?.username ||
      'System'
    ).toString().trim() || 'System';

    const [result] = await connection.execute(
      `UPDATE tank_types
       SET total_capacity_liters = ?, radius_mm = ?, length_mm = ?, clearance_base_plate_mm = ?, max_dip_mm = ?, MB = ?, MD = NOW()
       WHERE id = ? AND Active = 1`,
      [capacity, radius, length, clearance, maxDip, mb, tankTypeId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Tank Type not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Tank type updated successfully.',
      id: tankTypeId,
      total_capacity_liters: capacity,
      radius_mm: radius,
      length_mm: length,
      clearance_base_plate_mm: clearance,
      max_dip_mm: maxDip
    });
  } catch (err) {
    console.error('Error updating tank type:', err);
    return res.status(500).json({ success: false, message: 'Failed to update tank type', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

// DELETE /api/deleteTankType
exports.deleteTankType = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const id = Number(req.body?.id || req.params?.id || req.query?.id);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Tank Type ID is required.' });
    }

    const mb = (
      req.body?.MB ||
      req.user?.username ||
      req.session?.user?.username ||
      'System'
    ).toString().trim() || 'System';

    const [result] = await connection.execute(
      `UPDATE tank_types SET Active = 0, MB = ?, MD = NOW() WHERE id = ?`,
      [mb, id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Tank Type not found.' });
    }

    return res.status(200).json({ success: true, message: 'Tank type deleted successfully.' });
  } catch (err) {
    console.error('Error deleting tank type:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete tank type', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};
