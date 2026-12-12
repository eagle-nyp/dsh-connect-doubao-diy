# DSH Connect Doubao DIY

DeepSeek Harness 的非官方豆包连接插件。基于 [Chsw-CC/dsh-connect-doubao-plus](https://github.com/Chsw-CC/dsh-connect-doubao-plus) 的 1.1.2 版本及本地 vision.8 改造，独立维护。与豆包、DeepSeek 官方无隶属关系。

## 安装与迁移

1. 在 Harness 中停用旧版 `dsh-connect-doubao` 和 `dsh-connect-doubao-plus`。它们与 DIY 共用 `doubao` 提供商，不能同时启用。
2. 在插件管理的 GitHub 安装入口填入 `https://github.com/eagle-nyp/dsh-connect-doubao-diy`，安装并启用。仓库包含构建产物，无需本地编译。
3. 在豆包设置卡片核对登录状态和模型。初次使用需通过官方页面登录，已有兼容配置一般可复用。请勿公开账号备份、登录数据或个人日志。
4. 新建会话选择豆包下的模型，粘贴图片并确认有缩略图后发送。先用一张不含个人信息的图片验证。

插件包名、配置卡片和插件路由使用 DIY 标识。保留原有的 `doubao` 提供商、配置文件位置及账号导入导出格式，以便迁移。旧版插件 HTTP 路径改为 `/plugins/dsh-connect-doubao-diy/…`，自建脚本请同步更新。

## 图片与模型

- 所有模型均开放附件输入，含新发现的模型。能否读懂图片由上游决定；不会自动转交其他模型或 OCR 服务。
- 根据官方目录选择工作或对话模式。目录过期时保留上次的模式信息，继续尝试刷新。工作模式可能消耗会员额度。
- 默认通过本机 Chrome 或 Edge 的无窗口模式在豆包官方页面上传，再把附件随请求提交。**图片会上传至豆包，并非仅在本地处理。** 不要上传无权分享的资料。
- 只使用最近一次实际用户消息中的图片。插件上限为每轮 6 张、单张 10 MiB，Harness 可能先压缩图片或应用更低限制。Seedream 通过生图技能传递参考图，不保证所有模型都采用参考图。
- 保留模型选择、额度看板、账号管理和工具模拟。网页接口可能变动；收到限流提示后请暂停请求，遵守官方服务条款。

## 排障

若上传没有开始，先保存草稿、关闭插件专用窗口，再检查登录状态。必要时可将 `DSH_DOUBAO_HEADLESS_UPLOAD=0` 作为可见窗口兼容选项。默认识图阶段记录位于 `~/.dsh/doubao-vision.log`，记录耗时、计数、模式和状态，不记录图片及正文；设置 `DSH_DOUBAO_VISION_TRACE=0` 可关闭。修改环境变量后需重新启动宿主。

## 开发

使用 Node.js 22.19+（22 系列）或 24+。在仓库根目录执行：

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm run check:locale
npm test -- --maxWorkers=4 --testTimeout=300000 --hookTimeout=300000
npm pack --ignore-scripts
```

提交源码改动时同步提交 `lib/` 的最新构建结果。请勿把个人配置、浏览器目录、会话、密钥或本地诊断文件放进仓库。

## 许可与致谢

MIT。感谢 Wahwayhale 的原始连接插件、Chsw-CC 的 Plus 版本以及 Jensen0925 的相关工作。保留 [LICENSE](LICENSE) 和 [第三方许可说明](THIRD_PARTY_NOTICES.md)。
