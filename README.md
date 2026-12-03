# Teams Status (local) — Busy Tag plugin

Shows your Microsoft Teams presence on a [Busy Tag](https://www.busy-tag.com/) without Microsoft Graph, an app registration or admin consent.

## How it works

The new Teams client (MSTeams, WebView2) stores your own presence in its local Service Worker cache:

```
%LOCALAPPDATA%\Packages\MSTeams_8wekyb3d8bbwe\LocalCache\Microsoft\MSTeams\EBWebView\WV2Profile_tfw\Service Worker\CacheStorage\
```

The plugin:

1. reads your own user ID from `ecs_request_param.json`;
2. looks up the cache entry `cdl-worker-aggregated-user-data/<your-id>`;
3. reads `presence.availability` / `presence.activity` from it and sets the matching color on the Busy Tag;
4. uses `EBWebView/lockfile` to detect whether Teams is running (if not → "offline").

Everything stays local; nothing is sent to the internet.

## Installation

1. Zip this folder (all files in the root of the zip).
2. Busy Tag app → Plugins → **Install from zip**.
3. Enable **Teams Status (local)** and adjust the colors if you like.

The plugin starts automatically with the Busy Tag app, also after a Windows restart.

## Robustness

- 10 s timeout on every file call;
- the cache entry is looked up again every 5 minutes;
- watchdog: if there is no update for 2 minutes, polling is restarted (shown as `Watchdog:` in the log);
- immediate refresh on focus/visibility change.

## Limitations

- Windows only, and only the **new** Teams client (not Teams Classic).
- The cache format is undocumented and may change with a Teams update.
- Check whether your organization's policy allows this kind of integration.

## About

Teams Status (local) is a small Busy Tag plugin that mirrors your Microsoft Teams presence on your Busy Tag, read straight from the local cache of the new Teams client. No Microsoft Graph, no app registration, no admin consent, and nothing leaves your machine.

It was made with [Claude](https://claude.com/claude-code) (Anthropic's Claude Code) as a vibecoded side project, and it is fully open source: all of the plugin's code is MIT-licensed, so feel free to read it, fork it and improve it.

## License

MIT, see [LICENSE](LICENSE). Exception: `pluginlibrary.js` is Busy Tag's plugin library and is not covered by this license.

## Disclaimer

This is an unofficial personal side project. It is not affiliated with, endorsed by or supported by Microsoft or Busy Tag.

The plugin is provided "as is", without warranty of any kind (see the [MIT license](LICENSE)). **You use it entirely at your own risk.** The author accepts no responsibility or liability for any damage, data loss, security vulnerabilities (including CVEs in this code, in Busy Tag or in Microsoft Teams), policy violations or other consequences of using it.

It is your own responsibility to review the code before installing it, to keep your software up to date, and to check whether your organization's policies allow this kind of integration.
