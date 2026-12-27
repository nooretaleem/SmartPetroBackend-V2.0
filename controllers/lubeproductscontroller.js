const db = require('../models/db');

function resolveAuditUser(req) {
  const body = req.body || {};
  return (
    body.MB ||
    body.CB ||
    body.userName ||
    body.username ||
    body.UserName ||
    body.createdBy ||
    body.modifiedBy ||
    'System'
  ).toString().trim() || 'System';
}

/**
 * GET /api/getLubeProducts
 * Fetch all active lube products
 */
exports.getLubeProducts = async (req, res) => {
  try {
    const query = `
      SELECT 
        id,
        brand_name,
        container_size,
        container_type,
        default_rate,
        Active
      FROM lube_products
      WHERE Active = 1
      ORDER BY brand_name ASC
    `;
    const [rows] = await db.execute(query);
    const formatted = (rows || []).map(row => ({
      id: Number(row.id),
      brand_name: row.brand_name || '',
      container_size: row.container_size != null ? Number(row.container_size) : 0,
      container_type: row.container_type || '',
      default_rate: row.default_rate != null ? Number(row.default_rate) : 0,
      Active: Number(row.Active || 1)
    }));
    return res.json(formatted);
  } catch (err) {
    console.error('Error fetching lube products:', err);
    if (err.code === 'ER_NO_SUCH_TABLE') {
      return res.json([]);
    }
    return res.status(500).json({
      message: 'Failed to fetch lube products',
      error: err.message
    });
  }
};

/**
 * POST /api/addLubeProduct
 * Insert a new lube product brand
 */
exports.addLubeProduct = async (req, res) => {
  try {
    const { brand_name, container_size, container_type, default_rate } = req.body || {};

    if (!brand_name || String(brand_name).trim() === '') {
      return res.status(400).json({ message: 'Brand name is required' });
    }

    const size = container_size != null && !isNaN(Number(container_size)) ? Number(container_size) : 0;
    const type = container_type ? String(container_type).trim() : 'Can';
    const rate = default_rate != null && !isNaN(Number(default_rate)) ? Number(default_rate) : 0;

    const sql = `INSERT INTO lube_products (brand_name, container_size, container_type, default_rate, Active) VALUES (?, ?, ?, ?, 1)`;
    const [result] = await db.query(sql, [String(brand_name).trim(), size, type, rate]);

    return res.status(201).json({
      success: true,
      message: 'Lube product added successfully',
      id: result ? result.insertId : null,
      brand_name: String(brand_name).trim(),
      container_size: size,
      container_type: type,
      default_rate: rate,
      Active: 1
    });
  } catch (err) {
    console.error('Error adding lube product:', err);
    return res.status(500).json({
      message: 'Failed to add lube product',
      error: err.message
    });
  }
};

/**
 * PUT /api/updateLubeProduct
 * Update an existing lube product
 */
exports.updateLubeProduct = async (req, res) => {
  try {
    const { id, brand_name, container_size, container_type, default_rate } = req.body || {};

    if (!id) {
      return res.status(400).json({ message: 'Lube product ID is required' });
    }
    if (!brand_name || String(brand_name).trim() === '') {
      return res.status(400).json({ message: 'Brand name is required' });
    }

    const size = container_size != null && !isNaN(Number(container_size)) ? Number(container_size) : 0;
    const type = container_type ? String(container_type).trim() : 'Can';
    const rate = default_rate != null && !isNaN(Number(default_rate)) ? Number(default_rate) : 0;

    const sql = `UPDATE lube_products SET brand_name = ?, container_size = ?, container_type = ?, default_rate = ? WHERE id = ?`;
    const [result] = await db.query(sql, [String(brand_name).trim(), size, type, rate, Number(id)]);

    if (result && result.affectedRows === 0) {
      return res.status(404).json({ message: 'Lube product not found' });
    }

    return res.json({
      success: true,
      message: 'Lube product updated successfully'
    });
  } catch (err) {
    console.error('Error updating lube product:', err);
    return res.status(500).json({
      message: 'Failed to update lube product',
      error: err.message
    });
  }
};

/**
 * DELETE /api/deleteLubeProduct
 * Soft delete (set Active = 0)
 */
exports.deleteLubeProduct = async (req, res) => {
  try {
    const id = req.body?.id || req.query?.id;

    if (!id) {
      return res.status(400).json({ message: 'Lube product ID is required' });
    }

    const sql = `UPDATE lube_products SET Active = 0 WHERE id = ?`;
    const [result] = await db.query(sql, [Number(id)]);

    if (result && result.affectedRows === 0) {
      return res.status(404).json({ message: 'Lube product not found' });
    }

    return res.json({
      success: true,
      message: 'Lube product deleted successfully'
    });
  } catch (err) {
    console.error('Error deleting lube product:', err);
    return res.status(500).json({
      message: 'Failed to delete lube product',
      error: err.message
    });
  }
};

