'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

test('wholesale public journeys are linked, usable on mobile and preserve flexible signup and plan terms',
  { timeout: 180000 }, async t => {
    const cluster = await require('../helpers/postgres-cluster').startCluster();
    const db = require('../../src/db/postgres').openPostgres(cluster.connectionString);
    let app, server, browser;
    t.after(async () => {
      if (browser) await browser.close();
      if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
      if (app) await app.locals.sessionStore.close();
      await db.close(); await cluster.stop();
    });
    await require('../../src/db/migrate-postgres').migratePostgres(db);
    app = require('../../src/postgres-app').createPostgresApp({ database: db, env: 'test', sessionSecret: 'wholesale-positioning-test' });
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await require('playwright').chromium.launch();
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const industries = require('../../src/web/presentation/wholesale-industries').industries;
    const sitemap = await (await fetch(base + '/sitemap.xml')).text();
    for (const industry of industries) assert.ok(sitemap.includes(industry.path));
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      for (const url of ['/', ...industries.map(i => i.path), '/pricing', '/register?plan=growth', '/demo']) {
        const response = await page.goto(base + url);
        assert.equal(response.status(), 200, url);
        assert.ok(await page.locator('h1').isVisible(), url);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), width + 'px overflow ' + url);
        if (url === '/') {
          assert.match(await page.locator('h1').innerText(), /Your inventory runs itself.*You just approve/s);
          assert.ok(await page.getByText('Run without integrations', { exact: true }).isVisible());
          const advertised = await page.locator('[data-home-provider]').evaluateAll(nodes => nodes.map(node => node.dataset.homeProvider));
          const unavailable = require('../../src/web/presentation/public-integrations').groups().flatMap(group => group.providers).filter(provider => provider.comingSoon || provider.earlyAccess);
          for (const provider of unavailable) assert.ok(!advertised.includes(provider.type), provider.name + ' stays off the launch homepage');
        }
        if (url.startsWith('/industries/')) {
          assert.match(await page.locator('main').innerText(), /external sales, shipping and accounting connections are optional/);
          assert.match(await page.locator('main').innerText(), /Automatic actions are blocked for the first 14 days/);
          assert.equal(await page.locator('.work-story__track article').count(), 4);
        }
        if (url.startsWith('/register')) {
          assert.equal(await page.locator('select[name=industry],input[name=industry]').count(), 0);
          assert.match(await page.locator('body').innerText(), /14-day money-back guarantee/);
        }
        const proof = process.env.STOCKCHIEF_WHOLESALE_PROOF_DIR;
        if (proof && (url === '/' || url.startsWith('/industries/'))) {
          fs.mkdirSync(proof, { recursive: true });
          await page.screenshot({ path: path.join(proof, (url === '/' ? 'home' : url.split('/').pop()) + '-' + width + '.png'), fullPage: true, animations: 'disabled' });
        }
      }
    }
    assert.deepEqual(errors, []);
  });
