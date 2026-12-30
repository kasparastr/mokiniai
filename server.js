const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const googleCalendar = require('./googleCalendar');
const auth = require('./auth');
const portal = require('./portal');

const app = express();

// All routes are tutor-only except these explicit public endpoints.
const publicPaths = new Set(['/login/password', '/logout', '/login', '/login/verify', '/privacy', '/portal',
  '/portal/index.html', '/portal/portal.js', '/portal/login', '/portal/logout',
  '/portal/state', '/portal/request']);

function requireTutor(req, res, next) {
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' });
  if (req.headers['sec-fetch-site'] === 'cross-site' && !['GET','HEAD'].includes(req.method))
    return res.sendStatus(403);
  if (publicPaths.has(req.path.replace(/\/$/, ''))) return next();
  if (auth.hasValidSession(req)) return next();
  if (req.method === 'GET' && ['/', '/index.html'].includes(req.path))
    return res.redirect('/login');
  return res.status(401).json({ error: 'Tutor sign-in required' });
}
app.use(requireTutor);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

/*
  PAYMENT MODEL
  -------------
  A lesson counts as paid if EITHER:
    - paid_cash  = true  (marked paid directly: cash, transfer, whatever)
    - via_prepay = true  (covered by a credit from a prepayment)

  via_prepay is never set by hand. After any change, reconcileStudent()
  recomputes it from scratch: take every completed lesson not already paid in
  cash, oldest first, and cover them while credits remain.

  Because it's recomputed rather than incremented, the balance can't drift and
  credits can't be orphaned. Cancel a lesson, delete one, or add a prepayment
  weeks after the fact, and everything re-settles correctly on its own.
*/

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS students (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      grade TEXT DEFAULT '',
      rate NUMERIC NOT NULL,
      color TEXT NOT NULL
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lessons (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      duration INTEGER NOT NULL,
      subject TEXT NOT NULL,
      amount NUMERIC NOT NULL,
      status TEXT NOT NULL,
      paid_cash BOOLEAN NOT NULL DEFAULT false,
      via_prepay BOOLEAN NOT NULL DEFAULT false,
      notes TEXT DEFAULT ''
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      lessons_count INTEGER NOT NULL,
      amount NUMERIC NOT NULL,
      notes TEXT DEFAULT ''
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS curriculum (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      weekday INTEGER NOT NULL,
      time TEXT NOT NULL,
      duration INTEGER NOT NULL,
      subject TEXT NOT NULL,
      amount NUMERIC NOT NULL,
      start_date TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT true
    );
  `);
  // A skip is one week of one curriculum slot, deleted from the calendar.
  // It stops that single occurrence coming back, while the slot itself keeps
  // generating every other week.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS curriculum_skips (
      curriculum_id TEXT NOT NULL REFERENCES curriculum(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      PRIMARY KEY (curriculum_id, date)
    );
  `);
  await pool.query(`ALTER TABLE lessons ADD COLUMN IF NOT EXISTS curriculum_id TEXT`);
  // Which payment paid for this lesson. Set by reconciliation, never by hand.
  await pool.query(`ALTER TABLE lessons ADD COLUMN IF NOT EXISTS covered_by TEXT`);
  // 'prepaid' = a block bought up front, 'single' = one lesson paid for on its own.
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'prepaid'`);
  // The earlier per-lesson 'series' approach is superseded by the curriculum.
  await pool.query(`ALTER TABLE lessons DROP COLUMN IF EXISTS series_id`);
  await pool.query(`DROP TABLE IF EXISTS series CASCADE`);

  // Migrations for databases created by earlier versions.
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS grade TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE lessons ADD COLUMN IF NOT EXISTS via_prepay BOOLEAN NOT NULL DEFAULT false`);
  await pool.query(`ALTER TABLE lessons ADD COLUMN IF NOT EXISTS paid_cash BOOLEAN NOT NULL DEFAULT false`);
  const hasOldPaid = await pool.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'lessons' AND column_name = 'paid'
  `);
  if (hasOldPaid.rowCount > 0) {
    await pool.query(`UPDATE lessons SET paid_cash = true WHERE paid = true AND via_prepay = false`);
    await pool.query(`ALTER TABLE lessons ALTER COLUMN paid DROP NOT NULL`);
  }
  // prepaid_balance is no longer used; the balance is derived. Harmless if present.

  // Which Google Calendar event a lesson is mirrored to, if Calendar sync is set up.
  await pool.query(`ALTER TABLE lessons ADD COLUMN IF NOT EXISTS google_event_id TEXT`);
  // How long this student's lessons normally run; rate stays per hour, so
  // price per lesson = rate * minutes / 60. Existing students keep 60.
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS lesson_minutes INTEGER NOT NULL DEFAULT 60`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // One-time passwordless login links. Each row is deleted the moment it's
  // used (or ignored once expired), so this table only ever holds pending,
  // unused links.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS login_tokens (
      token TEXT PRIMARY KEY,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    );
  `);

  // A student's own login into their scoped view — one row per student who's
  // been granted portal access; most students will never have one.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS portal_accounts (
      student_id TEXT PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL
    );
  `);
  // A student asking (in their own words) for a different time or similar —
  // shows up for the tutor to read and act on by hand, nothing automatic.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS portal_requests (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  await archiveDuplicateLessons();
}

// Keep the full original row for recovery. Only generated occurrences of
// the same rule with identical scheduling and price can be consolidated.
async function archiveDuplicateLessons() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE lessons IN SHARE ROW EXCLUSIVE MODE');
    await client.query(`CREATE TABLE IF NOT EXISTS lesson_duplicate_archive (
      lesson_id text PRIMARY KEY, kept_id text NOT NULL,
      original jsonb NOT NULL, archived_at timestamptz NOT NULL DEFAULT now()
    )`);
    const result = await client.query(`
      WITH candidates AS (
        SELECT id, google_event_id,
          (paid_cash IS FALSE AND via_prepay IS FALSE AND covered_by IS NULL
           AND coalesce(notes,'') = '' AND status = 'scheduled') AS disposable,
          curriculum_id, student_id, date, time, duration, subject, amount
        FROM lessons WHERE curriculum_id IS NOT NULL AND status IN ('scheduled','completed')
      ), ranked AS (
        SELECT id, disposable, first_value(id) OVER (
          PARTITION BY curriculum_id, student_id, date, time, duration, subject, amount
          ORDER BY disposable, google_event_id COLLATE "C" NULLS LAST, id
        ) AS kept_id FROM candidates
      ), removed AS (
        DELETE FROM lessons l USING ranked r
        WHERE l.id = r.id AND r.disposable AND r.id <> r.kept_id
        RETURNING l.id, r.kept_id, to_jsonb(l) AS original
      )
      INSERT INTO lesson_duplicate_archive (lesson_id, kept_id, original)
      SELECT id, kept_id, original FROM removed
    `);
    await client.query('COMMIT');
    console.log('Duplicate scheduled lessons archived:', result.rowCount);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// A fixed weekly rule shown to students, not derived from the calendar:
// available every day except Wednesday and Friday, 17:00-21:00. Weekday
// numbering matches the rest of the app (0=Monday..6=Sunday).
const AVAILABILITY = { excludedWeekdays: [2, 4], startTime: '17:00', endTime: '21:00' };

// ---------- Curriculum ----------
// The curriculum is a generic week. Rather than modelling infinite recurrence,
// each slot keeps a rolling window of real lesson rows generated ahead, so
// every occurrence stays an ordinary, individually editable lesson.
const HORIZON_DAYS = 70;

function isoOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function fromIso(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// Materialise curriculum slots into real lessons across a rolling window.
// Existing lessons and skipped weeks are left untouched, so this is safe to
// run on every request.
// Acquire before reading or editing the rolling window, across all processes.
async function lockSchedule(client) {
  await client.query('SELECT pg_advisory_xact_lock(174926, 1)');
}

async function syncCurriculum(client) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayIso = isoOf(today);
  const horizon = new Date(today);
  horizon.setDate(horizon.getDate() + HORIZON_DAYS);

  const { rows: items } = await client.query('SELECT * FROM curriculum WHERE active = true');
  if (!items.length) return;

  const { rows: existing } = await client.query(
    'SELECT curriculum_id, date FROM lessons WHERE curriculum_id IS NOT NULL AND date >= $1',
    [todayIso]
  );
  const have = new Set(existing.map(r => r.curriculum_id + '|' + r.date));

  const { rows: skipRows } = await client.query('SELECT curriculum_id, date FROM curriculum_skips');
  const skipped = new Set(skipRows.map(r => r.curriculum_id + '|' + r.date));

  for (const c of items) {
    const d = new Date(today);
    // Advance to the first matching weekday on or after today.
    const cur = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() + ((c.weekday - cur + 7) % 7));
    while (d <= horizon) {
      const iso = isoOf(d);
      const key = c.id + '|' + iso;
      if (iso >= c.start_date && !have.has(key) && !skipped.has(key)) {
        await client.query(
          `INSERT INTO lessons (id, student_id, date, time, duration, subject, amount, status, paid_cash, via_prepay, notes, curriculum_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'scheduled',false,false,'',$8)`,
          [crypto.randomUUID(), c.student_id, iso, c.time, c.duration, c.subject, c.amount, c.id]
        );
      }
      d.setDate(d.getDate() + 7);
    }
  }
}

// ---------- Reconciliation ----------
async function reconcileStudent(client, studentId) {
  if (!studentId) return;

  // Payments are consumed oldest first, and each lesson remembers which
  // payment covered it. That's what lets a lesson be worth 85/4 rather than
  // some price typed on the lesson itself.
  const { rows: payments } = await client.query(
    'SELECT id, lessons_count FROM payments WHERE student_id = $1 ORDER BY date ASC, id ASC',
    [studentId]
  );
  const { rows: coverable } = await client.query(
    `SELECT id FROM lessons
     WHERE student_id = $1 AND status = 'completed' AND paid_cash = false
     ORDER BY date ASC, time ASC`,
    [studentId]
  );

  await client.query(
    'UPDATE lessons SET via_prepay = false, covered_by = NULL WHERE student_id = $1',
    [studentId]
  );

  let i = 0;
  for (const p of payments) {
    for (let k = 0; k < p.lessons_count && i < coverable.length; k++, i++) {
      await client.query(
        'UPDATE lessons SET via_prepay = true, covered_by = $1 WHERE id = $2',
        [p.id, coverable[i].id]
      );
    }
    if (i >= coverable.length) break;
  }
}

async function reconcileAll(client) {
  const { rows } = await client.query('SELECT id FROM students');
  for (const r of rows) await reconcileStudent(client, r.id);
}

// ---------- Serialization ----------
function mapStudent(r, creditsById, usedById, portalSet) {
  const credits = creditsById[r.id] || 0;
  const used = usedById[r.id] || 0;
  return {
    id: r.id,
    name: r.name,
    subject: r.subject,
    grade: r.grade || '',
    rate: Number(r.rate),
    lessonMinutes: r.lesson_minutes || 60,
    color: r.color,
    creditsTotal: credits,
    creditsUsed: used,
    prepaidBalance: credits - used,
    hasPortal: portalSet ? portalSet.has(r.id) : false,
  };
}
function mapLesson(r, payMap) {
  // A covered lesson is worth its share of the payment that covered it, so a
  // discounted block prices its own lessons and nothing needs correcting.
  let effective = Number(r.amount);
  if (r.covered_by && payMap && payMap[r.covered_by]) {
    const p = payMap[r.covered_by];
    if (p.lessons_count > 0) effective = Number(p.amount) / p.lessons_count;
  }
  return {
    id: r.id,
    studentId: r.student_id,
    date: r.date,
    time: r.time,
    duration: r.duration,
    subject: r.subject,
    amount: Number(r.amount),
    status: r.status,
    paidCash: r.paid_cash,
    viaPrepay: r.via_prepay,
    paid: r.paid_cash || r.via_prepay,
    notes: r.notes || '',
    curriculumId: r.curriculum_id || null,
    coveredBy: r.covered_by || null,
    effectiveAmount: Math.round(effective * 100) / 100,
  };
}
function mapPayment(r) {
  return {
    id: r.id,
    studentId: r.student_id,
    date: r.date,
    lessonsCount: r.lessons_count,
    amount: Number(r.amount),
    kind: r.kind || 'prepaid',
    notes: r.notes || '',
  };
}

// Every mutating endpoint returns the whole state, so the client can't drift
// out of sync with the server's allocation.
async function fullState(client) {
  // Sequential on purpose: inside a transaction these share one connection.
  const q = client || pool;
  const studentsRes = await q.query('SELECT * FROM students ORDER BY name');
  const lessonsRes = await q.query('SELECT * FROM lessons ORDER BY date, time');
  const paymentsRes = await q.query('SELECT * FROM payments ORDER BY date DESC');
  const curRes = await q.query('SELECT * FROM curriculum WHERE active = true ORDER BY weekday, time');
  const creditsRes = await q.query('SELECT student_id, COALESCE(SUM(lessons_count),0) AS c FROM payments GROUP BY student_id');
  const usedRes = await q.query('SELECT student_id, COUNT(*) AS c FROM lessons WHERE via_prepay = true GROUP BY student_id');
  const portalRes = await q.query('SELECT student_id FROM portal_accounts');
  const requestsRes = await q.query(
    `SELECT r.id, r.student_id, r.message, r.created_at, s.name AS student_name
     FROM portal_requests r JOIN students s ON s.id = r.student_id ORDER BY r.created_at DESC`
  );
  const payMap = {};
  paymentsRes.rows.forEach(r => { payMap[r.id] = r; });

  const creditsById = {};
  creditsRes.rows.forEach(r => { creditsById[r.student_id] = Number(r.c); });
  const usedById = {};
  usedRes.rows.forEach(r => { usedById[r.student_id] = Number(r.c); });
  const portalSet = new Set(portalRes.rows.map(r => r.student_id));

  return {
    students: studentsRes.rows.map(r => mapStudent(r, creditsById, usedById, portalSet)),
    lessons: lessonsRes.rows.map(r => mapLesson(r, payMap)),
    payments: paymentsRes.rows.map(mapPayment),
    curriculum: curRes.rows.map(r => ({
      id: r.id, studentId: r.student_id, weekday: r.weekday, time: r.time,
      duration: r.duration, subject: r.subject, amount: Number(r.amount), startDate: r.start_date,
    })),
    portalRequests: requestsRes.rows.map(r => ({
      id: r.id, studentId: r.student_id, studentName: r.student_name, message: r.message, createdAt: r.created_at,
    })),
  };
}

// Runs a mutation in a transaction, reconciles, returns full state.
// fn(client, googleDeletes) returns the student id to reconcile, or null to
// reconcile everyone. It can push Google Calendar event ids onto
// googleDeletes for lesson rows it deletes outright.
async function mutate(res, fn) {
  const client = await pool.connect();
  const googleDeletes = [];
  try {
    await client.query('BEGIN');
    await lockSchedule(client);
    const studentId = await fn(client, googleDeletes);
    await syncCurriculum(client);
    if (studentId) await reconcileStudent(client, studentId);
    else await reconcileAll(client);
    const state = await fullState(client);
    await client.query('COMMIT');
    res.json(state);
    for (const id of googleDeletes) googleCalendar.deleteEvent(pool, id).catch(() => {});
    googleCalendar.syncWindow(pool).catch((e) => console.error('Google Calendar sync failed:', e.message));
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(e);
    res.status(500).json({ error: e.message || 'Request failed' });
  } finally {
    client.release();
  }
}

// ---------- Read ----------
app.get('/api/state', async (req, res) => {
  // Reading also tops the rolling window up, so the curriculum never runs dry.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockSchedule(client);
    await syncCurriculum(client);
    const state = await fullState(client);
    await client.query('COMMIT');
    res.json(state);
    googleCalendar.syncWindow(pool).catch((e) => console.error('Google Calendar sync failed:', e.message));
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(e);
    res.status(500).json({ error: 'Failed to load data' });
  } finally {
    client.release();
  }
});

// ---------- Students ----------
app.post('/api/students', (req, res) => {
  mutate(res, async (client) => {
    const { name, subject, grade, rate, color, lessonMinutes } = req.body;
    if (!name || !subject || rate == null || !color) throw new Error('Missing fields');
    const id = crypto.randomUUID();
    await client.query(
      'INSERT INTO students (id, name, subject, grade, rate, color, lesson_minutes) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, name, subject, grade || '', rate, color, Number(lessonMinutes) > 0 ? Number(lessonMinutes) : 60]
    );
    return id;
  });
});

app.put('/api/students/:id', (req, res) => {
  mutate(res, async (client) => {
    const { name, subject, grade, rate, color, lessonMinutes } = req.body;
    await client.query(
      'UPDATE students SET name=$1, subject=$2, grade=$3, rate=$4, color=$5, lesson_minutes=$6 WHERE id=$7',
      [name, subject, grade || '', rate, color, Number(lessonMinutes) > 0 ? Number(lessonMinutes) : 60, req.params.id]
    );
    return req.params.id;
  });
});

app.delete('/api/students/:id', (req, res) => {
  mutate(res, async (client, googleDeletes) => {
    const orphaned = await client.query(
      'SELECT google_event_id FROM lessons WHERE student_id=$1 AND google_event_id IS NOT NULL',
      [req.params.id]
    );
    orphaned.rows.forEach((r) => googleDeletes.push(r.google_event_id));
    await client.query('DELETE FROM students WHERE id=$1', [req.params.id]);
    return null;
  });
});

// ---------- Prepayments ----------
app.post('/api/students/:id/prepayments', (req, res) => {
  mutate(res, async (client) => {
    const { lessonsCount, amount, date, notes, kind } = req.body;
    const count = Number(lessonsCount);
    if (!count || count <= 0) throw new Error('Lesson count must be at least 1');
    await client.query(
      `INSERT INTO payments (id, student_id, date, lessons_count, amount, notes, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [crypto.randomUUID(), req.params.id, date || isoOf(new Date()), count, amount || 0, notes || '',
       kind === 'single' ? 'single' : 'prepaid']
    );
    return req.params.id;
  });
});

app.put('/api/payments/:id', (req, res) => {
  mutate(res, async (client) => {
    const { lessonsCount, amount, date, notes, kind } = req.body;
    const count = Number(lessonsCount);
    if (!count || count <= 0) throw new Error('Lesson count must be at least 1');
    const { rows } = await client.query(
      `UPDATE payments SET lessons_count=$1, amount=$2, date=$3, notes=$4, kind=$5
       WHERE id=$6 RETURNING student_id`,
      [count, amount || 0, date, notes || '', kind === 'single' ? 'single' : 'prepaid', req.params.id]
    );
    if (!rows[0]) throw new Error('Payment not found');
    return rows[0].student_id;
  });
});

app.delete('/api/payments/:id', (req, res) => {
  mutate(res, async (client) => {
    const { rows } = await client.query('DELETE FROM payments WHERE id=$1 RETURNING student_id', [req.params.id]);
    return rows[0] ? rows[0].student_id : null;
  });
});

// ---------- Lessons ----------
app.post('/api/lessons', (req, res) => {
  mutate(res, async (client) => {
    const { studentId, dates, date, time, duration, subject, amount, status, paidCash, notes } = req.body;
    const list = (Array.isArray(dates) && dates.length) ? dates : [date];
    if (!studentId || !list.length || !time) throw new Error('Missing fields');
    // Fall back to the student's standard rate; a covering payment overrides
    // this later anyway.
    let price = amount;
    if (price == null || price === '') {
      const st = await client.query('SELECT rate, lesson_minutes FROM students WHERE id=$1', [studentId]);
      price = st.rows[0] ? Number(st.rows[0].rate) * ((Number(duration) || st.rows[0].lesson_minutes || 60) / 60) : 0;
    }
    for (const d of list) {
      await client.query(
        `INSERT INTO lessons (id, student_id, date, time, duration, subject, amount, status, paid_cash, via_prepay, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false,$10)`,
        [crypto.randomUUID(), studentId, d, time, duration, subject, price, status, !!paidCash, notes || '']
      );
    }
    return studentId;
  });
});

app.put('/api/lessons/:id', (req, res) => {
  mutate(res, async (client) => {
    const { studentId, date, time, duration, subject, amount, status, paidCash, notes } = req.body;
    const prev = await client.query('SELECT student_id FROM lessons WHERE id=$1', [req.params.id]);
    await client.query(
      `UPDATE lessons SET student_id=$1, date=$2, time=$3, duration=$4, subject=$5,
       amount=$6, status=$7, paid_cash=$8, notes=$9 WHERE id=$10`,
      [studentId, date, time, duration, subject, amount, status, !!paidCash, notes || '', req.params.id]
    );
    if (prev.rows[0] && prev.rows[0].student_id !== studentId) {
      await reconcileStudent(client, prev.rows[0].student_id);
    }
    return studentId;
  });
});

// Toggles the manual paid flag. A lesson currently covered by prepay, when
// tapped, becomes unpaid — reconciliation then decides if a credit still
// reaches it.
app.patch('/api/lessons/:id/paid', (req, res) => {
  mutate(res, async (client) => {
    const { rows } = await client.query('SELECT * FROM lessons WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!rows[0]) throw new Error('Lesson not found');
    const lesson = rows[0];
    const nextCash = !(lesson.paid_cash || lesson.via_prepay);
    await client.query('UPDATE lessons SET paid_cash=$1 WHERE id=$2', [nextCash, req.params.id]);
    return lesson.student_id;
  });
});

// Marks every outstanding lesson for one student as paid directly.
// Prepay-covered lessons are left alone — they're already settled.
app.post('/api/students/:id/settle', (req, res) => {
  mutate(res, async (client) => {
    await client.query(
      `UPDATE lessons SET paid_cash = true
       WHERE student_id = $1 AND status = 'completed'
         AND paid_cash = false AND via_prepay = false`,
      [req.params.id]
    );
    return req.params.id;
  });
});

// Marks an arbitrary set of lessons paid (or unpaid) in one go.
app.post('/api/lessons/bulk-paid', (req, res) => {
  mutate(res, async (client) => {
    const { ids, paid } = req.body;
    if (!Array.isArray(ids) || !ids.length) throw new Error('No lessons selected');
    await client.query(
      'UPDATE lessons SET paid_cash = $1 WHERE id = ANY($2::text[])',
      [!!paid, ids]
    );
    return null;
  });
});

app.patch('/api/lessons/:id/status', (req, res) => {
  mutate(res, async (client) => {
    const { status } = req.body;
    if (!['scheduled', 'completed', 'cancelled'].includes(status)) throw new Error('Bad status');
    const { rows } = await client.query(
      'UPDATE lessons SET status=$1 WHERE id=$2 RETURNING student_id', [status, req.params.id]);
    if (!rows[0]) throw new Error('Lesson not found');
    return rows[0].student_id;
  });
});

// Move one lesson to another day/time. If it came from the curriculum this
// affects only that occurrence — the original slot is marked skipped so the
// generator doesn't put it back.
app.patch('/api/lessons/:id/move', (req, res) => {
  mutate(res, async (client) => {
    const { date, time } = req.body;
    if (!date || !time) throw new Error('Missing date or time');
    const { rows } = await client.query('SELECT * FROM lessons WHERE id=$1', [req.params.id]);
    if (!rows[0]) throw new Error('Lesson not found');
    const l = rows[0];
    if (l.curriculum_id && l.date !== date) {
      await client.query(
        'INSERT INTO curriculum_skips (curriculum_id, date) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [l.curriculum_id, l.date]
      );
    }
    await client.query('UPDATE lessons SET date=$1, time=$2 WHERE id=$3', [date, time, req.params.id]);
    return l.student_id;
  });
});

// Move a curriculum slot. Upcoming generated lessons are rebuilt at the new
// day and time; anything completed or paid is untouched.
app.patch('/api/curriculum/:id/move', (req, res) => {
  mutate(res, async (client, googleDeletes) => {
    const { weekday, time } = req.body;
    const { rows } = await client.query('SELECT * FROM curriculum WHERE id=$1', [req.params.id]);
    if (!rows[0]) throw new Error('Slot not found');
    await client.query('UPDATE curriculum SET weekday=$1, time=$2 WHERE id=$3',
      [Number(weekday), time, req.params.id]);
    const today = isoOf(new Date());
    const removed = await client.query(
      `DELETE FROM lessons
       WHERE curriculum_id=$1 AND date >= $2 AND status='scheduled' AND paid_cash=false AND via_prepay=false
       RETURNING google_event_id`,
      [req.params.id, today]
    );
    removed.rows.forEach((r) => { if (r.google_event_id) googleDeletes.push(r.google_event_id); });
    await client.query('DELETE FROM curriculum_skips WHERE curriculum_id=$1 AND date >= $2',
      [req.params.id, today]);
    return rows[0].student_id;
  });
});

// Deleting a lesson that came from the curriculum removes only that week.
// The slot keeps generating; only deleting it in Curriculum stops it.
app.delete('/api/lessons/:id', (req, res) => {
  mutate(res, async (client, googleDeletes) => {
    const { rows } = await client.query(
      'DELETE FROM lessons WHERE id=$1 RETURNING student_id, curriculum_id, date, google_event_id',
      [req.params.id]
    );
    if (!rows[0]) return null;
    if (rows[0].google_event_id) googleDeletes.push(rows[0].google_event_id);
    if (rows[0].curriculum_id) {
      await client.query(
        'INSERT INTO curriculum_skips (curriculum_id, date) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [rows[0].curriculum_id, rows[0].date]
      );
    }
    return rows[0].student_id;
  });
});

// ---------- Curriculum ----------
app.post('/api/curriculum', (req, res) => {
  mutate(res, async (client) => {
    const { studentId, weekday, time, duration, subject, amount, startDate } = req.body;
    if (!studentId || weekday == null || !time) throw new Error('Missing fields');
    await client.query(
      `INSERT INTO curriculum (id, student_id, weekday, time, duration, subject, amount, start_date, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)`,
      [crypto.randomUUID(), studentId, Number(weekday), time, duration, subject, amount,
       startDate || isoOf(new Date())]
    );
    return studentId;
  });
});

app.put('/api/curriculum/:id', (req, res) => {
  mutate(res, async (client, googleDeletes) => {
    const { studentId, weekday, time, duration, subject, amount } = req.body;
    const prev = await client.query('SELECT * FROM curriculum WHERE id=$1', [req.params.id]);
    if (!prev.rows[0]) throw new Error('Not found');
    await client.query(
      `UPDATE curriculum SET student_id=$1, weekday=$2, time=$3, duration=$4, subject=$5, amount=$6 WHERE id=$7`,
      [studentId, Number(weekday), time, duration, subject, amount, req.params.id]
    );
    // Future generated lessons are rebuilt from the new definition; anything
    // already completed or paid is left exactly as it is.
    const today = isoOf(new Date());
    const removed = await client.query(
      `DELETE FROM lessons
       WHERE curriculum_id=$1 AND date >= $2 AND status='scheduled' AND paid_cash=false AND via_prepay=false
       RETURNING google_event_id`,
      [req.params.id, today]
    );
    removed.rows.forEach((r) => { if (r.google_event_id) googleDeletes.push(r.google_event_id); });
    await client.query('DELETE FROM curriculum_skips WHERE curriculum_id=$1 AND date >= $2', [req.params.id, today]);
    return studentId;
  });
});

// Removing a slot from the curriculum is what actually stops the recurrence.
app.delete('/api/curriculum/:id', (req, res) => {
  mutate(res, async (client, googleDeletes) => {
    const prev = await client.query('SELECT student_id FROM curriculum WHERE id=$1', [req.params.id]);
    const today = isoOf(new Date());
    const removed = await client.query(
      `DELETE FROM lessons
       WHERE curriculum_id=$1 AND date >= $2 AND status='scheduled' AND paid_cash=false AND via_prepay=false
       RETURNING google_event_id`,
      [req.params.id, today]
    );
    removed.rows.forEach((r) => { if (r.google_event_id) googleDeletes.push(r.google_event_id); });
    // Past lessons stay, but lose their link so nothing dangles.
    await client.query('UPDATE lessons SET curriculum_id=NULL WHERE curriculum_id=$1', [req.params.id]);
    await client.query('DELETE FROM curriculum WHERE id=$1', [req.params.id]);
    return prev.rows[0] ? prev.rows[0].student_id : null;
  });
});

// Bulk: mark every past scheduled lesson as completed.// Bulk: mark every past scheduled lesson as completed.
app.post('/api/lessons/complete-past', (req, res) => {
  mutate(res, async (client) => {
    const today = new Date().toISOString().slice(0, 10);
    await client.query(`UPDATE lessons SET status='completed' WHERE status='scheduled' AND date < $1`, [today]);
    return null;
  });
});

app.post('/api/reset', (req, res) => {
  mutate(res, async (client) => {
    await client.query('TRUNCATE TABLE lessons, payments, curriculum_skips, curriculum, students CASCADE');
    return null;
  });
});

// ---------- Student portal accounts (tutor-managed) ----------
app.post('/api/students/:id/portal-account', (req, res) => {
  mutate(res, async (client) => {
    const { username, password } = req.body;
    if (typeof username !== 'string' || !username.trim() || typeof password !== 'string'
        || password.trim().length < 12 || password.length > 256)
      throw new Error('Choose a username and a password of 12–256 characters');
    const { salt, hash } = portal.makeAccount(password);
    await client.query(
      `INSERT INTO portal_accounts (student_id, username, password_hash, password_salt)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (student_id) DO UPDATE SET username=$2, password_hash=$3, password_salt=$4`,
      [req.params.id, username, hash, salt]
    );
    return null;
  });
});

app.delete('/api/students/:id/portal-account', (req, res) => {
  mutate(res, async (client) => {
    await client.query('DELETE FROM portal_accounts WHERE student_id=$1', [req.params.id]);
    return null;
  });
});

app.delete('/api/portal-requests/:id', (req, res) => {
  mutate(res, async (client) => {
    await client.query('DELETE FROM portal_requests WHERE id=$1', [req.params.id]);
    return null;
  });
});

// ---------- Google Calendar (one-time connect) ----------
// Visit /auth/google once to grant access; the resulting refresh token is
// stored in app_settings and used for every sync after that.
app.get('/auth/google', (req, res) => {
  if (!googleCalendar.isConfigured()) {
    return res.status(500).send('Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI first.');
  }
  res.redirect(googleCalendar.getAuthUrl());
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error));
    await googleCalendar.exchangeCode(pool, req.query.code, req.query.state);
    res.send('Google Calendar connected. You can close this tab.');
  } catch (e) {
    res.status(500).send('Failed to connect Google Calendar: ' + e.message);
  }
});

// One-time cleanup for duplicate events left by the overlapping-sync bug
// (now fixed) that ran before the fix was deployed. Behind the normal admin
// gate, not exempted like the routes above.
app.get('/auth/google/dedupe', async (req, res) => {
  try {
    const result = await googleCalendar.dedupeEvents(pool);
    res.send(`Done. Removed ${result.deleted} stray event(s).`);
  } catch (e) {
    res.status(500).send('Failed: ' + e.message);
  }
});

// ---------- Privacy policy (required by Google to publish the OAuth app) ----------
app.get('/privacy', (req, res) => {
  res.type('html').send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy — Coachly</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #f7f6f3; color: #1a1815;
    max-width: 560px; margin: 0 auto; padding: 40px 20px; line-height: 1.55; }
  h1 { font-family: Georgia, serif; font-size: 22px; }
  h2 { font-size: 15px; margin-top: 28px; }
  p, li { font-size: 14px; color: #3a3733; }
</style></head>
<body>
  <h1>Privacy</h1>
  <p>Coachly is a private tutoring tracker built and used by a single tutor for their own students. It is not a public product and does not sell, share, or advertise using anyone's data.</p>
  <h2>What's stored</h2>
  <p>Student names, lesson schedules, and payment records, entered by the tutor. This is used only to run the tutor's own business.</p>
  <h2>Google Calendar</h2>
  <p>If connected, lesson times are mirrored one-way to the tutor's own Google Calendar, so they show up alongside personal events. Nothing is ever read back from Google Calendar into this app.</p>
  <h2>Email login</h2>
  <p>If enabled, signing in emails a one-time link to the tutor's own address via a transactional email provider. No other addresses are contacted.</p>
  <h2>Contact</h2>
  <p>Questions about this app can be sent to the address configured as its owner.</p>
</body></html>`);
});

// ---------- Tutor sign-in ----------
const LOGIN_PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Coachly</title>
<style>
  :root {
    --paper: #f7f6f3; --card: #fffefb; --ink: #1a1815; --ink-2: #6b6560; --ink-3: #9c948c;
    --line: #e4e0d8; --green: #1f6b4a; --green-2: #14523a; --green-bg: #eef6f1;
    --rust: #9c3521; --rust-bg: #fdf1ee;
    --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif;
    --sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    font-family: var(--sans); background: var(--paper); color: var(--ink);
    display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px;
  }
  .card {
    background: var(--card); border: 1px solid var(--line); border-radius: 14px;
    padding: 32px 28px; max-width: 340px; width: 100%; text-align: center;
    box-shadow: 0 1px 3px rgba(26,24,21,.04);
  }
  .mark {
    width: 44px; height: 44px; margin: 0 auto 16px; border-radius: 99px; background: var(--green-bg);
    display: flex; align-items: center; justify-content: center;
  }
  .mark svg { width: 22px; height: 22px; stroke: var(--green); fill: none; stroke-width: 1.7; }
  h1 { font-family: var(--serif); font-size: 22px; font-weight: 600; margin: 0 0 6px; letter-spacing: -0.01em; }
  p { font-size: 13.5px; color: var(--ink-2); margin: 0 0 22px; line-height: 1.4; }
  button {
    width: 100%; padding: 12px; border-radius: 8px; border: 1px solid var(--green);
    background: var(--green); color: #fff; font-size: 14px; font-weight: 500; font-family: inherit; cursor: pointer;
  }
  button:active { transform: scale(.985); }
  button:disabled { opacity: .55; cursor: default; transform: none; }
  .msg { margin-top: 16px; font-size: 12.5px; border-radius: 8px; padding: 10px 12px; display: none; }
  .msg.show { display: block; }
  .msg.err { color: var(--rust); background: var(--rust-bg); }
  .msg.ok { color: var(--green-2); background: var(--green-bg); }
</style></head>
<body>
  <div class="card">
    <div class="mark"><svg viewBox="0 0 24 24"><path d="M4 19.5V6a2 2 0 0 1 2-2h11.5v14H6a2 2 0 0 0-2 2Zm0 0a2 2 0 0 0 2 2h13.5" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
    <h1>Coachly</h1>
    <p>Tutor sign-in</p>
    <form id="passwordForm" method="post" action="/login/password" autocomplete="on">
      <input type="text" name="username" autocomplete="username" value="bybys" aria-label="Tutor account" tabindex="-1" style="position:absolute;width:1px;height:1px;clip-path:inset(50%)">
      <input type="password" id="password" name="password" autocomplete="current-password" aria-label="Tutor password" placeholder="Tutor password" required style="width:100%;padding:12px;border:1px solid var(--line);border-radius:8px;font-size:16px;margin-bottom:10px">
      <button>Sign in</button>
    </form>
    <p style="margin:20px 0"><a style="color:var(--green)" href="/portal/">Student sign-in</a></p>
    <button id="btn" onclick="send()">Send me a login link</button>
    <div id="msg" class="msg"></div>
  </div>
  <script>
    document.querySelector('#passwordForm')?.addEventListener('submit', async event => {
      event.preventDefault();
      const msg = document.querySelector('#msg');
      try {
        const response = await fetch('/login/password', { method:'POST',
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({password:document.querySelector('#password').value}) });
        if (response.ok) return location.replace('/');
        msg.textContent = response.status === 429 ? 'Please wait one minute.' : 'Sign-in failed.';
      } catch { msg.textContent = 'Could not connect. Try again.'; }
      msg.className = 'msg show err';
    });
    async function send() {
      const btn = document.getElementById('btn');
      const msg = document.getElementById('msg');
      btn.disabled = true; msg.textContent = ''; msg.className = 'msg';
      try {
        const res = await fetch('/login', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to send link');
        msg.textContent = 'Check your email — the link expires in 15 minutes.';
        msg.className = 'msg show ok';
      } catch (e) {
        msg.textContent = e.message; msg.className = 'msg show err'; btn.disabled = false;
      }
    }
  </script>
</body></html>`;

app.get('/login', (req, res) => {
  let html = LOGIN_PAGE_HTML;
  if (!auth.isConfigured()) html = html.replace(/<button id="btn".*?<\/button>/, '');
  if (!process.env.APP_PASSWORD?.trim()) html = html.replace(/<form[^]*?<\/form>/, '');
  res.type('html').send(html);
});

app.post('/logout', (req, res) => {
  auth.clearSession(res);
  res.redirect(303, '/login');
});

app.post('/login/password', limitLogin, (req, res) => {
  const expected = process.env.APP_PASSWORD;
  const supplied = req.body?.password;
  if (!expected?.trim() || typeof supplied !== 'string'
      || Buffer.byteLength(expected) !== Buffer.byteLength(supplied)
      || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(supplied)))
    return res.status(401).json({ error: 'Sign-in failed' });
  auth.setSessionCookie(res);
  res.json({ ok: true });
});

app.post('/login', limitLogin, async (req, res) => {
  try {
    await auth.requestLoginLink(pool, process.env.APP_URL || 'https://mokiniai.onrender.com');
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/login/verify', async (req, res) => {
  const ok = await auth.verifyToken(pool, req.query.token);
  if (!ok) return res.status(400).send('This link is invalid or has expired. <a href="/login">Request a new one</a>.');
  auth.setSessionCookie(res);
  res.redirect('/');
});

// ---------- Student portal (own account, own data only) ----------
// Entirely separate login from the tutor's — see the /portal exemption in
// requireTutor above. Every route here re-derives the student id from the
// portal session cookie itself; nothing is ever trusted from the request body.
// Limit expensive password checks per account and per process.
const attempts = new Map();
let windowStart = 0, total = 0;
function limitLogin(req, res, next) {
  if (Date.now() - windowStart >= 60000) {
    attempts.clear();
    windowStart = Date.now();
    total = 0;
  }
  const key = req.path.startsWith('/login') ? req.path.replace(/\/$/, '') : 'student:' + String(req.body?.username);
  const count = attempts.get(key) || 0;
  if (count >= 6 || (key.startsWith('student:') && ++total > 60))
    return res.status(429).json({ error: 'Please wait one minute before trying again.' });
  attempts.set(key, count + 1);
  return next();
}

app.post('/portal/login', limitLogin, async (req, res) => {
  try {
    const { username, password } = req.body;
    if (typeof username !== 'string' || typeof password !== 'string' || password.length > 256)
      return res.status(400).json({ error: 'Invalid credentials' });
    const { rows } = await pool.query('SELECT * FROM portal_accounts WHERE username=$1', [username || '']);
    const acct = rows[0];
    if (!acct || !portal.verifyPassword(password || '', acct.password_salt, acct.password_hash)) {
      return res.status(401).json({ error: 'Wrong username or password' });
    }
    portal.setPortalSessionCookie(res, acct.student_id, acct.password_salt);
    auth.clearSession(res);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/portal/logout', (req, res) => {
  portal.clearPortalSessionCookie(res);
  res.json({ ok: true });
});

app.get('/portal/state', async (req, res) => {
  const studentId = await portal.getPortalStudentId(req, pool).catch(() => null);
  if (!studentId) return res.status(401).json({ error: 'Not logged in' });
  try {
    const studentRes = await pool.query('SELECT name, subject, grade FROM students WHERE id=$1', [studentId]);
    if (!studentRes.rows[0]) return res.status(404).json({ error: 'Not found' });
    const creditsRes = await pool.query('SELECT COALESCE(SUM(lessons_count),0) AS c FROM payments WHERE student_id=$1', [studentId]);
    const usedRes = await pool.query('SELECT COUNT(*) AS c FROM lessons WHERE via_prepay=true AND student_id=$1', [studentId]);
    const lessonsRes = await pool.query('SELECT date, time, duration, subject, status, paid_cash, via_prepay FROM lessons WHERE student_id=$1 ORDER BY date, time', [studentId]);
    const requestsRes = await pool.query(
      'SELECT id, message, created_at FROM portal_requests WHERE student_id=$1 ORDER BY created_at DESC LIMIT 10',
      [studentId]
    );

    res.json({
      student: {
        name: studentRes.rows[0].name, subject: studentRes.rows[0].subject,
        grade: studentRes.rows[0].grade || '',
        prepaidBalance: Number(creditsRes.rows[0].c) - Number(usedRes.rows[0].c),
      },
      lessons: lessonsRes.rows.map(r => ({
        date: r.date, time: r.time, duration: r.duration, subject: r.subject,
        status: r.status, paidCash: r.paid_cash, viaPrepay: r.via_prepay,
      })),
      requests: requestsRes.rows.map(r => ({ id: r.id, message: r.message, createdAt: r.created_at })),
      availability: AVAILABILITY,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to load your data' });
  }
});

app.post('/portal/request', async (req, res) => {
  const studentId = await portal.getPortalStudentId(req, pool).catch(() => null);
  if (!studentId) return res.status(401).json({ error: 'Not logged in' });
  const { message } = req.body;
  if (typeof message !== 'string' || !message.trim() || message.length > 2000) return res.status(400).json({ error: 'Write a message first' });
  await pool.query(
    'INSERT INTO portal_requests (id, student_id, message, created_at) VALUES ($1,$2,$3,$4)',
    [crypto.randomUUID(), studentId, message.trim(), isoOf(new Date())]
  );
  res.json({ ok: true });
});

module.exports = { app, pool };
const PORT = process.env.PORT || 3000;
if (require.main === module) initDb()
  .then(() => app.listen(PORT, () => console.log(`Tutoring tracker running on port ${PORT}`)))
  .catch((err) => {
    console.error('Failed to initialize database:', err.message);
    process.exit(1);
  });
