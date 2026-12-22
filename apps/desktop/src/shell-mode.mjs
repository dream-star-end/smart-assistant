export const SHELL_MODES = Object.freeze(['toolbar', 'downloads', 'settings', 'offline'])

export function normalizeShellMode(value) {
  return SHELL_MODES.includes(value) ? value : 'toolbar'
}

export function isModalShellMode(value) {
  return ['downloads', 'settings', 'offline'].includes(normalizeShellMode(value))
}

export function shouldShowProduct(value) {
  return normalizeShellMode(value) !== 'offline'
}

export function shouldShowShell(value) {
  return isModalShellMode(value)
}

export function canFocusProduct(value) {
  return normalizeShellMode(value) === 'toolbar'
}

export function canOpenMoreMenu(value) {
  return normalizeShellMode(value) === 'toolbar'
}

export function hasProductRecoveryState(productState) {
  return productState?.network === 'offline' || Boolean(productState?.error)
}

export function canOpenDownloads() {
  return true
}

export function canOpenSettings() {
  return true
}

export function shellModeAfterDownloadsClose(productState) {
  return hasProductRecoveryState(productState) ? 'offline' : 'toolbar'
}

export function shellModeAfterSettingsClose(productState) {
  return hasProductRecoveryState(productState) ? 'offline' : 'toolbar'
}
