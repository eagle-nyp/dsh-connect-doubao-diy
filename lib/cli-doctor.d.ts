import { H as classifyDoubaoFailure, b as DoubaoUpstreamError } from "./doubao-upstream-D4mKIY7-.js";
//#region src/cli-doctor.d.ts
type CheckStatus = 'ok' | 'fail' | 'skip';
interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  data?: Record<string, unknown>;
}
interface DoctorReport {
  ok: boolean;
  plugin: string;
  checks: DoctorCheck[];
}
/** Run every check. Never throws: a failed check is data, not a crash. */
declare function runDoctor(): Promise<DoctorReport>;
/**
 * Whether a report counts as a pass.
 *
 * A `skip` is NOT a failure, and that distinction is the point of having one:
 * every skip in this file is caused by something already reported as a `fail`
 * right above it (no credentials -> identity / account / quota skip), except the
 * provider check, which skips when the peer dependencies cannot be resolved —
 * the normal state OUTSIDE the Harness host. Treating skip as failure made
 * `doctor` exit 1 and print "some checks did not pass" on a machine where every
 * runnable check was green, which teaches the user to distrust the one command
 * that is supposed to be trustworthy.
 */
declare function reportOk(checks: ReadonlyArray<{
  status: CheckStatus;
}>): boolean;
//#endregion
export { CheckStatus, DoctorCheck, DoctorReport, DoubaoUpstreamError, classifyDoubaoFailure, reportOk, runDoctor };