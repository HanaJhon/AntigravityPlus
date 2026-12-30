# Antigravity++

<div align="center">
  <img src="assets/logo.svg" alt="Antigravity++" width="420" />
  <p>本地优先的 Antigravity API 中转与模型路由桌面工具</p>
</div>

## 功能亮点

- Gemini、OpenAI 兼容与 Claude 中转站管理
- 模型列表、情景方案与真实配置对齐
- 官方思考等级与子智能体独立路由
- 生图配置、参考图编辑与内置 MCP 生图工具
- 本地数据存储、日志脱敏、SSRF 与文件路径安全防护

## 安装与使用

下载 Windows x64 安装包并运行 `AntigravityPlus-1.0.0-windows-x64-setup.exe`。首次启动后添加中转站、拉取模型并创建方案。

## 源码构建

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run dist:win
```

## 隐私与安全

API Key 仅保存在本机应用数据目录；界面快照、日志和错误信息会脱敏。图片下载限制公网地址、严格校验图片魔数，MCP 文件读写限制在图片保存目录内。应用启用 Electron sandbox、CSP 和导航拦截。

## 许可证

本项目采用 MIT License，详见 [LICENSE](LICENSE)。
