# Development

You need [Node.js](https://nodejs.org/) 22 or later. To build and run:

```bash
npm ci
npm start
```

`npm run typecheck` checks the TypeScript and `npm test` runs the tests. On Linux, `npm start` may need `-- --no-sandbox` after it, as Electron's sandbox helper isn't set up in a checkout.

The app runs the same on Windows and Linux. What has to differ between the two is in [@neriftafu/app-core](https://github.com/internal-events-support/neriftafu-app-core)'s platform layer, which every neriftafu app shares, along with the design system's stylesheets (copied into `static/css/` by the build), the updater, the packaging and the NDI addon.

## NDI

NDI goes out through the core's addon, which `npm run build:native` builds into `build/Release/`. It needs the NDI 6 SDK's headers:

- on Windows, install the [NDI SDK](https://ndi.video/for-developers/ndi-sdk/) or set `NDI_SDK_DIR` to its folder
- on Linux, `bash node_modules/@neriftafu/app-core/native/ndi/fetch-sdk-linux.sh . /tmp/ndi-sdk` fetches it, puts `libndi.so` in `ndi-runtime/` and the headers in `/tmp/ndi-sdk`; then set `NDI_SDK_DIR=/tmp/ndi-sdk`

Without the addon the app still runs, and says NDI isn't available.

## How it works

### Slides output

Google's embedded Slides player runs in a hidden window that renders offscreen, and each frame it paints goes out over NDI, so animations and video look the same as they do in Slides. The output windows on this computer's displays draw the same frames with WebGL.

A script in the player's frames (`src/preload/tracker.js`) reports where the player is, drives it with its own keys, and routes each video's sound to the app, which plays it on the devices picked in Settings → Audio, from a hidden window (`static/audio.html`).

### Opening a deck

The list of slides, the speaker notes and which slides are skipped come from the page of Google's player, so a deck opens in about a second.

The slide pictures follow: the ones around the current slide first, then those in view in the strip, then the rest. They're drawn in a second hidden window from the vector drawings in the player's page. Full resolution pictures come from Google's PDF export, which can take Google a minute for a few hundred slides. A slide that can't be drawn uses Google's own preview of it.

The drawn pictures of the last dozen decks are kept in `%LOCALAPPDATA%\PresentationPlayer\Pictures` (`~/.local/share/PresentationPlayer/Pictures` on Linux), so a deck that hasn't changed shows them straight away. They're only used once Google has let the deck be opened, and signing out of Google in the app deletes them.

### Noticing edits

Google gives every deck a revision number that goes up with each edit. While a deck is open the app reads it every 30 seconds, and compares it with the one from when the deck was opened or refreshed.

### PowerPoint and PDF

These play in a page of the app's own (`static/local.html`) that behaves like Google's player. pdf.js draws the PDF pages. PowerPoint files are converted by PowerPoint where it's installed, otherwise by LibreOffice, and kept in the local folder's `Converted`.

### Co-presenter clicker

The clicker page is `clicker/index.html`. The Clicker page workflow publishes it to GitHub Pages with a copy of `static/ui/peer-link.js` next to it, whenever either changes on `main`. The app's copy of that file has to match the published one, because both ends read and write the same codes.

The connection is a WebRTC data channel, set up without a signalling server. The app makes an offer, waits for its addresses, and packs what's needed into the link after the `#`. The page answers the same way with its reply code. The page can send only `next` and `previous`, and the app sends back the slide number.

## Where things are

| File | What's in it |
|---|---|
| `src/main/main.ts` | Starting up, the window, and closing down |
| `src/main/api.ts` | The web server: the interface and the HTTP API |
| `src/main/controller.ts` | What's open, where it is, and the two outputs' frames |
| `src/main/loader.ts` | Opening Google decks, and their pictures |
| `src/main/local.ts`, `pptx.ts`, `pdf.ts`, `converter.ts` | PowerPoint and PDF files |
| `src/main/player.ts`, `live.ts` | The live player, and switching between the decks of a master deck |
| `src/main/frames.ts` | Drawing the holding screens, slides and the presenter view |
| `src/main/google.ts` | The Google sign-in |
| `src/main/displays.ts` | The outputs on this computer's displays |
| `src/main/audio.ts` | The slides' sound |
| `src/preload/` | What each window can reach of the app |
| `static/ui/` | The interface, also the web remote |

## Cutting a release

```bash
npm version <patch|minor|major|x.y.z>
git push --follow-tags
```

The Release workflow builds a tag like `v3.1.0` and adds these to its release a few minutes later:

- `PresentationPlayer-Setup.exe`, the installer, and its `.blockmap`
- `latest.yml`, where installed copies on Windows look for updates
- `PresentationPlayer-x86_64.AppImage`, the `.deb`, and `latest-linux.yml` for the AppImage

A release goes to every installed copy as soon as the `latest` files are there. Pre-releases (`v3.1.0-beta.1`) aren't offered as updates. Running the workflow by hand without a tag makes a trial build, which is kept on the run.

To try an update without releasing, run `npm run dist`, serve `release/` over HTTP, and start an older installed copy with the environment variable `PRESENTATIONPLAYER_UPDATES` set to its address.
