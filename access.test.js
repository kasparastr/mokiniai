const test = require('node:test');
const assert = require('node:assert/strict');
const { app, pool } = require('./server');
const portal = require('./portal');

// Exercise the registered Express 4 handlers without a live database.
async function call(method, path, cookie = '', body = {}, authorization = '') {
  const req = { path, method, headers: { cookie, authorization }, body, query: { studentId: 'bob' } };
  const res = {
    type() { return this; },
    redirect(url) { this.location = url; this.code = 302; },
    append(k,v) { this[k] = [this[k],v].join(';'); },
    code: 200, set() {}, setHeader(k,v) { this[k] = v; },
    status(code) { this.code = code; return this; },
    send(data) { this.data = data; }, json(data) { this.data = data; },
  };
  const stack = app._router.stack;
  const gate = stack.find(x => x.handle.name === 'requireTutor');
  const route = stack.find(x => x.route?.path === path && x.route.methods[method.toLowerCase()]);
  const handlers = [gate.handle, ...(route?.route.stack || []).map(x => x.handle)];
  function next() {
    const handler = handlers.shift();
    if (handler) return handler(req, res, next);
    res.allowed = true;
  }
  await next();
  return res;
}

test('student isolation, tutor gate, password changes and revocation', async () => {
  delete process.env.APP_PASSWORD;
  process.env.SESSION_SECRET = 'test-secret';
  const accounts = {};
  for (const id of ['alice','bob']) {
    const { hash, salt } = portal.makeAccount(id + '-test-password');
    accounts[id] = { student_id: id, password_salt: salt, password_hash: hash };
  }
  let recipient;
  pool.query = async (sql, args) => {
    const id = args[0];
    if (sql.includes('FROM portal_accounts')) return { rows: [accounts[id]] };
    if (sql.includes('INSERT INTO portal_requests')) { recipient = args[1]; return {}; }
    assert.match(sql, /(?:WHERE|AND) (student_)?id=\$1/);
    return { rows: [{ name: id, subject: id, c: 1, rate: 30, amount: 25, notes: 'private' }] };
  };
  const login = password => call('POST','/portal/login','',{ username: 'alice', password });
  assert.equal((await login('wrong')).code, 401);
  const cookie = (await login('alice-test-password'))['Set-Cookie'].split(';')[0];
  for (const path of ['/api/state', '/app.js', '/auth/google']) {
    assert.equal((await call('GET', path, cookie)).code, 401);
  }
  assert.equal((await call('POST','/api/reset',cookie)).code, 401);
  process.env.APP_PASSWORD = 'test-tutor-password';
  assert.equal((await call('GET','/',cookie)).location, '/login');
  const page = await call('GET','/login',cookie);
  assert.match(page.data, /Student sign-in/);
  assert.match(page.data, /id="passwordForm" method="post" action="\/login\/password"/);
  assert.match(page.data, /name="username" autocomplete="username" value="bybys"/);
  assert.match(page.data, /name="password" autocomplete="current-password"/);
  assert.doesNotMatch(page.data, /app\.js|Earned|Forecast|\/api\/state/);
  delete process.env.SESSION_SECRET;
  const signIn = password => call('POST','/login/password','',{password});
  assert.equal((await signIn('wrong')).code, 401);
  const tutor = (await signIn(process.env.APP_PASSWORD))['Set-Cookie'].split(';')[0];
  assert.ok((await call('GET','/',tutor)).allowed);
  process.env.APP_PASSWORD = 'changed';
  assert.equal((await call('GET','/',tutor)).location, '/login');
  process.env.SESSION_SECRET = 'test-secret';
  const state = c => call('GET','/portal/state',c);
  assert.equal((await state('')).code, 401);
  assert.equal((await state(cookie.replace('alice','bob'))).code, 401);
  const { data } = await state(cookie);
  assert.equal(data.student.name, 'alice');
  assert.equal(data.lessons[0].subject, 'alice');
  assert.doesNotMatch(JSON.stringify(data), /bob|rate|amount|payments|notes|private/i);
  await call('POST','/portal/request',cookie,{ studentId: 'bob', message: 'Hi' });
  assert.equal(recipient, 'alice');
  const old = accounts.alice.password_salt;
  accounts.alice.password_salt = 'changed';
  assert.equal((await state(cookie)).code, 401);
  accounts.alice.password_salt = old;
  delete accounts.alice;
  assert.equal((await state(cookie)).code, 401);
  assert.equal((await call('POST','/portal/request',cookie,{message:'Hi'})).code, 401);
});
