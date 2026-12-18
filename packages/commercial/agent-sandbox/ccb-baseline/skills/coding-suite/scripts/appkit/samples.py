"""Offline, new-directory only. No SDK downloads, implicit signing or user-code execution."""
import json
from pathlib import Path
from routing import BUNDLE, DESKTOP


def sample(out, targets):
    out.mkdir(mode=0o700, parents=True)

    def write(name, body):
        target = out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('x',encoding='utf-8') as f:
            f.write(body if isinstance(body,str) else json.dumps(body,ensure_ascii=False,indent=2)+'\n')

    def template(name):
        return (BUNDLE/'templates'/name).read_text(encoding='utf-8')

    info=['# 巡检簿 / 本地样例', '只生成源码。源码模板未签名。请勿提交真实现场数据或密钥。',
          '检查项：拒绝拍照仍能写文字 → 授权拍照 → 断网保存 → 强制退出 → 重启恢复 → 旧草稿可补填地点。']
    if 'web' in targets or DESKTOP.intersection(targets):
        for file in ('index.html','offline.js'):
            write('web/'+file,template(file))
        info.append('网页：进入 web 目录，在本机运行 python3 -m http.server 8000 --bind 127.0.0.1，再打开 http://127.0.0.1:8000/ 。首次缓存后可离线重开。')
    if DESKTOP.intersection(targets):
        write('desktop/src-tauri/Cargo.toml','''[package]
name = "inspection"
version = "0.1.0"
edition = "2021"

[build-dependencies]
tauri-build = { version = "2" }

[dependencies]
tauri = { version = "2" }
''')
        write('desktop/src-tauri/build.rs','fn main() { tauri_build::build() }\n')
        write('desktop/src-tauri/src/main.rs','''fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("inspection window failed");
}
''')
        write('desktop/src-tauri/tauri.conf.json',dict(productName='Inspection',version='0.1.0',
              identifier='org.clarvy.inspection',build=dict(frontendDist='../../web'),
              app=dict(windows=[dict(title='巡检簿',width=880,height=740)]),
              bundle=dict(active=False,icon=[])))
        info.append('桌面：保留 web 与 desktop 的相对路径。在对应系统使用 Tauri 2 CLI 和 Rust，进入 desktop 后 cargo tauri build --debug --no-bundle。Windows 需配置应用图标和本机工具链。')
    if set(targets).intersection(('ios','android')):
        write('mobile/App.js',template('App.js'))
        write('mobile/package.json',{'name':'inspection','private':True,'version':'0.1.0',
              'main':'App.js','scripts':{'start':'expo start','prebuild':'expo prebuild --no-install'},
              'dependencies':json.loads(template('expo.json'))})
        write('mobile/app.json',{'expo':{'name':'巡检簿','slug':'inspection','version':'0.1.0',
              'android':{'package':'org.clarvy.inspection'},
              'ios':{'bundleIdentifier':'org.clarvy.inspection'},
              'plugins':[['expo-image-picker',{'cameraPermission':'为巡检草稿拍摄现场照片',
                          'microphonePermission':False}]]}})
        info.append('手机：进入 mobile，在允许下载依赖的开发环境运行 npm install、npm run prebuild，再准备 Android SDK 或在 Mac 安装 Pods。开发包不等于离线独立发行包；离线重启请在含 JS bundle 的独立测试包验证。')
    if 'harmony' in targets:
        write('harmony/Index.ets',template('Index.ets'))
        write('harmony/README.md','''# HarmonyOS 原生页面
使用有权使用的 DevEco CLI + CLT 创建匹配本机 SDK 的空白应用，或在 DevEco Studio 创建 Stage 模型 ArkTS Empty Ability。
在新生成的项目中把本目录 Index.ets 放到 entry/src/main/ets/pages/Index.ets。使用系统相机选择器，检查目标版本的权限要求。
不要覆盖已有项目。应用标识 org.clarvy.inspection 仅作示例；未包含签名、证书或 SDK。
''')
        info.append('原生鸿蒙：输出的是 ArkTS 源页面。用 appkit prepare --target harmony --root 此样例目录 --out 新工程路径 --isolated 在有 CLT 的独立节点生成官方空工程并装入页面，或按 harmony/README.md 操作。')
    write('README.md','\n\n'.join(info)+'\n')
    print('已创建源码目录，尚未编译：',out)


def prepare(opts, runner):
    from routing import cli, require, checked_location
    import os
    import sys
    require(opts.target==['harmony'] and opts.isolated, '仅可在隔离节点生成鸿蒙工程')
    page = checked_location(opts.root/'harmony'/'Index.ets',opts.root)
    require(page.is_file() and not page.is_symlink() and page.stat().st_size < 512*1024,'缺少原生页面')
    if sys.platform.startswith('linux'):
        require(os.getenv('DEVECO_CLI_CLT_PATH') and Path(os.environ['DEVECO_CLI_CLT_PATH']).is_dir(),'缺少 CLT')
    dest=opts.out.resolve()
    require(dest.parent.is_dir() and not dest.is_relative_to(opts.root), '须指定工程外新位置')
    exe=cli('devecocli',opts.root)
    dest.mkdir(mode=0o700)
    runner([exe,'create','--project-path',str(dest/'harmony'),'--app-name','Inspection',
            '--bundle-name','org.clarvy.inspection'],dest,dest/'private.log')
    leaf=checked_location(dest/'harmony/entry/src/main/ets/pages/Index.ets',dest/'harmony')
    require(leaf.is_file() and not leaf.is_symlink() and not (dest/'harmony').is_symlink(),
            '模板变化，需手动确认入口')
    leaf.write_text(page.read_text(encoding='utf-8'),encoding='utf-8')
    print('已创建官方工程并写入原生页面，未构建或签名：',dest/'harmony')
