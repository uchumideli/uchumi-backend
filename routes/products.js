// routes/products.js
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db/db');
const { requireAuth, requireRole, JWT_SECRET } = require('../middleware/auth');

const router = express.Router();

// This route is public (storefront browsing needs no login), but admins
// viewing the dashboard can optionally see archived products too by passing
// ?include_inactive=1 with a valid admin token. A customer request without
// a valid admin token always gets active products only, regardless of the
// query param — this check never widens access for anyone but a real admin.
function isRequestingAdmin(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return false;
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    return payload.role === 'admin';
  } catch (e) {
    return false;
  }
}

// GET /api/products — list active products (or all, for an admin who asks for it)
// ?branch_id= filters to products available at that branch OR available
// everywhere (branch_id IS NULL on the product) — see db/db.js comment.
router.get('/', async (req, res) => {
  try {
    const { category, q, include_inactive, branch_id } = req.query;
    const showInactiveToo = include_inactive === '1' && isRequestingAdmin(req);

    let sql = `
      SELECT p.*, c.name AS category_name, c.section_key AS category_section, b.name AS branch_name
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      LEFT JOIN branches b ON b.id = p.branch_id
    `;
    const conditions = [];
    const params = [];

    if (!showInactiveToo) conditions.push('p.is_active = 1');
    conditions.push('p.is_draft = 0'); // drafts only ever show via GET /api/products/drafts
    // THE RULE: a product reaches the shop only once it has a photo. Admin
    // views (include_inactive=1 with an admin token) still see everything.
    if (!showInactiveToo) conditions.push("p.image_url IS NOT NULL AND TRIM(p.image_url) <> ''");
    if (category) { conditions.push('c.name = ?'); params.push(category); }
    if (q) {
      if (showInactiveToo) { conditions.push('(p.name LIKE ? OR p.code LIKE ? OR p.barcode LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
      else { conditions.push('p.name LIKE ?'); params.push(`%${q}%`); }
    }
    if (branch_id) { conditions.push('(p.branch_id IS NULL OR p.branch_id = ?)'); params.push(branch_id); }

    if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY p.name ASC';

    const rows = await db.all(sql, params);
    // Shoppers never receive internal codes or barcodes.
    if (!showInactiveToo) rows.forEach(r => { delete r.code; delete r.barcode; });
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to load products' });
  }
});

// GET /api/products/drafts — products awaiting review before they go live
// (admin only). Must be defined before GET /:id so "drafts" doesn't get
// mistaken for a product id.
router.get('/drafts', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const rows = await db.all(`
      SELECT p.*, c.name AS category_name, c.section_key AS category_section, b.name AS branch_name
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      LEFT JOIN branches b ON b.id = p.branch_id
      WHERE p.is_draft = 1
      ORDER BY p.created_at DESC
    `);
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to load draft products' });
  }
});

// ---- Photo Scanner endpoints (any logged-in staff member) ----
const STAFF = ['admin', 'branch_admin', 'staff'];

// GET /api/products/lookup?q= — find an item by barcode, internal reference
// or name. Exact barcode/reference matches come first. Includes drafts and
// items without a photo (that is exactly what staff are looking for).
router.get('/lookup', requireAuth, requireRole(...STAFF), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    const rows = await db.all(`
      SELECT p.id, p.name, p.unit, p.price, p.code, p.barcode, p.image_url, p.is_draft, p.is_active,
             p.category_id, c.name AS category_name,
             CASE WHEN p.barcode = ? OR p.code = ? THEN 0 ELSE 1 END AS rank
      FROM products p LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.barcode = ? OR p.code = ? OR p.name LIKE ? OR p.code LIKE ? OR p.barcode LIKE ?
      ORDER BY rank ASC, p.name ASC LIMIT 25
    `, [q, q, q, q, `%${q}%`, `%${q}%`, `%${q}%`]);
    res.json(rows.map(r => ({ ...r, has_photo: !!(r.image_url && String(r.image_url).trim()) })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// PUT /api/products/:id/photo — attach a photo (and optionally fix the
// category). This is what puts the item on the shop: it clears draft status
// and activates it.
router.put('/:id/photo', requireAuth, requireRole(...STAFF), async (req, res) => {
  try {
    const existing = await db.get('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });
    const url = String(req.body.image_url || '').trim();
    if (!/^(https:\/\/|data:image\/)/i.test(url) || url.length > 2000000) {
      return res.status(400).json({ error: 'A valid https photo link is required' });
    }
    const categoryId = req.body.category_id !== undefined && req.body.category_id !== '' ? req.body.category_id : existing.category_id;
    await db.run('UPDATE products SET image_url = ?, category_id = ?, is_draft = 0, is_active = 1 WHERE id = ?',
      [url, categoryId, req.params.id]);
    res.json({ updated: true, live: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to save photo' });
  }
});

// GET /api/products/:id — single product detail
router.get('/:id', async (req, res) => {
  try {
    const row = await db.get(`
      SELECT p.*, c.name AS category_name, c.section_key AS category_section
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.id = ?
    `, [req.params.id]);

    if (!row) return res.status(404).json({ error: 'Product not found' });
    if (!isRequestingAdmin(req) && (row.is_draft || !row.is_active || !row.image_url)) {
      return res.status(404).json({ error: 'Product not found' });
    }
    if (!isRequestingAdmin(req)) { delete row.code; delete row.barcode; }
    res.json(row);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to load product' });
  }
});

// GET /api/categories — list all categories
router.get('/meta/categories', async (req, res) => {
  try {
    const rows = await db.all(`
      SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count
      FROM categories c ORDER BY c.sort_order ASC, c.name ASC`);
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to load categories' });
  }
});

// POST /api/products/meta/categories — create a new category (admin)
router.post('/meta/categories', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'Category name must be 2–60 characters' });
    const dup = await db.get('SELECT id, name FROM categories WHERE LOWER(name) = ?', [name.toLowerCase()]);
    if (dup) return res.json({ id: dup.id, name: dup.name, existed: true });
    const r = await db.run('INSERT INTO categories (name, sort_order) VALUES (?, 100)', [name]);
    res.status(201).json({ id: r.lastInsertRowid, name });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to create category' });
  }
});

// PUT /api/products/meta/categories/:id — rename a category (admin)
router.put('/meta/categories/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'Category name must be 2–60 characters' });
    const cat = await db.get('SELECT id FROM categories WHERE id = ?', [req.params.id]);
    if (!cat) return res.status(404).json({ error: 'Category not found' });
    const dup = await db.get('SELECT id FROM categories WHERE LOWER(name) = ? AND id <> ?', [name.toLowerCase(), req.params.id]);
    if (dup) return res.status(409).json({ error: 'Another category already has that name' });
    await db.run('UPDATE categories SET name = ? WHERE id = ?', [name, req.params.id]);
    res.json({ updated: true, name });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to rename category' });
  }
});

// DELETE /api/products/meta/categories/:id?move_to=<id> — delete a category (admin).
// If it still has products they must be moved to another category first.
router.delete('/meta/categories/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const cat = await db.get('SELECT id, name FROM categories WHERE id = ?', [req.params.id]);
    if (!cat) return res.status(404).json({ error: 'Category not found' });
    const n = (await db.get('SELECT COUNT(*) AS n FROM products WHERE category_id = ?', [cat.id])).n;
    if (n > 0) {
      const moveTo = Number(req.query.move_to);
      if (!moveTo || moveTo === cat.id) {
        return res.status(409).json({ error: `${n} product(s) are in "${cat.name}". Choose a category to move them to.`, product_count: n });
      }
      const target = await db.get('SELECT id FROM categories WHERE id = ?', [moveTo]);
      if (!target) return res.status(400).json({ error: 'The category to move products to was not found' });
      await db.run('UPDATE products SET category_id = ? WHERE category_id = ?', [moveTo, cat.id]);
    }
    await db.run('DELETE FROM categories WHERE id = ?', [cat.id]);
    res.json({ deleted: true, moved: n });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to delete category' });
  }
});

// POST /api/products — create a new product (staff only)
router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { name, code, barcode, unit, price, original_price, category_id, vat_rate, description, stock_qty, image_url, branch_id } = req.body;
    if (!name || price == null) {
      return res.status(400).json({ error: 'name and price are required' });
    }
    const result = await db.run(`
      INSERT INTO products (name, code, barcode, unit, price, original_price, category_id, vat_rate, description, stock_qty, image_url, branch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [name, code || null, barcode || null, unit || null, price, original_price || null, category_id || null, vat_rate || 0, description || null, stock_qty || 0, image_url || null, branch_id || null]);

    res.status(201).json({ id: result.lastInsertRowid });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to create product' });
  }
});

// PUT /api/products/:id — update stock, price, etc. (staff only)
router.put('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const existing = await db.get('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const fields = ['name', 'code', 'barcode', 'unit', 'price', 'original_price', 'category_id', 'vat_rate', 'description', 'stock_qty', 'is_active', 'image_url', 'branch_id', 'is_favourite'];
    const updates = {};
    for (const f of fields) {
      if (req.body[f] !== undefined) updates[f] = req.body[f];
    }
    const merged = { ...existing, ...updates };

    await db.run(`
      UPDATE products SET name=?, code=?, barcode=?, unit=?, price=?, original_price=?, category_id=?, vat_rate=?, description=?, stock_qty=?, is_active=?, image_url=?, branch_id=?, is_favourite=?
      WHERE id=?
    `, [merged.name, merged.code, merged.barcode, merged.unit, merged.price, merged.original_price, merged.category_id, merged.vat_rate, merged.description, merged.stock_qty, merged.is_active, merged.image_url, merged.branch_id, merged.is_favourite ? 1 : 0, req.params.id]);

    res.json({ updated: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to update product' });
  }
});

// PUT /api/products/:id/publish — the "review, then publish" step: apply any
// last edits (stock, photo, branch, category) and make the product live on
// the storefront (admin only).
router.put('/:id/publish', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const existing = await db.get('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const fields = ['stock_qty', 'image_url', 'branch_id', 'category_id', 'price', 'code', 'unit'];
    const updates = {};
    for (const f of fields) {
      if (req.body[f] !== undefined) updates[f] = req.body[f];
    }
    const merged = { ...existing, ...updates };
    if (!merged.image_url || !String(merged.image_url).trim()) {
      return res.status(400).json({ error: 'Add a photo first — products only appear on the shop with a photo.' });
    }

    await db.run(`
      UPDATE products SET stock_qty=?, image_url=?, branch_id=?, category_id=?, price=?, code=?, unit=?, is_draft=0, is_active=1
      WHERE id=?
    `, [merged.stock_qty, merged.image_url, merged.branch_id, merged.category_id, merged.price, merged.code, merged.unit, req.params.id]);

    res.json({ published: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to publish product' });
  }
});

// DELETE /api/products/:id — permanently remove a product (staff only).
// Blocked if the product appears in any past order, since that would break
// order history. Archive it instead (PUT with is_active: 0) in that case.
router.delete('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const existing = await db.get('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const orderCountRow = await db.get('SELECT COUNT(*) AS n FROM order_items WHERE product_id = ?', [req.params.id]);
    const orderCount = orderCountRow.n;
    if (orderCount > 0) {
      return res.status(400).json({
        error: `This product appears in ${orderCount} past order(s) and can't be permanently deleted. Archive it instead to hide it from the store.`
      });
    }

    await db.run('DELETE FROM products WHERE id = ?', [req.params.id]);
    res.json({ deleted: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to delete product' });
  }
});

// POST /api/products/bulk-archive — hide many products at once (admin only).
// Body: { ids: [1,2,3] }. Safe for anything, including products with order history.
router.post('/bulk-archive', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a non-empty array' });
    }
    let archived = 0;
    for (const id of ids) {
      const result = await db.run('UPDATE products SET is_active = 0 WHERE id = ?', [id]);
      if (result.changes > 0) archived++;
    }
    res.json({ archived });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Bulk archive failed' });
  }
});

// POST /api/products/bulk-delete — permanently remove many products at once
// (admin only). Same safety rule as single delete: skips (and reports) any
// product that appears in past order history instead of deleting it.
router.post('/bulk-delete', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids must be a non-empty array' });
    }
    let deleted = 0;
    const skipped = [];
    for (const id of ids) {
      const product = await db.get('SELECT name FROM products WHERE id = ?', [id]);
      if (!product) continue;
      const orderCountRow = await db.get('SELECT COUNT(*) AS n FROM order_items WHERE product_id = ?', [id]);
      if (orderCountRow.n > 0) {
        skipped.push(product.name);
        continue;
      }
      await db.run('DELETE FROM products WHERE id = ?', [id]);
      deleted++;
    }
    res.json({ deleted, skipped });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Bulk delete failed' });
  }
});

// POST /api/products/bulk-import — create/update many products at once (admin only)
// Body: { products: [{ name, code, unit, price, vat_rate, stock_qty, is_active, category }] }
// Each product's `category` is a plain category NAME (not an id) — any
// category name not already in the database is created automatically.
// Matching is done by `code`: an existing product with the same code gets
// updated; a new code creates a new product. This is how re-running an
// import (e.g. an updated price list) stays safe to repeat.
router.post('/bulk-import', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { products, category: batchCategory } = req.body;
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'products must be a non-empty array' });
    }
    // The category chosen on the Import screen applies to every row that
    // doesn't carry its own category.
    const defaultCategory = batchCategory ? String(batchCategory).trim() : '';

    let created = 0;
    let updated = 0;
    const errors = [];

    // Cache category name -> id lookups/creations across the whole batch,
    // since many rows usually share the same category.
    const categoryCache = {};
    async function getOrCreateCategoryId(name) {
      if (!name) return null;
      const trimmed = name.trim();
      if (!trimmed) return null;
      const key = trimmed.toLowerCase();
      if (categoryCache[key]) return categoryCache[key];

      // Case-insensitive match against existing categories first, so
      // "Fresh Produce" and "Fresh produce" don't become two categories.
      const existingCat = await db.get('SELECT id, name FROM categories WHERE LOWER(name) = ?', [key]);
      if (existingCat) {
        categoryCache[key] = existingCat.id;
        return existingCat.id;
      }

      await db.run('INSERT INTO categories (name) VALUES (?)', [trimmed]);
      const cat = await db.get('SELECT id FROM categories WHERE name = ?', [trimmed]);
      categoryCache[key] = cat.id;
      return cat.id;
    }

    for (const p of products) {
      try {
        if (!p.name || p.price == null) {
          errors.push(`Skipped "${p.name || '(no name)'}" — missing name or price`);
          continue;
        }
        const categoryId = await getOrCreateCategoryId(defaultCategory || p.category);
        const existing = (p.code ? await db.get('SELECT id FROM products WHERE code = ?', [p.code]) : null)
          || (p.barcode ? await db.get('SELECT id FROM products WHERE barcode = ?', [p.barcode]) : null);

        if (existing) {
          await db.run(`
            UPDATE products SET name=?, unit=?, price=?, category_id=?, vat_rate=?, stock_qty=?, is_active=?, barcode=COALESCE(?, barcode)
            WHERE id=?
          `, [p.name, p.unit || null, p.price, categoryId, p.vat_rate || 0, p.stock_qty || 0, p.is_active !== false ? 1 : 0, p.barcode || null, existing.id]);
          updated++;
        } else {
          // New products always land as a hidden draft, regardless of the
          // source file's "active" flag — an admin reviews and publishes
          // each one (adding a photo, confirming branch/quantity) before it
          // ever appears on the storefront.
          await db.run(`
            INSERT INTO products (name, code, barcode, unit, price, category_id, vat_rate, stock_qty, is_active, is_draft)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1)
          `, [p.name, p.code || null, p.barcode || null, p.unit || null, p.price, categoryId, p.vat_rate || 0, p.stock_qty || 0]);
          created++;
        }
      } catch (rowError) {
        errors.push(`Failed on "${p.name}": ${rowError.message}`);
      }
    }

    res.json({ created, updated, errors, total: products.length });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Bulk import failed' });
  }
});

module.exports = router;
