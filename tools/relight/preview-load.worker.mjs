/** Real CPU work for scheduling diagnostics; not an inference model or GPU speed simulation. */
self.onmessage = ({ data }) => {
  const started = performance.now()
  let checksum = 0
  while (performance.now() - started < data.workMs) {
    for (let i = 1; i <= 8000; i++) checksum = (checksum + Math.sqrt(i + data.value)) % 100003
  }
  self.postMessage({ id: data.id, value: data.value, context: data.context, workMs: performance.now() - started, checksum })
}
