English | [简体中文](README.zh.md)

# 101Movies

Minimalist movie, TV, and anime browser with an HLS player built in Vanilla TypeScript and CSS. Zero UI frameworks.

![101Movies Preview](docs/preview.png)

## Player Features

![101Movies Player Controls](docs/ui-player-controls.svg)

* **Seek Preview** *(Desktop)*: Hover or scrub thumbnails directly above the progress bar
* **5.1 / 7.1 Surround** *(Desktop, 6+ channels)*: Native Web Audio upmixer with fullscreen support and automatic multichannel passthrough
* **AI Enhance** *(Desktop, WebGPU / WebGL2)*: Real time 2× Anime4K upscaling with automatic anime and live action weights, debanding, and automatic SDR to HDR on HDR displays
* **Danmaku** *(Desktop, Chinese UI)*: Lightweight 2D Canvas overlay in the upper area

## Seasons, Sources & Sync

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/ui-episodes.svg" width="100%" alt="Multi Season Integration and Source Switching" />
      <p><strong>Multi Season &amp; Sources in One Page</strong></p>
      <ul>
        <li>Merges multi season shows into one unified page</li>
        <li>Next Episode control, Auto Next, and exact resume</li>
        <li>Auto failover, retry, and Switch Match search</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <img src="docs/ui-sync.svg" width="100%" alt="No Account 4 Digit Device Sync" />
      <p><strong>Cross Device Sync (No Account)</strong></p>
      <ul>
        <li>Pair phone, PC, and TV with a 4 digit code</li>
        <li>Syncs History (with timestamps) and Saved list</li>
        <li>Merges lists automatically on first pair</li>
      </ul>
    </td>
  </tr>
</table>

## Android TV App

<p>
  <img src="docs/ui-android-tv.png" width="100%" alt="101Movies Android TV App" />
</p>

* **Lightweight Wrapper** *(~34 KB, zero Google Play Services)*: Runs on Android TV, Google TV, and generic AOSP TV boxes (`minSdk 21`)
* **TV Layout & Remote**: Built for big screen TVs with D-pad navigation, Back focus restore, media keys, and Channel Up/Down pagination
* **No Rebuild Needed**: Web updates on `101movies.cc` appear automatically; download [101movies-tv.apk](https://github.com/dexterchock/101movies/releases/latest/download/101movies-tv.apk) from [Releases](https://github.com/dexterchock/101movies/releases/latest) or build from [android-tv/](android-tv/)

## Highlights

* **Spliced Ad Filtering**: Private `.m3u8` filter plus client side MPEG TS PTS ad skipping
* **No Ads, No Accounts, No Tracking**: Zero popups, zero sign ups, zero analytics tracking
* **Minimal OLED UI**: Pure `#000000` layout with TMDB trending, rankings, search, and EN / 简体中文 switcher
* **Every Screen**: Runs on phones, tablets, desktops, PWAs, Android TV ([APK](https://github.com/dexterchock/101movies/releases/latest)), and Samsung Tizen 4.0 / Chromium 56 TVs

![101Movies Social Preview](public/og-image.png)

## Run locally

Requires Node.js 22+ and a free [TMDB API key](https://www.themoviedb.org/settings/api).

```bash
npm install
```

Add `.env`:

```env
TMDB_API_KEY=your_tmdb_api_key
VOD_SITES_JSON='[{"id":"example","name":"Server 1","api":"https://example.com/api.php/provide/vod","enabled":true,"tier":3}]'

# Optional
# VOD_PROXY_SECRET=your_random_secret
# DANMU_API_URL=https://your-danmu.example.com/token
```

```bash
npm run dev
```

## Disclaimer

This repository contains only the frontend UI, metadata helpers, and player utilities. It does not host or bundle any video files or third party streaming sources.

## Contact

For questions, feedback, or general inquiries, reach out at [email@101movies.cc](mailto:email@101movies.cc).

## License

[AGPL-3.0](LICENSE)
