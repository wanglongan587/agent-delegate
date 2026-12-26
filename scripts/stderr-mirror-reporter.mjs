/**
 * Mirrors child worker `test:stderr` events from `node --test` to the parent
 * process stderr stream so `run-with-clean-stderr.mjs` catches React/Node
 * warnings even under `--test-isolation=process`.
 */
export default async function* stderrMirrorReporter(source) {
  for await (const event of source) {
    if (event.type === 'test:stderr' && typeof event.data?.message === 'string') {
      yield event.data.message;
    }
  }
}
