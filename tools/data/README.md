# L1 词库源数据（vendored）

这些文件是 `shared/data/tag-lexicon.v1.json` 的输入，提交进仓库以保证离线可复现构建
（`npm run lexicon:build` / `npm run lexicon:check` 不联网）。

| 文件 | 来源 | 许可 | 说明 |
| :--- | :--- | :--- | :--- |
| `danbooru-tags.csv` | [DominikDoom/a1111-sd-webui-tagcomplete](https://github.com/DominikDoom/a1111-sd-webui-tagcomplete) `tags/danbooru.csv` | MIT | 原表按 post_count 降序，字段 `tag,category,post_count,"aliases"`；这里已裁剪为前 40,000 行 |
| `danbooru-zh/tags_*.csv` | [amenorira/danbooru-tags-data-zh](https://github.com/amenorira/danbooru-tags-data-zh) | MIT | 只保留与 `danbooru-tags.csv` 前 40,000 行命中的条目；字段 `tag,category,aliases,zh,count,notes` |
| `photo-terms.json` | 本项目 | MIT | 精选写实摄影 / 镜头 / 光影 / 材质 / 运镜中英词表 |

更新流程：替换上游文件 → `node tools/build-tag-lexicon.mjs` → 提交
`shared/data/tag-lexicon.v1.json` 与 `tag-lexicon.meta.json`。
