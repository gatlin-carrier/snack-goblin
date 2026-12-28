'use strict';

// These tests describe what the API does today, so a refactor that changes it
// by accident fails here. They are not a wish list. To record a bug before it is
// fixed, add a test marked `todo`: it runs and fails without turning the suite
// red. Drop the `todo` in the change that fixes it.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, seedRecipe, listen, closeServer, USERS, INTEGRATION_TOKEN } = require('./helpers/app');

const today = () => new Date().toISOString().slice(0, 10);

/** Run a group of tests against one fresh app. */
function withApp(name, define, options) {
  describe(name, () => {
    const ctx = {};
    before(async () => {
      Object.assign(ctx, await startApp(options));
      // The founder's first request creates household #1.
      await ctx.get('/api/household');
    });
    after(() => ctx.stop?.());
    define(ctx);
  });
}

withApp('signing in and households', (app) => {
  it('answers the health check without a token', async () => {
    const res = await app.get('/api/health', { as: null });
    assert.deepEqual([res.status, res.body], [200, { ok: true }]);
  });

  it('turns away missing and unknown tokens', async () => {
    assert.equal((await app.get('/api/recipes', { as: null })).status, 401);
    assert.equal((await app.get('/api/recipes', { as: 'not-a-token' })).status, 401);
  });

  it('turns away someone who was never invited', async () => {
    assert.equal((await app.get('/api/recipes', { as: 'stranger' })).status, 403);
  });

  it('makes the first allowed email the founder', async () => {
    const { body } = await app.get('/api/household');
    assert.equal(body.name, "founder's den");
    assert.deepEqual(body.members.map((m) => [m.email, m.role]), [['founder@example.test', 'founder']]);
  });

  it('lets an invited partner in, without founder powers', async () => {
    assert.equal((await app.get('/api/household', { as: 'partner' })).status, 403);
    assert.equal((await app.post('/api/household/invite', { email: 'Partner@example.test' })).status, 200);
    assert.equal((await app.post('/api/household/invite', { email: 'partner@example.test' })).status, 409);

    const joined = await app.get('/api/household', { as: 'partner' });
    assert.equal(joined.status, 200);
    assert.equal(joined.body.members.length, 2);

    const rename = await app.post('/api/household', { name: 'nope' }, { as: 'partner' });
    assert.equal(rename.status, 403);
  });

  it('limits one address to 60 requests a minute', async () => {
    const headers = { 'X-Forwarded-For': '192.0.2.1' };
    let last;
    for (let i = 0; i < 61; i++) last = await app.get('/api/health', { as: null, headers });
    assert.equal(last.status, 429);
  });
});

withApp('recipes', (app) => {
  it('returns list fields as lists, not JSON text', async () => {
    const id = seedRecipe(app.db, {
      name: 'soup', ingredients: [{ name: 'leek', quantity: 2, unit: '' }], tags: ['cozy'], nutrition: { iron_mg: 1 },
    });
    const { body } = await app.get(`/api/recipes/${id}`);
    assert.deepEqual(body.ingredients, [{ name: 'leek', quantity: 2, unit: '' }]);
    assert.deepEqual(body.tags, ['cozy']);
    assert.deepEqual(body.nutrition, { iron_mg: 1 });
    assert.equal((await app.get('/api/recipes/9999')).status, 404);
  });

  it('filters by meal, cuisine and prep time', async () => {
    seedRecipe(app.db, { name: 'pancakes', meal_type: 'breakfast', cuisine: 'American', prep_time_min: 5 });
    seedRecipe(app.db, { name: 'slow toast', meal_type: 'breakfast', cuisine: 'French', prep_time_min: 50 });
    const names = async (query) => (await app.get(`/api/recipes?${query}`)).body.map((r) => r.name).sort();
    assert.deepEqual(await names('meal_type=breakfast'), ['pancakes', 'slow toast']);
    assert.deepEqual(await names('meal_type=breakfast&max_prep=10'), ['pancakes']);
    assert.deepEqual(await names('cuisine=fren'), ['slow toast']);
  });

  it('averages ratings and retires a recipe that keeps scoring badly', async () => {
    const good = seedRecipe(app.db, { name: 'good' });
    await app.post(`/api/recipes/${good}/rate`, { stars: 5 });
    const second = await app.post(`/api/recipes/${good}/rate`, { stars: 4 });
    assert.deepEqual(second.body, { star_rating: 4.5, rating_count: 2, in_rotation: 1 });

    const bad = seedRecipe(app.db, { name: 'bad' });
    assert.equal((await app.post(`/api/recipes/${bad}/rate`, { stars: 1 })).body.in_rotation, 1);
    assert.equal((await app.post(`/api/recipes/${bad}/rate`, { stars: 1 })).body.in_rotation, 0);
    assert.equal((await app.post(`/api/recipes/${bad}/rate`, { stars: 6 })).status, 400);
  });

  it('edits only the fields that were sent', async () => {
    const id = seedRecipe(app.db, { name: 'before', description: 'keep me' });
    const { body } = await app.put(`/api/recipes/${id}`, { name: '  after  ', servings_adult: 99, meal_type: 'brunch' });
    assert.equal(body.name, 'after');
    assert.equal(body.description, 'keep me');
    assert.equal(body.servings_adult, 20, 'servings are capped at 20');
    assert.equal(body.meal_type, 'dinner', 'unknown meal types fall back to dinner');
    assert.equal((await app.put(`/api/recipes/${id}`, { name: '' })).status, 400);
    assert.equal((await app.put(`/api/recipes/${id}`, {})).status, 400);
  });

  it('deletes a recipe, unless a plan still uses it', async () => {
    const loose = seedRecipe(app.db);
    assert.equal((await app.del(`/api/recipes/${loose}`)).status, 200);
    assert.equal((await app.get(`/api/recipes/${loose}`)).status, 404);

    const planned = seedRecipe(app.db);
    const plan = (await app.get('/api/meal-plans/current')).body;
    await app.post(`/api/meal-plans/${plan.id}/items`, { recipe_id: planned, day_of_week: 1 });
    assert.equal((await app.del(`/api/recipes/${planned}`)).status, 500);
    assert.equal((await app.get(`/api/recipes/${planned}`)).status, 200);
  });

  it('counts a cooked recipe and lists it in the history', async () => {
    const id = seedRecipe(app.db, { name: 'cooked once' });
    await app.post(`/api/recipes/${id}/cooked`, { notes: 'more salt' });
    const { body } = await app.get('/api/cook-history?limit=5');
    assert.deepEqual([body[0].name, body[0].notes, body[0].cook_count], ['cooked once', 'more salt', 1]);
    assert.equal((await app.post('/api/recipes/9999/cooked')).status, 404);
  });

  it('leaves out excluded cuisines and ingredients when recommending', async () => {
    seedRecipe(app.db, { name: 'shrimp rolls', meal_type: 'lunch', cuisine: 'Thai', ingredients: [{ name: 'Shrimp' }] });
    seedRecipe(app.db, { name: 'pierogi', meal_type: 'lunch', cuisine: 'Polish', ingredients: [{ name: 'potato' }] });
    seedRecipe(app.db, { name: 'tacos', meal_type: 'lunch', cuisine: 'Mexican', ingredients: [{ name: 'corn' }] });
    await app.post('/api/preferences', { type: 'ingredient', name: 'shrimp', preference: 'excluded' });
    await app.post('/api/preferences', { type: 'cuisine', name: 'Polish', preference: 'excluded' });
    const { body } = await app.get('/api/recipes/recommendations?meal_type=lunch');
    assert.deepEqual(body.map((r) => r.name), ['tacos']);
  });

  it('counts this month’s cooks, with and without a plan', async () => {
    const { body: before } = await app.get('/api/batch-streak');
    await app.get('/api/meal-plans/current');
    await app.post(`/api/recipes/${seedRecipe(app.db)}/cooked`);
    const { body } = await app.get('/api/batch-streak');
    assert.equal(body.month_count, before.month_count + 1);
    assert.deepEqual([body.year_count, body.last_30_days], [body.month_count, body.month_count]);
  });

  it('groups recipes into collections', async () => {
    const id = seedRecipe(app.db, { name: 'favourite' });
    const { body: collection } = await app.post('/api/collections', { name: 'weeknight' });
    assert.equal((await app.post('/api/collections', { name: 'weeknight' })).status, 409);
    await app.post(`/api/collections/${collection.id}/recipes/${id}`);
    assert.deepEqual((await app.get(`/api/recipes/${id}/collections`)).body, [collection.id]);
    assert.equal((await app.get('/api/collections')).body[0].recipe_count, 1);
    await app.del(`/api/collections/${collection.id}`);
    assert.equal((await app.get(`/api/recipes/${id}`)).status, 200, 'the recipe outlives its collection');
  });
});

withApp('the weekly plan', (app) => {
  const names = (items) => items.map((i) => i.name).sort();

  it('creates one draft plan for this week, starting on Monday', async () => {
    const first = (await app.get('/api/meal-plans/current')).body;
    const again = (await app.get('/api/meal-plans/current')).body;
    assert.equal(first.id, again.id);
    assert.equal(first.status, 'draft');
    assert.equal(new Date(first.week_start).getUTCDay(), 1);
  });

  it('adds, moves, skips and removes a meal', async () => {
    const plan = (await app.get('/api/meal-plans/current')).body;
    const recipe = seedRecipe(app.db, { name: 'stew' });
    const { body: item } = await app.post(`/api/meal-plans/${plan.id}/items`, { recipe_id: recipe, day_of_week: 0 });
    const read = async () => (await app.get('/api/meal-plans/current')).body.items.find((i) => i.id === item.id);

    assert.equal((await read()).day_of_week, 0, 'day 0 is a real day, not "unscheduled"');
    assert.equal((await app.get(`/api/recipes/${recipe}`)).body.assigned, 1);

    await app.put(`/api/meal-plans/${plan.id}/items/${item.id}`, { day_of_week: 3, meal_type: 'lunch' });
    assert.deepEqual([(await read()).day_of_week, (await read()).meal_type], [3, 'lunch']);

    await app.post(`/api/meal-plans/${plan.id}/items/${item.id}/forgive`);
    assert.equal((await read()).skipped, 1);
    await app.post(`/api/meal-plans/${plan.id}/items/${item.id}/unforgive`);
    assert.equal((await read()).skipped, 0);

    await app.del(`/api/meal-plans/${plan.id}/items/${item.id}`);
    assert.equal(await read(), undefined);
    assert.equal((await app.get(`/api/recipes/${recipe}`)).body.assigned, 0);
  });

  it('fills the week with recipes that share ingredients, then swaps one out', async () => {
    const plan = (await app.get('/api/meal-plans/current')).body;
    app.db.prepare('UPDATE recipes SET in_rotation = 0').run();
    const ingredients = (...list) => list.map((name) => ({ name }));
    seedRecipe(app.db, { name: 'best', star_rating: 5, rating_count: 3, ingredients: ingredients('rice', 'egg', 'scallion') });
    seedRecipe(app.db, { name: 'shares', ingredients: ingredients('Rice', 'egg') });
    seedRecipe(app.db, { name: 'different', star_rating: 5, rating_count: 1, ingredients: ingredients('beef') });
    seedRecipe(app.db, { name: 'too long', star_rating: 5, rating_count: 9, cook_time_min: 90 });

    const { body } = await app.post(`/api/meal-plans/${plan.id}/auto-curate`, { days: 2 });
    assert.deepEqual([body.picked, body.alternates, body.strategy], [2, 1, 'overlap']);

    let { items } = (await app.get('/api/meal-plans/current')).body;
    assert.deepEqual(names(items.filter((i) => !i.is_alternate)), ['best', 'shares']);
    assert.deepEqual(names(items.filter((i) => i.is_alternate)), ['different']);

    const out = items.find((i) => i.name === 'shares');
    const into = items.find((i) => i.name === 'different');
    await app.post(`/api/meal-plans/${plan.id}/items/${out.id}/swap`, { alternate_id: into.id });
    ({ items } = (await app.get('/api/meal-plans/current')).body);
    assert.deepEqual(names(items.filter((i) => !i.is_alternate)), ['best', 'different']);
    assert.equal(items.find((i) => i.name === 'different').day_of_week, out.day_of_week);
  });

  it('keeps to quick recipes on a low-capacity day', async () => {
    const plan = (await app.get('/api/meal-plans/current')).body;
    app.db.prepare('UPDATE recipes SET in_rotation = 0').run();
    seedRecipe(app.db, { name: 'forty minutes', prep_time_min: 20, cook_time_min: 20 });
    seedRecipe(app.db, { name: 'twenty minutes' });
    await app.post('/api/user-prefs', { low_capacity_mode: true });
    await app.post(`/api/meal-plans/${plan.id}/auto-curate`, { days: 5 });
    assert.deepEqual(names((await app.get('/api/meal-plans/current')).body.items), ['twenty minutes']);
    await app.post('/api/user-prefs', { low_capacity_mode: false });
  });

  it('adds up nutrition and cost for the week', async () => {
    const { body: plan } = await app.post('/api/meal-plans', { week_start: '2020-01-06' });
    const recipe = seedRecipe(app.db, { cost_per_serving: 4, nutrition: { calcium_mg: 100, iron_mg: 2, protein_g: 20 } });
    await app.post(`/api/meal-plans/${plan.id}/items`, { recipe_id: recipe, day_of_week: 1 });
    await app.post('/api/adult-goals', { weekly_budget_usd: 8 });

    const { body: nutrition } = await app.get(`/api/meal-plans/${plan.id}/nutrition`);
    assert.equal(nutrition.totals.iron_mg, 2);
    assert.equal(nutrition.totals.calcium_mg, 100 + 36 * 16 * 7, 'food plus the default 16 oz of milk a day');
    assert.equal(nutrition.pct.calcium_mg, 84);
    assert.equal(nutrition.adult_totals.protein_g, 40);

    const { body: cost } = await app.get(`/api/meal-plans/${plan.id}/cost`);
    assert.deepEqual([cost.total_usd, cost.budget_pct, cost.over_budget], [10, 125, true]);
  });

  it('saves a week as a template and loads it back', async () => {
    const { body: old } = await app.post('/api/meal-plans', { week_start: '2020-01-13' });
    const recipe = seedRecipe(app.db, { name: 'from template' });
    await app.post(`/api/meal-plans/${old.id}/items`, { recipe_id: recipe, day_of_week: 2 });
    const { body: template } = await app.post('/api/plan-templates', { name: 'easy week', plan_id: old.id });
    assert.equal(template.meal_count, 1);
    await app.post(`/api/meal-plans/from-template/${template.id}`);
    const { items } = (await app.get('/api/meal-plans/current')).body;
    assert.deepEqual(items.map((i) => [i.name, i.day_of_week]), [['from template', 2]]);
  });

  it('marks recipes as used when the week is completed', async () => {
    const plan = (await app.get('/api/meal-plans/current')).body;
    await app.post(`/api/meal-plans/${plan.id}/complete`);
    const done = (await app.get('/api/meal-plans/current')).body;
    assert.equal(done.status, 'completed');
    const recipe = (await app.get(`/api/recipes/${done.items[0].recipe_id}`)).body;
    assert.deepEqual([recipe.use_count, recipe.last_used, recipe.assigned], [1, today(), 0]);
  });
});

withApp('the shopping list', (app) => {
  let listId;
  let planId;

  it('merges ingredients, scales them and takes off what the pantry has', async () => {
    planId = (await app.get('/api/meal-plans/current')).body.id;
    const add = async (ingredients) => app.post(`/api/meal-plans/${planId}/items`, {
      recipe_id: seedRecipe(app.db, { ingredients }), day_of_week: 1,
    });
    // Two adults and a toddler count as 2.5 servings of a recipe written for 2.
    await add([{ name: 'Pasta', quantity: 200, unit: 'g', category: 'pantry' }, { name: 'onion', quantity: 1, unit: '', category: 'produce' }]);
    await add([{ name: 'pasta', quantity: 40, unit: 'g', category: 'pantry' }, { name: 'milk', quantity: 1, unit: 'cup', category: 'dairy' }]);
    // A spare from auto-curate isn't being cooked, so it isn't shopped for.
    const { body: spare } = await add([{ name: 'saffron', quantity: 1, unit: 'g' }]);
    app.db.prepare('UPDATE meal_plan_items SET is_alternate = 1 WHERE id = ?').run(spare.id);
    await app.post('/api/pantry', { ingredient_name: 'pasta', quantity: 100, unit: 'g' });
    await app.post('/api/pantry', { ingredient_name: 'milk', quantity: 5, unit: 'L' });

    listId = (await app.post('/api/shopping-lists', { meal_plan_id: planId })).body.id;
    const { body } = await app.get(`/api/shopping-lists/${listId}`);
    assert.deepEqual(body.items.map((i) => [i.ingredient_name, i.quantity, i.unit]), [
      ['milk', 1.3, 'cup'], // a different unit in the pantry is not subtracted
      ['Pasta', 200, 'g'],
      ['onion', 1.3, ''],
    ]);
  });

  it('finds the list by plan, ticks an item and exports text', async () => {
    const { body: list } = await app.get(`/api/shopping-lists/for-plan/${planId}`);
    assert.equal(list.id, listId);
    await app.patch(`/api/shopping-lists/${listId}/items/${list.items[0].id}`, { checked: true });
    const { body: text } = await app.get(`/api/shopping-lists/${listId}/export`);
    assert.match(text, /☑ milk — 1\.3 cup/);
    assert.match(text, /☐ Pasta — 200 g/);
    assert.equal((await app.get('/api/shopping-lists/for-plan/9999')).body, null);
  });

  it('shares the list with Goblin Calendar, which has its own token', async () => {
    const asCalendar = { as: null, headers: { Authorization: `Bearer ${INTEGRATION_TOKEN}` } };
    assert.equal((await app.get('/api/external/v1/health', { as: 'founder' })).status, 401);
    const open = await app.get('/api/external/v1/shopping-list/current', asCalendar);
    assert.deepEqual(open.body.items.map((i) => i.name), ['Pasta', 'onion']);
    const all = await app.get('/api/external/v1/shopping-list/current?includeChecked=1', asCalendar);
    assert.equal(all.body.items.length, 3);
  });
});

withApp('the smaller lists', (app) => {
  it('updates a pantry item in place when it is added twice', async () => {
    await app.post('/api/pantry', { ingredient_name: 'rice', quantity: 1, unit: 'kg' });
    await app.post('/api/pantry', { ingredient_name: 'rice', quantity: 2, unit: 'kg' });
    const { body } = await app.get('/api/pantry');
    assert.deepEqual(body.map((p) => [p.ingredient_name, p.quantity]), [['rice', 2]]);
    await app.del(`/api/pantry/${body[0].id}`);
    assert.deepEqual((await app.get('/api/pantry')).body, []);
  });

  it('keeps equipment', async () => {
    const { body } = await app.post('/api/equipment', { name: ' rice cooker ' });
    assert.equal(body.name, 'rice cooker');
    assert.equal((await app.post('/api/equipment', { name: ' ' })).status, 400);
    await app.del(`/api/equipment/${body.id}`);
    assert.deepEqual((await app.get('/api/equipment')).body, []);
  });

  it('removes leftovers once the last serving is gone', async () => {
    const { body } = await app.post('/api/leftovers', { recipe_name: 'chili', servings_remaining: 2 });
    assert.equal(body.cooked_date, today());
    await app.patch(`/api/leftovers/${body.id}`, { servings_remaining: 1 });
    assert.equal((await app.get('/api/leftovers')).body[0].servings_remaining, 1);
    await app.patch(`/api/leftovers/${body.id}`, { servings_remaining: 0 });
    assert.deepEqual((await app.get('/api/leftovers')).body, []);
  });

  it('keeps freezer meals and first foods', async () => {
    const { body: frozen } = await app.post('/api/freezer', { recipe_name: 'lasagna' });
    assert.deepEqual([frozen.servings, frozen.frozen_date], [2, today()]);
    const { body: food } = await app.post('/api/first-foods', { food_name: 'mango' });
    assert.deepEqual([food.reaction, food.date_tried], ['none', today()]);
    await app.del(`/api/freezer/${frozen.id}`);
    await app.del(`/api/first-foods/${food.id}`);
    assert.deepEqual((await app.get('/api/freezer')).body, []);
    assert.deepEqual((await app.get('/api/first-foods')).body, []);
  });

  it('always lists the nine allergens and keeps the first date', async () => {
    assert.equal((await app.get('/api/allergens')).body.length, 9);
    await app.post('/api/allergens', { allergen: 'Eggs', first_introduced_date: '2026-01-02' });
    const eggs = (await app.get('/api/allergens')).body.find((a) => a.allergen === 'Eggs');
    assert.deepEqual([eggs.status, eggs.first_introduced_date], ['introduced', '2026-01-02']);
    assert.equal((await app.post('/api/allergens', { allergen: 'Gluten' })).status, 400);
  });
});

withApp('settings', (app) => {
  it('hides AI keys and keeps exactly one model active', async () => {
    const { body: first } = await app.post('/api/llm-configs', { name: 'a', provider: 'openai', api_key: 'fake-key-7890' });
    assert.equal(first.api_key_hint, 'fake••••••••7890');
    assert.equal(first.api_key, undefined);
    assert.equal(first.is_active, true, 'the first model is active straight away');

    const { body: second } = await app.post('/api/llm-configs', { name: 'b', provider: 'ollama' });
    await app.post(`/api/llm-configs/${second.id}/activate`);
    const active = (await app.get('/api/llm-configs')).body.filter((c) => c.is_active);
    assert.deepEqual(active.map((c) => c.name), ['b']);

    await app.put(`/api/llm-configs/${first.id}`, { name: 'renamed', api_key: '' });
    const { api_key } = app.db.prepare('SELECT api_key FROM llm_configs WHERE id = ?').get(first.id);
    assert.equal(api_key, 'fake-key-7890', 'saving with an empty key keeps the old one');
  });

  it('saves known settings and ignores the rest', async () => {
    await app.post('/api/settings', { ntfy_topic: 'dinner', made_up: 'x' });
    const { body } = await app.get('/api/settings');
    assert.equal(body.ntfy_topic, 'dinner');
    assert.equal(body.made_up, undefined);
    assert.equal((await app.post('/api/settings', { ntfy_url: 'http://192.168.1.10' })).status, 500);
  });

  it('keeps preferences per person', async () => {
    await app.post('/api/household/invite', { email: 'partner@example.test' });
    const { body } = await app.post('/api/user-prefs', { energy_level: 'low', excluded_cuisines: ['Thai'], goblin_name: 'Gary' });
    assert.deepEqual([body.energy_level, body.excluded_cuisines, body.goblin_name], ['low', ['Thai'], 'Gary']);
    const { body: partner } = await app.get('/api/user-prefs', { as: 'partner' });
    assert.deepEqual([partner.energy_level, partner.goblin_name], ['mid', 'the goblin']);
    assert.equal((await app.post('/api/user-prefs', { goblin_name: 'a<b' })).status, 400);
  });

  it('picks nutrition targets from the child’s age', async () => {
    const yearsAgo = new Date();
    yearsAgo.setUTCFullYear(yearsAgo.getUTCFullYear() - 5);
    const { body } = await app.post('/api/child-profile', { dob: yearsAgo.toISOString().slice(0, 10) });
    assert.deepEqual([body.age_range, body.rdas.iron_mg], ['4–8 years', 10]);
    assert.equal((await app.post('/api/child-profile', { dob: 'soon' })).status, 400);
  });

  it('merges drink settings and validates the drink log', async () => {
    const { body } = await app.put('/api/drinks/settings', { standing: { juice: 4 } });
    assert.deepEqual(body.standing, { milk: 16, juice: 4, water: 0 });
    assert.equal((await app.post('/api/drinks/log', { drink_type: 'cola', ounces: 4 })).status, 400);
    await app.post('/api/drinks/log', { drink_type: 'milk', ounces: 6 });
    assert.deepEqual((await app.get('/api/drinks/log')).body.week, [{ drink_type: 'milk', oz: 6 }]);
  });
});

describe('AI recipe generation', () => {
  let app;
  let model;

  before(async () => {
    // Stands in for a local model such as Ollama. No real AI is called.
    model = await listen((req, res) => {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        const prompt = JSON.parse(raw).messages.at(-1).content;
        let reply = { toddler_safe: false, toddler_notes: 'quarter the grapes' };
        if (prompt.includes('recipe generator')) {
          reply = { recipes: [{ name: 'grape salad', cuisine: 'Greek', ingredients: [{ name: 'red grapes', quantity: 1, unit: 'cup' }] }] };
        } else if (prompt.includes('estimate the nutrition')) {
          reply = { calories: 120 };
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(reply) } }] }));
      });
    });
    app = await startApp();
    await app.post('/api/llm-configs', {
      name: 'fake', provider: 'custom', model: 'fake', base_url: `http://127.0.0.1:${model.address().port}/v1`,
    });
  });
  after(async () => {
    await app?.stop();
    await closeServer(model);
  });

  it('streams progress and saves the recipe with its choking warning', async () => {
    const { body } = await app.post('/api/recipes/generate', { snack: 1 });
    const events = body.trim().split('\n\n').map((line) => JSON.parse(line.replace('data: ', '')));
    assert.deepEqual(events.map((e) => e.type), ['start', 'done', 'complete']);

    const [recipe] = (await app.get('/api/recipes')).body;
    assert.deepEqual([recipe.name, recipe.meal_type, recipe.toddler_safe], ['grape salad', 'snack', 0]);
    assert.deepEqual(recipe.choking_hazards, ['red grapes — cut small or modify for toddler']);
    assert.deepEqual(recipe.nutrition, { calories: 120 });
  });

  it('refuses a request for nothing', async () => {
    assert.equal((await app.post('/api/recipes/generate', {})).status, 400);
  });
});

withApp('deleting an account', (app) => {
  it('needs the typed phrase, then hands the household to the partner', async () => {
    await app.post('/api/household/invite', { email: 'partner@example.test' });
    await app.get('/api/household', { as: 'partner' });
    const recipe = seedRecipe(app.db);

    assert.equal((await app.post('/api/account/delete', { confirm: 'yes' })).status, 400);
    const { body } = await app.post('/api/account/delete', { confirm: 'DELETE MY ACCOUNT' });
    assert.deepEqual([body.household_deleted, body.promoted.email], [false, 'partner@example.test']);

    const { body: household } = await app.get('/api/household', { as: 'partner' });
    assert.deepEqual(household.members.map((m) => [m.email, m.role]), [['partner@example.test', 'founder']]);
    assert.equal((await app.get(`/api/recipes/${recipe}`, { as: 'partner' })).status, 200);
  });
});

// The server's own time zone must not change which day a meal lands on.
for (const TZ of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
  withApp(`dates for Goblin Calendar, server in ${TZ}`, (app) => {
    const asCalendar = { as: null, headers: { Authorization: `Bearer ${INTEGRATION_TOKEN}` } };
    // day_of_week as both apps store it. The plan runs Monday 4 to Sunday 10 January 2027.
    const WEEK = {
      '2027-01-04': 1, '2027-01-05': 2, '2027-01-06': 3, '2027-01-07': 4, '2027-01-08': 5, '2027-01-09': 6, '2027-01-10': 0,
    };

    it('puts each meal on its own day, with Sunday closing the week', async () => {
      const { body: plan } = await app.post('/api/meal-plans', { week_start: '2027-01-04' });
      const add = (name, day_of_week) => app.post(`/api/meal-plans/${plan.id}/items`, {
        recipe_id: seedRecipe(app.db, { name }), day_of_week,
      });
      for (const [date, day] of Object.entries(WEEK)) await add(`for ${date}`, day);
      await add('unscheduled');

      const mealsOn = async (date) => (await app.get(`/api/external/v1/meals?date=${date}`, asCalendar)).body.meals.map((m) => m.name);
      for (const date of Object.keys(WEEK)) assert.deepEqual(await mealsOn(date), [`for ${date}`]);
      assert.deepEqual(await mealsOn('2027-01-03'), []);
      assert.deepEqual(await mealsOn('2027-01-11'), []);
    });

    it('sends the prep reminder for the same day’s dinner', async () => {
      const { body } = await app.get('/api/external/v1/prep-tasks?date=2027-01-10', asCalendar);
      assert.deepEqual(body.tasks.map((t) => [t.label, t.leadMin]), [['Start for 2027-01-10', 20]]);
    });
  }, { TZ });
}

withApp('deleting the last account in a household', (app) => {
  // Fill every kind of row for one household, straight in the database.
  function fillHousehold(db, householdId, label, user_id = USERS.founder.id) {
    const insert = (table, row) => {
      const columns = Object.keys(row);
      const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
      return Number(db.prepare(sql).run(...Object.values(row)).lastInsertRowid);
    };
    const household_id = householdId;
    const recipe_id = seedRecipe(db, { name: `${label} recipe`, household_id });
    seedRecipe(db, { name: `${label} unused recipe`, household_id });
    const meal_plan_id = insert('meal_plans', { week_start: '2027-01-04', household_id });
    insert('meal_plan_items', { meal_plan_id, recipe_id, day_of_week: 1 });
    const shopping_list_id = insert('shopping_lists', { meal_plan_id, household_id });
    insert('shopping_list_items', { shopping_list_id, ingredient_name: `${label} leek` });
    insert('cook_log', { recipe_id, household_id });
    const collection_id = insert('collections', { name: `${label} collection`, household_id });
    insert('collection_recipes', { collection_id, recipe_id });
    const template_id = insert('plan_templates', { name: `${label} template`, household_id });
    insert('plan_template_items', { template_id, recipe_id });
    insert('pantry_items', { ingredient_name: `${label} rice`, household_id });
    insert('equipment', { name: `${label} pan`, household_id });
    insert('preferences', { type: 'cuisine', name: `${label} cuisine`, preference: 'liked', household_id });
    insert('allergen_exposures', { allergen: `${label} allergen`, household_id });
    insert('freezer_items', { recipe_name: `${label} frozen`, household_id });
    insert('leftovers', { recipe_name: `${label} leftover`, household_id });
    insert('first_foods', { food_name: `${label} food`, household_id });
    insert('drink_log', { drink_type: 'milk', ounces: 4, user_id });
    insert('goblin_chat', { user_id, role: 'user', content: label });
    insert('user_passkeys', { user_id, credential_id: label, public_key: Buffer.from(label) });
    insert('user_prefs', { user_id, energy_level: 'low' });
    return { recipe_id, meal_plan_id };
  }

  // Every table except the three that belong to the whole server. Reading the
  // names from the database means a table added later is checked too.
  const SERVER_WIDE = ['settings', 'llm_configs', 'ingredient_prices'];
  function dump(db) {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
      .map((t) => t.name).filter((name) => !SERVER_WIDE.includes(name));
    return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
  }

  it('removes all of that household’s rows and nobody else’s', async () => {
    const { db } = app;
    db.prepare("INSERT INTO households (id, name, founder_user_id) VALUES (2, 'next door', 'someone-else')").run();
    db.prepare("INSERT INTO household_members (household_id, user_id, email, role) VALUES (2, 'someone-else', 'neighbour@example.test', 'founder')").run();
    fillHousehold(db, 2, 'theirs', 'someone-else');
    const neighbours = dump(db);
    for (const table of ['households', 'household_members']) {
      neighbours[table] = neighbours[table].filter((row) => (row.household_id ?? row.id) === 2);
    }
    for (const [table, rows] of Object.entries(neighbours)) assert.ok(rows.length > 0, `${table} has a row to check`);

    fillHousehold(db, 1, 'mine');
    const { body } = await app.post('/api/account/delete', { confirm: 'DELETE MY ACCOUNT' });
    assert.deepEqual(body, { ok: true, household_deleted: true, promoted: null });
    assert.deepEqual(dump(db), neighbours);
  });

  it('keeps a recipe that another household has planned', async () => {
    const { db } = app;
    // Signing in again gives the founder a new, empty household.
    const { body: household } = await app.get('/api/household');
    const mine = fillHousehold(db, household.id, 'second');
    const theirPlan = db.prepare('SELECT id FROM meal_plans WHERE household_id = 2').get().id;
    db.prepare('INSERT INTO meal_plan_items (meal_plan_id, recipe_id) VALUES (?, ?)').run(theirPlan, mine.recipe_id);

    const { body } = await app.post('/api/account/delete', { confirm: 'DELETE MY ACCOUNT' });
    assert.equal(body.household_deleted, true);
    const left = db.prepare('SELECT name FROM recipes WHERE household_id = ?').all(household.id);
    assert.deepEqual(left, [{ name: 'second recipe' }]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM meal_plan_items WHERE recipe_id = ?').get(mine.recipe_id).n, 1);
  });

  it('changes nothing if a delete fails', async () => {
    const { db } = app;
    const { body: household } = await app.get('/api/household');
    fillHousehold(db, household.id, 'third');
    db.exec("CREATE TRIGGER refuse BEFORE DELETE ON equipment BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const before = dump(db);
    assert.equal((await app.post('/api/account/delete', { confirm: 'DELETE MY ACCOUNT' })).status, 500);
    assert.deepEqual(dump(db), before);
    db.exec('DROP TRIGGER refuse');
  });
});
