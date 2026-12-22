// Clarvy V5 HarmonyOS NEXT Design System Color Palette
// Strictly aligned with docs/design-system.md (Warm Paper Light & Deep Charcoal Dark)

export class ThemeColors {
  dark: boolean = false;
  // Surface & Background
  bg: string = '#F8F8F7';
  surface: string = '#FFFFFF';
  elevated: string = '#FFFFFF';
  sidebar: string = '#F0F0F0';
  sidebarActive: string = '#E6E6E4';
  bubble: string = '#FFFFFF';
  code: string = '#F4F4F2';
  skeleton: string = '#E6E6E4';
  hover: string = '#0A1A1A1A';
  active: string = '#141A1A1A';
  // Border
  border: string = '#12000000';
  borderStrong: string = '#20000000';
  borderControl: string = '#82827F';
  // Typography Foreground
  fg: string = '#1A1A1A';
  muted: string = '#3D3D3C';
  faint: string = '#595957';
  // Primary & Accent
  primary: string = '#1A1A1A';
  primaryFg: string = '#FFFFFF';
  accent: string = '#0B66C3';
  accentStrong: string = '#0853A1';
  accentSoft: string = '#120B66C3';
  accentFg: string = '#FFFFFF';
  brand: string = '#2C84EC';
  // Semantic Status
  success: string = '#146F43';
  successSoft: string = '#14146F43';
  warning: string = '#8A520C';
  warningSoft: string = '#148A520C';
  danger: string = '#C22933';
  dangerSoft: string = '#12C22933';
  statusIdle: string = '#595957';
  // Subtle overlay & shadow helpers
  scrim: string = '#4D000000';
  shadowSoft: string = '#0A000000';
  shadowPop: string = '#16000000';
  quoteBar: string = '#660B66C3';
}

export function createLightColors(): ThemeColors {
  const c: ThemeColors = new ThemeColors();
  c.dark = false;
  c.bg = '#F8F8F7';
  c.surface = '#FFFFFF';
  c.elevated = '#FFFFFF';
  c.sidebar = '#F0F0F0';
  c.sidebarActive = '#E6E6E4';
  c.bubble = '#FFFFFF';
  c.code = '#F4F4F2';
  c.skeleton = '#E6E6E4';
  c.hover = '#0A1A1A1A';
  c.active = '#141A1A1A';
  c.border = '#12000000';
  c.borderStrong = '#20000000';
  c.borderControl = '#82827F';
  c.fg = '#1A1A1A';
  c.muted = '#3D3D3C';
  c.faint = '#595957';
  c.primary = '#1A1A1A';
  c.primaryFg = '#FFFFFF';
  c.accent = '#0B66C3';
  c.accentStrong = '#0853A1';
  c.accentSoft = '#120B66C3';
  c.accentFg = '#FFFFFF';
  c.brand = '#2C84EC';
  c.success = '#146F43';
  c.successSoft = '#14146F43';
  c.warning = '#8A520C';
  c.warningSoft = '#148A520C';
  c.danger = '#C22933';
  c.dangerSoft = '#12C22933';
  c.statusIdle = '#595957';
  c.scrim = '#4D000000';
  c.shadowSoft = '#0A000000';
  c.shadowPop = '#16000000';
  c.quoteBar = '#660B66C3';
  return c;
}

export function createDarkColors(): ThemeColors {
  const c: ThemeColors = new ThemeColors();
  c.dark = true;
  c.bg = '#161618';
  c.surface = '#1E1E21';
  c.elevated = '#28282C';
  c.sidebar = '#111112';
  c.sidebarActive = '#14FFFFFF';
  c.bubble = '#242428';
  c.code = '#121214';
  c.skeleton = '#323237';
  c.hover = '#0FF5F5F4';
  c.active = '#1AF5F5F4';
  c.border = '#16FFFFFF';
  c.borderStrong = '#26FFFFFF';
  c.borderControl = '#80807D';
  c.fg = '#F5F5F4';
  c.muted = '#C6C6C4';
  c.faint = '#929290';
  c.primary = '#F5F5F4';
  c.primaryFg = '#111112';
  c.accent = '#66B0FF';
  c.accentStrong = '#84C1FF';
  c.accentSoft = '#1A66B0FF';
  c.accentFg = '#111112';
  c.brand = '#2C84EC';
  c.success = '#45C485';
  c.successSoft = '#1C45C485';
  c.warning = '#E5A742';
  c.warningSoft = '#1CE5A742';
  c.danger = '#F4787F';
  c.dangerSoft = '#16F4787F';
  c.statusIdle = '#929290';
  c.scrim = '#80000000';
  c.shadowSoft = '#00000000';
  c.shadowPop = '#2E000000';
  c.quoteBar = '#8066B0FF';
  return c;
}

export function resolveThemeColors(mode: string, systemDark: boolean): ThemeColors {
  if (mode === 'dark') {
    return createDarkColors();
  }
  if (mode === 'light') {
    return createLightColors();
  }
  return systemDark ? createDarkColors() : createLightColors();
}
