/** Vitest reporter of the gate's unit steps: a skipped or todo test fails the run, by name. */
export default class RefuseSkipsReporter {
  onTestRunEnd(testModules) {
    const skipped = testModules.flatMap((module) => [...module.children.allTests('skipped')]
      .map((test) => `${module.relativeModuleId} > ${test.fullName}`));
    if (skipped.length === 0) return;
    process.exitCode = 1;
    process.stderr.write(`A skipped or todo test fails the gate (${skipped.length}):\n${skipped.join('\n')}\n`);
  }
}
