# JellyBridge

JellyBridge connects an existing Jellyfin user account to Stremio and JoPlay. It reads selected libraries live and presents separate movie and series catalogs, including search, artwork, genres, descriptions and episodes. It uses the permissions of the signed-in Jellyfin account.

## Quick start

This is a self-hosted add-on. Each person deploys JellyBridge to **their own Cloudflare account**, using **their own Jellyfin server and login**. Requests count toward the quota of the account hosting that copy.

If JellyBridge already works on your PS4, you can keep using it. These steps are for setting up a new copy.

### 1. Download JellyBridge on Windows

1. Install **Node.js LTS** (version 22.12 or newer). Use the Windows installer and keep its default options. [Download Node.js](https://nodejs.org/en/download)
2. On this GitHub page, click the green **Code** button, then **Download ZIP**.
3. In your **Downloads** folder, right-click the ZIP and choose **Extract All**. Open the extracted folder that contains `package.json`.

### 2. Open Command Prompt in the JellyBridge folder

In File Explorer, click the **address bar at the top**, type `cmd`, and press **Enter**. A Command Prompt window opens in that folder.

Type this command, press **Enter**, and wait until the prompt comes back:

```bat
npm ci
```

Then type this command and press **Enter**:

```bat
npm run setup
```

On macOS or Linux, run the same two commands in a terminal in the extracted folder.

### 3. Set up your own Cloudflare Worker

1. When asked for your **public HTTPS Jellyfin server URL**, paste the address you use to open Jellyfin, such as `https://jellyfin.example.com`, and press **Enter**.
2. If Cloudflare opens in your browser, sign in to **your own Cloudflare account** and authorize Wrangler. Use a Workers Free account. Follow any prompts to enable your `workers.dev` address, then return to Command Prompt.
3. Wait until you see **Open JellyBridge** and **Deployment setup key** in the terminal. Save the key in your password manager. If the page does not open automatically, copy the HTTPS address shown next to **Open JellyBridge** into your browser.

### 4. Connect Jellyfin and add it to JoPlay

1. On your JellyBridge page, enter the same server address, your usual Jellyfin username and password, and the **Deployment setup key** from Command Prompt.
2. Click **Test connection**, choose your libraries, and choose a playback mode. For **Direct**, check the box that allows your playback client to receive the Jellyfin session token. Click **Create add-on**.
3. Click **Copy Manifest URL**. On your PS4, open **JoPlay → Settings → Add-ons → Add from your phone** and paste the URL in the phone setup page. You can also use **Add by link** on the PS4.
4. Open a title from your Jellyfin library and select **JellyBridge · Direct** to test playback.

Keep your manifest URL and keys private. To update an existing Worker, keep its `wrangler.local.jsonc` and run `npm run deploy -- --config wrangler.local.jsonc`. Keep using the original setup key.

## Manual deployment on Cloudflare Workers Free

Use these steps if you prefer configuring the Worker and secrets yourself. Enable a `workers.dev` subdomain in the Cloudflare dashboard if your account does not already have one.

### 1. Approve your Jellyfin server

Copy `wrangler.jsonc` to `wrangler.local.jsonc` in the same folder. Open `wrangler.local.jsonc` and set `vars.JELLYFIN_SERVERS` to your own publicly reachable HTTPS Jellyfin base URL. The shipped value is empty. For example:

```json
"JELLYFIN_SERVERS": "https://jellyfin.example.com"
```

Include the base path if your server uses one. To approve several servers, use a comma-separated list. Approve hostnames whose DNS and TLS configuration you trust. This release supports port 443 and publicly trusted TLS certificates. Git ignores `wrangler.local.jsonc` so your server address stays in your local deployment configuration.

### 2. Deploy the Worker

From this checkout, run:

```sh
npm ci
npm test
npx wrangler login
npm run deploy -- --config wrangler.local.jsonc
```

Save the exact `workers.dev` address printed by Wrangler. If the dashboard prompts for billing or a plan, choose Workers Free and review the account configuration before continuing.

### 3. Add two Cloudflare secrets

Generate **two different 64-character hex values**. On macOS or Linux, run `openssl rand -hex 32` twice. On Windows PowerShell, paste this block twice:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
```

In the Cloudflare dashboard, open **Workers & Pages → jellybridge → Settings → Variables and Secrets**. Add the first value under `SESSION_SECRET` and the second under `SETUP_KEY`. Mark both as **Secret**, then save and deploy. Keep `SETUP_KEY` handy for the next step. Keep `SESSION_SECRET` stable across deploys. Rotating it invalidates existing connections and their automatic Jellyfin sign-outs.

### 4. Connect and install

Open your Worker's HTTPS address. Enter your approved Jellyfin URL, Jellyfin username and password, and `SETUP_KEY` in the **Deployment setup key** field. Click **Test connection**, select your libraries and playback mode, then click **Create add-on**. Use **Install in Stremio** or **Copy Manifest URL**. Save the separate installation ID and management key for revocation. Keep your manifest URL, management key and deployment secrets private.

Cloudflare bills Workers Free by enforcing plan limits. SQLite-backed Durable Objects provide the session store under Workers Free, and application requests count toward the free quotas. There are no runtime npm dependencies. No Jellyfin administrator, server plugin, Docker, or always-on PC is required. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## Install on JoPlay

JoPlay documents two installation methods. Paste the HTTPS manifest URL in **Settings → Add-ons → Add from your phone** or **Add by link**. Alternatively, install into Stremio on a phone or computer and sync the same Stremio account in JoPlay. Test the JellyBridge catalog, open a movie, start a stream and seek. Repeat for a TV episode and check the same title from a Cinemeta result with an IMDb ID. A 1080p H.264/AAC MP4 is a sensible first test. The manifest and stream protocol were verified with fixtures. Direct playback succeeded in JoPlay on a PS4 for one tested episode. Test your own server, client and media formats. [JoPlay installation and add-ons](https://github.com/JVK3R/JoPlay#add-ons)

### Playback modes

- **Direct** is the default deployment option. The client goes straight to Jellyfin over HTTPS and must honor Stremio's `behaviorHints.proxyHeaders`. The user explicitly opts in to sending an account-scoped Jellyfin session token to the installed client in the stream response. Keep both the private manifest URL and the client account private. Direct playback worked in JoPlay for one tested episode. Stremio Web showed a playback error for that same episode.
- **Compatibility relay** gives the client a signed HTTPS URL for one specific video source, valid for eight hours. The Worker forwards single byte ranges and streams the original bytes. The Jellyfin token stays server-side. Revocation invalidates subsequent playback requests. This mode is disabled in the shipped deployment configuration. If your hosting service permits the video traffic, set `ENABLE_VIDEO_RELAY` to `"true"` in `wrangler.local.jsonc`, redeploy, and run `openssl rand -hex 32 | npx wrangler secret put MEDIA_SECRET`. Test seeking and monitor usage before relying on this mode. Review Cloudflare's video delivery policies before enabling a Worker relay. [Cloudflare video delivery policy](https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/)

Both modes request static original-file playback. Files needing transcoding, live inputs and remote media sources are skipped. Codec, container and subtitle support depends on the playback client. JellyBridge does not report watched progress back to Jellyfin.

## Permissions and revocation

The Worker sends the password in the Jellyfin authentication request over HTTPS and never persists it. It uses AES-256-GCM to store the session and keeps the Jellyfin token out of manifest and playback URLs. A manifest URL contains a separate random bearer credential. Its holder can read the selected catalogs and resolve playback until expiry or revocation. Use the configuration page's **Revoke access** section with the installation ID and management key. JellyBridge removes the connection and requests Jellyfin logout. If Jellyfin cannot confirm sign-out, use Jellyfin's device/session controls if available or ask the server operator to revoke the JellyBridge device.

Unfinished sign-ins expire after 15 minutes, and installations expire after 90 days. A storage alarm clears them and attempts Jellyfin logout. The Worker uses a deployment setup key, same-origin setup requests, an exact outbound server allowlist, fixed API paths and disabled upstream redirects. Keep Workers request logging and analytics that capture full URLs disabled.

## Protocol and limitations

Each selected library gets its own live catalog and Jellyfin-native IDs. Stream lookup also accepts exact Jellyfin IMDb and TMDB provider IDs. For series, it matches the requested season and episode numbers. TMDB integration depends on the calling add-on using `tmdb:<id>` IDs. External lookup scans a maximum of 24 pages of 100 candidates per request because the public Jellyfin Items API exposes provider ID presence filters without an exact provider ID query. A large collection may need its own JellyBridge catalog to locate some titles. Genre labels are included in the title metadata. Catalog search uses Jellyfin's user-specific search.

`npm test` runs controlled Jellyfin fixtures in a local Workers runtime with a real SQLite-backed Durable Object. It checks authentication, URL allowlisting, redirect refusal, manifest generation and CORS, catalogs, search, posters, series episodes, direct and relay stream resolution, byte ranges, tampering, and revocation. It uses synthetic credentials only.

- [Official Jellyfin OpenAPI specification](https://repo.jellyfin.org/files/releases/openapi/jellyfin-openapi-stable.json)
- [Official Stremio add-on protocol](https://stremio.github.io/stremio-addon-sdk/protocol.html)
- [Official Stremio stream object](https://stremio.github.io/stremio-addon-sdk/api/responses/stream.html)
- [Jellyfin's open-source Python client](https://github.com/jellyfin/jellyfin-apiclient-python)
