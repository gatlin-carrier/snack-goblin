'use strict';

// The live database already holds a family's meals. These tests start the
// server on a database shaped like an early version of the app and check that
// nothing is lost on the way to the current shape.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./helpers/app');

// Early tables, without the columns that server.js adds in its `migrations`.
function createOldDatabase(db) {
  db.exec(`
    CREATE TABLE recipes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT,
      servings_adult INTEGER DEFAULT 2, prep_time_min INTEGER, cook_time_min INTEGER, cuisine TEXT,
      ingredients TEXT NOT NULL DEFAULT '[]', instructions TEXT NOT NULL DEFAULT '[]', nutrition TEXT DEFAULT '{}',
      toddler_safe INTEGER DEFAULT 1, choking_hazards TEXT DEFAULT '[]', toddler_notes TEXT, batch_prep_notes TEXT,
      oven_temp INTEGER, tags TEXT DEFAULT '[]', assigned INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE meal_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT, week_start DATE NOT NULL, status TEXT DEFAULT 'draft', notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE meal_plan_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meal_plan_id INTEGER NOT NULL REFERENCES meal_plans(id) ON DELETE CASCADE,
      recipe_id INTEGER NOT NULL REFERENCES recipes(id),
      day_of_week INTEGER, servings_adult INTEGER DEFAULT 2, servings_toddler INTEGER DEFAULT 1, notes TEXT
    );
    CREATE TABLE pantry_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ingredient_name TEXT NOT NULL UNIQUE, quantity REAL, unit TEXT,
      category TEXT DEFAULT 'pantry', updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO recipes (name, ingredients) VALUES ('old stew', '[{"name":"beef"}]'), ('old soup', '[]');
    INSERT INTO meal_plans (week_start) VALUES ('2025-01-06');
    INSERT INTO meal_plan_items (meal_plan_id, recipe_id, day_of_week) VALUES (1, 1, 2);
    INSERT INTO pantry_items (ingredient_name, quantity, unit) VALUES ('rice', 2, 'kg');
  `);
}

it('upgrades an early database and gives its rows to the founder', async () => {
  const app = await startApp({ before: createOldDatabase });
  try {
    const { body: recipes } = await app.get('/api/recipes');
    assert.deepEqual(recipes.map((r) => r.name).sort(), ['old soup', 'old stew']);
    const stew = recipes.find((r) => r.name === 'old stew');
    assert.deepEqual([stew.household_id, stew.meal_type, stew.star_rating], [1, 'dinner', 0]);
    assert.deepEqual(stew.ingredients, [{ name: 'beef' }]);

    assert.equal((await app.get('/api/meal-plans')).body[0].week_start, '2025-01-06');
    assert.equal((await app.get('/api/pantry')).body[0].quantity, 2);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM meal_plan_items').get().n, 1);
  } finally {
    await app.stop();
  }
});

it('ends up with the same columns from an early database as from an empty one', async () => {
  const columns = async (options) => {
    const app = await startApp(options);
    try {
      const tables = app.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
      return Object.fromEntries(tables.map(({ name }) => [
        name, app.db.prepare(`SELECT name FROM pragma_table_info('${name}') ORDER BY name`).all().map((c) => c.name),
      ]));
    } finally {
      await app.stop();
    }
  };
  assert.deepEqual(await columns({ before: createOldDatabase }), await columns());
});
