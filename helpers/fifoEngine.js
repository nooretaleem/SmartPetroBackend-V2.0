const db = require('../models/db');
const { resolveInventoryGlAccountId } = require('./glHelper');

/**
 * FIFO Cost of Goods Sold Engine
 * 
 * Deducts sold liters from the oldest inventory_batches first (FIFO),
 * calculates total COGS, and creates GL journal entries.
 * 
 * @param {object} connection - MySQL connection (inside a transaction)
 * @param {number} pumpId - Pump ID
 * @param {string} fuelType - Fuel type string (e.g. 'Petrol', 'Diesel', 'Mobile Oil')
 * @param {number} litersSold - Total liters sold for this fuel type
 * @param {string} entryDate - Entry date string (YYYY-MM-DD)
 * @param {string} cb - Created By / audit user
 * @returns {Promise<{totalCogs: number, journalId: number|null, shortage: number}>}
 */
async function processFIFOCogs(connection, pumpId, fuelType, litersSold, entryDate, cb) {
  if (!litersSold || litersSold <= 0) {
    return { totalCogs: 0, journalId: null, shortage: 0 };
  }

  // 1. Fetch oldest active batches for this pump and fuel type
  const [batches] = await connection.execute(`
    SELECT id, remaining_qty, cost_per_liter 
    FROM inventory_batches 
    WHERE pump_id = ? AND fuel_type = ? AND remaining_qty > 0 AND Active = 1
    ORDER BY entry_date ASC, id ASC
  `, [pumpId, fuelType]);

  let remainingToDeduct = litersSold;
  let totalCogsValue = 0;
  const batchDeductions = []; // Track for logging

  for (const batch of batches) {
    if (remainingToDeduct <= 0) break;

    const deductQty = Math.min(remainingToDeduct, Number(batch.remaining_qty));
    const cogsForThisBatch = deductQty * Number(batch.cost_per_liter);

    totalCogsValue += cogsForThisBatch;
    remainingToDeduct -= deductQty;

    batchDeductions.push({
      batchId: batch.id,
      deductQty,
      costPerLiter: Number(batch.cost_per_liter),
      cogsForBatch: cogsForThisBatch
    });
  }

  // Batched UPDATE for all deducted inventory_batches in a single DB roundtrip
  if (batchDeductions.length > 0) {
    const cases = batchDeductions.map(() => 'WHEN ? THEN remaining_qty - ?').join(' ');
    const caseParams = [];
    const batchIds = [];
    for (const d of batchDeductions) {
      caseParams.push(d.batchId, d.deductQty);
      batchIds.push(d.batchId);
    }
    await connection.query(
      `UPDATE inventory_batches SET remaining_qty = CASE id ${cases} ELSE remaining_qty END WHERE id IN (?)`,
      [...caseParams, batchIds]
    );
  }

  // Log shortage if sold more than available batches
  if (remainingToDeduct > 0.001) {
    console.warn(`[FIFO] Pump ${pumpId}, ${fuelType}: Sold ${litersSold}L but only ${(litersSold - remainingToDeduct).toFixed(2)}L available in inventory batches. Shortage: ${remainingToDeduct.toFixed(2)}L`);
  }

  // 2. Create the GL Entry for COGS
  let journalId = null;
  if (totalCogsValue > 0) {
    // Round to 2 decimal places for financial accuracy
    totalCogsValue = Math.round(totalCogsValue * 100) / 100;

    const [journal] = await connection.execute(`
      INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
      VALUES (?, ?, 'SALE_COGS', ?, ?)
    `, [entryDate, `FIFO COGS - ${fuelType} (${litersSold}L)`, totalCogsValue, cb]);
    journalId = journal.insertId;

    const [cogsAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '5000' LIMIT 1`);
    const invAccId = await resolveInventoryGlAccountId(connection, fuelType);

    if (!cogsAcc.length || !invAccId) {
      console.warn(`[FIFO] Missing GL accounts 5000 (COGS) or Inventory for "${fuelType}". Skipping GL lines but COGS value was calculated.`);
    } else {
      // Debit COGS (5000)
      await connection.execute(`
        INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
        VALUES (?, ?, ?, 0)
      `, [journalId, cogsAcc[0].id, totalCogsValue]);

      // Credit Dynamically Resolved Inventory Account
      await connection.execute(`
        INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
        VALUES (?, ?, 0, ?)
      `, [journalId, invAccId, totalCogsValue]);
    }
  }

  console.log(`[FIFO] Pump ${pumpId}, ${fuelType}: Sold ${litersSold}L, COGS = ${totalCogsValue.toFixed(2)}, Batches used: ${batchDeductions.length}`);

  return {
    totalCogs: totalCogsValue,
    journalId,
    shortage: Math.max(0, remainingToDeduct)
  };
}

module.exports = { processFIFOCogs };
