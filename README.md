# 视频本地工具箱（M3U8 转 MP4 & 本地视频压缩）

一个可直接部署在 **GitHub Pages** 上的纯前端静态视频工具箱，支持两大功能，全程在浏览器本地处理，音视频数据不经过任何服务器：

1. **M3U8 下载**：输入支持跨域（CORS）的 `.m3u8` 播放列表链接，边下边封装为**标准非分片 MP4（faststart）**，兼容 iPhone 相册直接保存。
2. **视频压缩**：选择本地 `.mp4` / `.mov`（包括 iPhone 相册直拍视频），调用浏览器 **WebCodecs 硬件编解码器** 按目标大小或目标码率降码率压缩，同时无损直通原音轨。

## 核心特性

- **零后端、零外部 CDN 依赖**：内置 `mux-mp4.min.js`、`mp4box.all.min.js` 与 `mp4-muxer.mjs`（压缩模块按需懒加载），开箱即用。
- **iOS 深度适配**：
  - M3U8 封装采用滑动窗口流式处理 + 标准非分片 MP4 重打包，大幅降低峰值内存，支持 iPhone 相册「存储视频」直接保存。
  - 长视频支持「下载分片范围」分段保存，避免 iOS 单标签页内存上限。
  - 视频压缩支持流式 4MB 分片读取（兼容 `moov` 在文件末尾的 iPhone `.mov`）、自动保留竖屏旋转方向、无损拷贝 AAC 音轨。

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
- 第三方内置库许可见 `vendor/` 目录：`mux.js`（Apache-2.0）、`mp4box.js`（BSD-3-Clause）、`mp4-muxer`（MIT）。
