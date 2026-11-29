/**
 * Retail Warehouse Batch & Expiration Allocation Engine
 * Implements FIFO, LIFO, and FEFO inventory picking heuristics,
 * automated lot expiration tracking, shelf-life validation, and picking plan generation.
 * 
 * Supports dual ES Module & CommonJS compatibility.
 */

export const ALLOCATION_STRATEGIES = {
  FIFO: 'FIFO',   // First-In, First-Out (oldest receipt date first)
  LIFO: 'LIFO',   // Last-In, First-Out (newest receipt date first)
  FEFO: 'FEFO',   // First-Expired, First-Out (nearest expiration date first)
  LEFO: 'LEFO'    // Latest-Expired, First-Out (furthest expiration date first)
};

export const BATCH_STATUS = {
  ACTIVE: 'ACTIVE',
  QUARANTINED: 'QUARANTINED',
  EXPIRED: 'EXPIRED',
  DEPLETED: 'DEPLETED'
};

export class BatchAllocator {
  /**
   * @param {Object} [options]
   * @param {string} [options.defaultStrategy='FIFO'] - Default picking strategy
   * @param {number} [options.quarantineThresholdDays=14] - Days before expiration to automatically quarantine stock
   * @param {boolean} [options.allowSplitBatches=true] - Whether an order line can be picked from multiple batches
   */
  constructor(options = {}) {
    this.defaultStrategy = options.defaultStrategy || ALLOCATION_STRATEGIES.FIFO;
    this.quarantineThresholdDays = options.quarantineThresholdDays || 14;
    this.allowSplitBatches = options.allowSplitBatches !== undefined ? options.allowSplitBatches : true;
  }

  /**
   * Normalizes date to epoch timestamp in milliseconds
   * @private
   */
  _toEpoch(dateVal) {
    if (!dateVal) return 0;
    if (typeof dateVal === 'number') return dateVal > 1e12 ? dateVal : dateVal * 1000;
    const ms = new Date(dateVal).getTime();
    return isNaN(ms) ? 0 : ms;
  }

  /**
   * Evaluates the health status of a batch based on expiration date
   * @param {Object} batch
   * @param {number} [referenceTimeMs=Date.now()]
   * @returns {'ACTIVE'|'QUARANTINED'|'EXPIRED'|'DEPLETED'}
   */
  evaluateBatchHealth(batch, referenceTimeMs = Date.now()) {
    if (batch.quantity <= 0) return BATCH_STATUS.DEPLETED;

    if (batch.expirationDate) {
      const expMs = this._toEpoch(batch.expirationDate);
      const remainingDays = (expMs - referenceTimeMs) / (1000 * 60 * 60 * 24);

      if (remainingDays <= 0) {
        return BATCH_STATUS.EXPIRED;
      }
      if (remainingDays <= this.quarantineThresholdDays) {
        return BATCH_STATUS.QUARANTINED;
      }
    }

    return batch.status || BATCH_STATUS.ACTIVE;
  }

  /**
   * Sorts candidate batches according to the chosen allocation strategy
   * @param {Array<Object>} batches
   * @param {string} strategy - 'FIFO' | 'LIFO' | 'FEFO' | 'LEFO'
   * @returns {Array<Object>} Sorted shallow copy
   */
  sortBatches(batches, strategy = this.defaultStrategy) {
    const list = [...batches];

    switch (strategy.toUpperCase()) {
      case ALLOCATION_STRATEGIES.FIFO:
        // Oldest receivedDate first
        return list.sort((a, b) => {
          const tA = this._toEpoch(a.receivedDate || a.createdAt);
          const tB = this._toEpoch(b.receivedDate || b.createdAt);
          return tA - tB;
        });

      case ALLOCATION_STRATEGIES.LIFO:
        // Newest receivedDate first
        return list.sort((a, b) => {
          const tA = this._toEpoch(a.receivedDate || a.createdAt);
          const tB = this._toEpoch(b.receivedDate || b.createdAt);
          return tB - tA;
        });

      case ALLOCATION_STRATEGIES.FEFO:
        // Nearest expiration date first (nulls sorted last)
        return list.sort((a, b) => {
          const tA = a.expirationDate ? this._toEpoch(a.expirationDate) : Infinity;
          const tB = b.expirationDate ? this._toEpoch(b.expirationDate) : Infinity;
          return tA - tB;
        });

      case ALLOCATION_STRATEGIES.LEFO:
        // Furthest expiration date first
        return list.sort((a, b) => {
          const tA = a.expirationDate ? this._toEpoch(a.expirationDate) : 0;
          const tB = b.expirationDate ? this._toEpoch(b.expirationDate) : 0;
          return tB - tA;
        });

      default:
        return list;
    }
  }

  /**
   * Generates an automated picking allocation plan for an order
   * @param {Object} orderRequest
   * @param {string} orderRequest.sku - Stock keeping unit identifier
   * @param {number} orderRequest.requestedQuantity - Units required
   * @param {string} [orderRequest.strategy] - Strategy override ('FIFO'|'LIFO'|'FEFO')
   * @param {number} [orderRequest.minShelfLifeDays] - Customer requirement for minimum days before expiration
   * @param {Array<Object>} inventoryBatches - Available warehouse batches for the SKU
   * @returns {Object} Picking plan and allocation breakdown
   */
  allocateOrder(orderRequest, inventoryBatches = []) {
    const {
      orderId = `ORD-${Date.now()}`,
      sku,
      requestedQuantity,
      strategy = this.defaultStrategy,
      minShelfLifeDays = 0
    } = orderRequest;

    if (!sku || requestedQuantity <= 0) {
      throw new Error('Invalid order request: sku and requestedQuantity > 0 required');
    }

    const now = Date.now();
    const candidateBatches = [];

    // Filter valid batches for the given SKU
    for (const b of inventoryBatches) {
      if (b.sku !== sku || b.quantity <= 0) continue;

      const health = this.evaluateBatchHealth(b, now);
      if (health === BATCH_STATUS.EXPIRED || health === BATCH_STATUS.QUARANTINED) {
        continue;
      }

      // Check customer min shelf life requirement
      if (minShelfLifeDays > 0 && b.expirationDate) {
        const remainingDays = (this._toEpoch(b.expirationDate) - now) / (1000 * 60 * 60 * 24);
        if (remainingDays < minShelfLifeDays) {
          continue;
        }
      }

      candidateBatches.push({ ...b });
    }

    // Sort according to strategy
    const sortedBatches = this.sortBatches(candidateBatches, strategy);

    const pickLines = [];
    let remainingToAllocate = requestedQuantity;

    for (const batch of sortedBatches) {
      if (remainingToAllocate <= 0) break;

      const availableInBatch = batch.quantity - (batch.reservedQuantity || 0);
      if (availableInBatch <= 0) continue;

      const pickQty = Math.min(remainingToAllocate, availableInBatch);

      pickLines.push({
        batchId: batch.batchId || batch.id,
        lotNumber: batch.lotNumber || `LOT-${batch.batchId}`,
        binLocation: batch.binLocation || 'A01-R01-S01',
        quantityAllocated: pickQty,
        unitCost: batch.unitCost || 0,
        receivedDate: batch.receivedDate,
        expirationDate: batch.expirationDate || null,
        remainingInBatch: availableInBatch - pickQty
      });

      remainingToAllocate -= pickQty;

      // If split batches are not permitted and first batch wasn't enough, stop
      if (!this.allowSplitBatches && remainingToAllocate > 0) {
        break;
      }
    }

    const totalAllocated = requestedQuantity - remainingToAllocate;
    const isFullyFulfilled = remainingToAllocate === 0;

    return {
      orderId,
      sku,
      strategyUsed: strategy,
      requestedQuantity,
      totalAllocated,
      unfulfilledQuantity: remainingToAllocate,
      status: isFullyFulfilled ? 'FULFILLED' : totalAllocated > 0 ? 'PARTIAL' : 'OUT_OF_STOCK',
      pickLines,
      totalBinsVisited: new Set(pickLines.map(p => p.binLocation)).size,
      totalCostOfGoods: pickLines.reduce((sum, p) => sum + (p.quantityAllocated * p.unitCost), 0)
    };
  }

  /**
   * Audits warehouse batches for impending expiration and spoilage risk
   * @param {Array<Object>} batches
   * @param {number} [warningDays=30]
   * @returns {Object} Audit summary, at-risk lots, and scrap cost exposure
   */
  auditExpiringBatches(batches = [], warningDays = 30) {
    const now = Date.now();
    const expiredBatches = [];
    const atRiskBatches = [];
    let totalScrapCostRisk = 0;

    for (const b of batches) {
      if (!b.expirationDate || b.quantity <= 0) continue;

      const expMs = this._toEpoch(b.expirationDate);
      const remainingDays = Math.ceil((expMs - now) / (1000 * 60 * 60 * 24));
      const batchValue = (b.quantity || 0) * (b.unitCost || 0);

      if (remainingDays <= 0) {
        expiredBatches.push({
          ...b,
          daysOverdue: Math.abs(remainingDays),
          scrapLossUsd: batchValue
        });
        totalScrapCostRisk += batchValue;
      } else if (remainingDays <= warningDays) {
        atRiskBatches.push({
          ...b,
          daysUntilExpiration: remainingDays,
          atRiskValueUsd: batchValue
        });
        totalScrapCostRisk += batchValue;
      }
    }

    // Sort by most urgent expiration
    expiredBatches.sort((a, b) => b.daysOverdue - a.daysOverdue);
    atRiskBatches.sort((a, b) => a.daysUntilExpiration - b.daysUntilExpiration);

    return {
      totalBatchesAudited: batches.length,
      expiredCount: expiredBatches.length,
      atRiskCount: atRiskBatches.length,
      totalScrapCostRiskUsd: Math.round(totalScrapCostRisk * 100) / 100,
      expiredBatches,
      atRiskBatches
    };
  }
}

// Dual module exports
export default BatchAllocator;

if (typeof module !== 'undefined' && module.exports) {
  module.exports = BatchAllocator;
  module.exports.default = BatchAllocator;
  module.exports.BatchAllocator = BatchAllocator;
  module.exports.ALLOCATION_STRATEGIES = ALLOCATION_STRATEGIES;
  module.exports.BATCH_STATUS = BATCH_STATUS;
}
