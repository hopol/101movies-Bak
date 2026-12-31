[English](README.md) | 简体中文 | [宣传片与封面素材](MEDIA_KIT.md)

# 101Movies

极简影视网站，支持电影、剧集和动漫在线观看，原生 TypeScript 和 CSS 编写，无 UI 框架。

![101Movies Preview](docs/preview-zh.png)

## 播放器功能

<p>
  <img src="docs/ui-player-controls-zh.svg" width="100%" alt="101Movies 播放器控制栏" />
</p>

* **进度条预览**：电脑端悬停或拖动进度条预览画面
* **跳过片头片尾**：电脑端剧集按季记录片头片尾，进度条高亮显示并自动跳过
* **5.1 / 7.1 环绕声**：电脑端多声道环绕声上混
* **AI 画质增强**：电脑端实时 2× 超分、去色带，支持自动 HDR（部分 Android 设备支持自动 HDR）
* **弹幕**

## 多季、多源与跨设备同步

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/ui-episodes-zh.svg" width="100%" alt="多季整合与多源切换界面" />
      <p><strong>多季整合与多源切换</strong></p>
      <ul>
        <li>多季剧集和番剧整合在同一页面</li>
        <li>支持下一集、自动连播和续播</li>
        <li>自动换源重试，支持手动搜索切换线路</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <img src="docs/ui-sync-zh.svg" width="100%" alt="免账号 4 位码跨设备同步界面" />
      <p><strong>免账号跨设备同步</strong></p>
      <ul>
        <li>4 位临时配对码连接手机、电脑和电视</li>
        <li>同步观看历史、进度和收藏列表</li>
        <li>首次配对自动合并双方记录</li>
      </ul>
    </td>
  </tr>
</table>

## 一起看

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/ui-watch-party-room-zh.svg" width="100%" alt="一起看底部按钮与房间弹窗" />
      <p><strong>房间与同步</strong></p>
      <ul>
        <li>电脑端底部栏「热门」旁即可打开</li>
        <li>通过 6 位房间号或链接邀请好友</li>
        <li>实时同步播放、暂停、进度和选集</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <img src="docs/ui-watch-party-player-zh.svg" width="100%" alt="一起看播放器实时互动表情" />
      <p><strong>表情互动与房主交接</strong></p>
      <ul>
        <li>在播放器底部发送实时漂浮表情</li>
        <li>房主离开时自动移交房主</li>
        <li>无需账号，无需屏幕共享</li>
      </ul>
    </td>
  </tr>
</table>

## Android TV 电视端

<p>
  <img src="docs/ui-android-tv-zh.png" width="100%" alt="101Movies Android TV 电视端界面" />
</p>

* **超轻量体积**：约 58 KB，支持 Android TV、Google TV 和各类电视盒子
* **遥控器友好**：完整支持电视遥控器操作
* **免重装更新**：网页更新后自动生效
* **下载安装**：在 [Releases](https://github.com/dexterchock/101movies/releases/latest) 下载 [101movies-tv.apk](https://github.com/dexterchock/101movies/releases/latest/download/101movies-tv.apk) 或从 [android-tv/](android-tv/) 自行编译

## 核心亮点

* **广告过滤**：自动跳过视频插播广告
* **纯净无打扰**：无弹窗、无账号、无追踪
* **极简界面**：内置 TMDB 热门、榜单、搜索和中英双语切换
* **全平台适配**：手机、平板、电脑、Android TV（[APK](https://github.com/dexterchock/101movies/releases/latest)）和老旧智能电视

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

## 初衷

我并不排斥付费订阅。早在 Spotify 刚起步时我就是第一批订阅用户，后来 ChatGPT 推出付费版我也第一时间订了，因为它们确实物有所值。

但影视流媒体完全相反。每部电影和剧集都被拆到不同的会员平台里，花了钱却得不到对等的体验。这就是我做这个项目的原因。

## 免责声明

本仓库仅包含前端界面、元数据工具和播放器辅助代码，不托管也不内置任何视频文件或第三方播放源。

## 宣传片与封面素材

面向 UP 主、创作者、自媒体与 AI 推荐工具：我们准备了官方 4K / 1080p 宣传片与 16:9 封面素材，可免费转载、剪辑或配音使用（注明项目链接即可），详见 [MEDIA_KIT.md](MEDIA_KIT.md) 或前往 [media-kit Release](https://github.com/dexterchock/101movies/releases/tag/media-kit) 直接下载。

## 联系

有问题或建议欢迎发邮件至 [email@101movies.cc](mailto:email@101movies.cc)。

## 支持项目

101Movies 是一个免费、个人独立维护的项目。如果这个项目对你有帮助，欢迎自愿打赏以分担域名和 Cloudflare 服务器费用：

| 币种 | 网络 | 地址 |
| --- | --- | --- |
| **USDT** | TRC-20 (Tron) | `TGG6LrkjxzW59abKdNn5vvxRJ1o6njz2J2` |
| **ETH / BNB / USDT / USDC** | ERC-20, BEP-20, Arbitrum, Base, Polygon | `0xAbDc326f5181C6E2F0c9aF8606C7c3233F7e7b83` |
| **BTC** | Bitcoin | `bc1qwfawnunt8tx09ayg9z2z7xqhnf2g49f6egfa29` |

## 开源协议

[AGPL-3.0](LICENSE)
