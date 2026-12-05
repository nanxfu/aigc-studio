# Colab 登录、关机与恢复（2026-11-30）

Colab 保留应用内 Google OAuth。正常 access token 过期由 refresh token 后台续期，控制面 401 会先尝试静默刷新；临时断网不应直接要求重新授权。首次登录、主动重新授权或确认授权失效时才需要浏览器交互。

| 现象 | 排查 |
| :--- | :--- |
| 浏览器没有打开，需手动完成 Colab 授权 | 打开本次授权链接，完成后粘贴完整 localhost 回调 URL；不要粘贴上一次登录的 URL。地址、端口与 state 必须属于当前尝试；裸授权码由当前 PKCE verifier 绑定。 |
| 点取消后仍在等待网络请求 | 迟到换码结果不会提交凭据，原登录保留；可重新发起，不必删除凭据文件。 |
| 提示 Colab 实例“释放未确认” | 实例可能仍在计费。恢复网络并重试关机；必要时在 Colab 网页检查并停止原账号实例。应用保留清理记录，下次启动会重试，确认前不把状态显示为已关机，也不继续切换来源。 |
| 提示上次申请状态未确认，无法新建 | 申请响应可能丢失或控制面异常。应用重试时会先按原 `nbh` 只读核对：若 Colab 返回新 XSRF token（确认未建出实例）会自动清理并继续；若核对仍无法确认，请在原 Google 账号的 Colab 网页检查实例状态并恢复网络后重试。 |
| 更换 Google 账号被阻止 | 先用原账号释放记录中的实例，再重新授权另一账号，避免丢失旧实例的清理权限。 |
| 开发脚本提示凭据受系统保护 | 桌面保存的 Colab token 可能为 AES-256-GCM 密文。通过桌面受保护环境运行，或显式提供对应 `AIGC_STUDIO_CREDENTIAL_KEY`；不要把密钥、token 或凭据文件发到日志/聊天，也不要把密文覆盖成明文。 |
| 重启后实例仍在但暂时没有连接 | 应用会重建 Kernel WS 保活通道；检查网络及原账号授权，仍失败可尝试关机后重建。首次握手失败会允许后续心跳重连。 |

桌面默认凭据位于 `<appData>/credentials/colab-credentials.json`；独立模块默认回退 `~/.aigc-studio/colab-credentials.json`。实例责任记录位于 `<workspace>/.aigc-studio/colab-assignments/`，不含 OAuth token；释放成功后才删除。详情与真机验收边界见 [Colab 审计与修补记录](archive/reports/COLAB_PROVIDER_AUDIT_2026-11-30.md)。
