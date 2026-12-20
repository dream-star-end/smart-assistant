# OCV5-1482 · 动态实验回放

本目录是离线、合成数据的浏览器验收夹具，不调用模型、不访问网络、不加入 CI 门禁。

运行：OC_E2E_BROWSER=/usr/bin/google-chrome node evals/openui-motion/replay.mjs 输出目录

回放使用真实 OpenUI 编译器和渲染器，覆盖 360/960px、浅色/深色、正常动效和 reduced-motion。断言播放、暂停、下一帧、滑块、复位、ARIA 说明、共享帧读数及无横向溢出。
