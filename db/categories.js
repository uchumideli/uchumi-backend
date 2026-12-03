// db/categories.js
// The shop's official category list (matches the live Odoo categories, plus
// the two extra ones requested). Safe to run on every boot: it only adds
// what is missing and tidies the old demo categories once.

const OFFICIAL_CATEGORIES = [
  'Bakery Items', 'Breakfast', 'Cold Drinks', 'Fresh Produce', 'Fresh Products',
  'Frozen Foods', 'Hot Beverages', 'Sweets and Snacks', 'Deli', 'Liquor',
  'Households and Cleansing', 'Personal Care'
];

// Old demo category -> new category. Bread and water are special-cased by code.
const LEGACY_MAP = {
  'Fresh produce': 'Fresh Produce', 'Dairy': 'Fresh Products', 'Staples': 'Fresh Products',
  'Cleaning': 'Households and Cleansing', 'Household': 'Households and Cleansing',
  'Snacks': 'Sweets and Snacks'
};
const CODE_OVERRIDE = { '154124700': 'Bakery Items', '150314900': 'Cold Drinks' };

// Demo products' photos live in the storefront repo (flat paths). Writing them
// to the database means the "photo required" rule keeps them visible.
const DEMO_IMAGES = {
  '155303600': 'img002.jpg', '164692': 'img003.jpg', '187765': 'img004.jpg', '172558': 'img005.jpg',
  '2700170': 'img006.jpg', '2800130': 'img007.jpg', '2800350': 'img008.jpg', '2802900': 'img009.png',
  '113679': 'img010.png', '222314': 'img011.jpg', '168450': 'img012.jpg', '154124700': 'img013.jpg',
  '135431700': 'img014.jpg', '155790': 'img015.png', '135203500': 'img016.jpg', '164162': 'img017.jpg',
  '205939218': 'img018.jpg', '150314900': 'img019.jpg'
};

const SECTION_BY_NAME = { 'Bakery Items': 'bakery', 'Liquor': 'liquor', 'Deli': 'deli', 'Fresh Produce': 'fresh' };

async function ensureCatalogue(db) {
  // Seed only once. After that the shop owner manages categories themselves
  // (rename / delete), and we must never bring a deleted one back.
  const seeded = await db.get("SELECT value FROM settings WHERE key = 'catalogue_seeded'");
  if (!seeded) await seedCatalogue(db);
  // Shop-front sections follow the category, not its name, so renaming is safe.
  for (const [name, key] of Object.entries(SECTION_BY_NAME)) {
    await db.run('UPDATE categories SET section_key = ? WHERE name = ? AND section_key IS NULL', [key, name]);
  }
}

async function seedCatalogue(db) {
  for (let i = 0; i < OFFICIAL_CATEGORIES.length; i++) {
    const name = OFFICIAL_CATEGORIES[i];
    await db.run('INSERT OR IGNORE INTO categories (name) VALUES (?)', [name]);
    await db.run('UPDATE categories SET sort_order = ? WHERE name = ?', [i + 1, name]);
  }
  const idOf = async n => (await db.get('SELECT id FROM categories WHERE name = ?', [n])).id;

  // One-time tidy of the old demo categories (case-sensitive names).
  for (const [oldName, newName] of Object.entries(LEGACY_MAP)) {
    const old = await db.get('SELECT id FROM categories WHERE name = ?', [oldName]);
    if (!old) continue;
    const newId = await idOf(newName);
    await db.run('UPDATE products SET category_id = ? WHERE category_id = ?', [newId, old.id]);
    await db.run('DELETE FROM categories WHERE id = ?', [old.id]);
  }
  for (const [code, catName] of Object.entries(CODE_OVERRIDE)) {
    await db.run('UPDATE products SET category_id = ? WHERE code = ?', [await idOf(catName), code]);
  }
  for (const [code, img] of Object.entries(DEMO_IMAGES)) {
    await db.run("UPDATE products SET image_url = ? WHERE code = ? AND (image_url IS NULL OR image_url = '')", [img, code]);
  }
  await db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('catalogue_seeded', '1')");
}

module.exports = { OFFICIAL_CATEGORIES, ensureCatalogue, seedCatalogue };
