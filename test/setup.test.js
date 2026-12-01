import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('guided setup deploys independent secrets and keeps only the local configuration', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jellybridge-setup-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const temporary = join(directory, 'temp');
  for (const folder of ['scripts', 'src', 'node_modules/wrangler/bin', 'temp']) {
    await mkdir(join(directory, folder), { recursive: true });
  }
  for (const file of ['scripts/setup.js', 'src/security.js', 'wrangler.jsonc', 'package.json']) {
    await copyFile(file, join(directory, file));
  }
  await writeFile(join(directory, 'node_modules/wrangler/bin/wrangler.js'), `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    assert.deepEqual([args[0], args[1], args[3]], ['deploy', '--config', '--secrets-file']);
    const config = JSON.parse(fs.readFileSync(args[2], 'utf8'));
    const secrets = JSON.parse(fs.readFileSync(args[4], 'utf8'));
    assert.match(config.name, /^jellybridge-[a-f0-9]{12}$/);
    assert.equal(config.vars.JELLYFIN_SERVERS, 'https://media.example.com/jellyfin');
    assert.equal(config.vars.ENABLE_VIDEO_RELAY, 'false');
    assert.match(secrets.SESSION_SECRET, /^[a-f0-9]{64}$/);
    assert.match(secrets.SETUP_KEY, /^[a-f0-9]{64}$/);
    assert.notEqual(secrets.SESSION_SECRET, secrets.SETUP_KEY);
    assert.equal(process.env.SETUP_KEY, undefined);
    assert.equal(process.env.SESSION_SECRET, undefined);
    if (process.env.JELLYBRIDGE_FAIL_FIXTURE) process.exit(1);
    fs.writeFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({
      type: 'deploy', worker_name: config.name, targets: ['https://' + config.name + '.fixture.workers.dev']
    }) + '\\n');
  `);
  const configPath = join(directory, 'wrangler.local.jsonc');
  const run = (server, extra = {}) => new Promise((resolve, reject) => {
    const env = { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary, SETUP_KEY: 'ignored', SESSION_SECRET: 'ignored', ...extra };
    const child = spawn(process.execPath, ['scripts/setup.js'], { cwd: directory, env });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.once('close', status => resolve({ status, output }));
    child.stdin.end(server + '\n');
  });
  const invalid = await run('http://media.example.com');
  assert.equal(invalid.status, 1);
  await assert.rejects(readFile(configPath), { code: 'ENOENT' });

  const failed = await run('https://media.example.com/jellyfin', { JELLYBRIDGE_FAIL_FIXTURE: '1' });
  assert.equal(failed.status, 1);
  assert.match(failed.output, /deployment did not complete/);
  assert.deepEqual(await readdir(temporary), []);
  await assert.rejects(readFile(configPath), { code: 'ENOENT' });

  const success = await run('https://media.example.com/jellyfin/');
  assert.equal(success.status, 0, success.output);
  assert.equal(success.output.match(/[a-f0-9]{64}/g)?.length, 1);
  assert.match(success.output, /Open JellyBridge: https:\/\/jellybridge-[a-f0-9]{12}\.fixture\.workers\.dev/);
  assert.deepEqual(await readdir(temporary), []);
  const config = await readFile(configPath, 'utf8');
  assert.ok(!config.includes('SESSION_SECRET') && !config.includes('SETUP_KEY'));

  const repeated = await run('https://media.example.com');
  assert.equal(repeated.status, 1);
  assert.match(repeated.output, /local deployment config already exists/);
  assert.equal(await readFile(configPath, 'utf8'), config);
});
