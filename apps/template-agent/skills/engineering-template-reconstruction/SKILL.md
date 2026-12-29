---
{"name":"engineering-template-reconstruction","version":"1.0.0","description":"按已人工准入的逻辑表及原稿证据还原可编辑工程表 Excel 模板。","requiredTools":["get_template_source","generate_excel_template"]}
---

# 工程表格结构还原

1. 使用用户本轮指定的逻辑表 ID。先调用 `get_template_source` 核对准入、原稿物理页、片段顺序和范围。按片段读取 `view=cells`，用 `offset` 续读。用 `view=lines` 查表前标题、表号、编号和表后注释。需要更完整的原稿或图形时，请求用户提供局部或查看本地对照。
2. 依据格线、题行、列头、序号和签署内容判断表头、表体、续页和表注。同一片段的行列以原稿网格为据。提前检查空白的邻接标签，区分录入格和结构性空白。含签名或日期标签的格子保留固定文字和原稿中的填写空间。
3. 用 `plan.cells` 提交的条目包含 `fragmentId`、`cellId`、`reason` 及 `role` 或 `kind`。空格可标为 `input`、`structural_blank` 或 `unclassified_blank`。含原稿文字的格仍为 `fixed`，签署及日期可分别标 `signature` 和 `date`。不能以新文字代替证据。
4. 同一格确实在相邻片段页界断开时，用 `plan.joins` 指定上下两个源格和证据理由。验明边界、角色、源文及列跨度。重复表头可用 `plan.repeatedHeaders` 指明上一片段、其起始行（0 起）、下一片段、重复行数及理由。程序核对整块的合并关系与原字。证据不足时保留原结构，并用 `plan.reviews` 关联具体源格。
5. 表注超出常规紧邻表后的范围时，查证后在 `plan.notes` 填物理页、0 起行索引和理由。核对编号固定部分及紧邻的占位格。遇到颜色、上下标、跨格文字、多个候选归属或复杂图形，将位置和待核对内容写进方案。
6. 用户明确要求生成 Excel 时调用 `generate_excel_template`。程序负责原稿和收据校验、轴对齐、合并校验、写出和回读。只按工具返回的状态报告，指明运行 ID、待复核项与输入位置。失败结果带回报告，由用户对照产物复核。
