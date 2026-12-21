import { grid, ink, muted, palette, paper } from "./types";

const ns = "http://schemas.openxmlformats.org/";
const ox = ns + "officeDocument/2006/relationships";
const pk = ns + "package/2006/";
const declarations = ' xmlns:p="' + ns + 'presentationml/2006/main" xmlns:a="' +
  ns + 'drawingml/2006/main" xmlns:r="' + ox + '"';
const header = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

// PowerPoint EMU: 12,700 per point; the 900 × 540 pt board is 12.5 × 7.5 in.
export function emu(value: number) {
  if (!Number.isFinite(value) || Math.abs(value) > 100000) throw new Error("无效的科研图坐标");
  return Math.round(value * 12700);
}
export function escapeText(value: string) {
  return value.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function drawingColor(color: string) {
  if (!/^#[\da-f]{6}$/i.test(color)) throw new Error("科研图颜色无效");
  return '<a:srgbClr val="' + color.slice(1).toUpperCase() + '"/>';
}
export function solid(color: string) {
  return "<a:solidFill>" + drawingColor(color) + "</a:solidFill>";
}

function theme() {
  const colors = {
    dk1: ink, lt1: paper, dk2: muted, lt2: grid,
    accent1: palette[0], accent2: palette[1], accent3: palette[2], accent4: palette[3],
    accent5: muted, accent6: ink, hlink: palette[0], folHlink: palette[3],
  };
  const scheme = Object.entries(colors).map(([slot, value]) =>
    "<a:" + slot + ">" + drawingColor(value) + "</a:" + slot + ">").join("");
  const fonts = '<a:latin typeface="Arial"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Arial"/>';
  const base = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const lines = [0.5, 1, 2].map(w => '<a:ln w="' + emu(w) + '">' + base +
    '<a:prstDash val="solid"/></a:ln>').join("");
  return header + '<a:theme xmlns:a="' + ns + 'drawingml/2006/main" name="Science"><a:themeElements>' +
    '<a:clrScheme name="Science">' + scheme + '</a:clrScheme><a:fontScheme name="Science">' +
    "<a:majorFont>" + fonts + "</a:majorFont><a:minorFont>" + fonts + "</a:minorFont></a:fontScheme>" +
    '<a:fmtScheme name="Science"><a:fillStyleLst>' + base.repeat(3) + "</a:fillStyleLst>" +
    "<a:lnStyleLst>" + lines + "</a:lnStyleLst><a:effectStyleLst>" +
    "<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3) + "</a:effectStyleLst>" +
    "<a:bgFillStyleLst>" + base.repeat(3) + "</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>";
}

function relationships(...entries: [type: string, path: string][]) {
  return header + '<Relationships xmlns="' + pk + 'relationships">' +
    entries.map(([type, path], i) =>
      '<Relationship Id="rId' + (i + 1) + '" Type="' + ox + "/" + type + '" Target="' + path + '"/>'
    ).join("") + "</Relationships>";
}

function contentTypes() {
  const prefix = "application/vnd.openxmlformats-officedocument.";
  const overrides = {
    "ppt/presentation.xml": "presentationml.presentation.main",
    "ppt/slideMasters/slideMaster1.xml": "presentationml.slideMaster",
    "ppt/slideLayouts/slideLayout1.xml": "presentationml.slideLayout",
    "ppt/slides/slide1.xml": "presentationml.slide",
    "ppt/theme/theme1.xml": "theme",
  };
  return header + '<Types xmlns="' + pk + 'content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    Object.entries(overrides).map(([path, suffix]) =>
      '<Override PartName="/' + path + '" ContentType="' + prefix + suffix + '+xml"/>'
    ).join("") + "</Types>";
}

const group = '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/>' +
  '<p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
  '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const inherit = "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>";

export function pptxParts(shapes: string, title: string) {
  const master = header + "<p:sldMaster" + declarations + "><p:cSld>" + group + "</p:spTree></p:cSld>" +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" ' +
    'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>';
  const layout = header + "<p:sldLayout" + declarations + ' type="blank" preserve="1"><p:cSld name="Blank">' +
    group + "</p:spTree></p:cSld>" + inherit + "</p:sldLayout>";
  const slide = header + "<p:sld" + declarations + '><p:cSld name="' + escapeText(title) + '">' +
    "<p:bg><p:bgPr>" + solid(paper) + "<a:effectLst/></p:bgPr></p:bg>" +
    group + shapes + "</p:spTree></p:cSld>" + inherit + "</p:sld>";
  const presentation = header + "<p:presentation" + declarations + ">" +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>' +
    '<p:sldSz cx="' + emu(900) + '" cy="' + emu(540) + '" type="custom"/>' +
    '<p:notesSz cx="6858000" cy="9144000"/></p:presentation>';

  return {
    "[Content_Types].xml": contentTypes(),
    "_rels/.rels": relationships(["officeDocument", "ppt/presentation.xml"]),
    "ppt/presentation.xml": presentation,
    "ppt/_rels/presentation.xml.rels": relationships(
      ["slideMaster", "slideMasters/slideMaster1.xml"], ["slide", "slides/slide1.xml"]),
    "ppt/slideMasters/slideMaster1.xml": master,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": relationships(
      ["slideLayout", "../slideLayouts/slideLayout1.xml"], ["theme", "../theme/theme1.xml"]),
    "ppt/slideLayouts/slideLayout1.xml": layout,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": relationships(["slideMaster", "../slideMasters/slideMaster1.xml"]),
    "ppt/theme/theme1.xml": theme(),
    "ppt/slides/slide1.xml": slide,
    "ppt/slides/_rels/slide1.xml.rels": relationships(["slideLayout", "../slideLayouts/slideLayout1.xml"]),
  };
}
