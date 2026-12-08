export interface CartLine {
  sku: string;
  category: string;
  unitPrice: number; // minor units
  qty: number;
}

export interface Cart {
  lines: CartLine[];
}

/** Customer facts the engine needs. Supplied by the caller so pricing never reads the database. */
export interface PricingContext {
  customerId?: string;
  /** Which visit in the current calendar month this order is (1 = first). */
  visitNumber?: number;
  /** Rule ids this customer already holds a live claim on (inside the limit window). */
  claimedRuleIds?: readonly string[];
}

/** One physical item. A line with qty 3 becomes 3 units. */
export interface Unit {
  id: string; // e.g. "shirt#2"
  sku: string;
  category: string;
  price: number;
  line: number; // index into cart.lines
  cls: number; // units with the same cls are interchangeable (same sku, category, price)
}
