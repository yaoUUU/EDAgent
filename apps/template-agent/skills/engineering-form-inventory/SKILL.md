---
{"name":"engineering-form-inventory","description":"对指定 PDF 物理页做工程表格编目、选表或漏表复核，按原稿证据提出分类和制模建议，提交局部草稿。","version":"1.2.1","requiredTools":["list_workspace_files","scan_pdf","get_pdf_page","extract_pdf_grid","get_pdf_grid","submit_inventory_draft"]}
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

先判断表格服务的业务。按项目留存实测、责任主体和签署结论的通常是记录；给出单位、限值、检测方法供比对的是标准；编码与层级的对应关系属于分类；帮助读者理解条文或示范用法的属于说明。结合题名、表头、数据行和相邻正文交叉检查，不能按单一词或空格数量定类。另问使用者是否要在此表录入现场数据或签署。已有预置标准的填写表仍可能需要模板。只有查阅用途时建议 no。用途与类别看似矛盾时分别说明，交人工复核。

对每个前页底部与下页顶部片段，比较横向位置、分栏和列义、序号衔接、未完行、签署与表注。重复表头可佐证但保留原格。明确续题也要核查内容；无题续页至少结合两类线索，如序号延续且专业列一致，或上页签章区未完且下页补足签署。新题名、重新编号、已完整结签或列义变化提示独立表。邻页、同号或列数相同均不能单独作为归并理由。同页多表各自取证。上页仅有题名时用 titlePage 关联下页表体，不造片段或归并边。缺号、异形编号保留 context 原字，不能根据目录改号。填写编号在另一页可指定 codePage。分离的图形占位符有文字原字时单独传 codePlaceholder（如 □□□），无文字时只写 reviewReason，禁止拼入编号。

## 地区经验的适用范围

浙江地方标准样本中出现过同码、子号位置变化及条文说明与正文标识不一致。仅在相应版本中逐项核对，原字照录，勘误和有效性留待权威资料确认。其他地区须依据各自原稿判断。

## 提交草稿

用户要求形成草稿时调用 submit_inventory_draft，成功须看到 inventoryArtifactId。scanArtifactId 用扫描返回的 artifactId。pages 逐项传 physicalPage，无法核实的 printedPage 省略。tables 每项传 category、shouldCreateTemplate、fragments。没有可用证据的候选留给程序列为未决，不能猜测引用。

每个 candidateId 只能在整份草稿中出现一次。一个网格只写一个片段，传 candidateId、gridArtifactId、cellId 和 quote（从已读非空格内原样复制的连续短语，最多 160 字符）。同一网格的其他证据可放在该片段的 additionalCells 数组中，每项只传 cellId 和 quote，最多三项。duplicate_assignment 表示片段重复，合并同一片段的引文。复用本轮已读的 cells，避免重复查格。

title、tableNumber、fillingCode 可省略。提供时分别引用已读标题行中的完整题名和完整表号（例如“表A.1 设备清单”传 title="设备清单", tableNumber="A.1"，均不带“表”），以及完整的填写编号行，保留原样。程序结合文字位置与候选网格核验归属。印刷页码需来自页脚。角色或归属存疑的引文会进入复核清单。titlePage 默认首个片段页。跨页按需填 continuationType。用 context 的 physicalPage 和 quote 引用周边条文，用 reviewReason 说明人工复核理由。不要传路径、摘要、校验状态或人工结论。

每表分别提交 classificationBasis 和 templateBasis，均为 {"reason":"具体判断理由","refs":["p1-t0:c1"]}。refs 用本表已读非空格 candidateId:cellId，优先复用片段主格或 additionalCells；其他已读格由工具回查已显示的原文，每项依据至少引用一格，优先选不同的判别字段。每格只引用一次，可在多个依据中复用。不要猜 e 编号。

跨页归并时把片段放在同一表，明确 continuationType 为 titled（明确续题）或 untitled（无题续页）。同时在顶层 links 逐对提交，如 {"from":"p1-t0","to":"p2-t0","outcome":"merge","support":{"reason":"具体写出两侧如何衔接","refs":["p1-t0:c1","p2-t0:c2"]}}。归并须按相邻物理页顺序，同页独立片段可按候选顺序记录 separate，merge 的 support、separate 的 against 均须引用两端各至少一格，格式同上。存在相反证据时同时提交 support 和 against。无法决定用 unresolved，分别保留片段，不放入同表。链上每一对都要有依据。独立表分项提交，有误并风险时提交 separate。没有跨页关系时省略 links 和 continuationType。每项理由宜短，refs 只选一两个直接证据，严禁引用空格。

links 只记录同页或物理页码连续的片段对。同页只允许 separate 或 unresolved，按候选顺序填写。相邻页须满足后页物理页码等于前页物理页码加一，并按页码顺序填写。用户所选范围中的连续两项也可能隔着若干物理页。任何跨越间隔的片段对都省略 links 条目，包括 separate 和 unresolved。各表在 tables 单独提交，每表保留自己的取证依据。没有可提交的关系时省略 links。

evidence_required 时补查页面或单元格。evidence_mismatch 时先核对 links 的物理页范围及片段归属，再核对页、候选、网格、单元格和逐字引文，修正后再提交。成功后报告实际范围、草稿 ID 和待复核事项。状态为 partial 时，列出 missingPages 中尚未提交的物理页。不得将局部草稿说成整份规范已完成。
