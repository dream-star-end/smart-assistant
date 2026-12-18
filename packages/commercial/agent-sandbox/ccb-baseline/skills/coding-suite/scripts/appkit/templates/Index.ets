import { camera, cameraPicker } from '@kit.CameraKit';
import { preferences } from '@kit.ArkData';
import { fileIo as fs } from '@kit.CoreFileKit';
import { common } from '@kit.AbilityKit';

@Entry
@Component
struct Index {
  @State place: string = '';
  @State note: string = '';
  @State photo: string = '';
  @State status: string = '仅存本机 · 可离线记录';
  private store?: preferences.Preferences;
  private context(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  aboutToAppear(): void {
    try {
      const db = preferences.getPreferencesSync(this.context(), { name: 'inspection' });
      this.store = db;
      this.place = db.getSync('place', '') as string;
      this.note = db.getSync('note', '') as string;
      this.photo = db.getSync('photo', '') as string;
    } catch {
      this.status = '读取本机草稿失败';
    }
  }

  private async takePhoto(): Promise<void> {
    try {
      const profile: cameraPicker.PickerProfile = { cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK };
      const result = await cameraPicker.pick(this.context(), [cameraPicker.PickerMediaType.PHOTO], profile);
      if (result.resultCode !== 0 || !result.resultUri) {
        this.status = '未拍照，仍可记录文字';
        return;
      }
      const source = fs.openSync(result.resultUri, fs.OpenMode.READ_ONLY);
      const path = this.context().filesDir + '/inspection-' + Date.now() + '.jpg';
      try {
        await fs.copyFile(source.fd, path);
      } finally {
        fs.closeSync(source);
      }
      this.photo = path;
      this.status = '已选照片，请保存草稿';
    } catch {
      this.status = '未能拍照，仍可录入文字';
    }
  }

  private async save(): Promise<void> {
    if (!this.place.trim()) {
      this.status = '请填写地点';
      return;
    }
    try {
      const db = this.store;
      if (!db) {
        this.status = '本机存储不可用';
        return;
      }
      db.putSync('place', this.place);
      db.putSync('note', this.note);
      db.putSync('photo', this.photo);
      await db.flush();
      this.status = '已保存到本机';
    } catch {
      this.status = '保存失败，请检查存储空间';
    }
  }

  build() {
    Scroll() {
      Column({ space: 18 }) {
        Text('巡检簿').fontSize(30).fontWeight(FontWeight.Bold)
        TextInput({ text: this.place, placeholder: '地点（必填）' })
          .onChange((value: string) => { this.place = value; })
        TextArea({ text: this.note, placeholder: '巡检备注' }).height(140)
          .onChange((value: string) => { this.note = value; })
        if (this.photo) {
          Image('file://' + this.photo).width('100%').height(200).objectFit(ImageFit.Contain)
        }
        Button('拍照').onClick(() => { this.takePhoto(); })
        Button('保存到本机').onClick(() => { this.save(); })
        Text(this.status).fontSize(15)
      }.padding(24).width('100%')
    }.width('100%').height('100%')
  }
}
