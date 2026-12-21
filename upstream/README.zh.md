[English](README.md) | 简体中文

# 101Movies

极简风格的电影、剧集与动漫浏览及 HLS 播放器，使用原生 TypeScript 和 CSS 编写，无任何 UI 框架。

![101Movies Preview](docs/preview.png)

## 播放器功能

![101Movies 播放器控制栏](docs/ui-player-controls.svg)

* **进度条预览** *(桌面端)*：悬停或拖动进度条直接预览画面缩略帧
* **5.1 / 7.1 环绕声** *(桌面端，6 声道及以上)*：原生 Web Audio 上混，支持全屏生效与多声道直通
* **AI 画质增强** *(桌面端，WebGPU / WebGL2)*：实时 2× Anime4K 超分（自动切换动漫/真人模型）、去色带，HDR 显示器自动开启 SDR 转 HDR
* **轻量弹幕** *(桌面端，中文界面)*：2D Canvas 渲染在画面上方区域，不挡字幕

## 多季、多源与跨设备同步

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/ui-episodes.svg" width="100%" alt="多季整合与多源切换界面" />
      <p><strong>单页多季整合与多源切换</strong></p>
      <ul>
        <li>多季剧集与番剧整合在同一页面</li>
        <li>支持下一集、自动连播与精确续播</li>
        <li>支持自动容灾、重试与手动搜索切换匹配</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <img src="docs/ui-sync.svg" width="100%" alt="免账号 4 位码跨设备同步界面" />
      <p><strong>免账号跨设备同步</strong></p>
      <ul>
        <li>使用 4 位临时配对码连接手机、电脑与电视</li>
        <li>同步观看历史（含精确进度）与收藏列表</li>
        <li>首次配对自动合并双方记录</li>
      </ul>
    </td>
  </tr>
</table>

## Android TV 电视端

<p>
  <img src="docs/ui-android-tv.png" width="100%" alt="101Movies Android TV 电视端界面" />
</p>

* **超轻量封装** *(仅 ~34 KB，零 Google Play 服务依赖)*：适配 Android TV、Google TV 与各类安卓电视盒子（Android 5.0+）
* **大屏布局与遥控器适配**：专为电视大屏优化，支持方向键导航、返回焦点恢复、媒体按键与频道上下翻页
* **网页更新免重装**：网页端更新自动生效；可在 [Releases](https://github.com/dexterchock/101movies/releases/latest) 直接下载 [101movies-tv.apk](https://github.com/dexterchock/101movies/releases/latest/download/101movies-tv.apk) 或使用 [android-tv/](android-tv/) 自行编译

## 核心亮点

* **插播广告过滤**：内置闭源 `.m3u8` 过滤与浏览器端 TS PTS 跳转去广告
* **无广告、免账号、零追踪**：无任何广告弹窗，无需注册，不追踪用户行为
* **极简 OLED 纯黑界面**：纯黑 `#000000` 设计，集成 TMDB 趋势、榜单、搜索与中英双语
* **全平台兼容**：适配手机、平板、电脑、PWA、Android TV（[APK](https://github.com/dexterchock/101movies/releases/latest)）及 Samsung Tizen 4.0 / Chromium 56 智能电视

![101Movies Social Preview](public/og-image.png)

## 本地运行

需要 Node.js 22+ 和免费的 [TMDB API 密钥](https://www.themoviedb.org/settings/api)。

```bash
npm install
```

创建 `.env`：

```env
TMDB_API_KEY=your_tmdb_api_key
VOD_SITES_JSON='[{"id":"example","name":"Server 1","api":"https://example.com/api.php/provide/vod","enabled":true,"tier":3}]'

# 可选配置
# VOD_PROXY_SECRET=your_random_secret
# DANMU_API_URL=https://your-danmu.example.com/token
```

```bash
npm run dev
```

## 免责声明

本仓库仅包含前端界面、元数据工具及播放器辅助代码，不托管也不内置任何视频文件或第三方播放源。

## 联系

如有问题、建议或其他事宜，可发邮件至 [email@101movies.cc](mailto:email@101movies.cc)。

## 开源协议

[AGPL-3.0](LICENSE)
