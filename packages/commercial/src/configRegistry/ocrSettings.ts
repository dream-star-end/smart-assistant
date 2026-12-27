// Resolve at handler construction. Empty overrides intentionally disable fallback.
export function ocrSettings(input: { apiKey?: string; ticketKeys?: string; resultDir?: string }) {
  return {
    apiKey: input.apiKey ?? process.env.OC_SCNET_OCR_API_KEY ?? '',
    keyConfig: input.ticketKeys ?? process.env.OC_OCR_TICKET_KEYS ?? '',
    resultDir: input.resultDir ?? process.env.OC_OCR_RESULT_DIR ?? '',
  }
}
