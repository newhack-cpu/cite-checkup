# 引用体检 · 面向论文写作自查的 AI Web 核查工作台

[![CI](https://github.com/newhack-cpu/cite-checkup/actions/workflows/ci.yml/badge.svg)](https://github.com/newhack-cpu/cite-checkup/actions/workflows/ci.yml)

**查到一篇真实论文，仍可能引用错它的结论。** 引用体检把正文里的话、文末的条目和原文证据连在同一个工作台。写作者能区分三类问题——文献著录有没有错，正文有没有正确引用，原文究竟支持哪半句话。

[打开魔搭公开工作台](https://www.modelscope.cn/studios/kgkvybu111111/cite-checkup?mode=full) · [查看论断核查实测与错例](eval/competition-2026-12-13/README.md) · [查看 130 条书目对照](docs/competition/COMPARISON-2026-10-18.md)

## 三分钟走完一次核查

| 时间 | 在页面上做什么 | 可以核实什么 |
|---|---|---|
| 0–45 秒 | 点击「体验整篇论文批注」，展开双向交叉体检 | 5 句带引注的正文自动关联，示例里有 5 条文末未引和 1 条重复著录。选一句可跟到对应条目。 |
| 45–105 秒 | 在正文批注中点「带着 DOI 核查这句论断」，再点「核查论断」 | 查看证据覆盖范围。示例用 [Walters 与 Wilder 的研究](https://doi.org/10.1038/s41598-023-41032-5)，请在原文中区分总体比例与书籍章节比例。只拿到摘要时，保留未核实的细节。 |
| 105–150 秒 | 在「正文论断核查」点「试用分句对照」并核查 | 用明确标注的演示文本，观察复合论断中有依据和证据不足的部分。点击引句编号回看上下文，下载论断报告。 |
| 150–180 秒 | 回到「参考文献体检」，粘贴下方故意写错年份的条目并开始体检 | 对照数据库记录，核实出版年份应为 2015。可按需下载本次试用记录。 |

```text
LeCun Y, Bengio Y, Hinton G. Deep learning[J]. Nature, 2012, 521(7553): 436-444. doi:10.1038/nature14539
```

时间为演示安排。云端冷启动、数据库响应与模型推理都可能延长等待。自备原文可以直接测试分句核对，不依赖全文库可用性。

## 从作者的一句话追到证据

1. **定位**　导入 PDF、DOCX 或 TXT，关联正文引注和参考文献。核对重复、悬空与未引用条目。识别结果支持人工修改。
2. **查书目**　模型辅助拆分、补全检索词，系统对照 Crossref、OpenAlex 等来源逐字段判断。保留原记录与更正依据。查不到的项目留给人工核对。
3. **查论断**　根据 DOI 读取可用的开放全文或摘要，也可粘贴有使用权的材料。通过词面、向量、跨语言扩展和重排选择片段。检查冲突时，按引句所在章节核对实验、时间及分组。对图表只核对可见内容。
4. **回原文**　服务器逐字核对引句及其位置。部分支持时，验证分句在原论断中的位置及其引用编号，无法可靠拆分时保留整体判断。报告保留覆盖范围、证据和复核提醒。

## 效果与边界

- 2026 年 10 月的 [130 条书目对照](docs/competition/COMPARISON-2026-10-18.md) 中，规则体检把编造条目确认为真的次数为 0/40，重复核验一致 129/130。联网 AI 对照组（flash）对应为 0/40 与 108/130。这些数字只描述当时的书目样本。
- 2026 年 12 月的 [论断评测](eval/competition-2026-12-13/README.md) 分开记录开发回归、独立编写的合成题和两篇新论文的迁移测试。首轮迁移题符合预设判定 5/6，10 处引句都能定位。复测记录同时保留降级到摘要和判定变化的情况。
- **使用场景**　学生改稿前定位问题，教师抽查时从批注回到证据，图书馆可用公开论文学术写作教学。个人自查、课程试用与机构部署分阶段验证。当前没有经确认的外部试用量、付费用户或提效幅度。

## 技术架构与快速开始

- **技术栈**：Next.js 16.4（App Router + Turbopack）· React 19 · TypeScript（strict）· Tailwind CSS 4 · Vitest · `@modelcontextprotocol/sdk` 1.32 · `@huggingface/transformers`（本机 ONNX `multilingual-e5-small`）
- **核心目录**：
  ```text
  src/
  ├─ app/
  │  ├─ page.tsx                      首页工作台
  │  └─ api/
  │     ├─ check/route.ts             参考文献流式核查（NDJSON）
  │     ├─ agent/route.ts             AI 检索 Agent 流式接口
  │     ├─ claims/route.ts            论断 RAG 核查（支持 JSON 与 NDJSON 8 阶段流式进度）
  │     ├─ claims/vision/route.ts     多模态图表/表格论断核查接口
  │     ├─ import/route.ts            PDF / DOCX / TXT 版面恢复与隐藏文字检测
  │     ├─ vision/route.ts            参考文献截图/拍照与扫描 PDF 转写接口
  │     └─ mcp/route.ts               远程 MCP Streamable HTTP 入口
  ├─ components/                      红笔批注工作台、流式进度条、字段比对印章卡、内置 MCP 抽屉
  └─ lib/
     ├─ verify/                       确定性核验引擎（解析、双语比对、中文期刊、撤稿、格式化）
     ├─ agent/                        多轮工具规划检索 Agent
     ├─ claims/                       开放全文抓取与复用、BM25+ONNX 混合检索、端侧隐私预筛、视觉核查
     ├─ documents/                    PDF 分栏版面恢复、隐藏提示词钩子、扫描 PDF 选页转图、正文引注配对与双向交叉体检
     ├─ vision/                       图片格式魔数校验与文献转写
     ├─ mcp/                          MCP Server 双工具定义与输出校验
     ├─ paper-audit.ts                多批次一键联合审计与可打印双维报告
     ├─ bibliography-export.ts        纯内联 SVG 健康度模型与 GB/T 7714 / APA / BibTeX / RIS 批量导出
     ├─ field-diff.ts                 零依赖词元级 LCS 字段差异高亮
     └─ history.ts                    浏览器端 localStorage 本地历史持久化
  ```

### 本地运行（需 Node.js 22.13+ 与 pnpm）

```bash
pnpm install
cp .env.example .env.local   # PowerShell: Copy-Item .env.example .env.local
pnpm dev                     # 访问 http://localhost:3210
```

- **可选本机向量模型**：运行 `node scripts/fetch-embedding-model.mjs` 将 `multilingual-e5-small`（ONNX 量化版，约 135 MB）下载至 `models/` 并校验 SHA-256；未下载时论断检索自动降级为词面 + 扩词 + 重排。
- **环境变量**：不配置 `DEEPSEEK_API_KEY` 也可直接运行标准规则体检；填入密钥后启用中文期刊联网核查、AI 辅助解析、AI 继续查、截图识别、论断 RAG 与图表核查。同时支持集中式 OpenAI 兼容多模型容灾（默认 `DeepSeek`，也可配 `AI_PROVIDER=gemini` + `GEMINI_API_KEY` 或无 DeepSeek 密钥时自动切 Gemini，详见 `.env.example`）。建议同时设置 `CROSSREF_MAILTO`。
- **质量验证**：
  ```bash
  pnpm typecheck && pnpm lint && pnpm test && pnpm build
  ```

---

## MCP Server

### 方式一：远程 Streamable HTTP（魔搭公网，免安装）

```bash
claude mcp add --transport http cite-checkup https://kgkvybu111111-cite-checkup.ms.show/api/mcp
```

Cursor `.cursor/mcp.json`：
```json
{ "mcpServers": { "cite-checkup": { "url": "https://kgkvybu111111-cite-checkup.ms.show/api/mcp" } } }
```

### 方式二：本地 stdio

```json
{
  "mcpServers": {
    "cite-checkup": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "<项目绝对路径>", "mcp"]
    }
  }
}
```

提供两个只读工具：`verify_references`（支持最多 80 条并发送进度通知）与 `check_claim`（支持 DOI 开放全文/摘要或自备原文）；也可直接在应用页眉点击「**MCP 接口**」免安装在线测试。

---

## 数据与限制

- 只上传有权处理的材料。联网核验会向数据库发出查询，启用模型功能时相关输入和证据片段会交由已配置的模型服务处理。使用隐私预筛时，请先查看待发送文本。
- 历史记录保存在当前浏览器。网站提供自愿填写的试用记录 CSV 下载，表中不包含论文正文、题名或 DOI。用户自行决定是否分享，团队不会将内部演练计为师生反馈。
- 开放库对部分图书、学位论文和中文期刊覆盖有限。全文来源包括 Europe PMC、PMC 开放存储、PLOS 和部分 arXiv 论文。开放全文可用也只代表核查了本次召回片段，预印本和正式发表版本可能不同。
- 引句位置正确与论断判定正确要分开检查。复杂亚组、多个实验、比例换算和图表条件尤其需要回读原文。公共实例适合演示和短时试用。
