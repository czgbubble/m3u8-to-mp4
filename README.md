# M3U8 转 MP4（纯静态网页版）

一个可直接部署在 **GitHub Pages** 上的纯前端静态工具：输入支持跨域（CORS）的 `.m3u8` 播放列表链接，在浏览器本地并发下载分片，并通过 [`mux.js`](https://github.com/videojs/mux.js) 无损重封装导出为 `.mp4` 文件。

## 特性

- **零后端、零外部 CDN 依赖**：已内置 `mux-mp4.min.js`（v6.3.0，仅 72 KB），开箱即用，音视频数据全程仅在本地浏览器内存中处理。
- **Master / Media 播放列表自动识别**：遇到多清晰度主播放列表（`#EXT-X-STREAM-INF`）时，自动列出分辨率、帧率与码率供选择。
- **双封装路径**：
  - 标准 MPEG-TS（`.ts`，H.264 + AAC）：通过 `mux.js` 无损重封装为 fMP4（不重新编码、不损画质）。
  - fMP4（`#EXT-X-MAP` + `.m4s`）：自动识别并直接无损合并为 `.mp4`。
- **稳健的并发下载**：支持 2 / 4 / 6 / 8 并发、自动失败重试、实时速率与预计剩余时间、随时取消。
- **内嵌视频预览**：封装完成后支持直接在页面内预览播放并保存为 `.mp4`。

## 适用前提与限制

1. **允许跨域（CORS）**：目标 `.m3u8` 与分片服务器需返回允许跨域的响应头（例如 `Access-Control-Allow-Origin: *`），否则浏览器会拦截请求。
2. **仅限未加密的标准 HLS 流**：不支持加密流（`#EXT-X-KEY`）或受 DRM 保护的内容。
3. **编解码兼容**：`mux.js` 适用于 H.264 视频 + AAC 音频的 `.ts` 流（不支持 H.265/HEVC 重封装；若遇不支持的编码，可先导出原始合并 `.ts` 文件）。
4. **内存限制**：分片与封装结果保存在浏览器内存中，建议用于几百 MB 以内的视频。

## 部署到 GitHub Pages

本项目为纯静态文件，无需构建步骤：

1. 进入仓库 **Settings → Pages**。
2. 在 **Build and deployment → Source** 中选择 **Deploy from a branch**。
3. 选择 `main` 分支及 `/ (root)` 目录并点击 **Save**。
4. 等待约 1 分钟后即可通过 `https://<你的用户名>.github.io/m3u8-to-mp4/` 访问。

## 本地运行与测试

```bash
# 本地启动静态预览（任选其一）
npx serve .
# 或
python3 -m http.server 8080

# 运行单元测试（Node.js 20+）
node --test tests/hls-parser.test.mjs
```

## 开源许可

- 项目代码采用 MIT 协议。
- 内置的 `vendor/mux-mp4.min.js` 来自 [videojs/mux.js](https://github.com/videojs/mux.js)（Apache-2.0 License，详见 `vendor/mux-LICENSE.txt`）。
