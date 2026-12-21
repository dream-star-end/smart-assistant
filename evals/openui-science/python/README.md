# 用 Python 给 Science 提供数值

Python 3.9+，只用标准库。在本目录执行：

```sh
python3 -B science_bridge.py ./examples
python3 -B -m unittest test_science_bridge
```

- 在折线图中导入 `examples/tones.csv`，切换为频谱。合成信号采样率 128 Hz，256 点，8 Hz 的单边幅值应为 2，21 Hz 为 0.5。
- 导入 `examples/saddle.science.json`，旋转观察 21×21 网格鞍面。示例不含实测记录。生成器不会覆盖已有文件。

实际计算后直接传入列名和数值行，不要将 Python 代码放入聊天图表：

```python
from science_bridge import write_csv, write_science, read_csv, read_science

write_csv("series.csv", ["t (s)", "V"], samples)  # samples: (秒, 电压) 序列
write_science("map.science.json", ["x", "y", "z"], grid,
              title="响应面", source="计算批次 A", labels=["x", "y", "z"])
# 从 UI 导出后：CSV 是图上结果，JSON 保留输入或模型参数。
results = read_csv("result.csv")
experiment = read_science("result.science.json")
```

CSV 为 UTF-8，首行为列名，2–6 列，1–4096 行，≤1 MiB。无需安装 Python 到浏览器，图表不执行文件中的代码。网格必须完整且无重复坐标。时间列须以秒计、等间隔递增；频谱与其他图形的具体条件由 UI 再校验。
