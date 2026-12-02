export class InventoryService {
  constructor(initialStock = {}) {
    this.stock = new Map(Object.entries(initialStock));
  }
  getAvailable(sku) {
    return this.stock.get(sku) ?? 0;
  }
  reserve(sku, qty) {
    const avail = this.getAvailable(sku);
    if (avail < qty) {
      throw new Error(`Insufficient stock for ${sku}`);
    }
    this.stock.set(sku, avail - qty);
  }
  release(sku, qty) {
    this.stock.set(sku, this.getAvailable(sku) + qty);
  }
}
