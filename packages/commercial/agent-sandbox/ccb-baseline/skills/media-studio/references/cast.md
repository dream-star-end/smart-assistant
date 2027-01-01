# 角色档案、跨年龄选角与单句配音

先用 `oc-studio inspect <pid> --json` 核对本项目、当前 `project.rev`、`project.settings.cast`、素材及已选版本。没有修改授权时只读。优先复用定妆图：项目内已上传的 PNG、JPEG 或 WebP 用 `assets[].id`；只有生成节点时，核对已选 take 后下载并用 `oc-studio upload <pid> <图片> --json` 登记一次，不用其他项目的 ID 或手填 SHA。用 `oc-studio voices --channel gemini --json` 查可用声线。

## 建档

保存为 JSON 数组，示例中的占位符换成本项目实际上传图片 ID；没有定妆图则删除 assetId。

```json
[
  {
    "id":"dad","name":"父亲","identity":"高鼻梁，笑时有浅酒窝",
    "voice":{"channel":"gemini","id":"Achird","style":"低声、亲切，句尾稍慢"},
    "stages":[
      {"id":"then","age":38,"hair":"黑发","costume":"蓝布衬衫","assetId":"<年轻定妆图ID>"},
      {"id":"now","age":58,"hair":"鬓角花白","costume":"米白围裙","assetId":"<年长定妆图ID>"}
    ]
  },
  {"id":"daughter","name":"小满","age":28,"voice":{"channel":"gemini","id":"Callirrhoe"}}
]
```

`oc-studio update <pid> --cast-file cast.json --expected-rev <project.rev> --json` **整表替换**，先合并其他角色及阶段；空数组清除。冲突先刷新比较，禁止改掉版本检查。角色 id、name 必填；同一档案的阶段 id 不重复。阶段可覆盖年龄、服装、发型、参考图、完整 voice 对象，未写的字段继承角色。变更只影响下次指定选角，不重做之前的镜头或改写历史剪辑。

## 拍摄和试听（生成会调用模型，只在已授权范围内执行）

- `oc-studio video "厨房门口，女儿扑向父亲" --project <pid> --cast dad:now --cast daughter --aspect 9:16 --duration 8 --wait --download --json`
- `image` 同样支持多次 `--cast 角色ID:阶段ID`，按本镜阶段写入身份描述并连接已选参考图。一个阶段可省略阶段名；多阶段不可猜。不要混接视频首尾帧与定妆参考图，需要接力先用 `image --cast` 合成首帧再作为 `video --image` 输入。绑定参考图不保证人物完全一致，复审年龄、服装、动作、场景和口型。
- `oc-studio tts "哎，怎么了？" --cast dad:now --project <pid> --style "轻声回应，停顿后放慢" --download --json` 只生成本句候选，不替换原轨。不要同时覆盖 voice 或 channel。Gemini/OpenAI 用不超过 120 字的 style 描述情绪节奏；MiniMax 可用 `--speed 0.5..2` 和支持的情绪（如 calm、sad）；Edge 不传 style 或 speed。
- 整段双人表演：`oc-studio dialogue $'A: 爸？\nB: 哎！' --project <pid> --cast daughter --cast dad:now --download --json` 按 A、B 顺序使用两条 Gemini 声线。需要逐句可替换时优先每句单独走 tts。
- 对比旧声：`oc-studio review-input <pid> --node <旧声节点> --json` 拿已核实的当前文件；若旧轨已锁定非当前 take，改用 inspect 中该项目对应的成功 take 与 blobSha 下载。按原轨 inSec / outSec 实听，和新 tts 文件 A/B 比较，不把下载当成已听。

## 只替换一句，不重新拍摄

1. 用 `oc-studio timeline get <pid> --json` 确认已有剪辑的 revisionId、单句 voice 轨 id 和当前所选版本。原对白若在视频原声或整段音频中，先拆成分句轨并避开旧对白、保留环境声，不能把整段作为单句替换。
2. `oc-studio timeline dub <pid> --track line-12 --node <TTS节点> --take <已试听take> --expected-revision <revisionId> --preview --json` 只读预演。新建单句时另给 `--start-sec 51.1`；替换则沿用起点、增益、混音和淡化设置，重置旧素材裁边，时长取新音频。预演不合成音频。
3. 核实后去掉 `--preview` 保存新剪辑版本，重叠默认拦截，确认有意抢话才加 `--allow-overlap`。先检查字幕和结尾是否仍同步，仅重新合成确认过的剪辑，复听接缝并检查口型。无需重跑视频节点。
