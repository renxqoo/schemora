import { parentPort, workerData } from "node:worker_threads";
import { execute, type Job, type Reply } from "./job.ts";

const job = workerData as Job;
function send(m: Reply) {
  parentPort!.postMessage(m);
}
job.options = {
  ...job.options,
  onWarning: (name, warnings) => send({ kind: "warning", name, warnings }),
  onDiagnostic: (diagnostic) => send({ kind: "diagnostic", diagnostic }),
};
send({ kind: "done", result: await execute(job) });
