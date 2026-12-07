export function isMiniMaxM3Model(model: string): boolean {
  return model.trim().toLowerCase() === 'minimax-m3'
}

export function isMiniMaxM4Model(model: string): boolean {
  return model.trim().toLowerCase() === 'minimax-m4'
}

export function isMiniMaxModel(model: string): boolean {
  return isMiniMaxM4Model(model) || isMiniMaxM3Model(model)
}
