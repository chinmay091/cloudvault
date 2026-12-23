import { extract, ExtractionError } from './extract.js';

/** Entry point of the extraction process: one file in, one result out */
process.once('message', async ({ data, mimeType }: { data: Uint8Array; mimeType: string }) => {
  let reply;
  try {
    // A plain copy: PDF.js does not accept Node Buffers
    reply = await extract(new Uint8Array(data), mimeType);
  } catch (error) {
    reply = { metadata: { error: error instanceof ExtractionError ? error.code : 'unreadable' }, text: '' };
  }
  process.send!(reply, () => process.exit(0));
});
