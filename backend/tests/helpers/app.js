'use strict';

// Starts the real server.js against a throwaway database so tests can talk to
// it over HTTP, the same way the web and mobile apps do. Nothing here reaches
// into server.js, so the tests keep working however its insides are rearranged.
//
//   - the database is a new file in the system temp folder, never DB_PATH from
//     your shell, so a real meal-planner.db can't be touched
//   - Supabase is replaced by a tiny local server that recognises two tokens
//   - the child process gets a clean environment, so no real API keys leak in

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const BACKEND_DIR = path.join(__dirname, '..', '..');

const USERS = {
  founder: { id: '00000000-0000-4000-8000-000000000001', email: 'founder@example.test' },
  partner: { id: '00000000-0000-4000-8000-000000000002', email: 'partner@example.test' },
  stranger: { id: '00000000-0000-4000-8000-000000000003', email: 'stranger@example.test' },
};

const INTEGRATION_TOKEN = 'test-integration-token';

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function startFakeSupabase() {
  return listen((req, res) => {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const user = req.url.startsWith('/auth/v1/user') ? USERS[token] : null;
    res.setHeader('Content-Type', 'application/json');
    if (!user) {
      res.statusCode = 401;
      return res.end(JSON.stringify({ code: 401, msg: 'invalid token' }));
    }
    res.end(JSON.stringify({ aud: 'authenticated', user_metadata: {}, app_metadata: {}, ...user }));
  });
}

async function freePort() {
  const server = await listen(() => {});
  const { port } = server.address();
  await closeServer(server);
  return port;
}

async function waitUntilHealthy(baseUrl, child, logs) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server.js did not start:\n${logs.join('')}`);
}

/**
 * @param {{ before?: (db: import('better-sqlite3').Database) => void, TZ?: string }} options
 *   `before` runs against the empty database file before server.js opens it.
 *   `TZ` is the server's time zone. It defaults to UTC, like the container.
 */
async function startApp({ before, TZ = 'UTC' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snack-goblin-test-'));
  const dbPath = path.join(dir, 'test.db');

  if (before) {
    const db = new Database(dbPath);
    before(db);
    db.close();
  }

  const supabase = await startFakeSupabase();
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];

  const child = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND_DIR,
    env: {
      PATH: process.env.PATH,
      TZ,
      NODE_ENV: 'test',
      PORT: String(port),
      DB_PATH: dbPath,
      SUPABASE_URL: `http://127.0.0.1:${supabase.address().port}`,
      SUPABASE_PUBLISHABLE_KEY: 'test-key',
      ALLOWED_EMAILS: USERS.founder.email,
      INTEGRATION_TOKEN,
    },
  });
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));

  async function stop() {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    }
    await closeServer(supabase);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  try {
    await waitUntilHealthy(baseUrl, child, logs);
  } catch (err) {
    await stop();
    throw err;
  }

  // A second connection to the same file, for seeding rows the API has no
  // route for (recipes only arrive through AI generation or URL import).
  const db = new Database(dbPath);

  let requestCount = 0;
  async function request(method, url, body, { as = 'founder', headers = {} } = {}) {
    requestCount += 1;
    const res = await fetch(baseUrl + url, {
      method,
      headers: {
        // The API allows 60 requests a minute per address. Give each request
        // its own address so the suite isn't throttled.
        'X-Forwarded-For': `10.0.${requestCount >> 8}.${requestCount & 255}`,
        ...(as ? { Authorization: `Bearer ${as}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch { /* plain text, such as the list export */ }
    return { status: res.status, body: parsed, headers: res.headers };
  }

  return {
    baseUrl,
    db,
    logs,
    request,
    get: (url, options) => request('GET', url, undefined, options),
    post: (url, body = {}, options) => request('POST', url, body, options),
    put: (url, body = {}, options) => request('PUT', url, body, options),
    patch: (url, body = {}, options) => request('PATCH', url, body, options),
    del: (url, body, options) => request('DELETE', url, body, options),
    async stop() {
      db.close();
      await stop();
    },
  };
}

/** Insert a recipe straight into the database and return its id. */
function seedRecipe(db, fields = {}) {
  const recipe = {
    name: 'test recipe',
    description: 'a recipe',
    meal_type: 'dinner',
    cuisine: 'Italian',
    prep_time_min: 10,
    cook_time_min: 10,
    ingredients: [],
    instructions: ['cook it'],
    nutrition: {},
    household_id: 1,
    ...fields,
  };
  const columns = Object.keys(recipe);
  const values = columns.map((c) => (
    recipe[c] !== null && typeof recipe[c] === 'object' ? JSON.stringify(recipe[c]) : recipe[c]
  ));
  const result = db
    .prepare(`INSERT INTO recipes (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...values);
  return Number(result.lastInsertRowid);
}

module.exports = { startApp, seedRecipe, listen, closeServer, USERS, INTEGRATION_TOKEN };
