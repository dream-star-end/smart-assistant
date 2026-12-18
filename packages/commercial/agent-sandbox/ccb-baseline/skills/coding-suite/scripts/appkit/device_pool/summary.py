"""Offline evidence index. No scripts, remote links, commands, serials or local paths."""
import html
from pathlib import Path


def _first_frame(item):
    frame=item.get('firstFrame')
    if not frame:
        return ''
    source={'raw':'原始像素转 PNG','png':'原始 PNG','none':'未保存'}[frame['source']]
    window={'pending':'尚未绘制','display_off':'显示未就绪',
            'drawn':'已绘制','unknown':'未提供绘制状态'}[frame['window']]
    return (f"<p>首屏 · 采集 {int(frame['attempts'])} 次，拦截空白 {int(frame['blanks'])} 次，"
            f"等待窗口 {int(frame['waits'])} 次 · {window} · {source}</p>")


def write_summary(folder: Path, report):
    labels={'passed':'通过','failed':'失败','blocked':'阻塞'}
    kinds={'web':'Web 浏览器','android-device':'Android 专属设备','harmony-device':'鸿蒙专属设备',
           'android-avd':'Android 模拟器'}
    rows=[]
    for item in report['results']:
        name=html.escape(item['slot'])
        kind=item['kind']
        status=item['state']
        size=f"{item['width']} × {item['height']}" if kind=='web' else ''
        capture=''
        if item.get('captureSha256'):
            file='first-case.png' if kind=='web' else 'foreground.png'
            caption='首条用例结束时的页面' if kind=='web' else '已核实目标前台的截图'
            capture=f'<figure><img src="{name}/{file}" alt="{caption}"><figcaption>{caption}</figcaption></figure>'
        checks=''.join(f'<li class="{"passed" if c["passed"] else "failed"}">'
                       f'{"✓" if c["passed"] else "×"} {html.escape(c["id"])}</li>' for c in item['checks'])
        cleanup='已释放或未占用' if item['clean'] else '清理未确认 · 需隔离核查'
        rows.append(f'''<article><div class="eyebrow">{kinds[kind]}　{size}</div>
<h2>{name} <span class="{status}">{labels[status]}</span></h2>
<p>{item['elapsedMs']/1000:.2f} 秒 · {cleanup}</p>
<code>{html.escape(item['code'])}</code>{_first_frame(item)}{capture}<ol>{checks}</ol></article>''')
    count=len(rows)
    ok=sum(r['state']=='passed' for r in report['results'])
    doc='''<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'">
<title>从简 · 设备池报告</title>
<style>
*{box-sizing:border-box}body{font:16px/1.6 system-ui,sans-serif;background:#f7f6f1;color:#183a32;margin:0}
main{max-width:1250px;margin:0 auto;padding:clamp(16px,4vw,50px)}.eyebrow{font-weight:600;letter-spacing:.08em;font-size:13px;color:#47675c}
h1,h2{line-height:1.3;margin:8px 0}h2{font-size:22px;overflow-wrap:anywhere}span{float:right;font-size:15px}
p,figcaption{font-size:14px;color:#526660}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(310px,100%),1fr));gap:16px}
article{border:1px solid #dbe2dd;background:#fff;padding:20px;min-width:0;border-radius:18px}
figure{margin:16px 0}img{display:block;border-radius:9px;width:100%;height:360px;object-fit:contain;background:#f6f6f2}
ol{list-style:none;margin:12px 0 0;padding:0}li,code{font:13px/1.7 monospace;overflow-wrap:anywhere}li{padding:5px 0;border-top:1px solid #e1e7e3}
.passed{color:#096347}.failed{color:#9a382c}.blocked{color:#895407}
</style><main><div class="eyebrow">CLARVY　/　DEVICE POOL</div>'''
    doc+=f'''<h1>设备池 · {labels[report['state']]}</h1>
<p>{ok} / {count} 个目标通过　·　并发上限 {report['parallel']}　·　总耗时 {report['elapsedMs']/1000:.2f} 秒</p>
<section>{''.join(rows)}</section>
<p>Web 使用 Chromium 视口和触摸模拟，不等同原生应用。模拟器启动和专属设备前台检查不等同业务回归。仅限本机查看，分享前请检查截图隐私。</p></main></html>'''
    with (folder/'summary.html').open('x',encoding='utf-8') as f:
        f.write(doc)
