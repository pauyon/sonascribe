/** Validate that a resumable response maps to the pinned file's exact bytes. */
export function validateModelResponse(
  status: number,
  contentRange: string | null,
  contentLength: string | null,
  alreadyHave: number,
  expectedSize: number
): boolean {
  const resuming = status === 206 && alreadyHave > 0
  if (status !== 200 && !resuming) throw new Error(`Unexpected download response: ${status}`)
  if (resuming && contentRange !== `bytes ${alreadyHave}-${expectedSize - 1}/${expectedSize}`) {
    throw new Error('Resume response has an invalid byte range')
  }
  const length = contentLength === null ? null : Number(contentLength)
  if (length !== null && (!Number.isSafeInteger(length) || length <= 0 ||
      (resuming ? alreadyHave : 0) + length !== expectedSize)) {
    throw new Error('Download size differs from the pinned model')
  }
  return resuming
}
