# Obsidian 嵌入（Embeds）速查参考

## 嵌入笔记、标题与块

```markdown
![[笔记名称]]
![[笔记名称#指定标题]]
![[笔记名称#^block-id]]
```

## 嵌入库内图片

```markdown
![[diagram.png]]
![[diagram.png|640x480]]    指定宽 × 高
![[diagram.png|300]]        仅指定宽度（等比缩放）
```

## 嵌入外部图片

```markdown
![图片说明](https://example.com/image.png)
![图片说明|300](https://example.com/image.png)
```

## 嵌入音频

```markdown
![[interview.mp3]]
![[recording.ogg]]
```

## 嵌入 PDF

```markdown
![[report.pdf]]
![[report.pdf#page=3]]       定位到第 3 页
![[report.pdf#height=400]]   指定预览高度（px）
```

## 嵌入 Bases 数据库视图

```markdown
![[ProjectTracker.base]]
![[ProjectTracker.base#进行中视图]]
```

## 嵌入列表块

```markdown
![[笔记名称#^list-id]]
```

在来源笔记中，列表块的 ID 必须空一行放在列表下方：

```markdown
- 条目一
- 条目二
- 条目三

^list-id
```

## 嵌入动态检索结果（Query Block）

````markdown
```query
tag:#项目 status:done
```
````
