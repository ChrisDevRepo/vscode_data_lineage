/** `node --test` reporter of the gate: a skipped or todo test fails the run, by name. */
export default async function* refuseSkips(source) {
  for await (const { type, data } of source) {
    if ((type !== 'test:pass' && type !== 'test:fail') || (data.skip === undefined && data.todo === undefined)) continue;
    process.exitCode = 1;
    yield `A skipped or todo test fails the gate: ${data.file} > ${data.name}\n`;
  }
}
