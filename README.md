# Presentation Player

An app for running presentations at events, on Windows and Linux. It plays Google Slides decks (with their animations, transitions and video), PowerPoint files and PDFs, and gives you two outputs: the slides, and a presenter view with the current slide, next slide and speaker notes.

Both outputs go out over NDI, and can also be shown full screen on a display or in a window. You can run it from the app, the keyboard, a clicker, a phone on the same network, or [over HTTP](docs/http-api.md) from something like Companion.

![The app with a deck open, showing both outputs and the strip of slides](docs/images/app.png)

**Download: [Windows installer](https://github.com/internal-events-support/presentation-player/releases/latest/download/PresentationPlayer-Setup.exe) · [Linux AppImage](https://github.com/internal-events-support/presentation-player/releases/latest/download/PresentationPlayer-x86_64.AppImage) · [Linux .deb](https://github.com/internal-events-support/presentation-player/releases/latest)**

## Installing

You need:

- 64-bit Windows 10 or 11, or 64-bit Linux
- on Windows, the NDI 6 runtime, which comes with [NDI Tools](https://ndi.video/tools/). The Linux packages carry NDI themselves
- PowerPoint (Windows) or [LibreOffice](https://www.libreoffice.org/), but only for PowerPoint files

On Windows, run the installer. It doesn't need an administrator. Windows SmartScreen may warn you because the installer isn't code-signed.

On Linux, use the AppImage, which updates itself, or install the .deb. The AppImage needs FUSE: on Ubuntu 24.04 and later that's `sudo apt install libfuse2t64`. Without it, the .deb works as it is.

### From version 2

Version 3 is a new app underneath, the same on Windows and Linux, so version 2 can't update to it by itself. Install version 3, then remove version 2 in Settings → Apps. Your settings, recent presentations and master decks are kept. Sign in to Google again in Settings → Google account, as version 3 keeps its sign-in in a profile of its own. ASIO is gone: pick the interface's own device in Settings → Audio instead.

To remove the app use Settings → Apps in Windows, or your package manager on Linux. Your settings and Google sign-in are left on the computer.

### Updates

The app looks for updates when it starts and every six hours, but not while it's showing a presentation. It downloads them in the background and installs them when you close it. To install one sooner, press Update in the top bar, and the app closes and reopens in a few seconds. On Linux only the AppImage updates itself; a .deb is updated by installing the new one.

It never updates or restarts by itself while it's running, or as it starts, so if you have to reopen it during a show you get the same version. You can turn automatic updates off in Settings → Updates.

## Using it

Paste a Google Slides link (the normal `docs.google.com/presentation/d/.../edit` one) and press Open. For a PowerPoint or PDF, press Browse or drop the file on the window.

Next works like a clicker. It plays the slide's next animation, and moves on when there are none left. To jump to a slide, click it in the strip or type its number and press Enter. Skipped and hidden slides are dimmed in the strip and aren't shown, but they keep their numbers.

If someone edits the deck while it's open, you'll get a message within about 30 seconds and an amber dot on the Refresh button. Nothing changes on the outputs until you press Refresh, and you stay on the same slide.

Close (Ctrl+W) puts a holding screen on both outputs. If you didn't mean to, press Reopen on the message that pops up.

### Presenter view

![Presenter view, with the current and next slides on the left and the notes on the right](docs/images/presenter-view.png)

You can set the size of the notes, or turn on Auto-fit to make each slide's notes as big as will fit. Long notes can be scrolled. Bold and italics are kept. Settings → Presenter view has an option to make the next slide half the width.

### Displays

Use the menu at the top right of each monitor in the app to put that output full screen on a display, or in a window that other software can capture. Picking the display the other output is on swaps them. Your choice is remembered, and if a display is unplugged its output comes back when you plug it in again. The computer won't go to sleep while an output is open.

To leave full screen, press Esc, double-click it or pick No display. Clickers and the shortcuts below work in the output windows too.

### Video and audio

If the slide has a video or audio clip, its Play and back to start buttons are on the slide monitor. Audio that's set to play on click in Google Slides only starts from here. A level meter shows when the slide is making sound.

Check the (i) next to the deck's name before a show. It lists all the video and audio in the deck, how each one starts, whether it's muted and whether it can play. The (i) goes red if something can't.

In Google Slides the usual reason is that a video or audio file in Drive has to be shared separately from the deck. Those show as "No access", and clicking one opens Google's request page for the account you're signed in with. Pick Viewer and press Request access. The list also flags YouTube videos that are private, removed or can't be embedded.

### PowerPoint and PDF

PowerPoint files (.pptx, .ppsx, .pptm, .ppsm) keep their notes and hidden slides. Video and audio play as they're set up in the file, including trimming, volume and looping. MP4 (H.264), WebM, MP3, M4A, WAV and YouTube all work. WMV doesn't, and the (i) list flags it.

The slides themselves are still pictures, so animations and transitions don't play. They're made by PowerPoint if you have it, and by LibreOffice if you don't. LibreOffice can get things slightly wrong, mostly fonts, so look through the deck first.

PDFs have no notes.

### Keyboard shortcuts

| Keys | Does |
|---|---|
| → or Space or PgDn | Next |
| ← or PgUp | Previous |
| Home / End | First / last slide |
| A number, then Enter | Go to that slide |
| P | Play or pause the video or audio |
| Shift+P | Video or audio back to the start |
| + / − | Bigger / smaller notes |
| A | Auto-fit notes on or off |
| ↑ / ↓ | Scroll the notes |
| R | Refresh |
| Ctrl+W | Close the presentation |
| Ctrl+O | Open a presentation |
| Ctrl+, | Settings |
| ? | List the shortcuts |

### Phones and tablets

<img src="docs/images/phone.png" width="260" alt="The controls on a phone">

Open one of the addresses in Settings → Remote control in a browser on the same network. Settings and the Google sign-in can only be changed on the PC, and PowerPoint and PDF files can only be opened from a phone if they've been opened on the PC before.

There's no password. If you don't trust the network, turn off "Allow other devices" in the same place.

### Co-presenters

Someone who isn't in the room, such as a speaker joining on Zoom, can move the slides on from [a page in their browser](https://internal-events-support.github.io/presentation-player/clicker/). It only has Next and Previous, and shows which slide is up.

1. Press Co-presenter in the top bar and send them the link, in the Zoom chat for example.
2. They open it and send back the code it shows.
3. Paste that into the app and press Connect.

The top bar then says Co-presenter connected, and you can disconnect them from there. The page works with the arrow keys and most USB clickers while it's in front.

Their browser connects straight to the app. Only Google's STUN service is used, to find each side's public address, and it never sees a click. Some strict networks block direct connections, so try it on the venue's network before the show. If the connection drops, send them a new link.

## Master decks

A master deck plays several presentations as one, and can mix Google Slides, PowerPoint and PDF.

![Editing a master deck with three presentations in it](docs/images/master-deck.png)

Press + next to Master decks, and add the links or files in order. You can skip slides at the start and end of each one, to leave out a title or Q&A slide for example. These are counted from each end, so it still works if slides are added in the middle. Hidden slides don't count.

Google decks in a master deck have to be public or shared with the account you're signed in with. Only the links and file locations are saved, so you get the latest slides each time you open it. The app tells you if one of the decks is edited, and Refresh pulls it in without losing your place. The next presentation is loaded in advance, so going from one to another is a straight cut.

## Private decks

Decks shared as "Anyone with the link" open without signing in. For others, go to Settings → Google account and sign in with an account that can open them. You can be signed in to one account at a time.

If a deck won't open, the app tells you whether you need to sign in or ask the owner to share it, and has the same Request access page as for clips.

Google ends the session every so often, sooner for some organisations. When that happens a Sign in again button appears in the top bar. Public decks still work in the meantime.

Your session is kept in the app's built-in browser, encrypted for your user account by Windows, or by the desktop's keyring on Linux. The app doesn't store a password or token itself.

## Audio

Sound from the slides plays on the devices you pick in Settings → Audio, which starts as the system default. There's an output, normally the interface feeding your mixer, and an optional monitor such as headphones. Each has its own volume. Audio isn't sent over NDI.

The app keeps about 60 ms of sound queued for each device, which is enough not to run dry. Any device the system has can be used, including multichannel interfaces, which play the slides' sound on their first two outputs.

## Settings

Changes to the NDI names, resolution, frame rate and remote control need a restart. The app offers to do it when you save, and if you'd rather wait there's a button in the top bar. Everything else applies straight away.

If your network has an NDI discovery server, enter it under Discovery server, e.g. `192.168.1.10` or `ndi-ds.local:5959`. Separate several with commas. It's only used by this app, and everything else in NDI Access Manager still applies.

Settings are saved in `%APPDATA%\PresentationPlayer\settings.json` on Windows and `~/.config/PresentationPlayer/settings.json` on Linux. To run a second copy with its own NDI names, port and Google sign-in, give it another settings file:

```bash
"Presentation Player.exe" --settings "C:\path\to\second-settings.json"
```

```bash
presentation-player --settings ~/second-settings.json
```

## Development

Building from source, how it works and cutting a release are in [docs/development.md](docs/development.md).
