# Cable skins

Choose `classic` for Chiba, `mars-cable` for Mars College or `digibox` for a late-90s satellite guide: indigo bands, a cloudy sky, royal-blue listings and a yellow selection. Digibox is an ordinary package in [public/skins/digibox.json](../public/skins/digibox.json), so every build serves it; its embedded font is Archivo ([SIL Open Font License](../public/skins/digibox-font-OFL.txt)). The deployment sets `skin` and `uiScale`. For one screen, assign a separate Cable guide link, for example `/guide/?deployment=…&skin=mars-cable&uiScale=large`. Put the query before the Cuelight token fragment. Use Left for the time grid, Right for Now & next, Up/Down for channels and OK to watch. The info bar appears for four seconds after a channel change. Gallery mode keeps the programme credit on screen.

- `teleroll`: early-90s listings with a live window and rotating promo cards. Jersey 15 ([SIL Open Font License](../public/skins/teleroll-font-OFL.txt)).
- `public-access`: typewritten listings on photocopied paper strips, with a hand-drawn selection.
- `teletext` (Cabletext): eight channels per page, drawn one line at a time.
- `vhs` (Mars Cable VHS): a taped sunset, bevelled type and a crawl of upcoming programmes. Saira ([SIL Open Font License](../public/skins/vhs-font-OFL.txt)) and VT323 ([SIL Open Font License](../src/guide/skins/vhs/vt323-OFL.txt)).
- `desert-radio`: a Horizon package you can adapt for your own station.

## Switch skins and scroll the lineup

Pick a thumbnail in the deployment settings. While the guide is open, use **Skin** on the phone's App tab or press **Info** (keyboard: **I**) to cycle. These changes and the phone's **Auto-scroll** and **Info bar** settings apply only to this screen and deployment. Choose **Use guide defaults** to clear them.

Set `banner` to `on-tune`, `on-every-item` or `off` and `bannerSeconds` to 1–30 seconds in the deployment or screen settings. A guide link can override the deployment, for example `&banner=on-every-item&bannerSeconds=3`. Saved phone choices take precedence.

Auto-scroll starts at 15 rows per minute, with a five-second hold at the top and three at the bottom. The list then cuts back to the first row. Input pauses it for 12 seconds. Reduced motion disables it. Set the speed and both holds in deployment settings or override them on a guide URL: `&autoScroll=true&rowsPerMinute=12&topHoldSeconds=4&bottomHoldSeconds=2`. Saved phone choices take precedence over this link.

## Install a skin

Copy [desert-radio.json](../public/skins/desert-radio.json) and give the copy a new ID. From the Cable checkout:

```sh
node skins/install.ts /path/to/my-station.json
```

The installer writes `public/skins/<id>.json` for Vite and future builds, and `dist/skins/<id>.json` if Cable is already built. On a static deployment, ship that JSON file in `/skins/`. Use the ID in Cable or add `&skin=<id>` to preview it. Reload the guide after replacing a package with the same ID.

Each skin is one UTF-8 JSON document up to 2 MiB. Version 1 supports:

- `id`: lowercase letter followed by up to 47 lowercase letters, digits or hyphens. Built-in IDs are reserved. `name`: 1–48 characters.
- `layout`: `classic`, `horizon`, `digibox`, `teleroll`, `pasteup` (Public Access), `teletext` or `vhs`. All support the time grid and Now & next.
- `tokens`: the seven `#RRGGBB` colors in the example. Keep `ink`, `muted` and `accent` at least 4.5:1 against both `bg` and `panel`, and `onFocus` at least 4.5:1 against `focus`.
- `readability`: `rows` is an integer ceiling from 3 to 6; `minTextVh` sets the normal-size text floor to 2–3.2 percent of the short viewport edge. Use 2.5 or more for TV viewing.
- Optional `assets`: `logo` and `art` accept embedded PNG or WebP images, e.g. `data:image/png;base64,` followed by the Base64 file. `font` accepts `data:font/woff2;base64,` followed by a WOFF2 font. Use a wide logo and keep the outer quarters of a Horizon panorama quiet for the name and clock. Digibox shows `art` behind the listings and sets the time headings in the `bg` color across its upper fifth, so keep that band pale. It sets a variable font's width and weight axes directly.

Only the guide's own layout code runs. Packages cannot supply scripts, markup, paths, remote URLs, selectors or stylesheets. The guide validates the same schema as the installer and sets only scoped colors and type metrics. It falls back to Classic for a missing or invalid package.

## Auto size

The guide uses the actual CSS viewport, not a fixed-resolution canvas. It scales from a 720-high baseline, so 1080 and 2160 CSS pixels get 1.5× and 3× the physical CSS type sizes. The screen's reported output height helps select a preset; if unavailable, Cable estimates it from reported or local viewport height × device pixel ratio. It never multiplies the type by DPR a second time.

Auto chooses **extra-large** below 600 CSS pixels on the short edge or 640 output lines; **large** up to 720 output lines, on Android and native nodes, or for TV browsers such as Fire TV; **normal** otherwise. Large type gets fewer rows and narrower screens get fewer time columns. The clock and preview stay in place while the channel list scrolls. Estimates update on resize, DPR change or a Cuelight screen-context update. No display report measures viewing distance.

Manual presets bypass the estimate: **compact** 90%, **normal** 100%, **large** 115%, **extra-large** 130%. A URL override wins over a Cuelight screen preset, then the deployment setting. A Cuelight screen on Auto inherits the deployment; `&uiScale=auto` explicitly requests automatic sizing.
