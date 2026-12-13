import { saveUpload } from '../../src/uploads.js';
process.once('message', ({ root, input }) => {
  try { process.send({ ok: true, upload: saveUpload(root, input), name: input.name }); }
  catch (error) { process.send({ ok: false, status: error.status, message: error.message }); }
  process.disconnect();
});
process.send({ ready: true });
