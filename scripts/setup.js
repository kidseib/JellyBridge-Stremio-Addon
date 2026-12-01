import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { allowedServer, randomKey } from '../src/security.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const localConfig = join(root, 'wrangler.local.jsonc');
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

async function promptServer(signal) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  prompt.on('SIGINT', () => process.kill(process.pid, 'SIGINT'));
  try {
    const input = (await prompt.question('Your public HTTPS Jellyfin server URL: ', { signal })).trim();
    return allowedServer(input, { JELLYFIN_SERVERS: input });
  } finally {
    prompt.close();
  }
}

function deploy(secretFile, resultFile, signal) {
  const env = { ...process.env, WRANGLER_OUTPUT_FILE_PATH: resultFile, WRANGLER_SEND_METRICS: 'false' };
  delete env.SESSION_SECRET;
  delete env.SETUP_KEY;

  return new Promise((resolve, reject) => {
    const args = [wrangler, 'deploy', '--config', localConfig, '--secrets-file', secretFile];
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', env, signal });
    let spawnError;
    child.on('error', error => { spawnError = error; });
    child.once('close', status => {
      if (status === 0 && !spawnError) resolve();
      else reject(spawnError ?? new Error('Cloudflare deployment did not complete.'));
    });
  });
}

async function workerUrl(resultFile, name) {
  const output = await readFile(resultFile, 'utf8').catch(() => '');
  const expected = new RegExp('^https://' + name + '\\.[a-z0-9-]+\\.workers\\.dev/?$');
  for (const line of output.trim().split('\n').reverse()) {
    if (!line) continue;
    const entry = JSON.parse(line);
    if (entry.type === 'deploy' && entry.worker_name === name && Array.isArray(entry.targets)) {
      return entry.targets.find(target => typeof target === 'string' && expected.test(target));
    }
  }
}

function openBrowser(url) {
  const commands = {
    win32: ['rundll32.exe', ['url.dll,FileProtocolHandler', url]],
    darwin: ['open', [url]],
    linux: ['xdg-open', [url]]
  };
  const command = commands[process.platform];
  if (!command) return;
  const child = spawn(command[0], command[1], { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

async function setup(signal) {
  const server = await promptServer(signal);
  const config = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
  // Use a new Worker so first-time setup cannot rotate an existing installation's keys.
  config.name = 'jellybridge-' + randomKey().slice(0, 12);
  config.vars.JELLYFIN_SERVERS = server;
  try {
    await writeFile(localConfig, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('A local deployment config already exists. Use the update command in the README.');
    throw error;
  }

  const setupKey = randomKey();
  let temporary;
  let deployed = false;
  try {
    temporary = await mkdtemp(join(tmpdir(), 'jellybridge-'));
    const secretFile = join(temporary, 'secrets.json');
    const resultFile = join(temporary, 'deploy.jsonl');
    await writeFile(secretFile, JSON.stringify({ SESSION_SECRET: randomKey(), SETUP_KEY: setupKey }), { mode: 0o600 });
    console.log('Deploying ' + config.name + '. Follow any Cloudflare sign-in or account prompts.');
    await deploy(secretFile, resultFile, signal);
    deployed = true;
    console.log('\nSave this private Deployment setup key in your password manager:\n' + setupKey);
    const url = await workerUrl(resultFile, config.name);
    if (url) {
      console.log('\nOpen JellyBridge: ' + url);
      if (process.stdout.isTTY) openBrowser(url);
    } else {
      console.log('\nFind the setup page for ' + config.name + ' under Workers & Pages in Cloudflare.');
    }
  } catch (error) {
    if (!deployed) {
      await rm(localConfig, { force: true });
      console.error('If Cloudflare created ' + config.name + ' before stopping, check it in Workers & Pages before retrying.');
    }
    throw error;
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
try {
  await setup(controller.signal);
} catch (error) {
  console.error(controller.signal.aborted ? 'Setup canceled.' : error.message);
  process.exitCode = 1;
} finally {
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
}
