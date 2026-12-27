// Rows are already scoped by the host, newest first. Do not project raw
// provider history, tool arguments, scenario bytes or control receipts.
export function authoringTranscript(rows, canExportOffer) {
  const messages = [];
  let bytes = 2;
  let truncated = false;
  for (const row of rows) {
    const { role, text, offer } = JSON.parse(row.payload);
    if (offer && canExportOffer && !canExportOffer(offer)) return { messages: [], truncated: true };
    if (truncated) continue;
    if (!['user', 'assistant', 'host'].includes(role) || typeof text !== 'string') continue;
    const message = { role, text };
    bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
    if (bytes > 16384) {
      if (!canExportOffer) return { messages: messages.reverse(), truncated: true };
      truncated = true;
      continue;
    }
    messages.push(message);
  }
  return { messages: messages.reverse(), truncated };
}
