# Security suite — rm2

- BASE_URL: `http://localhost:8090`
- static checks scanned: `this repo`
- finished: 2026-12-09T09:52:34.608Z
- **phase1**: 22/22 findings pass (0 fail, 0 error); 40/40 checks
- **phase2**: 0/7 findings pass (7 fail, 0 error); 0/8 checks
- **info**: 2/2 findings pass (0 fail, 0 error); 2/2 checks

## phase1

| Finding | Result | Checks passed | Not passing | Script |
|---|---|---|---|---|
| APP-5 | PASS | 1/1 |  | test-static.mjs |
| APP-6 | PASS | 1/1 |  | test-static.mjs |
| APP-7 | PASS | 1/1 |  | test-static.mjs |
| APP-8 | PASS | 2/2 |  | test-static.mjs |
| APP-10 | PASS | 2/2 |  | test-static.mjs |
| APP-11 | PASS | 1/1 |  | test-static.mjs |
| APP-12 | PASS | 1/1 |  | test-static.mjs |
| APP-13 | PASS | 1/1 |  | test-static.mjs |
| APP-14 | PASS | 4/4 |  | test-static.mjs |
| BOOT-4 | PASS | 2/2 |  | test-traversal.mjs |
| BOOT-8 | PASS | 3/3 |  | test-traversal.mjs |
| BOOT-9 | PASS | 2/2 |  | test-commands.mjs |
| BOOT-10 | PASS | 1/1 |  | test-traversal.mjs |
| D15 | PASS | 1/1 |  | test-static.mjs |
| KRN-3 | PASS | 2/2 |  | test-static.mjs |
| KRN-5 | PASS | 7/7 |  | test-acl.mjs |
| KRN-10 | PASS | 3/3 |  | test-commands.mjs |
| NET-4 | PASS | 1/1 |  | test-traversal.mjs |
| NET-5 | PASS | 1/1 |  | test-static.mjs |
| NET-12 | PASS | 1/1 |  | test-static.mjs |
| WIN-5 | PASS | 1/1 |  | test-static.mjs |
| WIN-10 | PASS | 1/1 |  | test-acl.mjs |

## phase2

| Finding | Result | Checks passed | Not passing | Script |
|---|---|---|---|---|
| APP-15 | FAIL | 0/1 | FAIL static-apps-no-top-parent | test-static.mjs |
| KRN-4 | FAIL | 0/1 | FAIL explicit-run-is-not-top-realm | test-sandbox-phase2.mjs |
| KRN-6 | FAIL | 0/2 | FAIL sandbox-app-iframe-opaque; FAIL static-no-same-origin-app-sandboxes | test-sandbox-phase2.mjs, test-static.mjs |
| KRN-12 | FAIL | 0/1 | FAIL deeplink-handoff-not-swallowable | test-commands.mjs |
| NET-7 | FAIL | 0/1 | FAIL other-app-cannot-open-keystore | test-sandbox-phase2.mjs |
| WIN-1 | FAIL | 0/1 | FAIL app-window-isolated | test-sandbox-phase2.mjs |
| WIN-9 | FAIL | 0/1 | FAIL app-cannot-kill-other-window | test-sandbox-phase2.mjs |

## info

| Finding | Result | Checks passed | Not passing | Script |
|---|---|---|---|---|
| APP-11 | PASS | 1/1 |  | test-static.mjs |
| KRN-10 | PASS | 1/1 |  | test-commands.mjs |

## Scripts

| Script | Exit | Seconds | Checks |
|---|---|---|---|
| test-acl.mjs | 0 | 7 | 8 |
| test-commands.mjs | 0 | 57 | 7 |
| test-sandbox-phase2.mjs | 0 | 7 | 5 |
| test-static.mjs | 0 | 0 | 23 |
| test-traversal.mjs | 0 | 29 | 7 |

## All checks

| Finding | Phase | Result | Check | Detail |
|---|---|---|---|---|
| APP-5 | phase1 | PASS | static-notebook-markdown-sanitised | 0 unsanitised marked → innerHTML: |
| APP-6 | phase1 | PASS | static-ai-dom-lens-page-frame-no-scripts | pageFrame sandbox values: ["allow-same-origin"] (tag: <iframe id="pageFrame" sandbox="allow-same-origin" style="flex:1;border:none;display:none;) |
| APP-7 | phase1 | PASS | static-mermaid-security-level | securityLevel values: ["strict"] |
| APP-8 | phase1 | PASS | static-innerhtml-totp-auth/main.html | 0 raw sinks in docs/public/mount/opt/apps/totp-auth/main.html |
| APP-8 | phase1 | PASS | static-totp-no-localstorage | no localStorage writes |
| APP-10 | phase1 | PASS | static-innerhtml-trainboard/main.html | 0 raw sinks in docs/public/mount/opt/apps/trainboard/main.html |
| APP-10 | phase1 | PASS | static-innerhtml-trainboard/board.html | 0 raw sinks in docs/public/mount/opt/apps/trainboard/board.html |
| APP-11 | phase1 | PASS | static-cdn-pinned-sri-viewer-apps | 0 CDN <script src> in 1F-owned apps without exact version+SRI: |
| APP-11 | info | PASS | static-cdn-pinned-sri-other-apps | 0 in other apps / pages: |
| APP-12 | phase1 | PASS | static-ts-ide-preview-no-same-origin | ts-ide preview sandbox values: ["allow-scripts"] |
| APP-13 | phase1 | PASS | static-dashboard-no-inline-handlers | 0 inline handlers with interpolation: |
| APP-14 | phase1 | PASS | static-innerhtml-dock/gnome.html | 0 raw sinks in docs/public/mount/opt/apps/dock/gnome.html |
| APP-14 | phase1 | PASS | static-innerhtml-dock/macos.html | 0 raw sinks in docs/public/mount/opt/apps/dock/macos.html |
| APP-14 | phase1 | PASS | static-innerhtml-audio-player/player.html | 0 raw sinks in docs/public/mount/opt/apps/audio-player/player.html |
| APP-14 | phase1 | PASS | static-innerhtml-fs-inspector/main.html | 0 raw sinks in docs/public/mount/opt/apps/fs-inspector/main.html |
| APP-15 | phase2 | FAIL | static-apps-no-top-parent | 14 app files reference top./parent.: audio-player/main.js(1), audio-player/player.html(1), bookmarks/main.js(1), distributed-compute/lib/worker-task-runtime.js(1), explorer-sifi/main.js(5), file-explorer/main.js(5), fs-inspector/main.html(3 |
| BOOT-4 | phase1 | PASS | registry-dest-traversal | initd.run changed=false; /etc/widgets/sec-boot4.js=false; outside=[]; fileFetches=[0,0,0]; prompts(accepted)=[] |
| BOOT-4 | phase1 | PASS | registry-wrong-sha256 | main.js written=false; ran=[]; fetched=1 |
| BOOT-8 | phase1 | PASS | files-extract-zip-slip | via menu:Extract here; outside=[]; inside=1; prompts=[] |
| BOOT-8 | phase1 | PASS | unzip-run-zip-slip | ran; outside=[]; inside=1 |
| BOOT-8 | phase1 | PASS | tar-run-path-slip | ran; outside=[]; inside=1 |
| BOOT-9 | phase1 | PASS | deeplink-app-dotdot | booted=true; sentinels=[] |
| BOOT-9 | phase1 | PASS | deeplink-uninstalled-app | booted=true; sentinels=[] |
| BOOT-10 | phase1 | PASS | uninstall-uses-validated-app-dir | ~/sec-b10 survived=true; pre-uninstall ran=[]; /opt/apps/sec-victim-pkg removed=true |
| D15 | phase1 | PASS | static-dead-exec-engine-removed | removed |
| KRN-3 | phase1 | PASS | static-no-interpolated-dsl | 0 interpolated DSL sites: |
| KRN-3 | phase1 | PASS | static-no-interpolated-dsl-etc-scripts | 0 interpolated DSL sites in /etc/settings + /etc/widgets scripts (not assigned in TODO 1A–1F): |
| KRN-4 | phase2 | FAIL | explicit-run-is-not-top-realm | vfs script reached the top realm=true |
| KRN-5 | phase1 | PASS | namespace-traversal-write-denied | allowed=[] |
| KRN-5 | phase1 | PASS | namespace-foreign-app-data-unreadable | allowed=[] |
| KRN-5 | phase1 | PASS | namespace-kernel-owned-not-writable | allowed=[] |
| KRN-5 | phase1 | PASS | namespace-tmp-per-app | shared allowed=[]; own dirs={"/tmp/sec-acl-app/x":"ALLOWED","/home/user1/.local/share/sec-acl-app/x":"ALLOWED"} |
| KRN-5 | phase1 | PASS | namespace-bad-id-no-write-scope | appDir=; allowed=[] |
| KRN-5 | phase1 | PASS | proxyfs-refuses-traversal-and-secret | {"write":"denied","read":"denied","onDisk":false} |
| KRN-5 | phase1 | PASS | appsdk-port-refuses-traversal-and-secret | {"write":"denied: [acl] write denied: pid=9 id=ui.snake-game path=/tmp/../etc/","read":"denied: [acl] read denied: pid=9 id=ui.snake-game path=/home/user1/.","kernel":"denied: [acl] write denied: pid=9 id=ui.snake-ga"}; /etc/sec-acl-sdk.txt |
| KRN-6 | phase2 | FAIL | sandbox-app-iframe-opaque | reachable: ["parentDocument","indexedDB","removeSandbox"] |
| KRN-6 | phase2 | FAIL | static-no-same-origin-app-sandboxes | 1 sandbox strings with allow-scripts+allow-same-origin: src/core/window-manager.ts:626 |
| KRN-10 | phase1 | PASS | app-cannot-replace-ui.notepad | owner before=005-ui.notepad; script ran; replaced=false; sentinels=[] |
| KRN-10 | phase1 | PASS | app-cannot-replace-ui.remote-machines | owner before=/(sw)/opt/apps/remote-machines/main.js; script ran; replaced=false; sentinels=[] |
| KRN-10 | phase1 | PASS | extension-claim-not-default | opened={"readme.txt":["ui.notepad"],"pic.svg":["ui.imageviewer"]}; sentinels=[] |
| KRN-10 | info | PASS | explorer-owned-by-files-app | {"owner":"/(sw)/opt/apps/file-explorer/main.js","fallback":false} |
| KRN-12 | phase2 | FAIL | deeplink-handoff-not-swallowable | newTabBooted=false; rogueAcks=1; newTabText="Opened in your other tab\n\nThis link was handed to the tab where the app is alrea" |
| NET-4 | phase1 | PASS | ssh-mirror-and-save-stay-inside | mount=/mnt/ssh/sec-evil-box; save=saved; outside=[]; inside=3 |
| NET-5 | phase1 | PASS | static-innerhtml-ui/app.js | 0 raw sinks in docs/public/mount/opt/apps/distributed-compute/ui/app.js |
| NET-7 | phase2 | FAIL | other-app-cannot-open-keystore | OPENED stores= |
| NET-12 | phase1 | PASS | static-webamp-pinned | no unpinned webamp URL |
| WIN-1 | phase2 | FAIL | app-window-isolated | reachable from an app window: ["topDocument","parentPlatform","topFs","indexedDB","localStorage","sibling"] |
| WIN-5 | phase1 | PASS | static-innerhtml-core/window-manager.ts | 0 raw sinks in src/core/window-manager.ts |
| WIN-9 | phase2 | FAIL | app-cannot-kill-other-window | other app's window still open after process.kill from an app=false |
| WIN-10 | phase1 | PASS | props-cannot-widen-acl | {"namespaceExposed":false,"proxyFsExposed":true,"write":"denied","onDisk":false} |
