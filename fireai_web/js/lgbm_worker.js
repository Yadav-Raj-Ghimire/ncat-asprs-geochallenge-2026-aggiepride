// Helper worker: LightGBM probabilities for one slice of pixels (see worker.js predictParallel).
import { compileModel, predictRange } from "./engine.js";
onmessage = (e) => {
  const { model, slice } = e.data;
  const out = new Float32Array(slice[0].length);
  predictRange(slice, compileModel(model), 0, out.length, out);
  postMessage(out, [out.buffer]);
};
