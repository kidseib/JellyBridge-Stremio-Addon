const field = id => document.getElementById(id);
const status = field('status');
let pending;

async function post(path, body) {
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function action(id, output, submit) {
  field(id).addEventListener('submit', async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type="submit"]');
    button.disabled = true;
    output.textContent = 'Working…';
    try { output.textContent = await submit(); }
    catch (error) { output.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

function updateMode() {
  const direct = field('mode').value === 'direct';
  field('direct-consent').hidden = !direct;
  field('accept-direct').required = direct;
}

function management() {
  return { installation: field('installation').value.trim(), managementKey: field('management-key').value.trim() };
}

field('mode').addEventListener('change', updateMode);
field('show-key').addEventListener('change', event => {
  field('management-key').type = event.target.checked ? 'text' : 'password';
});

action('connection', status, async () => {
  const password = field('password').value;
  field('password').value = '';
  const previous = pending;
  pending = undefined;
  field('selection').hidden = true;
  if (previous) await post('revoke', previous);
  const data = await post('test', {
    server: field('server').value, username: field('username').value,
    password, setupKey: field('setup-key').value
  });
  field('setup-key').value = '';
  const list = field('libraries');
  list.replaceChildren();
  for (const library of data.libraries) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'library';
    input.value = library.id;
    input.checked = true;
    label.className = 'check';
    label.append(input, document.createTextNode(library.name));
    list.append(label);
  }
  field('relay').hidden = !data.relay;
  field('mode').value = data.relay ? 'relay' : 'direct';
  field('accept-direct').checked = false;
  updateMode();
  pending = { installation: data.installation, managementKey: data.managementKey };
  field('selection').hidden = false;
  return 'Connected. Choose the libraries to include.';
});

action('selection', status, async () => {
  if (!pending) throw new Error('Test the connection first.');
  const libraries = [...field('libraries').querySelectorAll('input:checked')].map(input => input.value);
  if (!libraries.length) throw new Error('Select at least one library.');
  const { manifestUrl, expires } = await post('install', {
    ...pending, libraries, mode: field('mode').value, acceptDirect: field('accept-direct').checked
  });
  field('installation').value = pending.installation;
  field('management-key').value = pending.managementKey;
  pending = undefined;
  field('selection').hidden = true;
  field('manifest-url').value = manifestUrl;
  field('stremio').href = manifestUrl.replace(/^https?:\/\//, 'stremio://');
  field('expiration').textContent = 'Connection expires ' + new Date(expires).toLocaleDateString() + '.';
  field('install').hidden = false;
  field('management').open = true;
  return 'Your add-on is ready to install.';
});

field('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(field('manifest-url').value);
    field('copy').textContent = 'Copied';
  } catch {
    field('manifest-url').select();
    field('copy').textContent = 'Copy selected URL';
  }
});

action('revoke', field('revoke-status'), async () => {
  const info = management();
  const { jellyfinSignedOut } = await post('revoke', info);
  if (field('manifest-url').value.includes('/' + info.installation + '/')) {
    field('install').hidden = true;
    field('stremio').removeAttribute('href');
    field('manifest-url').value = '';
  }
  field('revoke').reset();
  field('management-key').type = 'password';
  return jellyfinSignedOut ? 'Access revoked and Jellyfin signed out.'
    : 'Access revoked in JellyBridge. Remove the JellyBridge device in Jellyfin to end its server session.';
});
