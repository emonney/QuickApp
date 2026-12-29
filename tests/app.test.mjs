// QuickApp as a person uses it: published, started with an empty database, in the browser that is on this computer
// (BROWSER=msedge for Edge). Needs LocalDB, or SQL_SERVER="Server=localhost;User Id=sa;Password=..." for another one.
//
//   npm ci && npm test            publishes the app first; APP=<folder> takes one that is published already
//   README=1 npm test             also runs the README's commands and opens its links
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const texts = JSON.parse(readFileSync(join(root, 'quickapp.client/public/locale/en.json'), 'utf8'));
// With its full name: .NET opens a database under that one, and SQL Server takes C:\Users\RUNNER~1 for another file.
const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'quickapp-')));
const published = process.env.APP ? resolve(process.env.APP) : join(work, 'app');
const PUBLIC_URL = 'https://app.example.com';
const PORT = Number(process.env.PORT ?? 5790);
const site = `http://127.0.0.1:${PORT}`;
// The app only signs people in over HTTPS, and takes the word of the proxy in front of it for that.
const https = { 'x-forwarded-proto': 'https' };

let browser, app, api, mail;

before(async () => {
  if (!process.env.APP) execFileSync('dotnet', ['publish', join(root, 'QuickApp.Server'), '-c', 'Release', '-o', published], { stdio: 'inherit' });
  mail = await receiveMail();
  app = await start();
  api = await (await call('GET', '/swagger/v1/swagger.json')).json;
  browser = await chromium.launch({ channel: process.env.BROWSER || 'chrome' });
}, { timeout: 1_200_000 });

after(async () => {
  await browser?.close();
  await stop();
  mail?.server.close();
  database.remove();
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

test('the administrator signs in as the README says and finds every page of the menu in order', { timeout: 180_000 }, async () => {
  // More people than fit on one page of the list.
  const admin = await token(administrator());
  for (let i = 0; i < 20; i++) await newUser(admin, { name: `person${i}`, password: 'Right#Pass1' });
  const page = await open();
  await signIn(page, administrator());
  // Bootstrap's bar in two editions, Material's list with a group that opens in the third.
  const links = page.locator('#header a.nav-link[href^="/"], mat-nav-list a[href^="/"]');
  const menu = await links.evaluateAll((all) => [...new Set(all.map((a) => a.getAttribute('href')))]);
  assert.ok(menu.length >= 5, `the menu has only ${menu}`);
  for (const group of await page.locator('mat-nav-list mat-expansion-panel-header').all()) await group.click();
  const wrong = [];
  for (const path of menu) {
    await links.and(page.locator(`[href="${path}"]`)).first().click();
    const opened = await page.waitForURL(`${site}${path}`).then(() => true, () => false);
    wrong.push(...(opened ? await look(page, path) : [`${path}: doesn't open`]));
  }
  await page.goto(`${site}/settings`);
  const tabs = page.locator('app-settings [role="tab"], app-settings mat-expansion-panel-header');
  await tabs.first().waitFor();
  for (const tab of await tabs.all()) {
    await tab.click();
    wrong.push(...(await look(page, `/settings, ${(await tab.innerText()).trim().split('\n')[0]}`)));
  }
  const material = await page.locator('mat-nav-list').count();
  await page.context().close();
  assert.deepEqual([...new Set([...wrong, ...page.wrong])], []);
  assert.ok(page.pagers || material, 'no table had a pager to look at');
});

test('nobody gets an answer from the API without signing in', async () => {
  const forEverybody = ['POST /api/account/public/users', 'PUT /api/account/public/confirmemail', 'POST /api/account/public/recoverpassword', 'POST /api/account/public/resetpassword', 'POST /oauth/Twitter/request_token', 'POST /oauth/Twitter/access_token'];
  const open = [];
  for (const [path, methods] of Object.entries(api.paths)) {
    for (const [name, { requestBody }] of Object.entries(methods)) {
      const method = name.toUpperCase();
      if (forEverybody.includes(`${method} ${path}`)) continue;
      // The API's description names plain JSON for PATCH, but the server takes only this.
      const type = method === 'PATCH' ? 'application/json-patch+json' : Object.keys(requestBody?.content ?? {})[0];
      const { status } = await call(method, path.replaceAll(/\{\w+\}/g, '1'), type && { body: {}, headers: { 'content-type': type } });
      if (status !== 401 && status !== 403) open.push(`${method} ${path} answers ${status}`);
    }
  }
  assert.deepEqual(open, []);
});

test('five wrong passwords lock the account, wherever they are typed', async () => {
  const admin = await token(administrator());
  const guess = {
    'at sign-in': (who) => token({ ...who, password: 'Wrong#Pass1' }),
    'changing the password': (who, own, me) => call('PUT', '/api/account/users/me', { token: own, body: { ...me, currentPassword: 'Wrong#Pass1', newPassword: 'An0ther#Pass' } }),
    'changing the user name': (who, own, me) => call('PUT', '/api/account/users/me', { token: own, body: { ...me, currentPassword: 'Wrong#Pass1', userName: `new${who.name}` } }),
  };
  const open = [];
  let n = 0;
  for (const [where, tryOnce] of Object.entries(guess)) {
    const who = { name: `guessed${++n}`, password: 'Right#Pass1' };
    await newUser(admin, who);
    const own = await token(who);
    assert.ok(own.token, own.text);
    const me = (await call('GET', '/api/account/users/me', { token: own.token })).json;
    for (let i = 0; i < 5; i++) await tryOnce(who, own.token, me);
    const { token: again, text } = await token(who);
    if (again) open.push(where);
    else assert.match(text, /suspended|locked/i, where);
  }
  assert.deepEqual(open, [], 'the right password still signs in after five wrong ones');
});

test('links in emails lead to PublicUrl whatever address was asked, and survive a restart', async (t) => {
  if (!api.paths['/api/account/public/users']) return t.skip('this edition has no registration');
  const email = 'somebody.new@example.com';
  const answer = await call('POST', '/api/account/public/users', { headers: { host: 'elsewhere.example.net' }, body: { userName: 'somebody', email, newPassword: 'Right#Pass1' } });
  assert.ok(answer.status < 300, `${answer.status}: ${answer.text}`);
  const page = await open();
  const link = new URL(await page.evaluate((text) => new DOMParser().parseFromString(text, 'text/html').querySelector('a[href*="ConfirmEmail" i]').href, await mail.to(email)));
  assert.equal(link.origin, PUBLIC_URL);
  await stop();
  app = await start();
  await page.goto(site + link.pathname + link.search);
  const answered = page.locator('app-confirm-email').getByText(/your email|unable to/i).first();
  await answered.waitFor();
  assert.match(await answered.innerText(), /thank you for confirming your email/i);
  await page.context().close();
});

test('the README: its commands run and its links open', { skip: !process.env.README && 'README=1 runs it', timeout: 1_200_000 }, async () => {
  const links = [...new Set([...readme.matchAll(/\]\((https?:[^)\s]+)\)|(?:src|href)="(https?:[^"]+)"/g)].map((m) => m[1] ?? m[2]))];
  const dead = [];
  await Promise.all(links.map(async (link) => {
    const status = await fetch(link, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'Mozilla/5.0' } }).then((a) => a.status, (e) => e.cause?.code ?? e.message);
    // Some shops and networks refuse whoever isn't a browser. That page is there all the same.
    if (![200, 401, 403, 429, 999].includes(status)) dead.push(`${link}: ${status}`);
  }));
  assert.deepEqual(dead, []);

  const copy = join(work, 'copy');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${root.replaceAll('\\', '/')}`, copy]);
  const failed = [];
  for (const [, block] of readme.matchAll(/^ *```bash\r?\n([\s\S]*?)^ *```/gm)) {
    let folder = copy;
    for (const line of block.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim())) {
      // The copy is there, and what goes on until it's stopped comes below.
      if (!line || /^(git clone|cd QuickApp$|npm start|dotnet run)/.test(line)) continue;
      if (line.startsWith('cd ')) { folder = resolve(folder, line.slice(3)); continue; }
      try { execSync(line, { cwd: folder, stdio: 'pipe' }); } catch (e) { failed.push(`${line}: ${(e.stderr + e.stdout).trim().slice(0, 300)}`); }
    }
  }
  await stop();
  app = await start('/swagger/v1/swagger.json', ['run', '--no-launch-profile'], join(copy, 'QuickApp.Server'));
  assert.deepEqual(failed, []);
});

/** What a person would notice on the page. */
async function look(page, where) {
  const heading = page.locator('h1, h2, h3, h4, h5, .card-header').filter({ visible: true, hasNot: page.locator('.appTitle') });
  const hasHeading = await heading.first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
  // Three frames in a row with nothing on its way: Angular has drawn what it asked for.
  for (let quiet = 0; quiet < 3; ) {
    await page.evaluate(() => new Promise(requestAnimationFrame));
    quiet = page.busy.size ? 0 : quiet + 1;
  }
  const { shown, pagers, bare } = await page.evaluate(() => {
    const visible = (e) => e.checkVisibility({ visibilityProperty: true });
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const shown = [];
    while (walker.nextNode()) if (visible(walker.currentNode.parentElement)) shown.push(walker.currentNode.textContent.trim());
    for (const e of document.querySelectorAll('[placeholder], [title]')) if (visible(e)) shown.push((e.getAttribute('placeholder') ?? e.title).trim());
    const pagers = [...document.querySelectorAll('ngx-datatable .datatable-pager button')].filter(visible);
    // That is the border a browser gives to a button nobody has styled.
    const bare = pagers.filter((e) => getComputedStyle(e).borderStyle === 'outset');
    return { shown, pagers: pagers.length, bare: bare.length };
  });
  page.pagers += pagers;
  const errors = await page.locator('.toasta-type-error').allInnerTexts();
  const keys = shown.filter((t) => /^\w+(\.\w+)+$/.test(t) && t.split('.')[0] in texts);
  return [
    ...(hasHeading ? [] : [`${where}: no heading`]),
    ...keys.map((key) => `${where}: shows the translation key ${key}`),
    ...errors.map((error) => `${where}: ${error.replaceAll(/\s+/g, ' ')}`),
    ...(bare ? [`${where}: ${bare} buttons of the table's pager have no style`] : []),
  ];
}

/** A tab that remembers what went wrong in it. */
async function open() {
  const page = await (await browser.newContext({ extraHTTPHeaders: https, viewport: { width: 1280, height: 900 } })).newPage();
  page.setDefaultTimeout(20_000);
  const wrong = [], busy = new Set();
  page.on('request', (r) => busy.add(r));
  for (const end of ['requestfinished', 'requestfailed']) page.on(end, (r) => busy.delete(r));
  page.on('pageerror', (e) => wrong.push(`script error: ${e.message}`));
  // QuickApp asks this way whether to reload after an error it didn't expect.
  page.on('dialog', (d) => { wrong.push(d.message().replaceAll(/\s+/g, ' ')); return d.dismiss(); });
  page.on('response', (r) => r.status() >= 400 && wrong.push(`${r.status()} for ${r.url()}`));
  return Object.assign(page, { wrong, busy, pagers: 0 });
}

function administrator() {
  const [, name, password] = readme.match(/`(admin)`\s*\/\s*`([^`]+)`/) ?? readme.match(/Username: `(admin)`[\s\S]*?Password: `([^`]+)`/);
  return { name, password };
}

async function signIn(page, who) {
  await page.goto(`${site}/login`);
  await page.locator('input[autocomplete="username"]').fill(who.name);
  await page.locator('input[autocomplete="current-password"]').fill(who.password);
  await page.keyboard.press('Enter');
  await page.waitForURL(`${site}/`);
}

async function token({ name, password }) {
  const form = new URLSearchParams({ grant_type: 'password', client_id: 'quickapp_spa', scope: 'openid email phone profile offline_access roles', username: name, password });
  const answer = await call('POST', '/connect/token', { body: form });
  return { token: answer.json?.access_token, text: answer.text };
}

async function newUser(admin, { name, password }) {
  const made = await call('POST', '/api/account/users', { token: admin.token, body: { userName: name, email: `${name}@example.com`, newPassword: password, roles: ['user'], isEnabled: true, emailConfirmed: true } });
  assert.equal(made.status, 201, made.text);
}

/** `fetch` doesn't let anybody choose the Host header. */
function call(method, path, { body, token, headers = {} } = {}) {
  const form = body instanceof URLSearchParams;
  const data = body === undefined ? undefined : form ? body.toString() : JSON.stringify(body);
  return new Promise((done, failed) => {
    const asked = request(site + path, { method, headers: { ...https, ...(data && { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'content-length': Buffer.byteLength(data) }), ...(token && { authorization: `Bearer ${token}` }), ...headers } }, (answer) => {
      let text = '';
      answer.setEncoding('utf8').on('data', (part) => (text += part)).on('end', () => {
        let json; try { json = JSON.parse(text); } catch { /* not every answer is JSON */ }
        done({ status: answer.statusCode, text, json });
      });
    });
    asked.on('error', failed).end(data);
  });
}

/** A database server of its own, so that nothing is left in the one people work with. */
const database = {
  name: `quickapp-tests-${process.pid}`,
  connection() {
    if (process.env.SQL_SERVER) return `${process.env.SQL_SERVER};Database=QuickAppTests;TrustServerCertificate=true;MultipleActiveResultSets=true`;
    if (!this.made) execFileSync('sqllocaldb', ['create', this.name, '-s']);
    this.made = true;
    return `Server=(localdb)\\${this.name};AttachDbFilename=${join(work, 'quickapp.mdf')};Database=QuickAppTests;Trusted_Connection=True;TrustServerCertificate=true;MultipleActiveResultSets=true`;
  },
  remove() {
    if (!this.made) return;
    execFileSync('sqllocaldb', ['stop', this.name, '-k']);
    execFileSync('sqllocaldb', ['delete', this.name]);
    // The command leaves the server's own logs behind.
    rmSync(join(process.env.LOCALAPPDATA, 'Microsoft/Microsoft SQL Server Local DB/Instances', this.name), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  },
};

/** Ready when `path` answers: the client's own pages are only there in a published app. */
async function start(path = '/', args = ['QuickApp.Server.dll'], cwd = published) {
  let said = '';
  const child = spawn('dotnet', args, {
    cwd,
    env: {
      ...process.env, ASPNETCORE_ENVIRONMENT: 'Development', ASPNETCORE_URLS: site, ASPNETCORE_FORWARDEDHEADERS_ENABLED: 'true',
      ConnectionStrings__DefaultConnection: database.connection(), PublicUrl: PUBLIC_URL, SmtpConfig__Host: '127.0.0.1', SmtpConfig__Port: String(mail.port),
    },
  });
  child.stdout.on('data', (part) => (said += part));
  child.stderr.on('data', (part) => (said += part));
  child.ended = new Promise((done) => child.on('exit', done));
  for (let waited = 0; ; waited += 250) {
    if (child.exitCode !== null || waited > 240_000) throw new Error(`The app didn't start:\n${said.split('\n').filter((line) => !/^\s+at /.test(line)).join('\n').slice(-3000)}`);
    if (await call('GET', path).then((a) => a.status === 200, () => false)) return child;
    await new Promise((next) => setTimeout(next, 250));
  }
}

async function stop() {
  if (!app || app.exitCode !== null) return;
  // `dotnet run` has the app as a child of its own.
  if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(app.pid), '/t', '/f']);
  else app.kill();
  await app.ended;
}

/** Takes every email and keeps it. */
async function receiveMail() {
  const kept = [];
  const server = createServer((socket) => {
    let text = '', data = false;
    const say = (line) => socket.write(`${line}\r\n`);
    say('220 test');
    socket.setEncoding('utf8').on('error', () => {}).on('data', (part) => {
      text += part;
      for (let end; (end = text.indexOf(data ? '\r\n.\r\n' : '\r\n')) >= 0; ) {
        const line = text.slice(0, end);
        text = text.slice(end + (data ? 5 : 2));
        if (data) { kept.push(line); data = false; say('250 kept'); }
        else if (/^EHLO/i.test(line)) say('250-test\r\n250 AUTH PLAIN');
        else if (/^AUTH/i.test(line)) say('235 fine');
        else if (/^DATA/i.test(line)) { data = true; say('354 go on'); }
        else if (/^QUIT/i.test(line)) { say('221 bye'); socket.end(); }
        else say('250 fine');
      }
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    server, port: server.address().port,
    async to(address) {
      for (let waited = 0; waited < 15_000; waited += 100) {
        const found = kept.find((m) => new RegExp(`^To:.*${address.replaceAll('.', '\\.')}`, 'im').test(m));
        if (found) return /base64/i.test(found) ? found + Buffer.from(found.split('\r\n\r\n').at(-1), 'base64') : /quoted-printable/i.test(found) ? found.replaceAll('=\r\n', '').replaceAll(/=([\dA-F]{2})/g, (_, code) => String.fromCharCode(parseInt(code, 16))) : found;
        await new Promise((next) => setTimeout(next, 100));
      }
      throw new Error(`no email to ${address}`);
    },
  };
}
