# Antigravity++ v1.0.0

## 发布内容

- Windows x64 NSIS 安装包与 ZIP 便携包
- 中转站、模型路由、思考等级、子智能体和生图/MCP 功能
- Electron sandbox、CSP、导航拦截、SSRF、路径边界和日志脱敏加固

## SmartScreen

未签名构建首次运行可能触发 Windows SmartScreen。请确认来源可信后选择“更多信息 → 仍要运行”。

## 校验

在发布目录执行：

```powershell
Get-FileHash .\AntigravityPlus-1.0.0-windows-x64-setup.exe -Algorithm SHA256
Get-FileHash .\AntigravityPlus-1.0.0-windows-x64.zip -Algorithm SHA256
```

并与 `SHA256SUMS.txt` 中对应的小写哈希比对。
