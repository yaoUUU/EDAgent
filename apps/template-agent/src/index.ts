import { initialize } from "@edagent/harness";
import { checkPiDependencies } from "@edagent/pi-adapter";

const report = initialize("EDAgent", checkPiDependencies);
console.log(JSON.stringify(report, null, 2));
