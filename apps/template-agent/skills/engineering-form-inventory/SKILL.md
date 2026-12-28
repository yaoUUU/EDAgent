---
{"name":"engineering-form-inventory","description":"对指定 PDF 物理页做工程表格编目、选表或漏表复核，按原稿证据提出分类和制模建议，提交局部草稿。","version":"1.1.0","requiredTools":["list_workspace_files","scan_pdf","get_pdf_page","extract_pdf_grid","get_pdf_grid","submit_inventory_draft"]}
---

# 工程表格编目

## 范围与取证

只处理用户明确选择的文件和物理页。范围含糊时先问清楚。每份草稿限同一扫描中的 1 至 6 页、最多 8 个归属片段。默认一轮 8 次工具调用，包含本次加载。优先复用同一会话的扫描和网格，预算不够时分轮取证，告知已检查范围和下一步。提交轮先加载本技能。不要修改原件、历史解析结果或既有草稿。

1. 没有文件引用才用 list_workspace_files。由用户指定的来源和原稿封面、发布信息、编号、年份核对版本。文件名和摘要不能证明正式版次。发现来源冲突时停止并请用户确认，无法核实的版本保留 unknown。
2. 用 scan_pdf 扫描需要的范围，按实际 artifactId 调 get_pdf_page，mode=all 同时查正文与候选。物理页从 1 开始，印刷页按页脚另录，禁止推算固定偏移。注意正文引用、表注、标题与表体分离、同页多表和页边界。没有候选仍需查文字，影像、无线框或破损线条都可能漏检，不能宣布无表。
3. 从返回的 candidateTables 选 candidateId。逐片段用 extract_pdf_grid 取得网格，再用 get_pdf_grid，mode=cells 读取少量有判别力的单元格。必要时局部查 evidence。保留 needs_review、缺格、越界文字与疑似表外条文的原字和位置，写明疑点，不能自行删行、补字或修改几何。

## 判断与复核

- 分开记录题名、原表号、填写编号。检查工程名称、施工单位、检查项目、抽样、实测记录、验收意见、日期及签章是否支持项目填报。空格也可能是结构留白，含预置文字也可能需要签署。
- 区分工程填写或验收记录 engineering_record、参数或允许偏差标准 parameter_standard、分类编号或索引 classification、条文说明或示意 explanatory。证据不足用 unknown。是否制模独立填 yes、no 或 undecided，不能替人确认。
- 续题明确时核对原表号。无标题续页还要查看列义、序号、专业分组、签字和表注。记录支持和反对归并的证据。序号重启、同号异表或独立附表不宜强行合并。未决片段可暂不分配。分别统计候选和逻辑表。

## 地区经验的适用范围

浙江地方标准样本中出现过同码、子号位置变化及条文说明与正文标识不一致。仅在相应版本中逐项核对，原字照录，勘误和有效性留待权威资料确认。其他地区须依据各自原稿判断。

## 提交草稿

用户要求形成草稿时调用 submit_inventory_draft，成功须看到 inventoryArtifactId。scanArtifactId 用扫描返回的 artifactId。pages 逐项传 physicalPage，无法核实的 printedPage 省略。tables 每项传 category、shouldCreateTemplate、fragments。没有可用证据的候选留给程序列为未决，不能猜测引用。

每个 candidateId 只能在整份草稿中出现一次。一个网格只写一个片段，传 candidateId、gridArtifactId、cellId 和 quote（从已读非空格内原样复制的连续短语，最多 160 字符）。同一网格的其他证据可放在该片段的 additionalCells 数组中，每项只传 cellId 和 quote，最多三项。duplicate_assignment 表示片段重复，合并同一片段的引文。复用本轮已读的 cells，避免重复查格。

title、tableNumber、fillingCode 可省略。提供时分别引用已读标题行中的完整题名和完整表号，以及完整的填写编号行，保留原样。程序结合文字位置与候选网格核验归属。印刷页码需来自页脚。角色或归属存疑的引文会进入复核清单。titlePage 默认首个片段页。跨页按需填 continuationType。用 context 的 physicalPage 和 quote 引用周边条文，用 reviewReason 说明人工复核理由。不要传路径、摘要、校验状态或人工结论。

evidence_required 时补查页面或单元格。evidence_mismatch 时核对页、候选、网格、单元格和逐字引文，修正后再提交。成功后报告实际范围、草稿 ID 和待复核事项。状态为 partial 时，列出 missingPages 中尚未提交的物理页。不得将局部草稿说成整份规范已完成。
