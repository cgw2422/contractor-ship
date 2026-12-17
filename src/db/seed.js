'use strict';
// Idempotent seed of launch products and the initial (internal) supplier.
// Only inserts when the tables are empty, so admin edits are never overwritten.
const { tx } = require('./pool');
const logger = require('../lib/logger');

const DOOR_HANGER_SPECS = '3.5 × 8.5 in · 14pt cardstock · Full-color, double-sided · UV gloss finish';

const PRODUCTS = [
  {
    slug: 'door-hanger-pack',
    name: 'The Door Hanger Pack',
    summary: '1,000 custom door hangers',
    description: 'Perfect for contractors who want to promote their business in the neighborhoods where they already work.',
    price_cents: 24900,
    is_quote: false,
    sort_order: 10,
    includes: [
      '1,000 custom door hangers',
      '3.5 × 8.5 inches',
      '14pt cardstock',
      'Full-color, double-sided printing',
      'UV gloss finish',
      'Professional design',
      'One initial design concept',
      'Two rounds of revisions',
      'Standard shipping to eligible contiguous United States addresses',
    ],
    items: [{ name: 'Custom door hangers', quantity: 1000, specs: DOOR_HANGER_SPECS }],
    costs: [{ label: 'Door hangers (1,000)', est_cost_cents: 15500 }],
  },
  {
    slug: 'jobsite-pack',
    name: 'The Jobsite Pack',
    summary: '25 yard signs, 1,000 door hangers, 1,000 business cards',
    description: 'Everything you need to put your business name in front of homeowners while working in their neighborhoods.',
    price_cents: 69900,
    is_quote: false,
    sort_order: 20,
    includes: [
      '25 custom yard signs',
      '18 × 24 inches',
      '4mm corrugated plastic',
      'Full-color, double-sided printing',
      '25 H-stakes',
      '1,000 custom door hangers',
      '1,000 custom business cards',
      '16pt business cards',
      'Professional design',
      'One initial design concept per product',
      'Two rounds of revisions',
      'Standard shipping to eligible contiguous United States addresses',
    ],
    items: [
      { name: 'Custom yard signs', quantity: 25, specs: '18 × 24 in · 4mm corrugated plastic · Full-color, double-sided' },
      { name: 'H-stakes', quantity: 25, specs: '' },
      { name: 'Custom door hangers', quantity: 1000, specs: DOOR_HANGER_SPECS },
      { name: 'Custom business cards', quantity: 1000, specs: '16pt' },
    ],
    costs: [
      { label: 'Yard signs and stakes (25)', est_cost_cents: 25000 },
      { label: 'Door hangers (1,000)', est_cost_cents: 15500 },
      { label: 'Business cards (1,000)', est_cost_cents: 3800 },
    ],
  },
  {
    slug: 'custom-quote',
    name: 'Something Else',
    summary: 'Request a custom quote',
    description: 'Need something different? Tell us what you need and we will put together a quote.',
    price_cents: null,
    is_quote: true,
    sort_order: 30,
    includes: [
      'Yard signs', 'Door hangers', 'Business cards', 'Flyers', 'Postcards', 'Brochures',
      'Vinyl banners', 'Stickers', 'Magnets', 'Other printed items',
    ],
    items: [],
    costs: [],
  },
];

async function seed() {
  return tx(async (c) => {
    const result = { products: 0, suppliers: 0 };
    const { rows: [{ n: supplierCount }] } = await c.query('SELECT count(*)::int AS n FROM suppliers');
    let supplierId = null;
    if (supplierCount === 0) {
      const r = await c.query(
        `INSERT INTO suppliers (name, products_supplied, notes)
         VALUES ($1, $2, $3) RETURNING id`,
        [
          'Elite / Printing4SuperCheap',
          'Door hangers, yard signs & H-stakes, business cards',
          'Initial wholesale trade printing supplier. Ships blind/direct to our customers. INTERNAL ONLY — never shown publicly.',
        ]
      );
      supplierId = r.rows[0].id;
      result.suppliers = 1;
    }
    const { rows: [{ n: productCount }] } = await c.query('SELECT count(*)::int AS n FROM products');
    if (productCount === 0) {
      for (const p of PRODUCTS) {
        const r = await c.query(
          `INSERT INTO products (slug, name, summary, description, price_cents, is_quote, sort_order, includes, items)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [p.slug, p.name, p.summary, p.description, p.price_cents, p.is_quote, p.sort_order,
            JSON.stringify(p.includes), JSON.stringify(p.items)]
        );
        let i = 0;
        for (const cost of p.costs) {
          await c.query(
            `INSERT INTO product_cost_items (product_id, supplier_id, label, est_cost_cents, sort_order)
             VALUES ($1,$2,$3,$4,$5)`,
            [r.rows[0].id, supplierId, cost.label, cost.est_cost_cents, i++]
          );
        }
        result.products++;
      }
    }
    // Editable outreach templates (Introduction, Door hanger outreach, First follow-up, Final follow-up)
    result.templates = await require('../lib/outreach').seedTemplates(c);
    if (result.products || result.suppliers || result.templates) logger.info('seeded defaults', result);
    return result;
  });
}

module.exports = { seed, PRODUCTS };
